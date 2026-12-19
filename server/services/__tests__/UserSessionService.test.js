/**
 * UserSessionService: the person is read from the database, each side's step resolves with a result and never
 * throws, Authentik goes first, a CloudTAK session that is already gone counts as ended, and one session failing does
 * not stop the rest.
 */
jest.mock('../../config/database', () => ({ query: jest.fn() }));
const mockLogger = { info: jest.fn(), error: jest.fn(), debug: jest.fn(), warn: jest.fn() };
jest.mock('../../config/logger', () => ({ createLogger: jest.fn(() => mockLogger) }));
jest.mock('../authentik', () => ({ endUserSessions: jest.fn() }));
jest.mock('../CloudTakSessionService', () => {
  const actual = jest.requireActual('../CloudTakSessionService');
  return Object.assign({ listSessions: jest.fn(), endSession: jest.fn() }, {
    CloudTakUnavailableError: actual.CloudTakUnavailableError,
    CloudTakSessionNotFoundError: actual.CloudTakSessionNotFoundError,
    SESSION_ID_PATTERN: actual.SESSION_ID_PATTERN
  });
});

const pool = require('../../config/database');
const authentikService = require('../authentik');
const CloudTakSessionService = require('../CloudTakSessionService');
const UserSessionService = require('../UserSessionService');
const { CloudTakUnavailableError, CloudTakSessionNotFoundError } = CloudTakSessionService;

const ID = (n) => `0b2c4a8e-1f6d-4c52-9a7e-3d5b8c1e2f4${n}`;
const ENV = { CLOUDTAK_SESSIONS_ENABLED: 'true' };
const DEPS = { env: ENV };

function page(ids, total = ids.length) {
  return { total, page: 0, limit: 50, sessions: ids.map((id) => ({ id })) };
}

describe('UserSessionService.getTarget', () => {
  beforeEach(() => jest.clearAllMocks());

  it('reads the person from the database by local id, preferring the Authentik username', async () => {
    pool.query.mockResolvedValue({ rows: [{
      id: 42, username: 'pat', email: 'p@example.test', authentik_user_id: '900',
      is_team_device: false, account_status: 'active', is_authentik_admin: true
    }] });
    await expect(UserSessionService.getTarget('42')).resolves.toEqual({
      id: 42, username: 'pat', email: 'p@example.test', authentikUserId: '900',
      isTeamDevice: false, accountStatus: 'active', isAuthentikAdmin: true
    });
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toContain('COALESCE(uc.username, u.username)');
    expect(sql).toContain('WHERE u.id = $1');
    expect(params).toEqual(['42']);
  });

  it('answers null for a user that does not exist', async () => {
    pool.query.mockResolvedValue({ rows: [] });
    await expect(UserSessionService.getTarget(1)).resolves.toBeNull();
  });
});

describe('UserSessionService.endAuthentikSessions', () => {
  beforeEach(() => jest.clearAllMocks());

  it('reports how many Authentik sessions were ended', async () => {
    authentikService.endUserSessions.mockResolvedValue(3);
    await expect(UserSessionService.endAuthentikSessions('900')).resolves.toEqual({ status: 'ok', ended: 3 });
    expect(authentikService.endUserSessions).toHaveBeenCalledWith('900');
  });

  it('skips a person with no Authentik account, without calling Authentik', async () => {
    await expect(UserSessionService.endAuthentikSessions(null)).resolves.toEqual({ status: 'skipped', reason: 'no-authentik-account' });
    expect(authentikService.endUserSessions).not.toHaveBeenCalled();
  });

  it('turns a failure into a failed step with a fixed sentence, and never leaks the cause', async () => {
    authentikService.endUserSessions.mockRejectedValue(new Error('secret upstream detail 10.0.0.1'));
    const result = await UserSessionService.endAuthentikSessions('900');
    expect(result).toEqual({ status: 'failed', error: UserSessionService.FAILURE_TEXT.authentik });
    expect(JSON.stringify(result)).not.toContain('10.0.0.1');
  });
});

describe('UserSessionService.endCloudTakSessions', () => {
  beforeEach(() => jest.clearAllMocks());

  it('skips, and asks CloudTAK for nothing, while CLOUDTAK_SESSIONS_ENABLED is not exactly "true"', async () => {
    for (const value of [undefined, '', 'TRUE', '1', ' true ']) {
      const result = await UserSessionService.endCloudTakSessions('pat', { deps: { env: { CLOUDTAK_SESSIONS_ENABLED: value } } });
      expect(result).toEqual({ status: 'skipped', reason: 'disabled' });
    }
    expect(CloudTakSessionService.listSessions).not.toHaveBeenCalled();
    expect(CloudTakSessionService.endSession).not.toHaveBeenCalled();
  });

  it('ends every session of the person, listing the ids before ending any', async () => {
    CloudTakSessionService.listSessions.mockResolvedValue(page([ID(1), ID(2), ID(3)]));
    CloudTakSessionService.endSession.mockResolvedValue(undefined);
    const result = await UserSessionService.endCloudTakSessions('pat', { deps: DEPS });
    expect(result).toEqual({ status: 'ok', ended: 3, sessionIds: [ID(1), ID(2), ID(3)] });
    expect(CloudTakSessionService.listSessions).toHaveBeenCalledWith('pat', { page: 0, limit: 50 }, DEPS);
    const listOrder = CloudTakSessionService.listSessions.mock.invocationCallOrder[0];
    CloudTakSessionService.endSession.mock.invocationCallOrder.forEach((n) => expect(n).toBeGreaterThan(listOrder));
    expect(CloudTakSessionService.endSession.mock.calls.map(([user, id]) => [user, id]))
      .toEqual([['pat', ID(1)], ['pat', ID(2)], ['pat', ID(3)]]);
  });

  it('reads every page, not just the first', async () => {
    const first = Array.from({ length: 50 }, (_, i) => `0b2c4a8e-1f6d-4c52-9a7e-${String(i).padStart(12, '0')}`);
    CloudTakSessionService.listSessions
      .mockResolvedValueOnce(page(first, 52))
      .mockResolvedValueOnce(page([ID(1), ID(2)], 52));
    CloudTakSessionService.endSession.mockResolvedValue(undefined);
    const result = await UserSessionService.endCloudTakSessions('pat', { deps: DEPS });
    expect(result.ended).toBe(52);
    expect(CloudTakSessionService.listSessions.mock.calls.map(([, paging]) => paging.page)).toEqual([0, 1]);
  });

  it('ends exactly the one session asked for, without listing', async () => {
    CloudTakSessionService.endSession.mockResolvedValue(undefined);
    const result = await UserSessionService.endCloudTakSessions('pat', { sessionId: ID(2), deps: DEPS });
    expect(result).toEqual({ status: 'ok', ended: 1, sessionIds: [ID(2)] });
    expect(CloudTakSessionService.listSessions).not.toHaveBeenCalled();
    expect(CloudTakSessionService.endSession).toHaveBeenCalledTimes(1);
  });

  it('counts a session that had already ended as ended', async () => {
    CloudTakSessionService.listSessions.mockResolvedValue(page([ID(1)]));
    CloudTakSessionService.endSession.mockRejectedValue(new CloudTakSessionNotFoundError());
    await expect(UserSessionService.endCloudTakSessions('pat', { deps: DEPS })).resolves.toMatchObject({ status: 'ok', ended: 1 });
  });

  it('keeps going after one session fails, and reports how many did not end', async () => {
    CloudTakSessionService.listSessions.mockResolvedValue(page([ID(1), ID(2), ID(3)]));
    CloudTakSessionService.endSession
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new CloudTakUnavailableError('CloudTAK could not end the session'))
      .mockResolvedValueOnce(undefined);
    const result = await UserSessionService.endCloudTakSessions('pat', { deps: DEPS });
    expect(result).toMatchObject({ status: 'failed', ended: 2, failed: 1, error: UserSessionService.FAILURE_TEXT.cloudtak });
    expect(result.sessionIds).toEqual([ID(1), ID(3)]);
    expect(CloudTakSessionService.endSession).toHaveBeenCalledTimes(3);
  });

  it('fails the step, with nothing ended, when the sessions cannot be listed', async () => {
    CloudTakSessionService.listSessions.mockRejectedValue(new CloudTakUnavailableError('CloudTAK did not answer'));
    const result = await UserSessionService.endCloudTakSessions('pat', { deps: DEPS });
    expect(result).toMatchObject({ status: 'failed', ended: 0, error: UserSessionService.FAILURE_TEXT.cloudtak });
    expect(CloudTakSessionService.endSession).not.toHaveBeenCalled();
  });

  it('skips a person with no username', async () => {
    await expect(UserSessionService.endCloudTakSessions('', { deps: DEPS })).resolves.toEqual({ status: 'skipped', reason: 'no-username' });
  });
});

describe('UserSessionService.endTtmSessions', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    pool.query.mockResolvedValue({ rowCount: 1, rows: [] });
  });

  it('moves the person\'s cut-off to now, using the application clock, scoped to that one user', async () => {
    const before = Date.now();
    await expect(UserSessionService.endTtmSessions(42)).resolves.toEqual({ status: 'ok' });
    const after = Date.now();
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toBe('UPDATE users SET sessions_valid_after = $2 WHERE id = $1');
    expect(params[0]).toBe(42);
    expect(params[1]).toBeInstanceOf(Date);
    expect(params[1].getTime()).toBeGreaterThanOrEqual(before);
    expect(params[1].getTime()).toBeLessThanOrEqual(after);
  });

  it('fails the step, with a fixed sentence, when no user row was updated', async () => {
    pool.query.mockResolvedValue({ rowCount: 0, rows: [] });
    await expect(UserSessionService.endTtmSessions(42)).resolves.toEqual({ status: 'failed', error: UserSessionService.FAILURE_TEXT.ttm });
  });

  it('fails the step, never throws, and never leaks the cause, when the database fails', async () => {
    pool.query.mockRejectedValue(new Error('connection to 10.0.0.5 refused'));
    const result = await UserSessionService.endTtmSessions(42);
    expect(result).toEqual({ status: 'failed', error: UserSessionService.FAILURE_TEXT.ttm });
    expect(JSON.stringify(result)).not.toContain('10.0.0.5');
  });
});

describe('UserSessionService.endAllSessions', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    pool.query.mockResolvedValue({ rowCount: 1, rows: [] });
  });

  it('ends the Authentik sessions, then Team Manager\'s, then CloudTAK\'s, in that order', async () => {
    authentikService.endUserSessions.mockResolvedValue(1);
    CloudTakSessionService.listSessions.mockResolvedValue(page([ID(1)]));
    CloudTakSessionService.endSession.mockResolvedValue(undefined);
    const result = await UserSessionService.endAllSessions({ userId: 42, authentikUserId: '900', username: 'pat' }, DEPS);
    expect(result).toMatchObject({ authentik: { status: 'ok' }, ttm: { status: 'ok' }, cloudtak: { status: 'ok' } });
    const authentikAt = authentikService.endUserSessions.mock.invocationCallOrder[0];
    const ttmAt = pool.query.mock.invocationCallOrder[0];
    const cloudtakAt = CloudTakSessionService.listSessions.mock.invocationCallOrder[0];
    expect(authentikAt).toBeLessThan(ttmAt);
    expect(ttmAt).toBeLessThan(cloudtakAt);
    expect(pool.query.mock.calls[0][1][0]).toBe(42);
  });

  it('still ends the Team Manager and CloudTAK sessions when the Authentik step failed', async () => {
    authentikService.endUserSessions.mockRejectedValue(new Error('down'));
    CloudTakSessionService.listSessions.mockResolvedValue(page([ID(1)]));
    CloudTakSessionService.endSession.mockResolvedValue(undefined);
    const result = await UserSessionService.endAllSessions({ userId: 42, authentikUserId: '900', username: 'pat' }, DEPS);
    expect(result.authentik.status).toBe('failed');
    expect(result.ttm.status).toBe('ok');
    expect(result.cloudtak.status).toBe('ok');
  });

  it('still ends the CloudTAK sessions when the Team Manager step failed', async () => {
    pool.query.mockRejectedValue(new Error('db'));
    authentikService.endUserSessions.mockResolvedValue(0);
    CloudTakSessionService.listSessions.mockResolvedValue(page([ID(1)]));
    CloudTakSessionService.endSession.mockResolvedValue(undefined);
    const result = await UserSessionService.endAllSessions({ userId: 42, authentikUserId: '900', username: 'pat' }, DEPS);
    expect(result.ttm.status).toBe('failed');
    expect(result.cloudtak.status).toBe('ok');
  });
});

describe('UserSessionService.hasFailure', () => {
  it('is true only when some step failed (skipped is not a failure)', () => {
    expect(UserSessionService.hasFailure({ a: { status: 'ok' }, b: { status: 'skipped' } })).toBe(false);
    expect(UserSessionService.hasFailure({ a: { status: 'ok' }, b: { status: 'failed' } })).toBe(true);
    expect(UserSessionService.hasFailure({})).toBe(false);
  });
});
