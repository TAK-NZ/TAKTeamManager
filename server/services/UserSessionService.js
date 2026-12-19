'use strict';
const pool = require('../config/database');
const logger = require('../config/logger').createLogger('UserSessionService');
const authentikService = require('./authentik');
const CloudTakSessionService = require('./CloudTakSessionService');
const { isCloudTakSessionsEnabled } = require('../config/cloudtakSessions');

/**
 * Ending the login sessions of ONE person, on the three sides that keep them signed in:
 *
 *   - Authentik: a browser or app session lasts up to 16 hours after the last Authentik login, and while it lasts a
 *     device signs straight back in through SSO with no passkey or password prompt.
 *   - Team Manager: the `tak_session` cookie is a JWT valid for up to JWT_EXPIRES_IN. Logout revokes one token; a
 *     per-person cut-off (`users.sessions_valid_after`) ends all of a person's cookies at once.
 *   - CloudTAK: its own login and refresh tokens, which suspending the Authentik account does not touch.
 *
 * Used by the Lost device action, by suspend, and by Reset MFA. Every method here RESOLVES with a step result and never
 * throws, so a caller that wants "best effort" does not need a try/catch of its own and a failed step can never skip a
 * later one. A step result is `{ status, ... }` with `status` one of:
 *
 *   'ok'      the step ran and everything it was asked to end is ended (`ended` counts them)
 *   'failed'  the step could not finish (`error` is a fixed sentence safe to show an administrator; the cause is logged)
 *   'skipped' the step did not run (`reason`): the CloudTAK flag is off, or nothing was asked for
 */

/** The most sessions of one person the "end all" step will walk through. Far above any real person. */
const MAX_SESSIONS_PER_PERSON = 1000;
const LIST_PAGE_SIZE = 50;

/** A fixed sentence per failing side, so no upstream message ever reaches an administrator's screen. */
const FAILURE_TEXT = Object.freeze({
  authentik: 'Authentik did not end the sessions',
  ttm: 'TAK Team Manager did not end the sessions',
  cloudtak: 'CloudTAK did not end the sessions'
});

class UserSessionService {
  /**
   * Who a managed-user action is about, read from the database. Never from the request.
   *
   * @param {number|string} userId local `users.id`
   * @returns {Promise<null|{ id: number, username: string, email: string|null, authentikUserId: string|null,
   *   isTeamDevice: boolean, accountStatus: string, isAuthentikAdmin: boolean }>}
   */
  static async getTarget(userId) {
    const result = await pool.query(
      `SELECT u.id, COALESCE(uc.username, u.username) AS username, u.email, u.authentik_user_id,
              u.is_team_device, u.account_status, COALESCE(uc.is_admin, false) AS is_authentik_admin
         FROM users u
         LEFT JOIN user_cache uc ON uc.authentik_id = u.authentik_user_id::text
        WHERE u.id = $1`,
      [userId]
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      username: row.username,
      email: row.email ?? null,
      authentikUserId: row.authentik_user_id ?? null,
      isTeamDevice: Boolean(row.is_team_device),
      accountStatus: row.account_status,
      isAuthentikAdmin: Boolean(row.is_authentik_admin)
    };
  }

  /**
   * End every Authentik session of the person.
   *
   * @param {string|null} authentikUserId
   * @returns {Promise<{status: 'ok', ended: number}|{status: 'failed', error: string}|{status: 'skipped', reason: string}>}
   */
  static async endAuthentikSessions(authentikUserId) {
    if (!authentikUserId) return { status: 'skipped', reason: 'no-authentik-account' };
    try {
      const ended = await authentikService.endUserSessions(authentikUserId);
      return { status: 'ok', ended };
    } catch (error) {
      logger.error({ err: error, authentikUserId }, 'Could not end the Authentik sessions of a user');
      return { status: 'failed', error: FAILURE_TEXT.authentik };
    }
  }

  /**
   * End every Team Manager session of the person by moving their cut-off (`users.sessions_valid_after`) to now: a
   * `tak_session` cookie issued at or before it is refused from the next request on. The instant is the application
   * server's own clock, the clock that stamped each token's `iat`, so the two are compared like with like.
   *
   * @param {number|string} userId local `users.id`
   * @returns {Promise<{status: 'ok'}|{status: 'failed', error: string}>}
   */
  static async endTtmSessions(userId) {
    try {
      const result = await pool.query(
        'UPDATE users SET sessions_valid_after = $2 WHERE id = $1',
        [userId, new Date()]
      );
      if (result.rowCount !== 1) {
        logger.error({ userId, rowCount: result.rowCount }, 'No user row to end the Team Manager sessions of');
        return { status: 'failed', error: FAILURE_TEXT.ttm };
      }
      return { status: 'ok' };
    } catch (error) {
      logger.error({ err: error, userId }, 'Could not end the Team Manager sessions of a user');
      return { status: 'failed', error: FAILURE_TEXT.ttm };
    }
  }

  /**
   * End CloudTAK login sessions of the person: one when `sessionId` is given, otherwise all of them.
   *
   * The ids are listed first and ended one by one afterwards, so ending a session does not shift the pages still to be
   * read. A session that has already ended counts as ended. One session failing does not stop the rest.
   *
   * @param {string} username  the person's username, from the database
   * @param {{ sessionId?: string, deps?: object }} [options]  `deps` is passed to `CloudTakSessionService` (tests)
   * @returns {Promise<{status: 'ok', ended: number, sessionIds: string[]}
   *   |{status: 'failed', error: string, ended: number, failed: number, sessionIds: string[]}
   *   |{status: 'skipped', reason: string}>}
   */
  static async endCloudTakSessions(username, options = {}) {
    const deps = options.deps || {};
    if (!isCloudTakSessionsEnabled(deps.env)) return { status: 'skipped', reason: 'disabled' };
    if (!username) return { status: 'skipped', reason: 'no-username' };

    let ids;
    try {
      ids = options.sessionId
        ? [options.sessionId]
        : await UserSessionService.listAllSessionIds(username, deps);
    } catch (error) {
      logger.warn({ err: { name: error.name, message: error.message } }, 'Could not list the CloudTAK sessions of a user');
      return { status: 'failed', error: FAILURE_TEXT.cloudtak, ended: 0, failed: 0, sessionIds: [] };
    }

    const endedIds = [];
    let failed = 0;
    for (const id of ids) {
      try {
        await CloudTakSessionService.endSession(username, id, deps);
        endedIds.push(id);
      } catch (error) {
        if (error && error.name === 'CloudTakSessionNotFoundError') {
          // Already gone, which is the outcome asked for
          endedIds.push(id);
        } else {
          failed += 1;
          logger.warn({ err: { name: error.name, message: error.message } }, 'Could not end a CloudTAK session of a user');
        }
      }
    }
    if (failed > 0) {
      return { status: 'failed', error: FAILURE_TEXT.cloudtak, ended: endedIds.length, failed, sessionIds: endedIds };
    }
    return { status: 'ok', ended: endedIds.length, sessionIds: endedIds };
  }

  /**
   * Every session id of the person, newest first, page by page.
   *
   * @param {string} username
   * @param {object} deps
   * @returns {Promise<string[]>}
   * @throws {Error} when CloudTAK cannot be asked
   */
  static async listAllSessionIds(username, deps) {
    const ids = [];
    for (let page = 0; ids.length < MAX_SESSIONS_PER_PERSON; page += 1) {
      const result = await CloudTakSessionService.listSessions(username, { page, limit: LIST_PAGE_SIZE }, deps);
      for (const session of result.sessions) ids.push(session.id);
      if (result.sessions.length < LIST_PAGE_SIZE || ids.length >= result.total) break;
    }
    return ids.slice(0, MAX_SESSIONS_PER_PERSON);
  }

  /**
   * All three sides: Authentik first so a device cannot sign straight back in, then Team Manager (before the slower
   * CloudTAK calls, which can take seconds each), then CloudTAK.
   *
   * @param {{ userId: number|string, authentikUserId: string|null, username: string }} person
   * @param {object} [deps]
   * @returns {Promise<{ authentik: object, ttm: object, cloudtak: object }>}
   */
  static async endAllSessions(person, deps = {}) {
    const authentik = await UserSessionService.endAuthentikSessions(person.authentikUserId);
    const ttm = await UserSessionService.endTtmSessions(person.userId);
    const cloudtak = await UserSessionService.endCloudTakSessions(person.username, { deps });
    return { authentik, ttm, cloudtak };
  }

  /**
   * Whether any step of a result set did not finish.
   *
   * @param {Record<string, {status: string}>} steps
   * @returns {boolean}
   */
  static hasFailure(steps) {
    return Object.values(steps).some((step) => step && step.status === 'failed');
  }
}

module.exports = UserSessionService;
module.exports.FAILURE_TEXT = FAILURE_TEXT;
