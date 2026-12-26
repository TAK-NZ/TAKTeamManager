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
  it('has the CloudTAK sub-family support index after the migration chain runs', async () => {
    const { rows } = await pool.query(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_tak_devices_cloudtak_connected'`
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].indexdef).toContain('tak_devices');
    expect(rows[0].indexdef).toContain('client_family');
  });
});

describe('CloudTAK sub-family split against a real database (CLOUDTAK_SESSIONS_ENABLED)', () => {
  let adminPool;
  let pool;
  let SubscriptionPoller;
  let poller;
  let app;
  const ids = {};
  const ORIGINAL_FLAG = process.env.CLOUDTAK_SESSIONS_ENABLED;
  const ORIGINAL_URL = process.env.CLOUDTAK_URL;
  const ORIGINAL_TOKEN = process.env.CLOUDTAK_SESSIONS_TOKEN;
  const ORIGINAL_FETCH = global.fetch;
  const ORIGINAL_DB_NAME = process.env.DB_NAME;
  const DB_NAME_SUBFAMILY = `client_mix_subfamily_test_${Date.now()}`;

  // Stubs the global fetch both the poller (no cloudTakDeps override here) and the route's own live read use, since
  // neither resolves `deps.fetchFn` to anything but the global when none is injected.
  const stubFetch = (answer) => {
    global.fetch = jest.fn(async () => ({ status: answer.status, json: async () => answer.body }));
  };

  beforeAll(async () => {
    process.env.CLOUDTAK_SESSIONS_ENABLED = 'true';
    process.env.CLOUDTAK_URL = 'https://map.example.nz';
    process.env.CLOUDTAK_SESSIONS_TOKEN = 'secret-token';
    adminPool = await createThrowawayDatabase(DB_NAME_SUBFAMILY, 'The CloudTAK sub-family split guard');
    runMigrationChain(DB_NAME_SUBFAMILY, MIGRATIONS_DIR);
    process.env.DB_NAME = DB_NAME_SUBFAMILY;
    // Fresh module registry: the first describe block above already required `config/database` (and, through it,
    // `SubscriptionPoller`/`statistics.js`) against its own throwaway database and has since ended that pool --
    // `jest.resetModules()` is the supported way to get a genuinely new instance of each, rather than risking a
    // stale, already-`.end()`ed pool coming back out of the require cache.
    jest.resetModules();
    pool = require('../../config/database');
    SubscriptionPoller = require('../SubscriptionPoller');
    const person = async (name) => {
      const { rows } = await pool.query(
        `INSERT INTO users (username, email, is_team_device) VALUES ($1, $2, false) RETURNING id`,
        [name, `${name}@example.test`]
      );
      return rows[0].id;
    };
    ids.carol = await person('carol');
    let cert = 0;
    const device = (uid, userId) =>
      pool.query(`INSERT INTO tak_devices (client_uid, user_id, cert_id, revoked, connected) VALUES ($1, $2, $3, false, true)`, [uid, userId, ++cert]);
    await device('carol-atak', ids.carol);
    await device('carol@example.test (Web)', ids.carol);
    app = express();
    app.use(express.json());
    app.use('/api/statistics', require('../../routes/statistics'));
    poller = new SubscriptionPoller({ takServerService: {}, pool });
  }, 180000);

  afterAll(async () => {
    if (pool) await pool.end();
    if (adminPool) await adminPool.end();
    await dropThrowawayDatabase(DB_NAME_SUBFAMILY);
    if (ORIGINAL_DB_NAME === undefined) delete process.env.DB_NAME;
    else process.env.DB_NAME = ORIGINAL_DB_NAME;
    if (ORIGINAL_FLAG === undefined) delete process.env.CLOUDTAK_SESSIONS_ENABLED;
    else process.env.CLOUDTAK_SESSIONS_ENABLED = ORIGINAL_FLAG;
    if (ORIGINAL_URL === undefined) delete process.env.CLOUDTAK_URL;
    else process.env.CLOUDTAK_URL = ORIGINAL_URL;
    if (ORIGINAL_TOKEN === undefined) delete process.env.CLOUDTAK_SESSIONS_TOKEN;
    else process.env.CLOUDTAK_SESSIONS_TOKEN = ORIGINAL_TOKEN;
    global.fetch = ORIGINAL_FETCH;
  });

  it('one person with an ATAK device, one active CloudTAK iOS session and one active CloudTAK web/desktop session shows as three separate entries, with no lumped cloudtak key', async () => {
    const { resetCache } = require('../CloudTakClientMixService');
    resetCache();
    stubFetch({
      status: 200,
      body: {
        total: 2,
        items: [
          {
            id: 'c0d1e2f3-0000-4000-8000-000000000001',
            active: true,
            user_agent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) Mobile/15E148'
          },
          {
            id: 'c0d1e2f3-0000-4000-8000-000000000002',
            active: true,
            user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158 Safari/537.36'
          }
        ]
      }
    });

    // Classify carol's ATAK device directly, and her CloudTAK device as the lumped family (what SubscriptionPoller
    // would record before the sub-family split runs).
    await poller.recordClientFamily(['carol-atak'], 'carol-atak', 'ATAK-CIV');
    await poller.recordClientFamily(['carol@example.test (Web)'], 'carol@example.test (Web)', 'ATAK-CloudTAK');

    await poller.recordCloudTakSubFamiliesSafely();

    const res = await request(app).get('/api/statistics').query({ window: 8 });
    expect(res.status).toBe(200);
    expect(res.body.clients.now).toEqual({
      total: 3,
      families: { atak: 1, cloudtak_ios: 1, cloudtak_desktop_web: 1 }
    });
    expect(res.body.clients.now.families.cloudtak).toBeUndefined();
  });

  it('falls back to the lumped cloudtak bucket when the stubbed CloudTAK call fails, and nothing throws', async () => {
    const { resetCache } = require('../CloudTakClientMixService');
    resetCache();
    stubFetch({ status: 500, body: null });

    await expect(poller.recordCloudTakSubFamiliesSafely()).resolves.toBeUndefined();

    const res = await request(app).get('/api/statistics').query({ window: 8 });
    expect(res.status).toBe(200);
    expect(res.body.clients.now).toEqual({
      total: 2,
      families: { atak: 1, cloudtak: 1 }
    });
  });
  const todayRows = async (userId) => {
    const { rows } = await pool.query(
      `SELECT client_uid, family FROM client_daily_activity
        WHERE day = (now() AT TIME ZONE 'Pacific/Auckland')::date AND user_id = $1 ORDER BY family, client_uid`,
      [userId]
    );
    return rows;
  };
  it('does not write a lumped row beside classified rows the person already has today, even when a later poll finds no active session or the lookup fails', async () => {
    const { resetCache } = require('../CloudTakClientMixService');
    // The first test left carol with two classified rows today and no lumped one.
    const before = await todayRows(ids.carol);
    expect(before.map((r) => r.family)).toEqual(expect.arrayContaining(['atak', 'cloudtak_desktop_web', 'cloudtak_ios']));
    expect(before.some((r) => r.family === 'cloudtak')).toBe(false);
    resetCache();
    stubFetch({ status: 200, body: { total: 1, items: [{ id: 'gone', active: false, user_agent: 'Mozilla/5.0 (Windows NT 10.0)' }] } });
    await poller.recordCloudTakSubFamilies();
    resetCache();
    stubFetch({ status: 500, body: null });
    await poller.recordCloudTakSubFamilies();
    expect(await todayRows(ids.carol)).toEqual(before);
  });
  it('replaces a lumped row written earlier the same day when the sessions are classified, leaving other people\'s rows alone', async () => {
    const { resetCache } = require('../CloudTakClientMixService');
    const { rows: [erin] } = await pool.query(
      `INSERT INTO users (username, email, is_team_device) VALUES ('erin', 'erin@example.test', false) RETURNING id`
    );
    await pool.query(`INSERT INTO tak_devices (client_uid, user_id, cert_id, revoked, connected) VALUES ('erin@example.test (Web)', $1, 90, false, true)`, [erin.id]);
    // Before the sessions could be read: a lumped row for erin, and a lumped row for carol that must survive untouched
    await pool.query(
      `INSERT INTO client_daily_activity (day, client_uid, family, user_id)
       VALUES ((now() AT TIME ZONE 'Pacific/Auckland')::date, 'erin@example.test (Web)', 'cloudtak', $1)`, [erin.id]
    );
    await poller.recordClientFamily(['erin@example.test (Web)'], 'erin@example.test (Web)', 'ATAK-CloudTAK');
    resetCache();
    // The stubbed fetch answers every person alike, so only erin may be connected to CloudTAK for this step
    await pool.query(`UPDATE tak_devices SET connected = false WHERE user_id = $1`, [ids.carol]);
    stubFetch({ status: 200, body: { total: 1, items: [{ id: 'erin-session', active: true, user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158 Safari/537.36' }] } });
    try {
      await poller.recordCloudTakSubFamilies();
    } finally {
      await pool.query(`UPDATE tak_devices SET connected = true WHERE user_id = $1`, [ids.carol]);
    }
    const erinRows = await todayRows(erin.id);
    expect(erinRows).toEqual([{ client_uid: 'erin-session', family: 'cloudtak_desktop_web' }]);
    // carol's rows from earlier tests were not touched
    expect((await todayRows(ids.carol)).length).toBeGreaterThan(0);
  });
  it('records a CloudTAK ETL connection as cloudtak_etl: not deferred, no lumped row left beside it, and counted as its own family without a CloudTAK call', async () => {
    const { resetCache } = require('../CloudTakClientMixService');
    const { rows: [frank] } = await pool.query(
      `INSERT INTO users (username, email, is_team_device) VALUES ('frank', 'frank@example.test', false) RETURNING id`
    );
    await pool.query(`INSERT INTO tak_devices (client_uid, user_id, cert_id, revoked, connected) VALUES ('volcano-feed (ETL)', $1, 91, false, true)`, [frank.id]);
    await pool.query(
      `INSERT INTO client_daily_activity (day, client_uid, family, user_id)
       VALUES ((now() AT TIME ZONE 'Pacific/Auckland')::date, 'volcano-feed (ETL)', 'cloudtak', $1)`, [frank.id]
    );
    expect(await poller.recordClientFamily(['volcano-feed (ETL)'], 'volcano-feed (ETL)', 'ATAK-CloudTAK')).toBe('cloudtak_etl');
    expect(await todayRows(frank.id)).toEqual([{ client_uid: 'volcano-feed (ETL)', family: 'cloudtak_etl' }]);
    const { rows: [device] } = await pool.query(`SELECT client_family FROM tak_devices WHERE client_uid = 'volcano-feed (ETL)'`);
    expect(device.client_family).toBe('cloudtak_etl');
    // The sessions step does not pick it up (it only looks at people on the lumped family)
    resetCache();
    stubFetch({ status: 500, body: null });
    await poller.recordCloudTakSubFamilies();
    expect(await todayRows(frank.id)).toEqual([{ client_uid: 'volcano-feed (ETL)', family: 'cloudtak_etl' }]);
    const res = await request(app).get('/api/statistics').query({ window: 8 });
    expect(res.body.clients.now.families.cloudtak_etl).toBe(1);
    expect(res.body.clients.days.at(-1).families.cloudtak_etl).toBe(1);
  });
});
