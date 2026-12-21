jest.mock('../CloudTakSessionService');

const mockLoggerInstance = { info: jest.fn(), error: jest.fn(), debug: jest.fn(), warn: jest.fn() };
jest.mock('../../config/logger', () => ({
  createLogger: jest.fn(() => mockLoggerInstance)
}));

const CloudTakSessionService = require('../CloudTakSessionService');
const { CloudTakUnavailableError } = CloudTakSessionService;
const CloudTakClientMixService = require('../CloudTakClientMixService');
const { classifyActiveSessionFamilies, classifyActiveSessionFamiliesCached, resetCache, DEFAULT_TTL_MS } = CloudTakClientMixService;

function session(overrides = {}) {
  return { id: 's-1', active: true, user_agent: '', ...overrides };
}

describe('CloudTakClientMixService.classifyActiveSessionFamilies', () => {
  afterEach(() => {
    jest.clearAllMocks();
    resetCache();
  });

  it('classifies several active sessions of one person into distinct families -- never deduplicated', async () => {
    CloudTakSessionService.listSessions.mockResolvedValue({
      sessions: [
        session({ id: 'ios-1', user_agent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) Mobile/15E148' }),
        session({ id: 'android-1', user_agent: 'Mozilla/5.0 (Linux; Android 16; wv) Chrome/157' }),
        session({ id: 'web-1', user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158 Safari/537.36' })
      ]
    });

    const result = await classifyActiveSessionFamilies('chris@example.test');

    expect(result).toEqual({
      ok: true,
      sessions: [
        { id: 'ios-1', family: 'cloudtak_ios' },
        { id: 'android-1', family: 'cloudtak_android' },
        { id: 'web-1', family: 'cloudtak_desktop_web' }
      ]
    });
  });

  it('excludes an inactive session', async () => {
    CloudTakSessionService.listSessions.mockResolvedValue({
      sessions: [session({ id: 'active-1' }), session({ id: 'inactive-1', active: false })]
    });

    const result = await classifyActiveSessionFamilies('chris@example.test');

    expect(result.ok).toBe(true);
    expect(result.sessions.map((s) => s.id)).toEqual(['active-1']);
  });

  it('is ok:false when there are zero active sessions', async () => {
    CloudTakSessionService.listSessions.mockResolvedValue({
      sessions: [session({ active: false })]
    });

    await expect(classifyActiveSessionFamilies('chris@example.test')).resolves.toEqual({ ok: false });
  });

  it('is ok:false and logs a warning, without throwing, when CloudTAK is unavailable', async () => {
    CloudTakSessionService.listSessions.mockRejectedValue(new CloudTakUnavailableError('CloudTAK did not answer'));

    await expect(classifyActiveSessionFamilies('chris@example.test')).resolves.toEqual({ ok: false });
    expect(mockLoggerInstance.warn).toHaveBeenCalled();
  });

  it('passes the given deps through to listSessions', async () => {
    CloudTakSessionService.listSessions.mockResolvedValue({ sessions: [] });
    const deps = { env: { CLOUDTAK_URL: 'https://map.example.nz' }, fetchFn: jest.fn() };

    await classifyActiveSessionFamilies('chris@example.test', deps);

    expect(CloudTakSessionService.listSessions).toHaveBeenCalledWith('chris@example.test', { limit: 50 }, deps);
  });
});

describe('CloudTakClientMixService.classifyActiveSessionFamiliesCached', () => {
  afterEach(() => {
    jest.clearAllMocks();
    resetCache();
    jest.useRealTimers();
  });

  it('calls listSessions once within the TTL window, and again after it expires', async () => {
    jest.useFakeTimers();
    CloudTakSessionService.listSessions.mockResolvedValue({ sessions: [session()] });

    await classifyActiveSessionFamiliesCached('chris@example.test', {}, 1000);
    await classifyActiveSessionFamiliesCached('chris@example.test', {}, 1000);
    expect(CloudTakSessionService.listSessions).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(1001);

    await classifyActiveSessionFamiliesCached('chris@example.test', {}, 1000);
    expect(CloudTakSessionService.listSessions).toHaveBeenCalledTimes(2);
  });

  it('caches per username independently', async () => {
    CloudTakSessionService.listSessions.mockResolvedValue({ sessions: [session()] });

    await classifyActiveSessionFamiliesCached('alice', {}, DEFAULT_TTL_MS);
    await classifyActiveSessionFamiliesCached('bob', {}, DEFAULT_TTL_MS);

    expect(CloudTakSessionService.listSessions).toHaveBeenCalledTimes(2);
  });

  it('resetCache() clears the cache, forcing a fresh call', async () => {
    CloudTakSessionService.listSessions.mockResolvedValue({ sessions: [session()] });

    await classifyActiveSessionFamiliesCached('chris@example.test');
    resetCache();
    await classifyActiveSessionFamiliesCached('chris@example.test');

    expect(CloudTakSessionService.listSessions).toHaveBeenCalledTimes(2);
  });
});
