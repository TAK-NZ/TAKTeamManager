const axios = require('axios');
const logger = require('../config/logger').createLogger('AuthentikService');
const { DEFAULT_FETCH_TIMEOUT_MS } = require('../utils/fetchWithTimeout');
const { CircuitBreaker } = require('../utils/circuitBreaker');
// Authentik scaling (Phase 1): the shared cross-process rate limiter. Every
// call this service makes is composed as rate-limit -> circuit breaker ->
// HTTP via `_authentikCall` below, so the main server's Authentik load and
// the Sync_Worker's load draw from the SAME token budget.
const authentikRequest = require('./authentikRequest');
// How long the one-time activation link works, and how long an account that has
// no authenticator yet may be activated after it was invited (NZISM: an unused
// invitation does not stay open).
const ACTIVATION_LINK_HOURS = 24;
const ACTIVATION_WINDOW_DAYS = 7;

// Defence in depth, independent of Authentik's own permission check. The TeamManager
// service role (`tak-teammanager-service`) is scoped by Authentik's `reset_user_password`
// and `change_user` permissions, and neither of those checks the TARGET's superuser
// status -- Authentik's own object-level check would let this role touch an Authentik
// administrator (`is_superuser: true`, the "authentik Admins" group) exactly as readily as
// a managed TAK user. TeamManager never has a legitimate reason to set the password of, or
// mint a recovery link for, an Authentik administrator: every id this service is ever
// given comes from TeamManager's own `users`/`tak_devices` rows, none of which is ever an
// Authentik superuser. This is NOT the same check as `MfaResetService`'s
// `is_authentik_admin`/`is_global_manager` gate, which compares TeamManager's own cached
// Global_Manager role (`user_cache.is_admin`) -- that says nothing about Authentik's actual
// `is_superuser` flag, which TeamManager's cache does not track at all. If this ever
// throws, the call it guarded did not run.
class AuthentikSuperuserTargetError extends Error {
  constructor(userId) {
    super(`Refusing to act on Authentik user ${userId}: that account is an Authentik superuser`);
    this.name = 'AuthentikSuperuserTargetError';
    this.userId = userId;
  }
}

class AuthentikService {
  constructor() {
    this.baseURL = process.env.AUTHENTIK_URL;
    // Renamed from AUTHENTIK_ADMIN_TOKEN: TAKTeamManager now authenticates
    // to Authentik with a dedicated, least-privilege service-account token
    // (see auth-infra's tak-teammanager-setup.yaml), not a superuser admin
    // token, so the old name was actively misleading.
    this.apiToken = process.env.AUTHENTIK_API_TOKEN;
    this.client = axios.create({
      baseURL: `${this.baseURL}/api/v3`,
      // Resiliency-hardening: axios has no default timeout of its own
      // (unlike native `fetch`, which now gets one via
      // `server/utils/fetchWithTimeout.js`) -- without this, a hung
      // Authentik connection would leave a caller waiting indefinitely.
      // Same 10000ms value used everywhere else for consistency.
      timeout: DEFAULT_FETCH_TIMEOUT_MS,
      headers: {
        'Authorization': `Bearer ${this.apiToken}`,
        'Content-Type': 'application/json'
      }
    });

    // Resiliency-hardening: a single breaker for every call this service
    // makes against Authentik, whether via `this.client` (least-privilege
    // token) or `this.enrollmentClient` (isolated superuser token) below --
    // both talk to the SAME Authentik server, so a run of failures on
    // either client is evidence Authentik itself is unreachable, and both
    // should fail fast together rather than tracking two independent,
    // artificially separate failure counts. See
    // `server/utils/circuitBreaker.js`'s own doc comment for the state
    // machine. Every `this.client.*`/`this.enrollmentClient.*` call below
    // is routed through `this.circuitBreaker.execute(...)` at its call
    // site rather than the client object's methods being mutated in
    // place -- this repo's existing tests configure a mock client's
    // `post`/`get`/`delete` resolved values AFTER construction (on the
    // same object `axios.create` returned), so replacing those methods
    // here would silently detach the mock's `mockResolvedValue` etc. from
    // whatever the service actually calls.
    this.circuitBreaker = new CircuitBreaker({
      name: 'authentik',
      onStateChange: ({ from, to }) => {
        logger[to === 'open' ? 'error' : 'warn'](
          { from, to },
          `Authentik circuit breaker transitioned ${from} -> ${to}`
        );
      }
    });

    // Least-privilege-token follow-up (auth-infra's
    // TAKTEAMMANAGER-AUTHENTIK-LEAST-PRIVILEGE.md, "Option A"): Authentik's
    // `TokenViewSet.perform_create` hard-codes `user=self.request.user` for
    // any NON-SUPERUSER caller (`authentik/core/api/tokens.py`) -- it is an
    // unconditional `if not is_superuser` branch, not a permission check,
    // so no grant to the scoped role can make `POST /core/tokens/` create a
    // token for a user OTHER than the caller. `createAppPasswordToken`
    // below needs exactly that (an app-password token scoped to a device's
    // or a human's own, pre-existing Authentik user, not to this service
    // account), so it is the one deliberate, isolated exception that still
    // uses a superuser token -- reusing the ORIGINAL admin secret
    // (`AuthentikAdminTokenArn`), under its own env var so it is never
    // confused with the least-privilege `AUTHENTIK_API_TOKEN` above.
    //
    // This second client is built ONLY when the env var is set, so a
    // deployment that has not yet wired the new secret still constructs
    // (every other method keeps working); `createAppPasswordToken` itself
    // throws a clear, named error if it is missing when actually called,
    // rather than silently sending an unauthenticated request.
    this.enrollmentAdminToken = process.env.AUTHENTIK_ENROLLMENT_ADMIN_TOKEN;
    this.enrollmentClient = this.enrollmentAdminToken
      ? axios.create({
          baseURL: `${this.baseURL}/api/v3`,
          timeout: DEFAULT_FETCH_TIMEOUT_MS,
          headers: {
            'Authorization': `Bearer ${this.enrollmentAdminToken}`,
            'Content-Type': 'application/json'
          }
        })
      : null;
  }

  /**
   * Authentik scaling (Phase 1): the single composition point for every
   * Authentik call this service makes. Acquires a rate-limit token for the
   * given lane FIRST (outside the breaker, so a token-starvation wait never
   * trips it), THEN runs the call through the shared circuit breaker.
   *
   * `kind` selects the token lane:
   *   - 'read'           GET calls
   *   - 'write'          normal mutations (create/set/add/remove)
   *   - 'write_priority' urgent mutations (delete), matching the
   *                      write_priority queue-claim priority for deletes
   *
   * When the limiter flag is off, `authentikRequest.run` is a transparent
   * pass-through, so this is exactly the previous `circuitBreaker.execute`
   * behaviour plus an inert wrapper.
   *
   * @param {'read'|'write'|'write_priority'} kind
   * @param {() => Promise<*>} fn
   * @returns {Promise<*>}
   */
  _authentikCall(kind, fn) {
    return authentikRequest.run({ kind }, () => this.circuitBreaker.execute(fn));
  }

  // Create a user. Defaults to `type: 'internal'` (a human-representing
  // account) for every EXISTING caller (`routes/users.js`,
  // `RequestApprovalService.js`, `BulkImportService.js`), none of which
  // pass a `type` -- their behavior is unchanged.
  //
  // `DeviceEnrollmentService.createDevice` is the one caller that DOES
  // pass `type: 'service_account'` (device-management follow-up,
  // Team_Owned_Device / Authentik service-account type): a device has no
  // email, cannot interactively log in, and only ever authenticates via
  // the app-password token `createAppPasswordToken` mints for it below --
  // exactly the shape Authentik's `service_account` user type is for
  // (confirmed live against account.test.tak.nz: `POST /core/users/` with
  // `type: 'service_account'` succeeds, and `createAppPasswordToken`'s
  // `POST /core/tokens/` with `intent: 'app_password'` succeeds against
  // it identically to an `internal` user -- neither Authentik's
  // `TokenSerializer.validate` nor `TokenViewSet.perform_create` gates on
  // user type). This also means `getUsers()`'s `?type=internal` filter
  // below now excludes a NEWLY created device automatically, without
  // needing a local `is_team_device` cross-reference for it -- though
  // that local filter (`server/routes/users.js`) is deliberately KEPT
  // rather than removed, because it still correctly excludes any
  // Team_Owned_Device created before this change, which remains
  // `type: 'internal'` in Authentik until/unless a separate backfill
  // migrates it.
  async createUser(userData) {
    const response = await this._authentikCall('write', () =>
      this.client.post('/core/users/', {
        username: userData.username,
        name: userData.name,
        email: userData.email,
        is_active: true,
        type: userData.type || 'internal'
      })
    );
    return response.data;
  }


  // Activation (first sign-in) and re-invitation of an account: opens the
  // Activation_Window on the Authentik user and returns a one-time link.
  //
  // The user attribute `tak_activation_expires` (ISO 8601 time, 7 days) is what
  // Authentik's recovery flow (auth-infra, tak-flows.yaml) checks for a user who
  // has no authenticator yet: without an open window such a user is refused, so
  // a leftover link or an email-only password reset cannot create a first
  // password and authenticators for an account nobody invited. A user who already
  // has an authenticator must prove possession of one in the same flow, whatever
  // the window says.
  //
  // `POST /core/users/{id}/recovery/` returns a link to the brand's recovery
  // flow with a flow token that is valid for `ACTIVATION_LINK_HOURS` and is
  // used up the first time the flow runs. The link host comes from the host
  // this service calls, so AUTHENTIK_URL must be the public https address.
  //
  // The attribute is merged into the user's current attributes, never written
  // as a whole object (Authentik's PATCH replaces the whole `attributes` dict).
  async createActivationLink(userId) {
    const current = await this._authentikCall('read', () =>
      this.client.get(`/core/users/${userId}/`)
    );
    if (current.data?.is_superuser) {
      throw new AuthentikSuperuserTargetError(userId);
    }
    const windowExpiresAt = new Date(Date.now() + ACTIVATION_WINDOW_DAYS * 24 * 60 * 60 * 1000);
    const attributes = {
      ...(current.data?.attributes || {}),
      tak_activation_expires: windowExpiresAt.toISOString()
    };
    await this._authentikCall('write', () =>
      this.client.patch(`/core/users/${userId}/`, { attributes })
    );
    const response = await this._authentikCall('write', () =>
      this.client.post(`/core/users/${userId}/recovery/`, {
        token_duration: `hours=${ACTIVATION_LINK_HOURS}`
      })
    );
    const link = response.data?.link;
    if (!link) {
      throw new Error('Authentik did not return an activation link');
    }
    return { link, windowExpiresAt };
  }
  // Replaces the user's password with a random one that nobody knows. Part of an MFA reset: with the authenticators
  // gone, the old password alone would let whoever holds it sign in and enrol their own authenticator. The user sets a
  // new password through the activation link (the same flow as a first sign-in). Needs `reset_user_password` on the
  // Team Manager role. Reads the user first and refuses an Authentik superuser target (AuthentikSuperuserTargetError,
  // see the class comment above) -- this service never has a legitimate target that is one.
  async invalidateUserPassword(userId) {
    const current = await this._authentikCall('read', () =>
      this.client.get(`/core/users/${userId}/`)
    );
    if (current.data?.is_superuser) {
      throw new AuthentikSuperuserTargetError(userId);
    }
    const crypto = require('crypto');
    // 48 random bytes as base64url, plus one character of each class, so that any password policy is satisfied.
    const password = `${crypto.randomBytes(48).toString('base64url')}aA1!`;
    await this._authentikCall('write_priority', () =>
      this.client.post(`/core/users/${userId}/set_password/`, { password })
    );
  }
  // One user's authenticators, and whether Authentik's administrator sign-in rules apply to them (superuser).
  // `?user=` is the only thing that narrows the device list: without it Authentik answers with EVERY user's devices, so
  // anything but a positive numeric pk is refused here before a request is made. Never use
  // `/authenticators/admin/static/` to count recovery codes: its answer holds the codes themselves.
  async getUserAuthenticators(userId) {
    if (!/^[1-9]\d*$/.test(String(userId))) {
      throw new Error('A numeric Authentik user id is required to list authenticators');
    }
    const [devices, user] = await Promise.all([
      this._authentikCall('read', () =>
        this.client.get('/authenticators/admin/all/', { params: { user: userId } })
      ),
      this._authentikCall('read', () => this.client.get(`/core/users/${userId}/`))
    ]);
    if (!Array.isArray(devices.data)) {
      throw new Error('Authentik did not return a list of authenticators');
    }
    return { devices: devices.data, isSuperuser: user.data?.is_superuser === true };
  }

  // Reset of a user's MFA, after an administrator has checked who the person is (see MfaResetService).
  //
  // `GET /authenticators/admin/all/?user=<id>` lists every authenticator the caller may view for that user, of every
  // kind. (The per-kind endpoints, `/authenticators/admin/webauthn/` and so on, IGNORE a user filter and return the
  // devices of every user, which is why this one is used.) Each device is then deleted through the endpoint of its
  // kind. A device that was already gone (404) counts as deleted.
  //
  // Returns { removed: [{kind, id}], failed: [{kind, id, error}] }; it never throws for a single device, so the caller
  // can report a partial reset instead of losing track of what was removed.
  async removeUserAuthenticators(userId) {
    const list = await this._authentikCall('read', () =>
      this.client.get('/authenticators/admin/all/', { params: { user: userId } })
    );
    const KIND_BY_MODEL = {
      'authentik_stages_authenticator_webauthn.webauthndevice': 'webauthn',
      'authentik_stages_authenticator_totp.totpdevice': 'totp',
      'authentik_stages_authenticator_static.staticdevice': 'static'
    };
    const removed = [];
    const failed = [];
    for (const device of Array.isArray(list.data) ? list.data : []) {
      const kind = KIND_BY_MODEL[String(device.meta_model_name || '').toLowerCase()];
      if (!kind) {
        failed.push({ kind: device.meta_model_name, id: device.pk, error: 'unsupported authenticator kind' });
        continue;
      }
      try {
        await this._authentikCall('write_priority', () =>
          this.client.delete(`/authenticators/admin/${kind}/${device.pk}/`)
        );
        removed.push({ kind, id: device.pk });
      } catch (error) {
        if (error?.response?.status === 404) {
          removed.push({ kind, id: device.pk });
        } else {
          failed.push({ kind, id: device.pk, error: error?.message || String(error) });
        }
      }
    }
    return { removed, failed };
  }
  // Ends every session of the user, so a session that was open when the authenticators were removed does not survive.
  //
  // `GET /core/authenticated_sessions/` has no `user` filter (a `?user=` is silently ignored and every session comes
  // back), only `user__username`, so the username is read first. In the response `user` is the numeric pk, not an
  // object. The owner is checked on every row as well, so a filter that Authentik ignored can never end somebody
  // else's session. Returns the number of sessions ended.
  async endUserSessions(userId) {
    const user = await this._authentikCall('read', () =>
      this.client.get(`/core/users/${userId}/`)
    );
    const username = user.data?.username;
    if (!username) {
      throw new Error('Authentik did not return the username of the user');
    }
    let ended = 0;
    for (let page = 1; page <= 20; page += 1) {
      const response = await this._authentikCall('read', () =>
        this.client.get('/core/authenticated_sessions/', { params: { user__username: username, page, page_size: 100 } })
      );
      const results = response.data?.results || [];
      for (const session of results) {
        const ownerPk = session.user && typeof session.user === 'object' ? session.user.pk : session.user;
        if (String(ownerPk) !== String(userId)) {
          continue;
        }
        await this._authentikCall('write_priority', () =>
          this.client.delete(`/core/authenticated_sessions/${session.uuid}/`)
        );
        ended += 1;
      }
      if (!response.data?.pagination?.next) {
        break;
      }
    }
    return ended;
  }
  // Requirement 27 Criteria 5-7 (task 49.3): creates a short-lived
  // Authentik `app_password` token scoped to a specific user, for
  // rendering as an ATAK/iTAK enrollment QR code by
  // `DeviceEnrollmentService.generateEnrollmentQrCode`. Mirrors the
  // token-creation call already used by `enrollment-lambda`'s
  // `POST /api/v3/core/tokens/` request, per requirements.md's Req 27.5
  // wording.
  //
  // Authentik's `Token` model (confirmed against Authentik's published
  // OpenAPI schema, `IntentEnum`/`TokenRequest`) supports four `intent`
  // values -- `verification`, `api`, `recovery`, `app_password` -- and
  // accepts `expiring`/`expires` fields directly on creation (there is no
  // separate "app password" creation endpoint; `intent: 'app_password'`
  // on the same `/core/tokens/` resource is what distinguishes it). The
  // `identifier` must be unique and match `^[-a-zA-Z0-9_]+$`.
  //
  // Critically, the `Token`/`TokenRequest` schemas never expose the
  // plaintext key material on create, update, or list -- only a
  // dedicated `GET /core/tokens/{identifier}/view_key/` endpoint ("Return
  // token key and log access") returns it. So this method makes two
  // calls: create the token row, then immediately fetch its key.
  //
  // takserver-enrollment Requirement 3/15.1 Error Handling: if the FIRST
  // call (creating the token row) throws, nothing was created and
  // nothing needs compensating -- that rejection simply propagates.
  // If the SECOND call (fetching the key) throws AFTER the first
  // succeeded, a live `app_password` token now exists in Authentik that
  // this method will never return the key for and that no device will
  // ever receive. This module is the one that knows about both calls and
  // their shared `identifier`, so the compensation lives here: attempt a
  // `DELETE /core/tokens/{identifier}/` for that token, then rethrow the
  // ORIGINAL key-fetch error regardless of whether the delete succeeded.
  // This delete is licensed -- unlike the product's "never delete a
  // federated identity" rule, a token is a credential this application
  // minted seconds earlier, not an identity. On a FAILED delete, log the
  // token IDENTIFIER (never a key, since none was ever obtained) at
  // `error` and leave it to expire naturally within its
  // `expiresInMinutes` cap -- no further compensation attempt.
  //
  // Least-privilege-token follow-up: uses `this.enrollmentClient` (the
  // isolated superuser-token client, see the constructor) rather than
  // `this.client`. This is the ONE method in this file that does -- every
  // other method above and below keeps using the least-privilege
  // `AUTHENTIK_API_TOKEN` client. Throws a named, actionable error rather
  // than sending an unauthenticated request when
  // `AUTHENTIK_ENROLLMENT_ADMIN_TOKEN` was never configured.
  //
  // @param {number} userId - the Authentik user's `pk` the token is
  //   scoped to (Requirement 27.5: "scoped to that device's Authentik
  //   user").
  // @param {{identifier: string, expiresInMinutes: number}} options
  // @returns {Promise<{identifier: string, expires: string, key: string}>}
  async createAppPasswordToken(userId, { identifier, expiresInMinutes }) {
    if (!this.enrollmentClient) {
      throw new Error(
        'AUTHENTIK_ENROLLMENT_ADMIN_TOKEN is not configured; device enrollment cannot mint an ' +
        'app-password token for another user with the least-privilege AUTHENTIK_API_TOKEN alone ' +
        '(Authentik forces POST /core/tokens/ to be owned by the caller for any non-superuser token).'
      );
    }

    const expires = new Date(Date.now() + expiresInMinutes * 60 * 1000).toISOString();

    const createResponse = await this._authentikCall('write', () =>
      this.enrollmentClient.post('/core/tokens/', {
        identifier,
        intent: 'app_password',
        user: userId,
        expiring: true,
        expires
      })
    );

    let keyResponse;
    try {
      keyResponse = await this._authentikCall('read', () =>
        this.enrollmentClient.get(`/core/tokens/${encodeURIComponent(identifier)}/view_key/`)
      );
    } catch (keyFetchError) {
      try {
        await this._authentikCall('write', () =>
          this.enrollmentClient.delete(`/core/tokens/${encodeURIComponent(identifier)}/`)
        );
      } catch (deleteError) {
        logger.error(
          { err: deleteError, identifier },
          'Enrollment token created but its key fetch failed, and the compensating delete also failed; ' +
          'it will expire naturally within its configured lifetime'
        );
      }
      throw keyFetchError;
    }

    return {
      identifier: createResponse.data.identifier,
      expires: createResponse.data.expires,
      key: keyResponse.data.key
    };
  }

  // Get all users (excluding service accounts)
  //
  // Requirement 11.4: `GET /api/users` applies the shared `paginationParams`
  // middleware and needs to scope its underlying Authentik fetch to just the
  // requested page, rather than fetching Authentik's entire user list on
  // every request regardless of the page actually being displayed.
  //
  // Option (b) from the task 31.6 write-up was chosen over in-memory
  // slicing of a full fetch: Authentik's `/core/users/` endpoint already
  // supports `page`/`page_size` query parameters (the same Authentik-side
  // pagination mechanism `authentikSync.js` already relies on for its
  // group-list fetch), so passing them through here reduces Authentik API
  // load in addition to bounding the response payload -- this is a clean,
  // low-risk change because `GET /api/users` is currently the only caller
  // of this method in the codebase.
  //
  // Called with no arguments (`page`/`pageSize` both undefined), this
  // method preserves its original full-fetch behavior exactly: a plain
  // array of every internal user, with no `page`/`page_size` query
  // parameter sent to Authentik at all. This keeps any future,
  // currently-nonexistent caller that depends on the pre-pagination
  // contract unaffected.
  //
  // Called with a `page` and/or `pageSize`, it maps them onto Authentik's
  // own `page`/`page_size` parameters and returns `{ results, count }`,
  // where `count` is Authentik's total-matching-record count (for the
  // `type=internal` filter) taken from its pagination envelope, so the
  // caller can report a `total` independent of the current page.
  //
  // Bugfix: `ordering=pk` on both branches -- Authentik's default
  // ordering for `/core/users/` is alphabetical by username, which is
  // NOT stable across a page boundary while accounts are being
  // concurrently created/renamed elsewhere (e.g. a bulk CSV import
  // racing against a request to this same endpoint). Without a stable
  // sort key, a user can shift position between the time page N and
  // page N+1 are fetched and be silently duplicated or skipped. `pk` is
  // immutable once assigned, so this call always sees a consistent
  // ordering regardless of concurrent writes elsewhere.
  // `search` (Requirement: server-side search for the paginated /users
  // list, needed once the list is bounded to a page instead of fetched in
  // full): Authentik's `GET /core/users/` accepts a `search` query param
  // that matches a substring against username/name/email server-side
  // (confirmed live against account.test.tak.nz -- `search=reynolds`
  // returned both `rachel.reynolds@tak.nz` and `rose.reynolds@tak.nz`).
  // Passed via axios's `params` object, not string-interpolated into the
  // URL, so it is correctly percent-encoded regardless of content (a
  // space, `&`, or non-ASCII character in a search term must not corrupt
  // the query string or be interpreted as an extra parameter). Absent
  // entirely (not even an empty string) when no search term is supplied,
  // matching how `page`/`page_size` are already omitted from the
  // unpaginated branch below.
  async getUsers({ page, pageSize, search } = {}) {
    if (page === undefined && pageSize === undefined) {
      const response = await this._authentikCall('read', () =>
        this.client.get('/core/users/', { params: { type: 'internal', ordering: 'pk', ...(search ? { search } : {}) } })
      );
      return response.data.results;
    }

    const resolvedPage = page || 1;
    const resolvedPageSize = pageSize || 50;
    const response = await this._authentikCall('read', () =>
      this.client.get('/core/users/', {
        params: {
          type: 'internal',
          ordering: 'pk',
          page: resolvedPage,
          page_size: resolvedPageSize,
          ...(search ? { search } : {})
        }
      })
    );
    return {
      results: response.data.results,
      count: response.data.pagination?.count ?? response.data.results.length
    };
  }

  // Get user by username
  async getUserByUsername(username) {
    const response = await this._authentikCall('read', () => this.client.get(`/core/users/?username=${encodeURIComponent(username)}`));
    return response.data.results[0] || null;
  }

  // Create LDAP group for channel
  async createGroup(groupData) {
    const response = await this._authentikCall('write', () =>
      this.client.post('/core/groups/', {
        name: groupData.name,
        attributes: {
          description: groupData.description
        }
      })
    );
    return response.data;
  }

  // Add user to group
  async addUserToGroup(groupId, userId) {
    await this._authentikCall('write', () =>
      this.client.post(`/core/groups/${groupId}/add_user/`, {
        pk: userId
      })
    );
  }

  // Remove user from group
  async removeUserFromGroup(groupId, userId) {
    await this._authentikCall('write', () =>
      this.client.post(`/core/groups/${groupId}/remove_user/`, {
        pk: userId
      })
    );
  }

  // Get group by name
  async getGroupByName(name) {
    const encodedName = encodeURIComponent(name);
    const response = await this._authentikCall('read', () => this.client.get(`/core/groups/?name=${encodedName}`));
    return response.data.results[0] || null;
  }

  // List every Authentik group, following Authentik's page-NUMBER
  // pagination envelope (`response.data.pagination.next` is a page number,
  // not a URL -- the same shape `authentikSync.js` relies on). Used by the
  // orphaned-team-group cleanup script (`scripts/cleanup-orphaned-team-groups.js`)
  // to reconcile Authentik's group list against the local `channels` group
  // ids. Returns a flat array of `{ pk, name, ... }` group objects.
  async getAllGroups({ pageSize = 100 } = {}) {
    const groups = [];
    let page = 1;
    let hasMorePages = true;
    while (hasMorePages) {
      const response = await this._authentikCall('read', () =>
        this.client.get(`/core/groups/?page=${page}&page_size=${pageSize}`)
      );
      const results = response.data.results || [];
      groups.push(...results);
      if (response.data.pagination && response.data.pagination.next) {
        page = response.data.pagination.next;
      } else {
        hasMorePages = false;
      }
    }
    return groups;
  }

  // Rename an Authentik group in place by its `pk`. Sends ONLY `name`: a
  // PATCH with no `attributes`/`users` key leaves both untouched, so this
  // can never wipe a group's attributes or membership (contrast the
  // whole-dict replacement semantics of PATCHing `attributes`). Used by
  // `scripts/rename-bch-groups-to-broadcast.js`. A 404 propagates -- unlike
  // `deleteGroup`, a missing group is not a satisfied rename.
  async renameGroup(groupId, name) {
    await this._authentikCall('write', () =>
      this.client.patch(`/core/groups/${encodeURIComponent(groupId)}/`, { name })
    );
  }

  // Delete an Authentik group by its `pk`. A 404 (group already absent) is
  // treated as a satisfied delete rather than an error, matching the
  // Sync_Worker's `removeTeamChannelGroup` idempotent-delete convention.
  // Any other non-success status propagates as a thrown error.
  async deleteGroup(groupId) {
    try {
      await this._authentikCall('write_priority', () =>
        this.client.delete(`/core/groups/${encodeURIComponent(groupId)}/`)
      );
    } catch (error) {
      if (error?.response?.status === 404) {
        return;
      }
      throw error;
    }
  }
}

module.exports = new AuthentikService();
module.exports.AuthentikSuperuserTargetError = AuthentikSuperuserTargetError;