/**
 * Real-Postgres guard for `1791200000000_add-client-daily-activity.cjs`.
 *
 * The migration backfills `client_daily_activity` from `device_daily_activity` and classifies each Client_Uid IN SQL with
 * the same four patterns as `server/utils/clientType.js`. This test seeds one device per uid shape and checks the SQL
 * agrees with the JS classifier (`familyFromClientUid`), so the two cannot drift apart unnoticed.
 *
 * METHOD: run the full chain up, step this migration down (which also proves `down`), seed rows, run it up again.
 *
 * Excluded from `npm test` (`*.integration.test.js`). Run explicitly:
 *
 *   npx jest database/migrations/__tests__/addClientDailyActivity.integration.test.js \
 *     --testPathIgnorePatterns=/node_modules/ /client/
 */
const fs = require('fs');
const path = require('path');
const {
  createThrowawayDatabase,
  dropThrowawayDatabase,
  runMigrationChain
} = require('../../testHelpers/throwawayDatabase');
const { familyFromClientUid } = require('../../../server/utils/clientFamily');
const MIGRATIONS_DIR = path.join(__dirname, '..');
const MIGRATION_FILE = '1791200000000_add-client-daily-activity.cjs';
const migrationPresent = fs.existsSync(path.join(MIGRATIONS_DIR, MIGRATION_FILE));
const STEPS_FROM_THIS_MIGRATION = migrationPresent
  ? fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.cjs') && f >= MIGRATION_FILE).length
  : 0;
const ORIGINAL_ENV = {
  DB_HOST: process.env.DB_HOST,
  DB_PORT: process.env.DB_PORT,
  DB_USER: process.env.DB_USER,
  DB_PASSWORD: process.env.DB_PASSWORD
};
process.env.DB_HOST = process.env.DB_HOST || 'localhost';
process.env.DB_PORT = process.env.DB_PORT || '15433';
process.env.DB_USER = process.env.DB_USER || 'postgres';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'postgres123';
// One uid of every shape the classifier knows, plus the awkward ones
const UIDS = [
  'ANDROID-63040a40563b5fab',
  'android-lowercase-prefix',
  'CE17C84D-9700-4080-BA5A-44AF51809453',
  'ce17c84d-9700-4080-ba5a-44af51809453',
  'S-1-5-21-2281966494-490247268-205662872-1002',
  '64b4fc4e-e60a-11f1-9cdb-00155d7f9f54', // a v1 UUID: unknown, not iOS
  'chris@example.test (Web)',
  'etl-volcano (ETL)',
  'ANDROID-CloudTAK-chris@example.test', // CloudTAK outranks the Android prefix
  'something-else-entirely'
];
const describeIfPresent = migrationPresent ? describe : describe.skip;
describeIfPresent('client_daily_activity migration', () => {
  const DB_NAME = `client_daily_activity_test_${Date.now()}`;
  let pool;
  async function seed() {
    for (const [index, uid] of UIDS.entries()) {
      const { rows } = await pool.query(
        `INSERT INTO users (username, email) VALUES ($1, $2) RETURNING id`,
        [`person-${index}`, `person-${index}@example.test`]
      );
      await pool.query(`INSERT INTO tak_devices (client_uid, user_id, cert_id) VALUES ($1, $2, $3)`, [uid, rows[0].id, index + 1]);
      await pool.query(`INSERT INTO device_daily_activity (day, client_uid) VALUES ('2026-12-01', $1), ('2026-12-02', $1)`, [uid]);
    }
    // A device row with no person, and activity whose device row is gone: nobody to count, so no row
    await pool.query(`INSERT INTO tak_devices (client_uid, user_id, cert_id) VALUES ('ANDROID-orphan', NULL, 99)`);
    await pool.query(`INSERT INTO device_daily_activity (day, client_uid) VALUES ('2026-12-01', 'ANDROID-orphan'), ('2026-12-01', 'ANDROID-deleted-device')`);
  }
  beforeAll(async () => {
    pool = await createThrowawayDatabase(DB_NAME, 'The client daily activity guard');
    runMigrationChain(DB_NAME, MIGRATIONS_DIR);
    runMigrationChain(DB_NAME, MIGRATIONS_DIR, { direction: 'down', count: STEPS_FROM_THIS_MIGRATION });
    await seed();
    runMigrationChain(DB_NAME, MIGRATIONS_DIR);
  }, 180000);
  afterAll(async () => {
    if (pool) await pool.end();
    await dropThrowawayDatabase(DB_NAME);
    Object.assign(process.env, ORIGINAL_ENV);
  });
  it('classifies every uid in SQL exactly as the JavaScript classifier does', async () => {
    const { rows } = await pool.query(`SELECT DISTINCT client_uid, family FROM client_daily_activity ORDER BY client_uid`);
    const got = Object.fromEntries(rows.map((r) => [r.client_uid, r.family]));
    const want = Object.fromEntries(UIDS.map((uid) => [uid, familyFromClientUid(uid)]));
    expect(got).toEqual(want);
  });
  it('copies one row per device per day, with the person', async () => {
    const { rows } = await pool.query(`SELECT count(*)::int AS n, count(user_id)::int AS with_user FROM client_daily_activity`);
    expect(rows[0]).toEqual({ n: UIDS.length * 2, with_user: UIDS.length * 2 });
  });
  it('skips a device with no person and activity whose device row is gone', async () => {
    const { rows } = await pool.query(`SELECT client_uid FROM client_daily_activity WHERE client_uid IN ('ANDROID-orphan', 'ANDROID-deleted-device')`);
    expect(rows).toEqual([]);
  });
  it('adds the nullable tak_devices.client_family column, empty for every existing device', async () => {
    const { rows } = await pool.query(`SELECT count(*)::int AS n, count(client_family)::int AS set FROM tak_devices`);
    expect(rows[0].set).toBe(0);
    expect(rows[0].n).toBeGreaterThan(0);
  });
  it('rejects a second row for the same (day, client_uid, family) but allows two families for one device and day', async () => {
    await expect(pool.query(`INSERT INTO client_daily_activity (day, client_uid, family, user_id) VALUES ('2026-12-01', 'ANDROID-63040a40563b5fab', 'uid_android', 1)`)).rejects.toThrow();
    await pool.query(`INSERT INTO client_daily_activity (day, client_uid, family, user_id) VALUES ('2026-12-01', 'ANDROID-63040a40563b5fab', 'atak', 1)`);
  });
  it('is reversible: down removes the table and the column, up brings them back', async () => {
    runMigrationChain(DB_NAME, MIGRATIONS_DIR, { direction: 'down', count: STEPS_FROM_THIS_MIGRATION });
    const gone = await pool.query(`SELECT to_regclass('public.client_daily_activity') AS t,
      (SELECT count(*)::int FROM information_schema.columns WHERE table_name = 'tak_devices' AND column_name = 'client_family') AS c`);
    expect(gone.rows[0]).toEqual({ t: null, c: 0 });
    runMigrationChain(DB_NAME, MIGRATIONS_DIR);
    const back = await pool.query(`SELECT count(*)::int AS n FROM client_daily_activity`);
    expect(back.rows[0].n).toBe(UIDS.length * 2);
  });
});
