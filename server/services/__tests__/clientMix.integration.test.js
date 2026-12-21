/**
 * Real-Postgres guard for the client mix (Statistics page): the poller's `recordClientFamily` statements and the
 * `GET /api/statistics` read, run against real rows. The mocked unit tests only see the SQL text; this proves what the
 * statements DO, in particular that
 *   - an exact family replaces a coarse one of the same device and day, and a coarse one is never written beside it;
 *   - `tak_devices.client_family` is never downgraded from exact to coarse;
 *   - a revoked device and a device with no person are not recorded;
 *   - the read counts device/connection instances (not distinct people), leaves team devices and ignored-prefix
 *     usernames out, and gap-fills the days.
 *
 * Excluded from `npm test` (`*.integration.test.js`). Run explicitly:
 *
 *   npx jest server/services/__tests__/clientMix.integration.test.js --testPathIgnorePatterns=/node_modules/ /client/
 */
const path = require('path');
const express = require('express');
const request = require('supertest');
const {
  createThrowawayDatabase,
  dropThrowawayDatabase,
  runMigrationChain
} = require('../../../database/testHelpers/throwawayDatabase');
const ORIGINAL_ENV = {
  DB_HOST: process.env.DB_HOST,
  DB_PORT: process.env.DB_PORT,
  DB_NAME: process.env.DB_NAME,
  DB_USER: process.env.DB_USER,
  DB_PASSWORD: process.env.DB_PASSWORD,
  DISPLAY_TIMEZONE: process.env.DISPLAY_TIMEZONE,
  AUTHENTIK_SYNC_IGNORED_USERNAME_PREFIXES: process.env.AUTHENTIK_SYNC_IGNORED_USERNAME_PREFIXES
};
process.env.DB_HOST = process.env.DB_HOST || 'localhost';
process.env.DB_PORT = process.env.DB_PORT || '15433';
process.env.DB_USER = process.env.DB_USER || 'postgres';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'postgres123';
process.env.DISPLAY_TIMEZONE = 'Pacific/Auckland';
process.env.AUTHENTIK_SYNC_IGNORED_USERNAME_PREFIXES = 'etl-';
jest.mock('../../middleware/auth', () => ({
  authenticateToken: (req, res, next) => {
    req.user = { id: 1, userId: 1, is_global_manager: true };
    next();
  }
}));
jest.mock('../../middleware/authorize', () => (req, res, next) => next());
const MIGRATIONS_DIR = path.join(__dirname, '..', '..', '..', 'database', 'migrations');
const DB_NAME = `client_mix_test_${Date.now()}`;
describe('client mix against a real database', () => {
  let adminPool;
  let pool;
  let SubscriptionPoller;
  let poller;
  let app;
  const ids = {};
  const today = () => pool.query(`SELECT (now() AT TIME ZONE 'Pacific/Auckland')::date::text AS d`).then((r) => r.rows[0].d);
  const rowsToday = async (uid) => {
    const d = await today();
    const { rows } = await pool.query(
      `SELECT family, user_id FROM client_daily_activity WHERE day = $1 AND client_uid = $2 ORDER BY family`, [d, uid]
    );
    return rows;
  };
  const deviceFamily = async (uid) => (await pool.query(`SELECT client_family FROM tak_devices WHERE client_uid = $1`, [uid])).rows[0].client_family;
  beforeAll(async () => {
    adminPool = await createThrowawayDatabase(DB_NAME, 'The client mix guard');
    runMigrationChain(DB_NAME, MIGRATIONS_DIR);
    process.env.DB_NAME = DB_NAME;
    pool = require('../../config/database');
    SubscriptionPoller = require('../SubscriptionPoller');
    poller = new SubscriptionPoller({ takServerService: {}, pool });
    const person = async (name, extra = '') => {
      const { rows } = await pool.query(
        `INSERT INTO users (username, email, is_team_device) VALUES ($1, $2, ${extra || 'false'}) RETURNING id`,
        [name, extra ? null : `${name}@example.test`]
      );
      return rows[0].id;
    };
    ids.alice = await person('alice');
    ids.bob = await person('bob');
    ids.etl = await person('etl-volcano');
    ids.team = await person('team-radio', 'true');
    let cert = 0;
    const device = (uid, userId, revoked = false) =>
      pool.query(`INSERT INTO tak_devices (client_uid, user_id, cert_id, revoked, connected) VALUES ($1, $2, $3, $4, true)`, [uid, userId, ++cert, revoked]);
    await device('ANDROID-alice1', ids.alice);
    await device('ANDROID-alice2', ids.alice);
    await device('alice@example.test (Web)', ids.alice);
    await device('ANDROID-bob1', ids.bob);
    await device('CE17C84D-9700-4080-BA5A-44AF51809453', ids.bob);
    await device('ANDROID-revoked', ids.bob, true);
    await device('ANDROID-nobody', null);
    await device('etl-volcano (ETL)', ids.etl);
    await device('ANDROID-teamdev', ids.team);
    app = express();
    app.use(express.json());
    app.use('/api/statistics', require('../../routes/statistics'));
  }, 180000);
  afterAll(async () => {
    if (pool) await pool.end();
    if (adminPool) await adminPool.end();
    await dropThrowawayDatabase(DB_NAME);
    for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  it('records an exact family from the platform string', async () => {
    await poller.recordClientFamily(['ANDROID-alice1'], 'ANDROID-alice1', 'ATAK-CIV');
    expect(await rowsToday('ANDROID-alice1')).toEqual([{ family: 'atak', user_id: ids.alice }]);
    expect(await deviceFamily('ANDROID-alice1')).toBe('atak');
  });
  it('replaces a coarse row of the same day and device when the exact family is learned, and never writes a coarse one beside it', async () => {
    await poller.recordClientFamily(['ANDROID-alice2'], 'ANDROID-alice2', 'unknown');
    expect(await rowsToday('ANDROID-alice2')).toEqual([{ family: 'uid_android', user_id: ids.alice }]);
    await poller.recordClientFamily(['ANDROID-alice2'], 'ANDROID-alice2', 'ATAK-CIV');
    expect(await rowsToday('ANDROID-alice2')).toEqual([{ family: 'atak', user_id: ids.alice }]);
    // the platform string goes missing for a poll: no second row, and the device keeps its exact family
    await poller.recordClientFamily(['ANDROID-alice2'], 'ANDROID-alice2', 'unknown');
    expect(await rowsToday('ANDROID-alice2')).toEqual([{ family: 'atak', user_id: ids.alice }]);
    expect(await deviceFamily('ANDROID-alice2')).toBe('atak');
  });
  it('is idempotent: a second identical poll adds nothing', async () => {
    await poller.recordClientFamily(['ANDROID-alice1'], 'ANDROID-alice1', 'ATAK-CIV');
    expect(await rowsToday('ANDROID-alice1')).toHaveLength(1);
  });
  it('does not record a revoked device or a device with no person', async () => {
    await poller.recordClientFamily(['ANDROID-revoked'], 'ANDROID-revoked', 'ATAK-CIV');
    await poller.recordClientFamily(['ANDROID-nobody'], 'ANDROID-nobody', 'ATAK-CIV');
    expect(await rowsToday('ANDROID-revoked')).toEqual([]);
    expect(await rowsToday('ANDROID-nobody')).toEqual([]);
    expect(await deviceFamily('ANDROID-revoked')).toBeNull();
  });
  it('records the rest of what the read below needs', async () => {
    await poller.recordClientFamily(['alice@example.test (Web)'], 'alice@example.test (Web)', 'ATAK-CloudTAK');
    await poller.recordClientFamily(['ANDROID-bob1'], 'ANDROID-bob1', 'ATAK-CIV');
    // no platform string for an iOS uid: coarse, read from the uid shape
    await poller.recordClientFamily(['CE17C84D-9700-4080-BA5A-44AF51809453'], 'CE17C84D-9700-4080-BA5A-44AF51809453', undefined);
    await poller.recordClientFamily(['etl-volcano (ETL)'], 'etl-volcano (ETL)', 'ATAK-CloudTAK');
    await poller.recordClientFamily(['ANDROID-teamdev'], 'ANDROID-teamdev', 'ATAK-CIV');
  });
  it('GET /api/statistics counts device/connection instances per family connected now, humans only', async () => {
    const res = await request(app).get('/api/statistics').query({ window: 8 });
    expect(res.status).toBe(200);
    // alice: atak (two devices, both counted) + cloudtak. bob: atak + uid_ios. The etl- user and the team device are left out.
    expect(res.body.clients.now).toEqual({ total: 5, families: { atak: 3, cloudtak: 1, uid_ios: 1 } });
  });
  it('GET /api/statistics gives the window day by day, with today counted and the other days empty', async () => {
    const res = await request(app).get('/api/statistics').query({ window: 8 });
    const days = res.body.clients.days;
    expect(days).toHaveLength(8);
    expect(days.map((d) => d.day)).toEqual(res.body.series.map((s) => s.day));
    expect(days[days.length - 1].families).toEqual({ atak: 3, cloudtak: 1, uid_ios: 1 });
    expect(days.slice(0, -1).every((d) => Object.keys(d.families).length === 0)).toBe(true);
  });
  it('a past day inside the window is counted from client_daily_activity, one row per device-day, even for the same person', async () => {
    await pool.query(
      `INSERT INTO client_daily_activity (day, client_uid, family, user_id)
       SELECT (now() AT TIME ZONE 'Pacific/Auckland')::date - 2, u, 'atak', $1 FROM unnest(ARRAY['A1','A2']) u`,
      [ids.alice]
    );
    const res = await request(app).get('/api/statistics').query({ window: 8 });
    const twoDaysAgo = res.body.clients.days[res.body.clients.days.length - 3];
    expect(twoDaysAgo.families).toEqual({ atak: 2 });
  });
});
