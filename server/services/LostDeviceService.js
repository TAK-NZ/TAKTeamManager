'use strict';
const pool = require('../config/database');
const logger = require('../config/logger').createLogger('LostDeviceService');
const EventPublisher = require('./EventPublisher');
const DeviceManagementService = require('./DeviceManagementService');
const UserSessionService = require('./UserSessionService');

/**
 * The "Lost device" action: an administrator signs a person out so a lost or stolen device cannot get back in.
 *
 * In this order:
 *   1. `authentik`    every Authentik session of the person is ended. FIRST, so a device whose CloudTAK session is
 *                     ended cannot sign straight back in through SSO.
 *   2. `ttm`          every Team Manager session is ended (the person's login cut-off moves to now). Before the slower
 *                     CloudTAK calls, which can take seconds each.
 *   3. `cloudtak`     the person's CloudTAK login sessions are ended: all of them, or the one chosen.
 *   4. `certificate`  for a non-CloudTAK device the administrator chose (ATAK, iTAK), the existing certificate revoke is
 *                     queued. A CloudTAK certificate is never revoked here: ending its login sessions is what signs
 *                     someone out of CloudTAK.
 *
 * Like `MfaResetService`, every step is repeatable, a failed step does not skip the later ones, and ONE audit row
 * (`user.lost_device`) records the outcome of each step. The caller gets the per-step result so the administrator knows
 * which step to run again, and can run only that one (`steps`).
 *
 * The same steps serve the person themselves ("I lost my phone", `runOwn`): the subject is the caller alone, the
 * administrator-only refusals (your own account, an Authentik administrator) do not apply, a certificate is checked
 * with the OWN ownership rule, and the audit row is attributed to the person. Their own Team Manager session ends with
 * the `ttm` step, so a later request from the same page is refused.
 *
 * For the administrator path the route has already checked that the administrator manages this person. This
 * service refuses what no authorization can fix: the administrator's own account, a team device, an account with no
 * Authentik identity, and (unless the administrator is a Global Manager) an Authentik administrator.
 */

/** The three steps, in the only order they run. */
const STEP_ORDER = Object.freeze(['authentik', 'ttm', 'cloudtak', 'certificate']);

class LostDeviceError extends Error {
  /**
   * @param {string} message  safe to show an administrator
   * @param {number} [status]
   */
  constructor(message, status = 400) {
    super(message);
    this.name = 'LostDeviceError';
    this.status = status;
  }
}

class LostDeviceService {
  /**
   * @param {number|string} targetUserId local `users.id`
   * @param {{userId: number, is_global_manager?: boolean}} actingUser
   * @param {{ confirmation?: unknown, clientUid?: string, sessionId?: string, steps?: string[] }} [request]
   *   `confirmation` must equal the person's username exactly. `clientUid` names the certificate to revoke (omit for
   *   none). `sessionId` ends one CloudTAK session instead of all. `steps` limits the run to some steps (a retry).
   * @param {{ deps?: object }} [options]  `deps` goes to `UserSessionService` (tests)
   * @returns {Promise<{ status: 'completed'|'incomplete', userId: number, steps: Record<string, object> }>}
   * @throws {LostDeviceError} for a refusal (400/403/404); a database failure propagates
   */
  static async run(targetUserId, actingUser, request = {}, options = {}) {
    return LostDeviceService.execute(targetUserId, actingUser, request, options, { own: false });
  }

  /**
   * The person signs THEMSELVES out ("I lost my phone"). The target is `actingUser` and nothing in the request can name
   * another person; `sessionId` is not accepted (it is always every CloudTAK session).
   *
   * @param {{userId: number}} actingUser  `req.user`
   * @param {{ confirmation?: unknown, clientUid?: string, steps?: string[] }} [request]
   * @param {{ deps?: object }} [options]
   * @returns {Promise<{ status: 'completed'|'incomplete', userId: number, steps: Record<string, object> }>}
   * @throws {LostDeviceError}
   */
  static async runOwn(actingUser, request = {}, options = {}) {
    const ownId = actingUser && actingUser.userId;
    if (ownId === undefined || ownId === null) {
      throw new LostDeviceError('User not found', 404);
    }
    const { clientUid, confirmation, steps } = request;
    return LostDeviceService.execute(ownId, actingUser, { confirmation, clientUid, steps }, options, { own: true });
  }

  /**
   * @param {number|string} targetUserId
   * @param {{userId: number, is_global_manager?: boolean}} actingUser
   * @param {object} request
   * @param {{ deps?: object }} options
   * @param {{ own: boolean }} mode  `own`: the person is acting on themselves
   */
  static async execute(targetUserId, actingUser, request, options, { own }) {
    const target = await UserSessionService.getTarget(targetUserId);
    if (!target) {
      throw new LostDeviceError('User not found', 404);
    }
    const actingUserId = actingUser && actingUser.userId;
    if (!own && Number(target.id) === Number(actingUserId)) {
      throw new LostDeviceError('You cannot use Lost device on your own account; ask another administrator', 400);
    }
    if (target.isTeamDevice) {
      throw new LostDeviceError('A team device has no sign-in to end', 400);
    }
    if (!target.authentikUserId) {
      throw new LostDeviceError('This account is not linked to a sign-in account', 400);
    }
    if (!own && target.isAuthentikAdmin && !(actingUser && actingUser.is_global_manager)) {
      throw new LostDeviceError('Only a Global Manager can use Lost device on an administrator', 403);
    }
    // Exact, untrimmed: the same rule as every other type-to-confirm dialog
    if (typeof request.confirmation !== 'string' || request.confirmation !== target.username) {
      throw new LostDeviceError(
        own ? 'Type your username exactly to confirm' : 'Type the username of the person exactly to confirm',
        400
      );
    }

    const wanted = LostDeviceService.resolveSteps(request);
    // Checked BEFORE the first step, so a refused certificate never leaves the sign-out half done
    if (wanted.has('certificate')) {
      if (own) {
        await DeviceManagementService.assertCanRevokeOwn(target.id, request.clientUid);
      } else {
        await DeviceManagementService.assertCanRevokeManaged(actingUser, target.id, request.clientUid);
      }
    }

    const steps = {};
    if (wanted.has('authentik')) {
      steps.authentik = await UserSessionService.endAuthentikSessions(target.authentikUserId);
    }
    if (wanted.has('ttm')) {
      steps.ttm = await UserSessionService.endTtmSessions(target.id);
    }
    if (wanted.has('cloudtak')) {
      steps.cloudtak = await UserSessionService.endCloudTakSessions(target.username, {
        sessionId: request.sessionId,
        deps: options.deps
      });
    }
    if (wanted.has('certificate')) {
      steps.certificate = await LostDeviceService.revokeCertificate(target.id, request.clientUid, actingUserId);
    }

    const status = UserSessionService.hasFailure(steps) ? 'incomplete' : 'completed';
    await LostDeviceService.audit(actingUserId, target.id, status, request, steps, own);
    return { status, userId: target.id, steps };
  }

  /**
   * Which steps this request runs. The certificate step needs a `clientUid`; without one it is not part of the run.
   *
   * @param {{ clientUid?: string, steps?: string[] }} request
   * @returns {Set<string>}
   */
  static resolveSteps(request) {
    const requested = Array.isArray(request.steps) && request.steps.length > 0
      ? request.steps.filter((step) => STEP_ORDER.includes(step))
      : STEP_ORDER;
    const wanted = new Set(requested);
    if (!request.clientUid) wanted.delete('certificate');
    return wanted;
  }

  /**
   * Queue the existing device-scoped revoke. Never throws: a failure is the step's result.
   *
   * @param {number} targetUserId
   * @param {string} clientUid
   * @param {number|undefined} actingUserId
   * @returns {Promise<{status: 'ok', clientUid: string}|{status: 'failed', error: string, clientUid: string}>}
   */
  static async revokeCertificate(targetUserId, clientUid, actingUserId) {
    try {
      await EventPublisher.publishOperation(
        'revoke_tak_certificates',
        { client_uid: clientUid, target_user_id: Number(targetUserId) },
        actingUserId
      );
      return { status: 'ok', clientUid };
    } catch (error) {
      logger.error({ err: error, targetUserId }, 'Could not queue the certificate revoke of a Lost device run');
      return { status: 'failed', error: 'The certificate revoke could not be queued', clientUid };
    }
  }

  /**
   * The single audit row. Ids, the device UID and counts only: no address, no user agent, no certificate material.
   * A failure to write it is logged and never fails the run.
   */
  static async audit(actingUserId, targetUserId, status, request, steps, own = false) {
    const details = { status, ...(own ? { self: true } : {}), steps: {} };
    for (const [name, step] of Object.entries(steps)) {
      details.steps[name] = {
        status: step.status,
        ...(step.reason ? { reason: step.reason } : {}),
        ...(Number.isInteger(step.ended) ? { ended: step.ended } : {}),
        ...(Number.isInteger(step.failed) ? { failed: step.failed } : {}),
        ...(Array.isArray(step.sessionIds) ? { sessionIds: step.sessionIds.slice(0, 50) } : {}),
        ...(step.clientUid ? { clientUid: step.clientUid } : {})
      };
    }
    try {
      await pool.query(
        'INSERT INTO audit_logs (user_id, action, resource_type, resource_id, details) VALUES ($1, $2, $3, $4, $5)',
        [actingUserId ?? null, 'user.lost_device', 'user', targetUserId, JSON.stringify(details)]
      );
    } catch (error) {
      logger.error({ err: error, targetUserId }, 'Failed to write the Lost device audit row');
    }
  }
}

module.exports = LostDeviceService;
module.exports.LostDeviceError = LostDeviceError;
module.exports.STEP_ORDER = STEP_ORDER;
