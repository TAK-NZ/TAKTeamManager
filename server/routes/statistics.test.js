/**
 * Unit tests for GET /api/statistics (server/routes/statistics.js).
 *
 * Global_Manager-only time series backing the Statistics page. These tests
 * mock the DB pool and the auth/authorize middleware (authorization is proven
 * by the permission-registry tests; here we assert the route's own behaviour:
 * window validation, the SQL it issues, and the response shape).
 */

jest.mock('../config/database', () => ({
  query: jest.fn()
}));

jest.mock('../middleware/auth', () => ({
  authenticateToken: (req, res, next) => {
    req.user = { id: 1, userId: 1, is_global_manager: true };
    next();
  }
}));

jest.mock('../middleware/authorize', () => (req, res, next) => next());

jest.mock('../middleware/requestContext', () => ({
  getLogger: () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn() })
}));

jest.mock('../services/CloudTakClientMixService');

const express = require('express');
const request = require('supertest');
const pool = require('../config/database');
const CloudTakClientMixService = require('../services/CloudTakClientMixService');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/statistics', require('./statistics'));
  return app;
}

describe('GET /api/statistics', () => {
  let app;
  const ORIGINAL_TZ = process.env.DISPLAY_TIMEZONE;
  const ORIGINAL_IGNORED = process.env.AUTHENTIK_SYNC_IGNORED_USERNAME_PREFIXES;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.DISPLAY_TIMEZONE = 'Pacific/Auckland';
    delete process.env.AUTHENTIK_SYNC_IGNORED_USERNAME_PREFIXES;
    app = buildApp();
  });

  afterEach(() => {
    if (ORIGINAL_TZ === undefined) delete process.env.DISPLAY_TIMEZONE;
    else process.env.DISPLAY_TIMEZONE = ORIGINAL_TZ;
    if (ORIGINAL_IGNORED === undefined) delete process.env.AUTHENTIK_SYNC_IGNORED_USERNAME_PREFIXES;
    else process.env.AUTHENTIK_SYNC_IGNORED_USERNAME_PREFIXES = ORIGINAL_IGNORED;
  });

  it('defaults to an 8-day window when no window param is given, and passes it as the series bound', async () => {
    pool.query.mockResolvedValue({ rows: [] });

    const res = await request(app).get('/api/statistics');

    expect(res.status).toBe(200);
    expect(res.body.window).toBe(8);
    const [, params] = pool.query.mock.calls[0];
    expect(params[0]).toBe(8); // the day-series bound
    expect(params[1]).toBe('Pacific/Auckland'); // the display timezone literal
  });

  it.each([30, 90, 365])('accepts the allowed window %i', async (windowDays) => {
    pool.query.mockResolvedValue({ rows: [] });

    const res = await request(app).get('/api/statistics').query({ window: windowDays });

    expect(res.status).toBe(200);
    expect(res.body.window).toBe(windowDays);
    expect(pool.query.mock.calls[0][1][0]).toBe(windowDays);
  });

  it('rejects an out-of-allow-list window with 400 and never runs the query', async () => {
    pool.query.mockResolvedValue({ rows: [] });

    const res = await request(app).get('/api/statistics').query({ window: 45 });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Invalid window/);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('rejects a non-integer window with 400 (validator) before the query', async () => {
    pool.query.mockResolvedValue({ rows: [] });

    const res = await request(app).get('/api/statistics').query({ window: 'lots' });

    expect(res.status).toBe(400);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('maps each row to the series shape, preserving null totals (no snapshot) rather than coercing to 0', async () => {
    pool.query.mockResolvedValue({
      rows: [
        {
          day: '2026-03-10',
          dau_users: 5,
          dau_team_devices: 2,
          total_users: 100,
          total_teams: 12,
          total_team_devices: 7,
          total_channels: 42
        },
        {
          // A pre-capture day: DAU is a real 0 (COALESCEd in SQL), but the
          // snapshot totals are null and must STAY null (a gap), not become 0.
          day: '2026-03-11',
          dau_users: 0,
          dau_team_devices: 0,
          total_users: null,
          total_teams: null,
          total_team_devices: null,
          total_channels: null
        }
      ]
    });

    const res = await request(app).get('/api/statistics').query({ window: 8 });

    expect(res.status).toBe(200);
    expect(res.body.series).toEqual([
      { day: '2026-03-10', dau_users: 5, dau_team_devices: 2, total_users: 100, total_teams: 12, total_team_devices: 7, total_channels: 42 },
      { day: '2026-03-11', dau_users: 0, dau_team_devices: 0, total_users: null, total_teams: null, total_team_devices: null, total_channels: null }
    ]);
  });

  it('builds escaped ignored-prefix LIKE patterns from AUTHENTIK_SYNC_IGNORED_USERNAME_PREFIXES for the DAU users filter', async () => {
    process.env.AUTHENTIK_SYNC_IGNORED_USERNAME_PREFIXES = 'etl-,ak-';
    pool.query.mockResolvedValue({ rows: [] });

    await request(app).get('/api/statistics').query({ window: 8 });

    const [, params] = pool.query.mock.calls[0];
    // $3 is the escaped prefix patterns array.
    expect(params[2]).toEqual(['etl-%', 'ak-%']);
  });

  it('sends an empty prefix array (so LIKE ANY matches nothing) when no prefixes are configured', async () => {
    pool.query.mockResolvedValue({ rows: [] });

    await request(app).get('/api/statistics').query({ window: 8 });

    expect(pool.query.mock.calls[0][1][2]).toEqual([]);
  });

  it('returns 500 without throwing when the query fails', async () => {
    pool.query.mockRejectedValue(new Error('db down'));

    const res = await request(app).get('/api/statistics').query({ window: 30 });

    expect(res.status).toBe(500);
  });

  it('the DAU query splits on is_team_device and reads the snapshot totals from daily_stats', async () => {
    pool.query.mockResolvedValue({ rows: [] });

    await request(app).get('/api/statistics').query({ window: 30 });

    const [sql] = pool.query.mock.calls[0];
    expect(sql).toContain('device_daily_activity');
    // Neither the Device nor the user has to exist any more for a past day to count
    expect(sql).toContain('LEFT JOIN tak_devices');
    expect(sql).toContain('LEFT JOIN users');
    expect(sql).toContain('COALESCE(a.is_team_device, u.is_team_device) = false'); // users bucket
    expect(sql).toContain('COALESCE(a.is_team_device, u.is_team_device) = true');  // team-devices bucket
    expect(sql).toContain('LEFT JOIN daily_stats');
    // Distinct users so a user with several devices active the same day counts once.
    expect(sql).toContain('COUNT(DISTINCT COALESCE(a.user_id, u.id))');
  });
});

describe('GET /api/statistics: client mix', () => {
  const ORIGINAL_TZ = process.env.DISPLAY_TIMEZONE;
  const ORIGINAL_IGNORED = process.env.AUTHENTIK_SYNC_IGNORED_USERNAME_PREFIXES;
  let app;
  const seriesRows = [
    { day: '2026-12-19', dau_users: 3, dau_team_devices: 0, total_users: 10, total_teams: 2, total_team_devices: 0, total_channels: 4 },
    { day: '2026-12-20', dau_users: 4, dau_team_devices: 0, total_users: 10, total_teams: 2, total_team_devices: 0, total_channels: 4 }
  ];
  /** Routes each statement to its own canned rows, by what it reads. */
  const backPool = ({ now = [], daily = [], failClients = false } = {}) => {
    pool.query.mockImplementation(async (sql) => {
      if (sql.includes('FROM client_daily_activity')) {
        if (failClients) throw new Error('clients down');
        return { rows: daily };
      }
      if (sql.includes('d.client_family')) {
        if (failClients) throw new Error('clients down');
        return { rows: now };
      }
      return { rows: seriesRows };
    });
  };
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.DISPLAY_TIMEZONE = 'Pacific/Auckland';
    delete process.env.AUTHENTIK_SYNC_IGNORED_USERNAME_PREFIXES;
    app = buildApp();
  });
  afterEach(() => {
    if (ORIGINAL_TZ === undefined) delete process.env.DISPLAY_TIMEZONE;
    else process.env.DISPLAY_TIMEZONE = ORIGINAL_TZ;
    if (ORIGINAL_IGNORED === undefined) delete process.env.AUTHENTIK_SYNC_IGNORED_USERNAME_PREFIXES;
    else process.env.AUTHENTIK_SYNC_IGNORED_USERNAME_PREFIXES = ORIGINAL_IGNORED;
  });
  it('counts device/connection instances per family connected now, the total being the sum of the families, from the stored family or else the Client_Uid shape', async () => {
    backPool({
      now: [
        { client_uid: 'ANDROID-1', client_family: 'atak', user_id: 1 },
        { client_uid: 'ANDROID-2', client_family: 'atak', user_id: 2 },
        // the same person on a second ATAK device counts twice in the family: no within-family dedup by person
        { client_uid: 'ANDROID-3', client_family: 'atak', user_id: 2 },
        // no family stored yet: read from the uid shape (coarse), and a v4 UUID is iOS
        { client_uid: 'CE17C84D-9700-4080-BA5A-44AF51809453', client_family: null, user_id: 3 },
        // person 1 is also on CloudTAK: counted in both families, and in the total twice
        { client_uid: 'one@example.test (Web)', client_family: 'cloudtak', user_id: 1 }
      ]
    });
    const res = await request(app).get('/api/statistics').query({ window: 8 });
    expect(res.status).toBe(200);
    expect(res.body.clients.now).toEqual({
      total: 5,
      families: { atak: 3, uid_ios: 1, cloudtak: 1 }
    });
  });
  it('counts both devices of one person in the same family connected now: no within-family-by-person dedup', async () => {
    backPool({
      now: [
        { client_uid: 'ANDROID-1', client_family: 'atak', user_id: 1 },
        { client_uid: 'ANDROID-2', client_family: 'atak', user_id: 1 }
      ]
    });
    const res = await request(app).get('/api/statistics').query({ window: 8 });
    expect(res.status).toBe(200);
    expect(res.body.clients.now).toEqual({
      total: 2,
      families: { atak: 2 }
    });
  });
  it('returns one entry per day of the series (gap-filled, same order), with the counts of that day', async () => {
    backPool({
      daily: [
        { day: '2026-12-20', family: 'atak', people: 3 },
        { day: '2026-12-20', family: 'cloudtak', people: 5 },
        { day: '2026-12-19', family: 'atak', people: 2 },
        // outside the window's day list: ignored, never invented as a day
        { day: '2026-01-01', family: 'atak', people: 9 }
      ]
    });
    const res = await request(app).get('/api/statistics').query({ window: 8 });
    expect(res.body.clients.days).toEqual([
      { day: '2026-12-19', families: { atak: 2 } },
      { day: '2026-12-20', families: { atak: 3, cloudtak: 5 } }
    ]);
    expect(res.body.series).toHaveLength(2);
  });
  it('gives empty maps, not an error, when nothing is connected and nothing was recorded', async () => {
    backPool();
    const res = await request(app).get('/api/statistics');
    expect(res.body.clients).toEqual({
      now: { total: 0, families: {} },
      days: [{ day: '2026-12-19', families: {} }, { day: '2026-12-20', families: {} }]
    });
  });
  it('counts human users only: team devices out, ignored-prefix usernames out, for both reads', async () => {
    process.env.AUTHENTIK_SYNC_IGNORED_USERNAME_PREFIXES = 'etl-,ak-';
    backPool();
    await request(app).get('/api/statistics').query({ window: 30 });
    const nowCall = pool.query.mock.calls.find(([sql]) => sql.includes('d.client_family'));
    const dailyCall = pool.query.mock.calls.find(([sql]) => sql.includes('FROM client_daily_activity'));
    for (const [sql] of [nowCall, dailyCall]) {
      expect(sql).toContain('JOIN users u');
      expect(sql).toContain('u.is_team_device = false');
      expect(sql).toContain('LIKE ANY');
    }
    expect(nowCall[0]).toContain('d.connected = true');
    expect(nowCall[0]).toContain('d.revoked = false');
    expect(nowCall[1]).toEqual([['etl-%', 'ak-%']]);
    expect(dailyCall[1]).toEqual([30, 'Pacific/Auckland', ['etl-%', 'ak-%']]);
  });
  it('still answers the three charts, with clients: null, when the client mix cannot be read', async () => {
    backPool({ failClients: true });
    const res = await request(app).get('/api/statistics');
    expect(res.status).toBe(200);
    expect(res.body.series).toHaveLength(2);
    expect(res.body.clients).toBeNull();
  });
});

describe('GET /api/statistics: CloudTAK sub-family split', () => {
  const ORIGINAL_TZ = process.env.DISPLAY_TIMEZONE;
  const ORIGINAL_IGNORED = process.env.AUTHENTIK_SYNC_IGNORED_USERNAME_PREFIXES;
  const ORIGINAL_FLAG = process.env.CLOUDTAK_SESSIONS_ENABLED;
  let app;
  const seriesRows = [
    { day: '2026-12-19', dau_users: 3, dau_team_devices: 0, total_users: 10, total_teams: 2, total_team_devices: 0, total_channels: 4 },
    { day: '2026-12-20', dau_users: 4, dau_team_devices: 0, total_users: 10, total_teams: 2, total_team_devices: 0, total_channels: 4 }
  ];
  const backPool = (now = []) => {
    pool.query.mockImplementation(async (sql) => {
      if (sql.includes('FROM client_daily_activity')) return { rows: [] };
      if (sql.includes('d.client_family')) return { rows: now };
      return { rows: seriesRows };
    });
  };
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.DISPLAY_TIMEZONE = 'Pacific/Auckland';
    delete process.env.AUTHENTIK_SYNC_IGNORED_USERNAME_PREFIXES;
    app = buildApp();
  });
  afterEach(() => {
    if (ORIGINAL_TZ === undefined) delete process.env.DISPLAY_TIMEZONE;
    else process.env.DISPLAY_TIMEZONE = ORIGINAL_TZ;
    if (ORIGINAL_IGNORED === undefined) delete process.env.AUTHENTIK_SYNC_IGNORED_USERNAME_PREFIXES;
    else process.env.AUTHENTIK_SYNC_IGNORED_USERNAME_PREFIXES = ORIGINAL_IGNORED;
    if (ORIGINAL_FLAG === undefined) delete process.env.CLOUDTAK_SESSIONS_ENABLED;
    else process.env.CLOUDTAK_SESSIONS_ENABLED = ORIGINAL_FLAG;
  });

  it('flag off: a cloudtak-family row produces a plain cloudtak count, and the classifier is never called', async () => {
    delete process.env.CLOUDTAK_SESSIONS_ENABLED;
    backPool([
      { client_uid: 'alice (Web)', client_family: 'cloudtak', user_id: 1, username: 'alice' },
      { client_uid: 'bob (Web)', client_family: 'cloudtak', user_id: 2, username: 'bob' }
    ]);

    const res = await request(app).get('/api/statistics');

    expect(res.status).toBe(200);
    expect(res.body.clients.now).toEqual({ total: 2, families: { cloudtak: 2 } });
    expect(CloudTakClientMixService.classifyActiveSessionFamiliesCached).not.toHaveBeenCalled();
  });

  it('flag on: one user classifies into two sub-families, a second user\'s classification fails and falls back to the lumped count', async () => {
    process.env.CLOUDTAK_SESSIONS_ENABLED = 'true';
    backPool([
      { client_uid: 'alice (Web)', client_family: 'cloudtak', user_id: 1, username: 'alice' },
      { client_uid: 'bob (Web)', client_family: 'cloudtak', user_id: 2, username: 'bob' }
    ]);
    CloudTakClientMixService.classifyActiveSessionFamiliesCached.mockImplementation(async (username) => {
      if (username === 'alice') {
        return { ok: true, sessions: [{ id: 's-ios', family: 'cloudtak_ios' }, { id: 's-web', family: 'cloudtak_desktop_web' }] };
      }
      return { ok: false };
    });

    const res = await request(app).get('/api/statistics');

    expect(res.status).toBe(200);
    expect(res.body.clients.now).toEqual({
      total: 3,
      families: { cloudtak_ios: 1, cloudtak_desktop_web: 1, cloudtak: 1 }
    });
  });

  it('flag on: a classifier that throws falls back to the lumped count for that user only, never nulling the response', async () => {
    process.env.CLOUDTAK_SESSIONS_ENABLED = 'true';
    backPool([
      { client_uid: 'alice (Web)', client_family: 'cloudtak', user_id: 1, username: 'alice' },
      { client_uid: 'bob (Web)', client_family: 'cloudtak', user_id: 2, username: 'bob' }
    ]);
    CloudTakClientMixService.classifyActiveSessionFamiliesCached.mockImplementation(async (username) => {
      if (username === 'alice') throw new Error('CloudTAK boom');
      return { ok: true, sessions: [{ id: 's-android', family: 'cloudtak_android' }] };
    });

    const res = await request(app).get('/api/statistics');

    expect(res.status).toBe(200);
    expect(res.body.clients.now).toEqual({
      total: 2,
      families: { cloudtak: 1, cloudtak_android: 1 }
    });
  });
});
