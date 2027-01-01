import axios from 'axios';
import { isPublicOnlyPath } from '../utils/publicPaths';
import { captureReturnPath } from '../utils/returnPath';

// --- Backend base URL configuration (Requirements 2.1, 2.2, 2.3, 2.7, 2.8) ---
//
// The backend base URL is derived from a single configurable source,
// `VITE_API_BASE_URL`, defaulting to the same-origin relative path ('')
// when unset. It is validated once at module load so a misconfigured value
// can never silently be used to construct login/API URLs.
//
// Validation approach: `new URL(value, window.location.origin)` succeeds
// for almost any non-empty string (it happily resolves "not a url" into
// "http://origin/not a url"), so using it alone would make the "invalid"
// branch unreachable and the check meaningless. Instead:
//   - '' (unset) is always valid -> same-origin relative path.
//   - A value starting with http:// or https:// must be a fully valid
//     absolute URL per the native URL parser.
//   - A value containing a "scheme://" prefix that is NOT http(s) (e.g.
//     "javascript://", "ftp://") is rejected outright.
//   - A value containing whitespace/control characters is rejected, since
//     that can never be a legitimate absolute URL or relative path base.
//   - Anything else is treated as a relative path base and must still
//     parse via `new URL(value, window.location.origin)`.
const rawBase = import.meta.env.VITE_API_BASE_URL ?? '';

export function isValidBaseUrl(value) {
  if (value === '') {
    return true;
  }
  if (/\s/.test(value)) {
    return false;
  }
  if (/^https?:\/\//i.test(value)) {
    try {
      new URL(value);
      return true;
    } catch {
      return false;
    }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    // A non-http(s) scheme (javascript:, ftp:, data:, etc.) is never a valid
    // backend base URL.
    return false;
  }
  try {
    new URL(value, window.location.origin);
    return true;
  } catch {
    return false;
  }
}

let validatedBase = '';
try {
  if (!isValidBaseUrl(rawBase)) {
    throw new Error(
      `VITE_API_BASE_URL is not a syntactically valid absolute URL or relative path: "${rawBase}"`
    );
  }
  validatedBase = rawBase;
} catch (err) {
  // Requirement 2.7: log a descriptive error and do NOT attempt to construct
  // login/API URLs from the invalid value. Fall back to a safe same-origin
  // default so the app doesn't completely break.
  console.error('[api] Invalid backend base URL configuration:', err.message);
  validatedBase = '';
}
// Requirement 2.8: when the value is valid, no error is logged and
// `validatedBase` is used as-is below.

function joinBaseAndPath(base, path) {
  if (!base) {
    return path;
  }
  return `${base.replace(/\/+$/, '')}${path}`;
}

const apiOrigin = (() => {
  try {
    return new URL(validatedBase || window.location.origin, window.location.origin).origin;
  } catch {
    return window.location.origin;
  }
})();

const api = axios.create({
  baseURL: joinBaseAndPath(validatedBase, '/api'),
  withCredentials: true,
  headers: {
    'Content-Type': 'application/json',
  },
});

// Whether a 401 response, observed while the browser is at `pathname`,
// should force-navigate to /login. Exported as a standalone pure function
// (rather than inlined in the interceptor below) so its exclusion logic
// can be unit tested directly without needing to simulate a full axios
// error/response cycle.
//
// Exclusions, to avoid an endless redirect loop: never force-navigate
// away from a page that's intentionally usable by an anonymous visitor
// (/request-access -- see utils/publicPaths.js), and never force-navigate
// when already on /login itself (a 401 there is expected/normal, not a
// session that just expired mid-use).
export function shouldRedirectToLogin(status, pathname) {
  return status === 401 && pathname !== '/login' && !isPublicOnlyPath(pathname);
}

// Handle auth errors. Auth state now lives in an httpOnly cookie the client
// can never read/write directly, so there is no localStorage token to clear
// here; on a 401 we simply redirect to the login page (subject to the
// exclusions in shouldRedirectToLogin above).
api.interceptors.response.use(
  (response) => response,
  (error) => {
    if (shouldRedirectToLogin(error.response?.status, window.location.pathname)) {
      window.location.href = '/login';
    }
    return Promise.reject(error);
  }
);

export const authAPI = {
  login: () => {
    // Capture where the user currently is BEFORE leaving for Authentik, so a
    // deep link (e.g. the Downloads QR that opens /downloads) returns there
    // after login instead of the server callback's fixed /dashboard. The
    // server callback can't know the intended path; App.jsx reads this back
    // once a session is established (see consumeReturnPath). captureReturnPath
    // itself ignores non-returnable locations (/dashboard, /login, ...), so
    // this is safe to call unconditionally here.
    if (typeof window !== 'undefined') {
      captureReturnPath(window.location.pathname + window.location.search);
    }
    window.open(joinBaseAndPath(validatedBase, '/api/auth/login'), '_self');
  },
  silentLogin: () => {
    return new Promise((resolve, reject) => {
      // Open small popup window for silent auth check
      const popup = window.open(
        joinBaseAndPath(validatedBase, '/api/auth/silent'),
        'silent-auth',
        'width=1,height=1,left=-1000,top=-1000'
      )

      // Requirement 2.6: if the popup doesn't deliver a postMessage response
      // within 5 seconds, close it, stop listening for a (now-stale) message,
      // and fall back to the standard interactive login flow ourselves so
      // callers don't each need to re-implement that fallback on rejection.
      const timeout = setTimeout(() => {
        popup?.close()
        window.removeEventListener('message', handler)
        reject(new Error('Silent login timeout'))
        authAPI.login()
      }, 5000)

      function handler(event) {
        // Requirement 2.5: discard any message whose origin doesn't match
        // the configured backend base URL's origin, without trusting
        // event.data in any way, before doing anything else.
        if (event.origin !== apiOrigin) return

        clearTimeout(timeout)
        popup?.close()
        window.removeEventListener('message', handler)

        if (event.data.success) {
          window.location.href = event.data.redirectUrl
          resolve()
        } else {
          // The popup responded, but there was no valid session. This is
          // distinct from the timeout case (Requirement 2.6 only mandates
          // the interactive-login fallback when no response arrives at
          // all), so this path stays a plain rejection for the caller to
          // handle (e.g. by showing the login page).
          reject(new Error('No valid session'))
        }
      }

      window.addEventListener('message', handler)
    })
  },
  logout: () => api.post('/auth/logout'),
  getProfile: () => api.get('/auth/me'),
};

export const teamsAPI = {
  // params: { page?, pageSize? } -- optional pagination query params for
  // the admin "all teams" branch of GET /teams/my-teams (see
  // server/routes/teams.js); omitted entirely for existing callers that
  // don't need pagination (Teams.jsx, TeamDetail.jsx), matching the
  // regular-user branch which ignores pagination anyway.
  getMyTeams: (params = {}) => api.get('/teams/my-teams', { params }),
  // Fetches the caller's ENTIRE team list, following the server's
  // pagination across as many pages as needed, and resolves to a flat
  // array of team rows (NOT an axios response).
  //
  // Why this exists: the admin "all teams" branch of GET /teams/my-teams
  // is paginated and hard-capped at MAX_PAGE_SIZE (200,
  // server/middleware/pagination.js). Any consumer that reconstructs the
  // hierarchy client-side by walking parent_team_id -- the Orgs & Teams
  // overview tree (Teams.jsx) and the Team-detail Display_Name /
  // depth / parent-dropdown logic (TeamDetail.jsx) -- needs EVERY team,
  // or a team whose ancestor didn't fit in the first 200 rows is silently
  // mis-rooted (empty tree) or falls back to the WRONG label (e.g.
  // "BAYO - Edgecumbe" using the immediate parent's prefix instead of
  // "FENZ - Edgecumbe" using the root Organisation's). A single 200-row
  // request could never satisfy a real org larger than 200 teams; this
  // loops using the response's own pagination.total.
  //
  // The regular-user branch returns its whole org-scoped, visibility-
  // filtered set in one unpaginated response (no `pagination` field);
  // this handles that too -- with no pagination metadata the loop stops
  // after page 1.
  getAllMyTeams: async () => {
    const PAGE_SIZE = 200 // server's MAX_PAGE_SIZE (server/middleware/pagination.js)
    const first = await api.get('/teams/my-teams', { params: { page: 1, pageSize: PAGE_SIZE } })
    let teams = first.data.teams || []
    const total = first.data.pagination?.total
    if (!Number.isInteger(total) || teams.length >= total) {
      return teams
    }
    const totalPages = Math.ceil(total / PAGE_SIZE)
    const rest = await Promise.all(
      Array.from({ length: totalPages - 1 }, (_, i) =>
        api.get('/teams/my-teams', { params: { page: i + 2, pageSize: PAGE_SIZE } })
      )
    )
    for (const response of rest) {
      teams = teams.concat(response.data.teams || [])
    }
    return teams
  },
  create: (data) => api.post('/teams', data),
  update: (id, data) => api.put(`/teams/${id}`, data),
  getById: (id) => api.get(`/teams/${id}`),
  addMember: (teamId, data) => api.post(`/teams/${teamId}/members`, data),
  getHierarchy: (id) => api.get(`/teams/${id}/hierarchy`),
  getSubTeams: (id) => api.get(`/teams/${id}/sub-teams`),
  delete: (id) => api.delete(`/teams/${id}`),
  getCallsignLevelOptions: (id) => api.get(`/teams/${id}/callsign-level-options`),
  updateMember: (teamId, userId, data) => api.patch(`/teams/${teamId}/members/${userId}`, data),
  // region-channel-tiers: Global_Manager-only, Organisation-only. data:
  // { responseChannelAccess?, coordinationChannelAccess? } -- deliberately a
  // SEPARATE endpoint from `update()` above (server/routes/teams.js's
  // `team:channel_access:manage` permission has no Team_Admin fallback,
  // unlike `team:update`).
  updateChannelAccess: (id, data) => api.put(`/teams/${id}/channel-access`, data),
};

export const bulkImportAPI = {
  // Bugfix (bulk team import gave no feedback while uploading/
  // processing a large CSV -- an 82-row file took ~30 seconds server-
  // side with nothing on screen but a static "Uploading..." label):
  // `onUploadProgress` is an OPTIONAL axios progress-event callback
  // (`(progressEvent) => void`, called with `.loaded`/`.total` as the
  // upload's bytes stream to the server), wired straight through to
  // axios's own native `onUploadProgress` config option -- no polling,
  // no server change, since axios/XHR already tracks this for any
  // request body. This only covers the UPLOAD phase (the browser
  // pushing the file's bytes); the server's own multi-second per-row
  // processing that follows has no equivalent progress signal today (a
  // regular request/response, not a stream) -- see Admin.jsx's
  // indeterminate "still working" indicator for that phase.
  importTeams: (formData, onUploadProgress) => api.post('/bulk-import/teams', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
    ...(onUploadProgress ? { onUploadProgress } : {})
  }),
  // CSV user import: formData carries `csv` and,
  // optionally, `teamId` (a team-scoped upload's fixed target team,
  // used as a fallback for any row whose own `teamId` column is blank)
  // -- a caller reads and appends these fields, this wrapper does not
  // build the FormData itself, matching importTeams's own convention.
  // Read-only: makes no Authentik call and no DB write.
  previewUsers: (formData) => api.post('/bulk-import/users/preview', formData, { headers: { 'Content-Type': 'multipart/form-data' } }),
  // Same formData shape as previewUsers, plus an optional `rowNumbers`
  // field (a JSON-encoded array of 1-based row numbers from a prior
  // previewUsers response) so a caller commits exactly the rows an
  // operator approved, re-uploading the identical file.
  importUsers: (formData) => api.post('/bulk-import/users', formData, { headers: { 'Content-Type': 'multipart/form-data' } }),
};

export const usersAPI = {
  // Pagination follow-up: accepts { page, pageSize, search }, mirroring
  // `devicesAPI.getAll`'s own shape -- `stripEmptyParams` drops an absent
  // page/pageSize/search rather than sending it as a literal empty
  // string/undefined, so a caller that omits all three still gets the
  // server's own page-1/pageSize-50/no-search defaults.
  getAll: (params = {}) => api.get('/users', { params: stripEmptyParams(params) }),
  // Bugfix (Admin page's inaccurate "Total Users" stat): an exact,
  // unpaginated count excluding ignored-prefix accounts and Team_Owned_Devices.
  getCount: () => api.get('/users/count'),
  // Accounts due a reminder or suspension for inactivity (Global_Manager-only): one page of them, and the address of
  // the same list as a CSV, which the browser downloads directly.
  getInactive: (params = {}) => api.get('/users/inactivity', { params: stripEmptyParams(params) }),
  buildInactivityReportUrl: () => joinBaseAndPath(validatedBase, '/api/users/inactivity-report'),
  getMe: () => api.get('/users/me'),
  getMyAuthenticators: () => api.get('/users/me/authenticators'),
  search: (query) => api.get(`/users/search?q=${query}`),
  getAvailable: (search) => api.get(`/users/available${search ? `?search=${encodeURIComponent(search)}` : ''}`),
  // `callsignSuffix` is optional: omitted (or empty) lets the server compute
  // the Organisation's default, and is rejected with 400 when the
  // Organisation's `callsign_name_format` is `user_defined`. Trailing so
  // existing 5-argument call sites keep working unchanged.
  createAndAdd: (email, firstName, lastName, teamId, role, callsignSuffix) =>
    api.post('/users/create-and-add', { email, firstName, lastName, teamId, role, callsignSuffix }),
  // Advisory pre-submit check for the Callsign_Suffix a new team member would
  // be given. data: { teamId, firstName, lastName, callsignSuffix? }. Resolves
  // 200 with { suffix: string|null, required: boolean, conflict: { value,
  // message }|null } -- `suffix` is the value the server would store,
  // `required` is true only when the Organisation's format is `user_defined`
  // and no suffix was supplied, and `conflict` is non-null when the resolved
  // value collides case-insensitively with an existing member of that team.
  previewCallsignSuffix: (data) => api.post('/users/callsign-suffix-preview', data),
  // `firstName`/`lastName`/`callsignSuffix` are optional corrections
  // reviewed on the "Add Existing User" tab -- this is the step that
  // turns a user who exists only in Authentik into a TAK Team Manager
  // -managed user, so a correction made here PERSISTS to the user's
  // account (not just this one team add). Omitted (or unchanged)
  // preserves the server's pre-existing behavior exactly.
  addToTeam: (userId, teamId, corrections = {}) =>
    api.post('/users/add-to-team', { userId, teamId, ...corrections }),
  removeFromTeam: (userId, teamId) => api.delete(`/users/remove-from-team/${userId}`, { data: { teamId } }),
  resendWelcome: (userId, teamId) => api.post(`/users/${userId}/resend-welcome`, { teamId }),
  resetMfa: (userId, identityConfirmed) => api.post(`/users/${userId}/reset-mfa`, { identityConfirmed }),
  // data: { targetTeamId, justification?, callsignSuffix? }. Resolves 200 with
  // { status: 'completed', ... } when the caller administers both sides, or 202
  // with { status: 'pending_approval', ... } when the move needs the other
  // team's approval; 400/403/404/409 reject with { error } in the body.
  transfer: (userId, data) => api.post(`/users/${userId}/transfer`, data),
  // account-lifecycle-management Requirement 1: suspend/unsuspend an
  // account (human member or Team_Owned_Device). Resolves 200 with
  // { userId, accountStatus }; 400 with { error } naming the account's
  // current status when the transition isn't valid from it (e.g.
  // suspending an already-suspended or orphaned account); 404 when
  // `userId` names no account.
  suspendAccount: (userId) => api.post(`/users/${userId}/suspend`),
  unsuspendAccount: (userId) => api.post(`/users/${userId}/unsuspend`),

  // Orgs & Teams multi-select bulk actions. Every one of these resolves
  // 200 with { successCount, failureCount, results: [{userId, success,
  // error?, ...}] } -- one row's failure never affects any other row's
  // outcome, mirroring `bulkImportAPI`'s own per-row result shape. The
  // caller is expected to have already screened eligibility client-side
  // (see the Members tab's pre-screen before opening any bulk-confirm
  // dialog); the server re-validates per row regardless, so a stale
  // client-side screen still surfaces as a per-row failure rather than
  // a false success.
  bulkSuspend: (userIds) => api.post('/users/bulk-suspend', { userIds }),
  bulkUnsuspend: (userIds) => api.post('/users/bulk-unsuspend', { userIds }),
  bulkResendWelcome: (userIds, teamId) => api.post('/users/bulk-resend-welcome', { userIds, teamId }),
  // data: { targetTeamId, justification?, callsignSuffix? } -- same
  // shape as the single-item `transfer` call above, applied to every id
  // in `userIds`. A row that lands on the Dual_Admin path is completed
  // immediately; a row that needs approval creates its own pending
  // Transfer_Request -- the two outcomes are distinguished per-row via
  // each result's own `status` field, not a batch-wide status.
  bulkTransfer: (userIds, data) => api.post('/users/bulk-transfer', { userIds, ...data }),
  // Global_Manager-only for the ENTIRE batch (matching `removeFromTeam`'s
  // own Global_Manager-only, resolver-less authorization) -- a
  // non-Global_Manager caller is rejected outright with 403 before any
  // row is read, never a per-row failure the way the other bulk actions
  // report an authorization denial.
  bulkRemoveFromTeam: (userIds, teamId) => api.post('/users/bulk-remove-from-team', { userIds, teamId }),
};

export const channelsAPI = {
  getByTeam: (teamId) => api.get(`/channels/team/${teamId}`),
  getDescriptions: () => api.get('/channels/descriptions'),
  create: (data) => api.post('/channels', data),
  // Bugfix (Create Custom Channel dialog had no way to set a
  // description at creation time -- only via the later "Edit channel"
  // action): `description` is optional (a caller that omits it, or
  // passes an empty string, gets the server's own generated default).
  createCustom: (teamId, customSuffix, memberPermissions, description) => 
    api.post('/channels/custom', { teamId, customSuffix, memberPermissions, description }),
  addMember: (channelId, data) => api.post(`/channels/${channelId}/members`, data),
  removeMember: (channelId, userId) => api.delete(`/channels/${channelId}/members/${userId}`),
  getMembers: (channelId) => api.get(`/channels/${channelId}/members`),
  // Bugfix (Channels tab has no edit action, and no way to add/edit a
  // custom channel's Authentik/LDAP description): updates a CUSTOM
  // channel's description (server-side rejects a primary/team channel
  // with a 404 -- that one has no standalone edit path of its own).
  update: (channelId, data) => api.put(`/channels/${channelId}`, data),
  // Bugfix (Channels tab had no delete-channel action): deletes a
  // CUSTOM channel (server-side rejects a primary/team channel with a
  // 404 -- that one has no standalone delete path of its own).
  delete: (channelId) => api.delete(`/channels/${channelId}`),
};

export const requestsAPI = {
  submitTeamAccess: (data) => api.post('/requests/team-access', data),
  getPending: () => api.get('/requests/pending'),
  approveRequest: (requestId, data) => api.post(`/requests/${requestId}/approve`, data),
  denyRequest: (requestId, data) => api.post(`/requests/${requestId}/deny`, data),
};

export const configAPI = {
  getPublic: () => api.get('/config/public'),
  getAll: () => api.get('/config/all'),
  getColorMappings: () => api.get('/config/color-mappings'),
  update: (key, data) => api.put(`/config/${key}`, data),
};

// Offline map downloads (server/routes/offlineMaps.js). `list()` is also the
// feature-reachability probe: a 200 with { maps } means the feature is on and
// permitted, a 404 means it's off (router not mounted). `getUrl(id)` mints a
// short-lived presigned S3 download URL for one catalog id.
export const offlineMapsAPI = {
  list: () => api.get('/offline-maps'),
  getUrl: (id) => api.get(`/offline-maps/${encodeURIComponent(id)}/url`),
  // Desktop->phone handoff: a server-generated QR (data URL) encoding the
  // canonical /downloads page URL. Fetched lazily when the user opens the
  // QR panel, so it isn't generated on every catalog list.
  getQr: () => api.get('/offline-maps/qr'),
};

// GET /api (bare root, server/routes/version.js): the running version,
// shown at the bottom of the left-hand nav (Layout.jsx).
export const versionAPI = {
  get: () => api.get('/'),
};

export const syncAPI = {
  getStatus: () => api.get('/sync/status'),
  triggerUserSync: () => api.post('/sync/users'),
};

// Overseas deployments (server/routes/deployments.js). Every call answers 404 while the feature is off; `nav` is
// also the probe the menu uses.
export const deploymentsAPI = {
  overview: () => api.get('/deployments'),
  nav: () => api.get('/deployments/nav'),
  detail: (id) => api.get(`/deployments/${id}`),
  options: () => api.get('/deployments/options'),
  create: (data) => api.post('/deployments', data),
  seedStanding: () => api.post('/deployments/seed-standing'),
  update: (id, data) => api.patch(`/deployments/${id}`, data),
  end: (id) => api.post(`/deployments/${id}/end`),
  invite: (id, teamId) => api.post(`/deployments/${id}/organisations`, { teamId }),
  removeOrganisation: (id, teamId) => api.delete(`/deployments/${id}/organisations/${teamId}`),
  setEndDate: (id, teamId, endsAt) => api.patch(`/deployments/${id}/organisations/${teamId}`, { endsAt }),
  candidates: (id, organisationId) => api.get(`/deployments/${id}/candidates`, { params: { organisationId } }),
  addAddition: (id, data) => api.post(`/deployments/${id}/additions`, data),
  removeAddition: (id, additionId) => api.delete(`/deployments/${id}/additions/${additionId}`),
  requests: () => api.get('/deployments/requests'),
  requestToJoin: (id, type) => api.post(`/deployments/${id}/requests`, { type }),
  withdrawRequest: (id, type) => api.delete(`/deployments/${id}/requests/${type}`),
  leave: (id) => api.delete(`/deployments/${id}/me`),
  approveRequest: (requestId) => api.post(`/deployments/requests/${requestId}/approve`),
  declineRequest: (requestId) => api.post(`/deployments/requests/${requestId}/decline`),
};

export const jointChannelsAPI = {
  overview: () => api.get('/joint-channels'),
  nav: () => api.get('/joint-channels/nav'),
  detail: (id) => api.get(`/joint-channels/${id}`),
  options: () => api.get('/joint-channels/options'),
  create: (data) => api.post('/joint-channels', data),
  update: (id, data) => api.patch(`/joint-channels/${id}`, data),
  end: (id) => api.post(`/joint-channels/${id}/end`),
  invite: (id, teamId) => api.post(`/joint-channels/${id}/invitations`, { teamId }),
  withdrawInvitation: (id, invitationId) => api.delete(`/joint-channels/${id}/invitations/${invitationId}`),
  removeOrganisation: (id, teamId) => api.delete(`/joint-channels/${id}/organisations/${teamId}`),
  candidates: (id, organisationId) => api.get(`/joint-channels/${id}/candidates`, { params: { organisationId } }),
  addAddition: (id, data) => api.post(`/joint-channels/${id}/additions`, data),
  removeAddition: (id, additionId) => api.delete(`/joint-channels/${id}/additions/${additionId}`),
  approvals: () => api.get('/joint-channels/approvals'),
  approve: (invitationId, organisationId) => api.post(`/joint-channels/approvals/${invitationId}/approve`, { organisationId }),
  decline: (invitationId, organisationId) => api.post(`/joint-channels/approvals/${invitationId}/decline`, { organisationId }),
};

export const globalChannelsAPI = {
  getBchChannels: () => api.get('/global-channels/bch'),
  getRegionChannels: () => api.get('/global-channels/region'),
  createBchChannel: (data) => api.post('/global-channels/bch', data),
  createRegionChannel: (data) => api.post('/global-channels/region', data),
  updateBchChannel: (channelId, data) => api.put(`/global-channels/bch/${channelId}`, data),
  updateRegionChannel: (channelId, data) => api.put(`/global-channels/region/${channelId}`, data),
  getBchCredentials: (channelId) => api.get(`/global-channels/bch/${channelId}/credentials`),
  // Bugfix (collision/takeover risk): the "Add Service Account" dialog's
  // live pre-submit check -- lets the client show a name collision
  // BEFORE the admin clicks "Add Service Account". `channelId` is
  // optional (omitted when checking availability for a brand-new
  // channel that has no id yet).
  checkServiceAccountAvailability: (username, channelId) => api.get('/global-channels/bch/service-account-availability', {
    params: channelId ? { username, channelId } : { username }
  }),
  // Bugfix (a BCH/UTL channel imported via "Sync Existing Channels" has
  // no service account; and the "Add Service Account" dialog):
  // provisions one for a channel that doesn't already have one.
  // `username` is optional -- omitted for the automatic
  // "no service account at all" case (server derives the default from
  // the channel name), supplied for the Add Service Account dialog's
  // admin-chosen name.
  provisionServiceAccount: (channelId, username) => api.post(`/global-channels/bch/${channelId}/provision-service-account`, username ? { username } : {}),
  // Bugfix (BCH credentials modal: "cycle the password"): rotates an
  // EXISTING service account's password.
  rotateServiceAccountPassword: (channelId) => api.post(`/global-channels/bch/${channelId}/rotate-password`),
  // Bugfix (BCH credentials modal: "delete the service account"):
  // removes the service account entirely (the channel and its read/write
  // groups are untouched).
  deleteServiceAccount: (channelId) => api.delete(`/global-channels/bch/${channelId}/service-account`),
  assignAllUsers: () => api.post('/global-channels/assign-all-users'),
  deleteChannel: (channelType, channelId) => api.delete(`/global-channels/${channelType}/${channelId}`),
  syncExistingChannels: () => api.post('/global-channels/sync-existing'),
  // region-channel-tiers: seeds the standard 37-channel Response/Coordination
  // set (16 regions x 2 tiers + Chatham Islands x 2 tiers + 3 National
  // coordination-only) -- see server/services/GlobalChannelService.
  // seedRegionChannels's own doc comment.
  seedRegionChannels: () => api.post('/global-channels/seed-regions'),
  // region-channel-tiers (bugfix): backs the "hide Seed button once
  // complete" UI check.
  getRegionSeedStatus: () => api.get('/global-channels/region/seed-status'),
};

// Removes any filter key whose value is '', null, or undefined, so an
// unset filter field is never sent to the server at all. This matters
// because axios's `params` serialization does NOT omit empty strings --
// `{ userId: '' }` is sent as the literal querystring `userId=` (present,
// just empty), not left off entirely. The server's `express-validator`
// `.optional()` chains (see server/routes/auditLogs.js) only skip
// validation when a field is fully ABSENT from the querystring; an
// empty-but-present value still runs through `.isInt()`/`.isISO8601()`
// and fails, producing a 400. Both `getAuditLogs` and `buildExportUrl`
// below must filter through this before handing filters to axios/
// URLSearchParams, so this one fix cannot be bypassed by a future caller
// that forgets to filter itself.
function stripEmptyParams(params = {}) {
  return Object.fromEntries(
    Object.entries(params).filter(([, v]) => v !== '' && v != null)
  );
}

export const auditLogsAPI = {
  // filters: { userId?, action?, resourceType?, teamId?, startDate?, endDate? }
  // pageParams: { page, pageSize }
  getAuditLogs: (filters = {}, pageParams = {}) =>
    api.get('/audit-logs', { params: stripEmptyParams({ ...filters, ...pageParams }) }),

  // Builds the absolute export URL (including the same base-URL handling
  // used by authAPI.login()) rather than making an axios call, since the
  // caller navigates the browser directly to this URL for the file
  // download (see design.md "CSV Export Flow").
  buildExportUrl: (filters = {}) => {
    const params = new URLSearchParams(stripEmptyParams(filters));
    const query = params.toString();
    return joinBaseAndPath(validatedBase, `/api/audit-logs/export.csv${query ? `?${query}` : ''}`);
  },
};

// --- Statistics page (Global_Manager-only) ---

export const statisticsAPI = {
  // window: one of 8 | 30 | 90 | 365 (days). The server validates against its
  // own allow-list and 400s anything else; we send it through as-is.
  get: (window) => api.get('/statistics', { params: stripEmptyParams({ window }) }),
};

// --- Sign-up flow APIs (signup-flow-rework spec) ---

export const signupAPI = {
  initiate: (email, code) => api.post('/requests/initiate', { email, code }),
  getAvailableTeams: (token) => api.get(`/requests/available-teams?token=${token}`),
  submitTeamAccess: (data) => api.post('/requests/team-access', data),
  submitOrgInterest: (data) => api.post('/org-interest', data),
};

export const signupCodesAPI = {
  generate: (teamId) => api.post('/signup-codes/generate', { teamId }),
  get: (teamId) => api.get(`/signup-codes/${teamId}`),
  revoke: (teamId) => api.delete(`/signup-codes/${teamId}`),
  getQr: (teamId) => api.get(`/signup-codes/${teamId}/qr`, { responseType: 'blob' }),
  getPdf: (teamId) => api.get(`/signup-codes/${teamId}/pdf`, { responseType: 'blob' }),
};

export const orgDomainsAPI = {
  get: (orgId) => api.get(`/orgs/${orgId}/domains`),
  update: (orgId, domains) => api.put(`/orgs/${orgId}/domains`, { domains }),
};

export const adminAPI = {
  // Aggregate counts for the /admin dashboard stat cards (Total Team
  // Devices, Total Channels = team + BCH + region). Global-Manager-only.
  getStats: () => api.get('/admin/stats'),
  // Background-process health: sync_operations queue backlog (depth +
  // oldest-pending age), the user_sync sync_status row, and sync-worker
  // heartbeat liveness. Global-Manager-only. Backs the /admin "Background
  // Sync" card so an operator can see how far behind the queue/sync are.
  getSyncStatus: () => api.get('/admin/sync-status'),
  getExcludedDomains: () => api.get('/admin/excluded-domains'),
  updateExcludedDomains: (domains) => api.put('/admin/excluded-domains', { domains }),
  getOrgInterest: (params) => api.get('/admin/org-interest', { params }),
  updateOrgInterest: (id, status) => api.patch(`/admin/org-interest/${id}`, { status }),
};

// --- Admin settings management (admin-settings-management spec) ---

export const communicationsAPI = {
  listTemplates: () => api.get('/communications/templates'),
  getTemplate: (key) => api.get(`/communications/templates/${key}`),
  // body: { subjectTemplate?, bodyTemplate? } -- caller includes only changed fields
  updateTemplate: (key, body) => api.put(`/communications/templates/${key}`, body),
  // body: { targetEmail, templateKey?, variables? }
  sendTestEmail: (body) => api.post('/communications/test-email', body),
};

export const settingsAPI = {
  // Blob response so the Admin page can hand the archive to the browser as a download.
  exportSettings: () => api.get('/settings/export', { responseType: 'blob' }),
  // payload: { systemConfig, siteConfig, emailTemplates? }
  importSettings: (payload) => api.post('/settings/import', payload),
};

// --- Device management (device-management spec) ---
//
// The server mounts /api/device-management only WHILE DEVICE_MGMT_ENABLED is
// true, and each handler re-checks the flag and answers 404 when it's off. The
// flag is deliberately never exposed through /api/config/public (Requirement
// 1.4), so the client can't ask "is this feature on?" up front -- and there is
// no dedicated /enabled endpoint either. `probeEnabled()` below therefore uses
// the self-view itself as the reachability probe: a 200 means the feature is
// live (and hands back the device list, so a caller that renders immediately
// needs no second request), while a 404 means the feature is off.
//
// Anything else (network failure, 5xx, 401/403) is a REAL error and is
// rethrown rather than folded into `enabled: false`, so a caller can tell
// "feature intentionally off" (hide the surface silently) apart from
// "something broke" (surface an error) -- collapsing both into a falsy result
// would silently hide the device UI whenever the backend hiccups.
// The caller's own CloudTAK login sessions (My Devices, under the CloudTAK row). Both routes are
// self-scoped: the server uses the signed-in user's name, so no name is sent. A 404 means the
// feature is off (`CLOUDTAK_SESSIONS_ENABLED`) and the client draws no folder; a 502 means
// CloudTAK could not be reached.
export const cloudTakSessionsAPI = {
  // Resolves 200 with { total, page, limit, sessions: [{ id, created, ip, device_type, browser,
  // os, user_agent, active, push }] }, newest first.
  list: ({ page = 0, limit = 10 } = {}) =>
    api.get('/device-management/me/cloudtak-sessions', { params: { page, limit } }),

  // Ends one session: that app or browser has to sign in to CloudTAK again. 404 when it ended
  // already.
  end: (sessionId) =>
    api.delete(`/device-management/me/cloudtak-sessions/${encodeURIComponent(sessionId)}`),
  // An administrator's view of a MANAGED user's sessions (`userId` is the local `users.id`).
  // Same answers as `list`/`end`, plus 403 when the target is not a Managed_User of the caller.
  // The server reads the person's username from its own database; none is sent.
  listForUser: (userId, { page = 0, limit = 10 } = {}) =>
    api.get(`/device-management/users/${encodeURIComponent(userId)}/cloudtak-sessions`, { params: { page, limit } }),
  endForUser: (userId, sessionId) =>
    api.delete(
      `/device-management/users/${encodeURIComponent(userId)}/cloudtak-sessions/${encodeURIComponent(sessionId)}`
    ),
}

export const deviceManagementAPI = {
  // Resolves 200 with { devices: [...] }; each device carries
  // { clientUid, issuedAt, expiresAt, lastSeenAt } where a null `lastSeenAt`
  // means "never seen" (Requirements 5.1, 5.2, 5.3).
  getMyDevices: () => api.get('/device-management/me/devices'),

  // Callsign-mismatch detection (docs/ARCHITECTURE.md ("Callsign Mismatch Detection" section), Phase 2).
  // Resolves 200 with { mismatches: [...] } — the caller's own devices that are
  // CURRENTLY connected under a callsign that does not preserve their assigned
  // callsign; each entry carries { clientUid, clientType, observedCallsign,
  // assignedCallsign, lastSeenAt }. An empty array means nothing to correct.
  // 404 means device management is off (same convention as getMyDevices).
  getMyCallsignStatus: () => api.get('/device-management/me/callsign-status'),

  // Admin view of a Managed_User's devices (Requirements 6.3, 6.4, 6.5).
  // Rejects with 403 when `userId` is not a Managed_User of the caller.
  getUserDevices: (userId) =>
    api.get(`/device-management/users/${encodeURIComponent(userId)}/devices`),

  // Self-service revocation (Requirement 7.4). `confirmation` must be the
  // exact string 'REVOKE'; the server re-validates it and rejects with 400
  // without enqueueing anything otherwise (Requirement 7.3). Resolves 202
  // with { enqueued: true } once the Revoke_Operation is queued.
  //
  // `clientUid` is TAK-supplied free-form text, so it's percent-encoded
  // rather than interpolated raw into the path.
  revokeMyDevice: (clientUid, confirmation) =>
    api.post(
      `/device-management/me/devices/${encodeURIComponent(clientUid)}/revoke`,
      { confirmation }
    ),

  // Admin revocation of a Managed_User's device (Requirement 8.4). Same
  // confirmation contract as revokeMyDevice; rejects with 403 when the target
  // isn't a Managed_User of the caller or the device isn't theirs.
  revokeUserDevice: (userId, clientUid, confirmation) =>
    api.post(
      `/device-management/users/${encodeURIComponent(userId)}/devices/${encodeURIComponent(clientUid)}/revoke`,
      { confirmation }
    ),

  // Lost device (admin): signs a managed user out so a lost or stolen device cannot get back in.
  // `confirmation` is the person's username, typed exactly. Optional: `clientUid` (the certificate of
  // a non-CloudTAK device to revoke), `sessionId` (end one CloudTAK session instead of all) and
  // `steps` (a subset of ['authentik', 'cloudtak', 'certificate'], to run again only what failed).
  // Resolves 200 with { status: 'completed', userId, steps }; a 502 carries the same body with
  // status 'incomplete' (read `error.response.data.steps` to see which step failed). 403 when the
  // target is not a Managed_User of the caller, or revocation is disarmed; 409 for a CloudTAK
  // certificate; 400 for a wrong confirmation or the caller's own account.
  lostDevice: (userId, body) =>
    api.post(`/device-management/users/${encodeURIComponent(userId)}/lost-device`, body),
  // "I lost my phone": the signed-in person signs THEMSELVES out everywhere (TAK.NZ, TAK Team Manager,
  // CloudTAK), and may revoke one of their own non-CloudTAK certificates. No user is named: the server
  // acts on the caller. `confirmation` is the caller's own username, typed exactly. Optional: `clientUid`
  // and `steps` (a subset of ['authentik', 'ttm', 'cloudtak', 'certificate'], to run only what failed while
  // still signed in here). Resolves 200 with { status: 'completed', userId, steps }; a 502 carries the same
  // body with status 'incomplete'. When `steps.ttm.status` is 'ok' the caller's cookie no longer works, so
  // the page must send them to sign in. 403 when revocation is disarmed; 409 for a CloudTAK certificate;
  // 400 for a wrong confirmation.
  lostMyDevice: (body) => api.post('/device-management/me/lost-device', body),
  // Reachability probe used to decide whether to render the device surfaces.
  // Resolves { enabled: true, devices } when the feature is live, or
  // { enabled: false, devices: [] } when the server reports 404 (flag off).
  // Rethrows every other failure.
  probeEnabled: async () => {
    try {
      const response = await deviceManagementAPI.getMyDevices();
      return { enabled: true, devices: response.data?.devices ?? [] };
    } catch (error) {
      if (error.response?.status === 404) {
        return { enabled: false, devices: [] };
      }
      throw error;
    }
  },
};

// --- TAK Server enrollment (takserver-enrollment spec) ---
//
// Two capabilities, two routes, one shared response shape (`#buildEnrollment`
// on the server): a signed-in user's own enrollment, and a Team_Owned_Device's.
// The response is secret material -- it carries a live Authentik app_password
// token in the ATAK URI, the iTAK payload and both QR data URLs. Callers MUST
// keep it in component state for the life of the view only: never localStorage,
// never sessionStorage, and never a URL, so a token cannot outlive the tab or
// land in browser history (Criterion 11.5).

export const enrollmentAPI = {
  // Self-service enrollment for the caller's own account. No route params and
  // no body: the subject is always resolved server-side from the session
  // (Requirement 3.4), so there is nothing here for a caller to tamper with.
  generateSelf: () => api.post('/enrollment/me'),
  // Client UX correction: resolves the "Enrollment Data" section's fields
  // (host, username, Callsign/Color/Role, live certificate count) WITHOUT
  // minting an Enrollment_Token, so the Enrollment_View can call this
  // automatically on mount without minting a live credential just because
  // the page loaded. Minting only happens from generateSelf(), and only in
  // response to an explicit "Generate Enrollment Data" click.
  previewSelf: () => api.get('/enrollment/me/preview'),
};

export const devicesAPI = {
  // Org-wide Team_Owned_Device listing backing the `/devices` page,
  // mirroring `usersAPI.getAll()`'s own shape: `{ devices, pagination }`.
  // `params` is `{ page?, pageSize?, search?, expiringOnly? }` --
  // `expiringOnly` (cert-expiry-notifications Requirement 7.3(b)) narrows
  // the listing to devices whose live certificate is already imminent or
  // expired, backing the `/tasks` page's "Team devices needing renewal"
  // section. `stripEmptyParams` drops an absent/empty value rather than
  // sending it as a literal empty string, matching `auditLogsAPI.getAuditLogs`'s
  // own convention.
  getAll: (params = {}) => api.get('/devices', { params: stripEmptyParams(params) }),

  // Creates a brand-new Team_Owned_Device for `teamId` (Requirement 27
  // Criteria 2, 4). `label` and `callsignSuffix` are both optional --
  // `callsignSuffix` is checked server-side against the SAME per-team
  // uniqueness rule a human member's callsign suffix is checked against
  // (`checkCallsignSuffixUniqueness`), so a caller should be ready to
  // handle a 400 naming a colliding value.
  create: (teamId, label, callsignSuffix) => api.post('/devices', { teamId, label, callsignSuffix }),

  // A Team's Team_Owned_Devices, for that Team's admin (Criterion 14.7). Each
  // device carries no email field at all -- a device has none (Criterion 5.10).
  getTeamDevices: (teamId) => api.get(`/devices/team/${teamId}`),

  // Mints a fresh Enrollment_Token and QR codes for an existing
  // Team_Owned_Device. Response carries the same secret-material shape as
  // `enrollmentAPI.generateSelf()`, under the `qrCode` key (Criteria 4.1,
  // 4.3, 11.5) -- callers must keep it in component state only, per the note
  // above `enrollmentAPI`.
  generateQrCode: (deviceUserId) => api.post(`/devices/${deviceUserId}/qr-code`),
  // The preview counterpart of generateQrCode: resolves the same
  // "Enrollment Data" fields for a Team_Owned_Device without minting a
  // token, matching enrollmentAPI.previewSelf()'s no-mint contract.
  previewQrCode: (deviceUserId) => api.get(`/devices/${deviceUserId}/preview`),

  // Bugfix ("unable to edit ... a team device"): updates an existing
  // device's label/callsign suffix. `updates` is `{deviceLabel?,
  // callsignSuffix?}`; either key may be omitted to leave that column
  // untouched. A colliding callsignSuffix comes back as a 400 naming
  // the conflicting value, same shape as `create` above.
  update: (deviceUserId, updates) => api.patch(`/devices/${deviceUserId}`, updates),

  // Bugfix ("unable to ... delete a team device"): permanently removes
  // an existing device (team membership, Authentik user, and local
  // account).
  delete: (deviceUserId) => api.delete(`/devices/${deviceUserId}`),

  // Team Devices tab multi-select: the same delete as `delete` above,
  // applied to every id in `deviceUserIds`. Resolves 200 with
  // { successCount, failureCount, results: [{deviceUserId, success,
  // error?}] } -- one device's failure never affects any other
  // device's outcome, mirroring `usersAPI`'s own bulk-action shape.
  bulkDelete: (deviceUserIds) => api.post('/devices/bulk-delete', { deviceUserIds }),
};

export default api;
