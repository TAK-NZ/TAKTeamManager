const CloudTakSessionService = require('../CloudTakSessionService');
const { CloudTakUnavailableError, CloudTakSessionNotFoundError } = CloudTakSessionService;

const ENV = { CLOUDTAK_URL: 'https://map.example.nz', CLOUDTAK_SESSIONS_TOKEN: 'secret-token' };
const SESSION_ID = '0b2c4a8e-1f6d-4c52-9a7e-3d5b8c1e2f40';

/** A fake fetch that records every call and answers with `answer(url, init)`. */
function fakeFetch(answer) {
  const calls = [];
  const fetchFn = jest.fn(async (url, init) => {
    calls.push({ url: new URL(String(url)), init });
    return answer(url, init);
  });
  return { calls, fetchFn };
}

function jsonResponse(status, body) {
  return { status, json: async () => body };
}

const CLOUDTAK_ITEM = {
  id: SESSION_ID,
  username: 'chris@example.test',
  created: '2026-12-18T18:42:00.000Z',
  ip: '203.0.113.16, 10.0.1.32',
  device_type: 'tablet',
  browser: 'Chrome WebView 157.0.8103.38',
  os: 'Android 16',
  user_agent: 'Mozilla/5.0 (Linux; Android 16; SM-X115 Build/X; wv) Chrome/157',
  active: true,
  push: true
};

describe('CloudTakSessionService.listSessions', () => {
  it('asks CloudTAK for the caller\'s sessions with the session manager token, newest first', async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(200, { total: 1, items: [CLOUDTAK_ITEM] }));
    await CloudTakSessionService.listSessions('chris@example.test', { page: 2, limit: 5 }, { env: ENV, fetchFn });

    expect(calls).toHaveLength(1);
    const { url, init } = calls[0];
    expect(url.origin).toBe('https://map.example.nz');
    expect(url.pathname).toBe('/api/session-manager/user/chris%40example.test/session');
    expect(Object.fromEntries(url.searchParams)).toEqual({ limit: '5', page: '2', sort: 'created', order: 'desc' });
    expect(init.method).toBe('GET');
    expect(init.headers.Authorization).toBe('Bearer secret-token');
    expect(init.signal).toBeDefined();
  });

  it('encodes the user name so it cannot change the path', async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(200, { total: 0, items: [] }));
    await CloudTakSessionService.listSessions('a/../../x?y=1', {}, { env: ENV, fetchFn });
    expect(calls[0].url.pathname).toBe('/api/session-manager/user/a%2F..%2F..%2Fx%3Fy%3D1/session');
    expect(calls[0].url.searchParams.has('y')).toBe(false);
  });

  it('defaults the page and clamps the page size', async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(200, { total: 0, items: [] }));
    const defaults = await CloudTakSessionService.listSessions('u', {}, { env: ENV, fetchFn });
    expect(defaults).toMatchObject({ page: 0, limit: 10 });
    await CloudTakSessionService.listSessions('u', { page: -4, limit: 9999 }, { env: ENV, fetchFn });
    expect(calls[1].url.searchParams.get('limit')).toBe('50');
    expect(calls[1].url.searchParams.get('page')).toBe('0');
  });

  it('returns only the fields the client needs, never the user name or the push token', async () => {
    const { fetchFn } = fakeFetch(() => jsonResponse(200, {
      total: 12,
      items: [{ ...CLOUDTAK_ITEM, push_token: 'fcm-token', extra: 'x' }]
    }));
    const result = await CloudTakSessionService.listSessions('chris@example.test', {}, { env: ENV, fetchFn });

    expect(result.total).toBe(12);
    expect(result.sessions).toHaveLength(1);
    expect(Object.keys(result.sessions[0]).sort()).toEqual([
      'active', 'browser', 'created', 'device_type', 'id', 'ip', 'last_used', 'os', 'push', 'user_agent'
    ]);
    expect(JSON.stringify(result)).not.toContain('fcm-token');
    expect(JSON.stringify(result)).not.toContain('chris@example.test');
    expect(result.sessions[0]).toMatchObject({ id: SESSION_ID, active: true, push: true });
  });

  it('passes on when the session was last used, as CloudTAK sends it, and leaves it empty for an older CloudTAK', async () => {
    const lastUsed = '2026-12-19T09:03:00.000Z';
    const { fetchFn } = fakeFetch(() => jsonResponse(200, {
      total: 2,
      items: [{ ...CLOUDTAK_ITEM, last_used: lastUsed }, { ...CLOUDTAK_ITEM, id: SESSION_ID.replace(/0$/, '1') }]
    }));
    const { sessions } = await CloudTakSessionService.listSessions('u', {}, { env: ENV, fetchFn });
    expect(sessions[0].last_used).toBe(lastUsed);
    expect(sessions[1].last_used).toBe('');
  });
  it('tolerates missing optional fields', async () => {
    const { fetchFn } = fakeFetch(() => jsonResponse(200, { total: 1, items: [{ id: SESSION_ID }] }));
    const { sessions } = await CloudTakSessionService.listSessions('u', {}, { env: ENV, fetchFn });
    expect(sessions[0]).toEqual({
      id: SESSION_ID, created: '', last_used: '', ip: '', device_type: '', browser: '', os: '', user_agent: '', active: false, push: false
    });
  });

  it.each([
    ['a refusal', () => jsonResponse(401, { message: 'Invalid session manager token' })],
    ['the feature being off in CloudTAK', () => jsonResponse(403, { message: 'The session manager is not enabled' })],
    ['a server error', () => jsonResponse(500, null)],
    ['an answer that is not a session list', () => jsonResponse(200, { hello: 'world' })]
  ])('is CloudTakUnavailableError for %s', async (_label, answer) => {
    const { fetchFn } = fakeFetch(answer);
    await expect(CloudTakSessionService.listSessions('u', {}, { env: ENV, fetchFn }))
      .rejects.toBeInstanceOf(CloudTakUnavailableError);
  });

  it('is CloudTakUnavailableError when CloudTAK does not answer, without leaking the cause', async () => {
    const fetchFn = jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.1:443 secret-token'));
    const error = await CloudTakSessionService.listSessions('u', {}, { env: ENV, fetchFn }).catch((e) => e);
    expect(error).toBeInstanceOf(CloudTakUnavailableError);
    expect(error.message).not.toContain('ECONNREFUSED');
    expect(error.message).not.toContain('secret-token');
  });

  it('does not call CloudTAK at all when it is not configured', async () => {
    const { fetchFn } = fakeFetch(() => jsonResponse(200, { total: 0, items: [] }));
    await expect(CloudTakSessionService.listSessions('u', {}, { env: { CLOUDTAK_URL: ENV.CLOUDTAK_URL }, fetchFn }))
      .rejects.toBeInstanceOf(CloudTakUnavailableError);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('CloudTakSessionService.endSession', () => {
  it('deletes the session of the caller with the session manager token', async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(200, { status: 200, message: 'Session Terminated' }));
    await CloudTakSessionService.endSession('chris@example.test', SESSION_ID, { env: ENV, fetchFn });

    expect(calls).toHaveLength(1);
    expect(calls[0].init.method).toBe('DELETE');
    expect(calls[0].url.pathname).toBe(`/api/session-manager/user/chris%40example.test/session/${SESSION_ID}`);
    expect(calls[0].init.headers.Authorization).toBe('Bearer secret-token');
  });

  it.each(['../x', '', 'not-a-uuid', '0b2c4a8e-1f6d-4c52-9a7e-3d5b8c1e2f4', `${SESSION_ID}/../x`, null, undefined, 42])(
    'rejects %p as not found without calling CloudTAK',
    async (id) => {
      const { fetchFn } = fakeFetch(() => jsonResponse(200, {}));
      await expect(CloudTakSessionService.endSession('u', id, { env: ENV, fetchFn }))
        .rejects.toBeInstanceOf(CloudTakSessionNotFoundError);
      expect(fetchFn).not.toHaveBeenCalled();
    }
  );

  it('is CloudTakSessionNotFoundError when CloudTAK has no such session (it ended already, or is not theirs)', async () => {
    const { fetchFn } = fakeFetch(() => jsonResponse(404, { message: 'Session not found' }));
    await expect(CloudTakSessionService.endSession('u', SESSION_ID, { env: ENV, fetchFn }))
      .rejects.toBeInstanceOf(CloudTakSessionNotFoundError);
  });

  it.each([401, 403, 500])('is CloudTakUnavailableError when CloudTAK answers %i', async (status) => {
    const { fetchFn } = fakeFetch(() => jsonResponse(status, null));
    await expect(CloudTakSessionService.endSession('u', SESSION_ID, { env: ENV, fetchFn }))
      .rejects.toBeInstanceOf(CloudTakUnavailableError);
  });
});
