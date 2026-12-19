const pool = require('../config/database');
const DirectoryScopeService = require('./DirectoryScopeService');
const { getLogger } = require('../middleware/requestContext');
const { classifyClientType } = require('../utils/clientType');
const { isCallsignAcceptable } = require('../utils/callsignMatch');
const { getCallsignMismatchStaleDays } = require('../config/deviceMgmt');

/**
 * Thrown when an admin asks for (or tries to act on) the Devices of a user
 * who is not a Managed_User of that admin (device-management Requirements
 * 6.7, 8.6, 9.4). A 403-equivalent client error, not a 500 -- the route
 * layer (task 13.1) maps this to an HTTP 403, and the `device_mgmt:*:managed`
 * row-scoped resolvers (task 12.1) treat it as "denied".
 */
class NotManagedUserError extends Error {
  /**
   * @param {number|string} actingUserId - the admin who made the request.
   * @param {number|string} targetUserId - the user they are not permitted to reach.
   */
  constructor(actingUserId, targetUserId) {
    super(`User ${targetUserId} is not a managed user of user ${actingUserId}`);
    this.name = 'NotManagedUserError';
    this.actingUserId = actingUserId;
    this.targetUserId = targetUserId;
  }
}

/**
 * Thrown by both revoke assertions when the named Device does not belong to
 * the user the revocation is being attempted for (Requirements 7.5, 8.5,
 * 9.3), INCLUDING the case where no `tak_devices` row with that `client_uid`
 * exists at all.
 *
 * Those two cases are deliberately NOT distinguished: reporting "no such
 * device" separately from "not your device" would let any authenticated
 * caller probe which device UIDs exist by reading the status code, and the
 * outcome for the caller is identical either way -- no Revoke_Operation is
 * enqueued. A 403-equivalent client error, not a 500.
 */
class DeviceNotOwnedError extends Error {
  /**
   * @param {string} clientUid - the Device UID that was asked for.
   * @param {number|string} expectedUserId - the user it was required to belong to.
   */
  constructor(clientUid, expectedUserId) {
    super(`Device ${clientUid} does not belong to user ${expectedUserId}`);
    this.name = 'DeviceNotOwnedError';
    this.clientUid = clientUid;
    this.expectedUserId = expectedUserId;
  }
}

/**
 * The Device is a CloudTAK certificate, which is never revoked from here.
 *
 * CloudTAK enrols a new certificate for the person at their next login, so revoking one
 * proves nothing and is no access control: ending the login sessions is what signs a
 * browser or app out. The route answers 409 (the request is well formed and the caller
 * owns the device; the device is simply not revocable).
 */
class DeviceNotRevocableError extends Error {
  /** @param {string} clientUid */
  constructor(clientUid) {
    super('A CloudTAK certificate cannot be revoked. End its login sessions instead.');
    this.name = 'DeviceNotRevocableError';
    this.clientUid = clientUid;
  }
}
/**
 * The Device_Table columns that make up the wire shape. `last_polled_at`,
 * `created_at`, and `updated_at` are deliberately absent: they are internal
 * bookkeeping for the Device_Sync, not part of any response, so they are not
 * even read.
 *
 * `connected` IS read (Criterion 20.8): unlike `clientType`, which `mapDevice`
 * derives from `client_uid` with no column behind it (Criterion 15.2),
 * Connection_Status is stored state and has to be selected to be reported.
 */
const DEVICE_COLUMNS =
  'client_uid, user_id, cert_id, issued_at, expires_at, last_seen_at, revoked, connected';

/**
 * The order of the Dashboard "My Devices" list and of a manager's view of a user's
 * devices. Revoked devices go last, then devices connected now, then the most
 * recently seen, then the newest certificate; the client UID breaks the remaining
 * ties so the order is stable between requests. It uses only columns the row
 * already carries, and none of them is a filter: visibility stays row presence.
 */
const OWN_DEVICES_ORDER_BY =
  'd.revoked ASC, d.connected DESC, d.last_seen_at DESC NULLS LAST, d.issued_at DESC NULLS LAST, d.client_uid ASC';

/**
 * The same columns as `DEVICE_COLUMNS`, qualified with the `d` alias for the
 * self/managed list query, which joins `tak_devices d` to `users`/`user_cache`
 * to reach the assigned callsign. Kept derived from the one list so the two can
 * never drift.
 */
const DEVICE_COLUMNS_QUALIFIED = DEVICE_COLUMNS.split(', ')
  .map((column) => `d.${column}`)
  .join(', ');

/**
 * Whether a `last_seen_at` value falls inside the Callsign_Mismatch_Stale_Days
 * window -- the JS counterpart of the `/tasks` query's
 * `(last_seen_at IS NULL OR last_seen_at > NOW() - make_interval(days => N))`.
 *
 * Computed in JS (not SQL) on purpose: the device-read path must carry exactly
 * one visibility mechanism -- row presence -- and grow no `NOW()`/interval
 * comparison (Requirements 17.8, 21.9), so `mapDevice`'s callsign-mismatch flag
 * decides staleness here off the plain selected column instead.
 *
 * A NULL/absent `last_seen_at` is IN-window (an open episode observed by the
 * live `CallsignPoller` before the history poller ever recorded the device is
 * itself recent evidence -- the `/tasks` query treats it identically). An
 * unparseable value is treated as out-of-window rather than throwing, keeping
 * `mapDevice` total over any row the pool might hand back.
 *
 * @param {Date|string|null|undefined} lastSeenAt
 * @param {number} [now=Date.now()] injectable clock (ms since epoch).
 * @returns {boolean}
 */
function isLastSeenWithinStaleWindow(lastSeenAt, now = Date.now()) {
  if (lastSeenAt === null || lastSeenAt === undefined) {
    return true;
  }

  const seenMs = lastSeenAt instanceof Date ? lastSeenAt.getTime() : new Date(lastSeenAt).getTime();
  if (!Number.isFinite(seenMs)) {
    return false;
  }

  const windowMs = getCallsignMismatchStaleDays() * 24 * 60 * 60 * 1000;
  return now - seenMs <= windowMs;
}

/**
 * DeviceManagementService (device-management Requirements 5.5, 6.2, 6.6,
 * 6.7, 7.5, 8.5, 8.6, 9.3, 9.4; design.md's
 * `server/services/DeviceManagementService.js` section).
 *
 * The single place where Device_Table reads and the self/managed
 * authorization rules live. The routes (task 13.1) and the
 * `device_mgmt:read:managed`/`device_mgmt:revoke:managed` row-scoped
 * resolvers (task 12.1) both delegate here, so "what may this caller see"
 * and "what may this caller revoke" have ONE definition rather than one per
 * call site.
 *
 * Two deliberate boundaries:
 *
 *   - Device_Mgmt_Enabled is NOT checked here. The flag gates the surfaces
 *     (route mount + in-handler 404, task 13.1) and the background jobs
 *     (task 8.2); this module answers authorization questions and is inert
 *     until something calls it.
 *
 *   - The `snake_case` -> `camelCase` mapping happens HERE, in `mapDevice`,
 *     not in the routes. Every method already returns Devices, so putting
 *     the mapping at the single point where a `tak_devices` row becomes a
 *     domain object means the wire shape
 *     `{ clientUid, certId, issuedAt, expiresAt, lastSeenAt, revoked,
 *     connected, clientType }` has
 *     one definition shared by the self-view, the admin view, and both
 *     revoke assertions -- a route cannot accidentally leak a raw column
 *     name (or `last_polled_at`) by forgetting to map.
 *
 * A database failure propagates as a throw and becomes a 500 at the route's
 * error handler. There is deliberately NO catch that degrades a failed
 * managed-user lookup into "permitted" (Requirement 9.4 must fail closed);
 * the row-scoped resolver contract in `server/middleware/authorize.js`
 * already logs a thrown resolver error and denies.
 */
class DeviceManagementService {
  /**
   * Requirement 5.5 / Property 5: the Devices whose `user_id` is exactly
   * `userId` -- the server-side enforcement of the self-view, so the
   * caller's own id is the only input to the query and no client-supplied
   * filter can widen it.
   *
   * Ordered newest-issued first (with never-issued rows last) and then by
   * `client_uid` so the list is deterministic for a given table content.
   *
   * Criterion 17.8 / 20.8: the `user_id` predicate is the WHOLE filter. No
   * `last_polled_at` freshness check, no `revoked` check, and -- now that the
   * column is selected -- no `connected` check either: visibility has exactly
   * one mechanism, the presence of the row. `connected` is read to be
   * reported, never to decide who is shown.
   *
   * @param {number|string} userId - LOCAL `users.id`, never the Authentik id.
   * @returns {Promise<Array<{clientUid: string, certId: number, issuedAt: Date|null,
   *   expiresAt: Date|null, lastSeenAt: Date|null, revoked: boolean,
   *   connected: boolean}>>}
   */
  static async listOwnDevices(userId) {
    // Callsign-mismatch detection: the self/managed device list additionally
    // selects the observed live callsign and joins the user's assigned callsign
    // (`user_cache.tak_callsign`) so `mapDevice` can compute the mismatch flag
    // the Dashboard card / user-details modal highlight. The device row set is
    // bounded by `user_id`, so the LEFT JOIN adds no N+1 concern. Aliased to
    // `d`/`uc` and columns qualified so the JOIN cannot make `client_uid`
    // (present on both tables? no — but be explicit) ambiguous.
    const result = await pool.query(
      `SELECT ${DEVICE_COLUMNS_QUALIFIED},
              d.observed_callsign,
              d.callsign_violation_first_seen_at,
              uc.tak_callsign AS assigned_callsign
         FROM tak_devices d
         JOIN users u ON u.id = d.user_id
         LEFT JOIN user_cache uc ON uc.authentik_id = u.authentik_user_id::text
        WHERE d.user_id = $1
        ORDER BY ${OWN_DEVICES_ORDER_BY}`,
      [userId]
    );

    return result.rows.map(DeviceManagementService.mapDevice);
  }

  /**
   * Requirements 6.1, 6.2, 6.6, 6.7: the Devices of `targetUserId`, returned
   * ONLY when that user is a Managed_User of `actingUser`. A non-managed
   * target throws `NotManagedUserError` BEFORE the Device query runs, so a
   * denied request reads no device data at all.
   *
   * @param {{userId: number, is_global_manager?: boolean}} actingUser - `req.user`.
   * @param {number|string} targetUserId - LOCAL `users.id` from the route param.
   * @returns {Promise<Array<object>>} the same Device shape as the self-view.
   * @throws {NotManagedUserError}
   */
  static async listManagedUserDevices(actingUser, targetUserId) {
    await DeviceManagementService.assertManagedUser(actingUser, targetUserId);
    return DeviceManagementService.listOwnDevices(targetUserId);
  }

  /**
   * Callsign-mismatch detection (docs/ARCHITECTURE.md ("Callsign Mismatch Detection" section), Phase 2):
   * the caller's OWN devices that are CURRENTLY connected under a callsign that
   * does not preserve their assigned callsign. Backs the in-app nudge (the
   * `/tasks` section and the outstanding-task badge).
   *
   * The comparison uses the SAME pure `isCallsignAcceptable` rule the
   * `CallsignPoller` uses, against the SAME stored values it writes, so the
   * badge, the page and the poller can never disagree on what counts as a
   * mismatch:
   *
   *   - `observed_callsign`  — what the client is connected under (written by
   *     the poller from the live subscription table).
   *   - `user_cache.tak_callsign` — the assigned, already-assembled callsign.
   *
   * STANDING TASK, NOT LIVE STATUS -- deliberately NOT `connected`-scoped.
   * This backs a to-do list, whose value is that an item persists until the
   * user actually resolves it. A callsign mismatch is a persistent client-side
   * misconfiguration: the device disconnecting does not fix it, and it will
   * almost certainly reconnect the same way. The old `connected = true` filter
   * made the task evaporate the moment the offending device went offline --
   * precisely when the user has stopped looking -- even though nothing was
   * corrected. So this surface is scoped instead to:
   *
   *   - an OPEN, debounced mismatch episode:
   *     `callsign_violation_first_seen_at IS NOT NULL`. The `CallsignPoller`
   *     owns this latch: it is set once a mismatch survives two consecutive
   *     live polls, and CLEARED to NULL the instant the poller observes a
   *     correction. Keying off the latch (rather than re-deriving from
   *     `observed_callsign` alone) is what makes a fixed-then-disconnected
   *     device drop off immediately: the poller nulls the latch on the
   *     correcting poll while the device is still live, so no stale task
   *     lingers. It also inherits the poller's one-poll flap debounce.
   *   - RECENT evidence: `last_seen_at` within `Callsign_Mismatch_Stale_Days`
   *     (`CALLSIGN_MISMATCH_STALE_DAYS`, default 7). A device untouched longer
   *     than the window is weak evidence the mismatch is still live -- the user
   *     may have corrected it and not reconnected -- so it ages out rather than
   *     nagging forever. A NULL `last_seen_at` (an open episode observed by the
   *     live `CallsignPoller` before the 5-minute history `SubscriptionPoller`
   *     ever recorded the device) is treated as IN-window: the open episode is
   *     itself recent evidence.
   *
   * The mismatch VERDICT still uses the SAME pure `isCallsignAcceptable` rule
   * the `CallsignPoller` uses, against the SAME stored values it writes, so the
   * badge, the page and the poller can never disagree on what counts as a
   * mismatch:
   *
   *   - `observed_callsign`  — what the client is connected under (written by
   *     the poller from the live subscription table).
   *   - `user_cache.tak_callsign` — the assigned, already-assembled callsign.
   *
   * CloudTAK devices are excluded, mirroring the poller's own skip: CloudTAK
   * prevents callsign changes, so it can never be a real mismatch. A teamless
   * user (`tak_callsign` NULL) has no assignment to violate, so
   * `isCallsignAcceptable` returns true for them and they are naturally filtered
   * out. The JS-side acceptability re-check is redundant with the latch (which
   * only opens on a real mismatch) but kept as the single place the append
   * boundary rule lives, so the page can never drift from the poller.
   *
   * The `client_uid`-based CloudTAK exclusion and the acceptability test both
   * run in JS via the shared classifiers rather than in SQL, so the append
   * boundary rule stays in exactly one place. The row set is bounded by
   * `user_id`, so this is not an N+1 concern.
   *
   * NOTE: this is the ONLY callsign-mismatch surface that outlives the
   * connection. The device-list row flag (`mapDevice`'s `callsignMismatch`) and
   * the first-detection email (`CallsignPoller`) are both deliberately still
   * connected-only: the former annotates a live device row beside its own
   * `connected` badge, the latter is an edge-triggered notice that can only fire
   * on a fresh good->bad transition observed live.
   *
   * @param {number|string} userId - LOCAL `users.id` of the caller.
   * @returns {Promise<Array<{clientUid: string, clientType: string,
   *   observedCallsign: string, assignedCallsign: string|null,
   *   lastSeenAt: Date|null}>>} one entry per mismatched device with an open,
   *   recently-seen episode; empty when nothing is wrong.
   */
  static async listOwnCallsignMismatches(userId) {
    const staleDays = getCallsignMismatchStaleDays();
    const result = await pool.query(
      `SELECT d.client_uid, d.observed_callsign, d.last_seen_at, uc.tak_callsign
         FROM tak_devices d
         JOIN users u ON u.id = d.user_id
         LEFT JOIN user_cache uc ON uc.authentik_id = u.authentik_user_id::text
        WHERE d.user_id = $1
          AND d.revoked = false
          AND d.callsign_violation_first_seen_at IS NOT NULL
          AND d.observed_callsign IS NOT NULL
          AND (
            d.last_seen_at IS NULL
            OR d.last_seen_at > NOW() - make_interval(days => $2)
          )
        ORDER BY d.client_uid ASC`,
      [userId, staleDays]
    );

    return result.rows
      .filter((row) => {
        const clientType = classifyClientType(row.client_uid);
        if (clientType === 'cloudtak') return false;
        return !isCallsignAcceptable(row.observed_callsign, row.tak_callsign);
      })
      .map((row) => ({
        clientUid: row.client_uid,
        clientType: classifyClientType(row.client_uid),
        observedCallsign: row.observed_callsign,
        assignedCallsign: row.tak_callsign,
        lastSeenAt: row.last_seen_at
      }));
  }

  /**
   * Requirements 7.5, 9.3 / Property 5: resolves the `clientUid` Device and
   * returns it only when its `user_id` is `userId`. Called by the self-revoke
   * route BEFORE the `REVOKE` confirmation check and therefore before any
   * enqueue, so an unauthorized attempt never reaches `EventPublisher`.
   *
   * A Device with a NULL `user_id` (an Active_Certificate the Device_Sync
   * could not match to a local user) belongs to nobody and so is never
   * revocable through this path.
   *
   * @param {number|string} userId - LOCAL `users.id` of the caller.
   * @param {string} clientUid
   * @returns {Promise<object>} the mapped Device, for the caller to log/inspect.
   * @throws {DeviceNotOwnedError}
   */
  static async assertCanRevokeOwn(userId, clientUid) {
    const device = await DeviceManagementService.findDeviceRow(clientUid);

    if (!device || !DeviceManagementService.sameUserId(device.user_id, userId)) {
      getLogger().warn(
        { clientUid, actorId: userId },
        'Denied a device revocation: the device does not belong to the requesting user'
      );
      throw new DeviceNotOwnedError(clientUid, userId);
    }
    // After ownership, so a caller with no claim on the device learns nothing about it.
    if (classifyClientType(device.client_uid) === 'cloudtak') {
      throw new DeviceNotRevocableError(clientUid);
    }

    return DeviceManagementService.mapDevice(device);
  }

  /**
   * Requirements 8.5, 8.6, 9.4 / Property 6: BOTH conditions the admin
   * revoke path requires -- `targetUserId` is a Managed_User of `actingUser`
   * AND the `clientUid` Device's `user_id` is `targetUserId`. Checked here,
   * upfront, before the confirmation check and before any Revoke_Operation is
   * enqueued (Requirement 8.5's "blocking an unauthorized revocation attempt
   * upfront").
   *
   * The managed-user leg is evaluated first so a caller with no relationship
   * to the target learns nothing about the Device.
   *
   * @param {{userId: number, is_global_manager?: boolean}} actingUser - `req.user`.
   * @param {number|string} targetUserId
   * @param {string} clientUid
   * @returns {Promise<object>} the mapped Device.
   * @throws {NotManagedUserError|DeviceNotOwnedError}
   */
  static async assertCanRevokeManaged(actingUser, targetUserId, clientUid) {
    await DeviceManagementService.assertManagedUser(actingUser, targetUserId);
    return DeviceManagementService.assertCanRevokeOwn(targetUserId, clientUid);
  }

  /**
   * Requirements 6.2, 6.6, 9.4: is `targetUserId` a Managed_User of
   * `actingUser`?
   *
   * A Global_Manager short-circuits to `true` via
   * `DirectoryScopeService.resolveScope`, which reads the cached
   * `is_global_manager` attribute and returns its frozen `UNSCOPED` sentinel
   * with no query issued -- reused rather than re-checked here so this
   * feature and `user:read:team_admin`/the directory routes cannot disagree
   * about who is one (Requirement 10.4's reasoning in that service). For a
   * non-Global_Manager, `resolveScope` also resolves that caller's
   * Scoped_Organisations and domains, which this check does not use and
   * discards -- an accepted cost (a few indexed reads on an admin-only path)
   * for having exactly one answer to "is this caller unscoped" rather than a
   * second `is_global_manager` read of our own.
   *
   * Otherwise the direct-admin relationship decides it, per the
   * Managed_User glossary entry and design decision 4 ("never `Team.isAdmin`
   * inheritance for the *set*"): the acting user must hold a DIRECT admin row
   * (`role = 'admin' AND inherited_from_team_id IS NULL`) for a Team the
   * target user is a member of. Because `TeamMembershipService` materialises
   * an `inherited` `team_memberships` row for every ancestor Team when a user
   * joins a Team, a member of a sub-team already has a row for that
   * sub-team's ancestors -- so this single join covers "admin of an ancestor
   * Team manages users further down the branch" without a recursive CTE,
   * while still keeping the ADMIN side strictly direct.
   *
   * @param {{userId: number, is_global_manager?: boolean}} actingUser
   * @param {number|string} targetUserId
   * @returns {Promise<boolean>}
   */
  static async isManagedUser(actingUser, targetUserId) {
    const scope = await DirectoryScopeService.resolveScope(actingUser);
    if (scope && scope.unscoped) {
      return true;
    }

    const actingUserId = actingUser && actingUser.userId;
    if (actingUserId === undefined || actingUserId === null || targetUserId === undefined || targetUserId === null) {
      return false;
    }

    const result = await pool.query(
      `SELECT 1
         FROM team_memberships admin_row
         JOIN team_memberships target_row ON target_row.team_id = admin_row.team_id
        WHERE admin_row.user_id = $1
          AND admin_row.role = 'admin'
          AND admin_row.inherited_from_team_id IS NULL
          AND target_row.user_id = $2
        LIMIT 1`,
      [actingUserId, targetUserId]
    );

    return result.rows.length > 0;
  }

  /**
   * `isManagedUser` in throwing form, so the two admin entry points share one
   * denial path (and one log line) instead of each shaping their own.
   *
   * @param {{userId: number, is_global_manager?: boolean}} actingUser
   * @param {number|string} targetUserId
   * @returns {Promise<void>}
   * @throws {NotManagedUserError}
   */
  static async assertManagedUser(actingUser, targetUserId) {
    const managed = await DeviceManagementService.isManagedUser(actingUser, targetUserId);
    if (managed) {
      return;
    }

    const actingUserId = actingUser && actingUser.userId;

    // Ids only, no email/name (Requirement 9.2), through the request-scoped
    // logger so the line inherits the request's correlation id.
    getLogger().warn(
      { actorId: actingUserId, targetUserId },
      'Denied a device-management request: the target user is not a managed user of the requester'
    );

    throw new NotManagedUserError(actingUserId, targetUserId);
  }

  /**
   * Reads one Device_Table row by its primary key, or `undefined` when there
   * is none. Returns the RAW row (snake_case) because the callers compare
   * `user_id` before deciding whether the caller may see the Device at all;
   * mapping happens only after that check passes.
   *
   * @param {string} clientUid
   * @returns {Promise<object|undefined>}
   */
  static async findDeviceRow(clientUid) {
    const result = await pool.query(
      `SELECT ${DEVICE_COLUMNS} FROM tak_devices WHERE client_uid = $1`,
      [clientUid]
    );
    return result.rows[0];
  }

  /**
   * Compares a `tak_devices.user_id` (an integer, or NULL for an unmatched
   * certificate) against a user id that may have arrived as a route-param
   * STRING. Normalising both sides through `Number` is what stops
   * `5 === '5'` being false and silently denying a legitimate request; a
   * NULL/absent/non-numeric value on either side is never equal.
   *
   * @param {number|null|undefined} deviceUserId
   * @param {number|string|null|undefined} userId
   * @returns {boolean}
   */
  static sameUserId(deviceUserId, userId) {
    if (deviceUserId === null || deviceUserId === undefined || userId === null || userId === undefined) {
      return false;
    }

    const left = Number(deviceUserId);
    const right = Number(userId);

    return Number.isInteger(left) && Number.isInteger(right) && left === right;
  }

  /**
   * The one definition of the Device wire shape (design.md's endpoint
   * responses): `{ clientUid, certId, issuedAt, expiresAt, lastSeenAt,
   * revoked, connected, clientType }`.
   *
   * `lastSeenAt` is passed through as `null` when the Device has never been
   * observed by the Subscription_Poller -- the client renders that as "never
   * seen" (Requirements 5.3, 6.5), so the server does NOT substitute a
   * string or a zero date here. `user_id` is deliberately dropped: the caller
   * already knows whose Devices they asked for.
   *
   * Callsign-mismatch detection (docs/ARCHITECTURE.md ("Callsign Mismatch Detection" section)): when the
   * caller's query supplied `observed_callsign` and the joined
   * `assigned_callsign` (the self/managed list does; the revoke-path row lookups
   * do not), this also emits `observedCallsign` and a computed
   * `callsignMismatch` boolean so the shared `DeviceListRow` can highlight a
   * device under a wrong callsign on BOTH the Dashboard card and the
   * user-details modal from one definition. The flag uses the SAME pure
   * `isCallsignAcceptable` rule the `CallsignPoller` and the `/tasks` list use,
   * and is scoped to MATCH the `/tasks` standing-task surface rather than live
   * connection state: true for a device with an OPEN mismatch episode
   * (`callsign_violation_first_seen_at` set) that was seen within
   * Callsign_Mismatch_Stale_Days (a NULL `last_seen_at` treated as in-window),
   * that is NOT revoked, is NOT CloudTAK (CloudTAK cannot change its callsign),
   * and whose observed callsign does not preserve the assigned one. It is
   * deliberately NOT gated on `connected` -- an unresolved mismatch stays
   * flagged after the device disconnects, since disconnecting does not correct
   * it. A row without the callsign columns/latch (a revoke-path lookup) yields
   * `observedCallsign: null` and `callsignMismatch: false`, so no caller can
   * accidentally surface a half-computed flag.
   *
   * @param {object} row - a `tak_devices` row, optionally joined with
   *   `observed_callsign` and `assigned_callsign`.
   * @returns {{clientUid: string, certId: number, issuedAt: Date|null,
   *   expiresAt: Date|null, lastSeenAt: Date|null, revoked: boolean,
   *   connected: boolean, observedCallsign: string|null,
   *   callsignMismatch: boolean,
   *   clientType: 'cloudtak'|'android'|'ios'|'windows'|'unknown'}}
   */
  static mapDevice(row) {
    const observedCallsign =
      row.observed_callsign === undefined ? null : row.observed_callsign;
    const clientType = classifyClientType(row.client_uid);
    // Callsign-mismatch flag, scoped to MATCH the `/tasks` standing-task surface
    // (`listOwnCallsignMismatches`) rather than live connection state -- the two
    // callsign-mismatch surfaces must not disagree about whether a device is
    // misconfigured. So this is NOT gated on `connected`: an unresolved mismatch
    // stays flagged after the device disconnects (the misconfiguration is not
    // fixed by disconnecting), exactly as the `/tasks` list now does. The gate:
    //
    //   - `assigned_callsign !== undefined`: only the self/managed list joins in
    //     the assigned callsign and the episode latch; a revoke-path lookup
    //     (`findDeviceRow`) supplies neither, so this outer guard keeps that path
    //     at `false` with nothing to compare.
    //   - an OPEN, debounced episode: `callsign_violation_first_seen_at` is set
    //     (the `CallsignPoller` opens it after two consecutive mismatching polls
    //     and CLEARS it the instant it observes a correction), so a corrected
    //     device drops the flag immediately.
    //   - RECENT evidence: `last_seen_at` within `Callsign_Mismatch_Stale_Days`.
    //     Computed in JS here (NOT in SQL) deliberately: the device-read queries
    //     carry exactly one visibility mechanism -- row presence -- and must grow
    //     no `NOW()`/interval comparison (Requirements 17.8, 21.9, guarded), so
    //     the staleness decision lives here off the plain `last_seen_at` column.
    //     A NULL `last_seen_at` is treated as in-window (an open episode the live
    //     poller saw before the 5-minute history poller ever recorded the device
    //     is itself recent evidence), matching the `/tasks` query's NULL handling.
    //   - a revoked Device is never flagged (a revoked cert cannot be a live
    //     participant), and CloudTAK is skipped (it cannot change its callsign).
    const callsignMismatch =
      row.assigned_callsign !== undefined &&
      row.callsign_violation_first_seen_at != null &&
      isLastSeenWithinStaleWindow(row.last_seen_at) &&
      !row.revoked &&
      clientType !== 'cloudtak' &&
      !isCallsignAcceptable(observedCallsign, row.assigned_callsign);

    return {
      clientUid: row.client_uid,
      certId: row.cert_id,
      issuedAt: row.issued_at,
      expiresAt: row.expires_at,
      lastSeenAt: row.last_seen_at,
      revoked: row.revoked,
      // Callsign-mismatch detection: the observed live callsign and the
      // computed mismatch flag. Present on every device shape (null/false when
      // the query did not supply the inputs) so the shared row can rely on them.
      observedCallsign,
      callsignMismatch,
      // Requirement 20.8: Connection_Status rides the same single wire-shape
      // definition, so all four device endpoints gain it at once and no
      // surface can see it while another does not.
      //
      // Note the deliberate contrast with `clientType` below, and do NOT
      // "simplify" one into the other: `connected` is STORED and read
      // straight off the row because it is current state observed on TAK
      // Server, with nothing in the row to derive it from (Criterion 20.2),
      // and its one writer is the Subscription_Poller. `clientType` is
      // DERIVED on read from `client_uid` with no column at all (Criterion
      // 15.2). The two look alike on the wire and are opposites underneath.
      connected: row.connected,
      // Requirement 15.1: Client_Type is a pure function of Client_Uid alone,
      // so it is derived HERE on read rather than stored -- no column, no
      // migration, no backfill (Criterion 15.2). A column would go stale the
      // moment the rules changed and would need a backfill to catch up; a
      // client-side regex would drift from this classifier and let the
      // Dashboard card and the user-details modal disagree. Because every
      // method returns through `mapDevice`, all four device endpoints gain
      // the field at once from this single definition.
      clientType: classifyClientType(row.client_uid)
    };
  }
}

module.exports = DeviceManagementService;
module.exports.NotManagedUserError = NotManagedUserError;
module.exports.DeviceNotOwnedError = DeviceNotOwnedError;
module.exports.DeviceNotRevocableError = DeviceNotRevocableError;
