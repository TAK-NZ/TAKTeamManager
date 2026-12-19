const { getCloudTakSessionsConfig } = require('../config/cloudtakSessions');
const logger = require('../config/logger').createLogger('CloudTakSessionService');

/** How long to wait for CloudTAK before giving up, in milliseconds. */
const REQUEST_TIMEOUT_MS = 8000;

/** CloudTAK session ids are UUIDs. Anything else never reaches CloudTAK. */
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The sessions per page when the caller names none, and the most one request may ask for. */
const DEFAULT_PAGE_SIZE = 10;
const MAX_PAGE_SIZE = 50;

/**
 * CloudTAK cannot be used: the feature is not configured (no URL or token), CloudTAK
 * did not answer, or it refused the token. The route answers 502; the client shows an
 * inline error and leaves the rest of My Devices alone.
 */
class CloudTakUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CloudTakUnavailableError';
  }
}

/** CloudTAK has no such session for this user (it ended already, or it is not theirs). */
class CloudTakSessionNotFoundError extends Error {
  constructor() {
    super('That login session no longer exists');
    this.name = 'CloudTakSessionNotFoundError';
  }
}

/**
 * Lists and ends the CloudTAK login sessions of ONE person, through CloudTAK's session
 * manager routes (`/api/session-manager/user/:username/session`).
 *
 * The username is always the caller's own, taken by the route from `req.user`, never from
 * the request. The token is the session manager's, which CloudTAK accepts for these two
 * routes only. This service holds no state and caches nothing.
 */
class CloudTakSessionService {
  /**
   * @param {{ baseUrl: string, token: string }} config
   * @param {string} path  path below the session manager prefix, already encoded
   * @param {{ method?: string, query?: Record<string,string|number> }} [options]
   * @param {typeof fetch} [fetchFn]
   * @returns {Promise<{ status: number, body: any }>}
   */
  static async call(config, path, options = {}, fetchFn = fetch) {
    const url = new URL(`/api/session-manager/${path}`, config.baseUrl);
    for (const [key, value] of Object.entries(options.query || {})) {
      url.searchParams.set(key, String(value));
    }
    let response;
    try {
      response = await fetchFn(url, {
        method: options.method || 'GET',
        headers: { Authorization: `Bearer ${config.token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
    } catch (error) {
      logger.warn({ err: { name: error.name, message: error.message } }, 'CloudTAK session request failed');
      throw new CloudTakUnavailableError('CloudTAK did not answer');
    }
    // A body that is not JSON (an HTML error page from a proxy) is just "no body"
    const body = await response.json().catch(() => null);
    return { status: response.status, body };
  }

  /**
   * One page of the caller's login sessions, newest first.
   *
   * @param {string} username  the caller's own username
   * @param {{ page?: number, limit?: number }} [paging]
   * @param {{ env?: NodeJS.ProcessEnv, fetchFn?: typeof fetch }} [deps]
   * @returns {Promise<{ total: number, page: number, limit: number, sessions: Array<object> }>}
   * @throws {CloudTakUnavailableError}
   */
  static async listSessions(username, paging = {}, deps = {}) {
    const config = getCloudTakSessionsConfig(deps.env);
    if (!config) throw new CloudTakUnavailableError('CloudTAK sessions are not configured');
    const limit = Math.min(Math.max(parseInt(paging.limit, 10) || DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE);
    const page = Math.max(parseInt(paging.page, 10) || 0, 0);

    const { status, body } = await CloudTakSessionService.call(
      config,
      `user/${encodeURIComponent(username)}/session`,
      { query: { limit, page, sort: 'created', order: 'desc' } },
      deps.fetchFn
    );
    if (status !== 200 || !body || !Array.isArray(body.items)) {
      logger.warn({ status }, 'CloudTAK refused or garbled the session list');
      throw new CloudTakUnavailableError('CloudTAK could not list the sessions');
    }
    return {
      total: Number.isInteger(body.total) ? body.total : body.items.length,
      page,
      limit,
      sessions: body.items.map(CloudTakSessionService.mapSession)
    };
  }

  /**
   * End one of the caller's sessions.
   *
   * @param {string} username  the caller's own username
   * @param {string} sessionId
   * @param {{ env?: NodeJS.ProcessEnv, fetchFn?: typeof fetch }} [deps]
   * @throws {CloudTakSessionNotFoundError|CloudTakUnavailableError}
   */
  static async endSession(username, sessionId, deps = {}) {
    if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) {
      throw new CloudTakSessionNotFoundError();
    }
    const config = getCloudTakSessionsConfig(deps.env);
    if (!config) throw new CloudTakUnavailableError('CloudTAK sessions are not configured');

    const { status } = await CloudTakSessionService.call(
      config,
      `user/${encodeURIComponent(username)}/session/${encodeURIComponent(sessionId)}`,
      { method: 'DELETE' },
      deps.fetchFn
    );
    if (status === 404) throw new CloudTakSessionNotFoundError();
    if (status !== 200) {
      logger.warn({ status }, 'CloudTAK refused to end a session');
      throw new CloudTakUnavailableError('CloudTAK could not end the session');
    }
  }

  /**
   * The fields the client needs, nothing more. CloudTAK's own field names stay on the wire
   * (`device_type`, `user_agent`) so the client classifier takes them as they are.
   *
   * @param {object} item
   */
  static mapSession(item) {
    return {
      id: String(item.id),
      created: String(item.created || ''),
      // When it was last refreshed, or made if it never was. Absent from an older CloudTAK, so it may be ''
      last_used: String(item.last_used || ''),
      ip: String(item.ip || ''),
      device_type: String(item.device_type || ''),
      browser: String(item.browser || ''),
      os: String(item.os || ''),
      user_agent: String(item.user_agent || ''),
      active: item.active === true,
      push: item.push === true
    };
  }
}

module.exports = CloudTakSessionService;
module.exports.CloudTakUnavailableError = CloudTakUnavailableError;
module.exports.CloudTakSessionNotFoundError = CloudTakSessionNotFoundError;
module.exports.SESSION_ID_PATTERN = SESSION_ID_PATTERN;
