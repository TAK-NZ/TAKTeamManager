const CloudTakSessionService = require('./CloudTakSessionService');
const { CloudTakUnavailableError } = CloudTakSessionService;
const { classifyCloudTakSessionFamily } = require('../utils/cloudtakSessionClient');
const logger = require('../config/logger').createLogger('CloudTakClientMixService');

/** The live "now" fan-out's cache lifetime: long enough to spare CloudTAK a call on every page load, short enough
 * that the Statistics page still reads as live. Not tied to a measured CloudTAK rate limit -- a one-line change if
 * CloudTAK operators have an opinion on acceptable call volume. */
const DEFAULT_TTL_MS = 45000;

/** @type {Map<string, { expiresAt: number, value: { ok: boolean, sessions?: Array<{ id: string, family: string }> } }>} */
const cache = new Map();

/**
 * Classifies one person's currently-ACTIVE CloudTAK login sessions into the CloudTAK sub-families (Statistics
 * page's CloudTAK split): the whole point of this call is to tell apart "this person has three live CloudTAK
 * sessions" (iOS + Android + web, say) from "one lumped CloudTAK connection" -- so every active session is kept and
 * classified on its own, never deduplicated by person, family or anything else.
 *
 * `{ ok: false }` -- for a thrown `CloudTakUnavailableError` (CloudTAK not configured, unreachable, or refusing the
 * session-manager token) AND for zero active sessions, treated identically by every caller: both mean "nothing to
 * split this person into", so the caller falls back to the lumped `cloudtak` bucket for them. Never throws.
 *
 * @param {string} username
 * @param {{ env?: NodeJS.ProcessEnv, fetchFn?: typeof fetch }} [deps]
 * @returns {Promise<{ ok: true, sessions: Array<{ id: string, family: string }> } | { ok: false }>}
 */
async function classifyActiveSessionFamilies(username, deps = {}) {
  let sessions;
  try {
    ({ sessions } = await CloudTakSessionService.listSessions(username, { limit: 50 }, deps));
  } catch (error) {
    if (error instanceof CloudTakUnavailableError) {
      logger.warn({ err: error, username }, 'CloudTAK was unavailable while classifying login sessions for the client mix');
      return { ok: false };
    }
    throw error;
  }

  const active = sessions.filter((session) => session.active === true);
  if (active.length === 0) return { ok: false };

  return {
    ok: true,
    sessions: active.map((session) => ({ id: session.id, family: classifyCloudTakSessionFamily(session) }))
  };
}

/**
 * `classifyActiveSessionFamilies`, cached per username for `ttlMs` -- used ONLY by the statistics route's live "now"
 * path, which may be asked for on every page load; `SubscriptionPoller` calls the uncached function directly since
 * it already runs on its own ~5-minute cadence and a cache would only make its view staler.
 *
 * @param {string} username
 * @param {{ env?: NodeJS.ProcessEnv, fetchFn?: typeof fetch }} [deps]
 * @param {number} [ttlMs]
 * @returns {Promise<{ ok: true, sessions: Array<{ id: string, family: string }> } | { ok: false }>}
 */
async function classifyActiveSessionFamiliesCached(username, deps = {}, ttlMs = DEFAULT_TTL_MS) {
  const now = Date.now();
  const cached = cache.get(username);
  if (cached && cached.expiresAt > now) return cached.value;

  const value = await classifyActiveSessionFamilies(username, deps);
  cache.set(username, { expiresAt: now + ttlMs, value });
  return value;
}

/** Test hook: forget every cached classification. */
function resetCache() {
  cache.clear();
}

module.exports = {
  DEFAULT_TTL_MS,
  classifyActiveSessionFamilies,
  classifyActiveSessionFamiliesCached,
  resetCache
};
