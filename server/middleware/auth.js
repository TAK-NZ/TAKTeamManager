const jwt = require('jsonwebtoken');
const pool = require('../config/database');
const { getLogger } = require('./requestContext');
const { isEndedByCutoff } = require('../utils/sessionCutoff');
const { isOlderThanMaxAge } = require('../utils/sessionAge');
const { MAX_SESSION_AGE_SECONDS } = require('../config/constants');

/**
 * Requirement 13.7: "IF a request to the App fails authorization (403) or
 * authentication (401), THEN THE App SHALL log that failure with the
 * requesting IP address, the requested route, and the reason for the
 * failure, to support security monitoring."
 *
 * `getRequestIp`/`getRequestRoute`/`logAuthFailure` below are small, local
 * helpers (this task is purely additive logging -- no authentication logic
 * or response bodies/status codes change) used on every 401/403 branch in
 * this file. `warn` matches the level already used elsewhere in this
 * codebase for expected/anticipated failures (e.g. `auth.js`'s existing
 * "User not found in cache" `getLogger().warn(...)` calls), rather than
 * `error`, which is reserved for unexpected exceptions.
 */
function getRequestIp(req) {
  return req.ip || (req.socket && req.socket.remoteAddress);
}

function getRequestRoute(req) {
  return req.originalUrl || `${req.method} ${(req.route && req.route.path) || req.path}`;
}

function logAuthFailure(req, reason) {
  getLogger().warn(
    { ip: getRequestIp(req), route: getRequestRoute(req), reason },
    'Authentication failed'
  );
}

/**
 * Resolves the current user from a request's `tak_session` cookie,
 * independent of sending any HTTP response.
 *
 * This is `authenticateToken`'s own JWT verification + revocation check +
 * user-cache lookup logic, extracted into its own helper below so
 * `authenticateToken` is a thin wrapper that maps a failure reason to an
 * HTTP response, without duplicating the resolution logic itself. (It
 * was also reused by `server/middleware/requireCurrentAgreement.js`, the
 * MOU login-time agreement gate; that middleware and the feature it
 * gated have since been removed in their entirety, but this extraction
 * remains useful in its own right.)
 *
 * @param {import('express').Request} req
 * @returns {Promise<{user: object|null, reason?: string}>} `user` is
 *   `null` when the session could not be resolved, with `reason` set to
 *   one of `authenticateToken`'s existing failure reasons
 *   (`missing_token`, `token_revoked`, `revocation_check_failed`,
 *   `user_not_found`, `expired_token`, `invalid_signature`).
 */
async function resolveUserFromRequest(req) {
  // Requirement 3.2: the JWT_Token is delivered solely as an httpOnly
  // `tak_session` cookie (set in server/routes/auth.js); it is never read
  // from an Authorization header, so the token value is never exposed to
  // client-side JavaScript or any other delivery path.
  const token = req.cookies && req.cookies.tak_session;

  if (!token) {
    return { user: null, reason: 'missing_token' };
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    // A login lasts at most MAX_SESSION_AGE_SECONDS (16 hours) from the sign-in, whatever the token's own `exp` says.
    // Checked before any database call: a cookie issued under the earlier 7-day setting, or under a mis-set
    // JWT_EXPIRES_IN, is refused the same as an expired one. Reported as `expired_token` (401, back to the login page).
    if (isOlderThanMaxAge(decoded.iat, Math.floor(Date.now() / 1000), MAX_SESSION_AGE_SECONDS)) {
      return { user: null, reason: 'expired_token' };
    }

    // Requirement 3.3: reject any token whose `jti` has been revoked
    // (e.g. via logout). This check runs only after the signature has
    // been successfully verified above, so an invalid/expired signature
    // still falls through to the existing catch block below.
    if (decoded.jti) {
      try {
        const revocation = await pool.query(
          'SELECT 1 FROM token_revocations WHERE jti = $1',
          [decoded.jti]
        );
        if (revocation.rows.length > 0) {
          return { user: null, reason: 'token_revoked' };
        }
      } catch (revocationError) {
        getLogger().error({ err: revocationError }, 'Token revocation check failed');
        return { user: null, reason: 'revocation_check_failed' };
      }
    }

    // Fetch full user data from cache
    const authentikSync = require('../services/authentikSync');
    const cachedUser = await authentikSync.getUserFromCache(decoded.username);

    if (!cachedUser) {
      return { user: null, reason: 'user_not_found' };
    }

    // Bugfix (regular user saw no teams + a spurious "Team_Owned_Device
    // cannot self-enroll" error): `req.user.userId` is contractually the
    // LOCAL `users.id` (every consumer -- Team.isAdmin, the
    // team_memberships.user_id FK, User.findById, resolveOwnOrganisationTeams,
    // the enrollment self-preview -- keys on it). It used to be sourced
    // from `user_cache.id`, which is that cache table's OWN independent
    // serial, NOT `users.id`. The two coincided for early rows but have
    // since diverged, so a user whose cache.id != users.id had every
    // users.id-keyed lookup miss: team_memberships came back empty (=> "No
    // teams yet") and User.findById resolved a DIFFERENT row -- sometimes a
    // Team_Owned_Device -- producing the self-enroll rejection. Resolve the
    // real users.id here via the shared authentik_user_id key.
    const usersRow = await pool.query(
      'SELECT id, sessions_valid_after FROM users WHERE authentik_user_id::text = $1::text',
      [String(cachedUser.authentik_id)]
    );
    if (usersRow.rows.length === 0) {
      // A cache row with no matching users row: the account cannot be
      // acted on (no team memberships, no enrollment) -- treat as not
      // found rather than handing out a wrong/absent userId.
      return { user: null, reason: 'user_not_found' };
    }
    const localUserId = usersRow.rows[0].id;
    // A per-person cut-off set when an administrator or the person ended all their sessions (Lost device), or on
    // suspend and Reset MFA. A cookie issued at or before it is refused, so every device's `tak_session` stops working
    // at once, whatever is left of its JWT_EXPIRES_IN. Reported as `token_revoked`: to the client it is the same
    // thing as a logout elsewhere (401, back to the login page).
    if (isEndedByCutoff(decoded.iat, usersRow.rows[0].sessions_valid_after)) {
      return { user: null, reason: 'token_revoked' };
    }

    return {
      user: {
        id: cachedUser.authentik_id,
        userId: localUserId,
        username: cachedUser.username,
        email: cachedUser.email,
        first_name: cachedUser.first_name,
        last_name: cachedUser.last_name,
        name: cachedUser.first_name + (cachedUser.last_name ? ' ' + cachedUser.last_name : ''),
        isAdmin: cachedUser.is_admin,
        is_global_manager: cachedUser.is_admin,
        takRole: cachedUser.tak_role,
        takColor: cachedUser.tak_color,
        takCallsign: cachedUser.tak_callsign,
        groups: cachedUser.groups || []
      }
    };
  } catch (error) {
    const reason = error && error.name === 'TokenExpiredError' ? 'expired_token' : 'invalid_signature';
    return { user: null, reason };
  }
}

// Requirement 13.7: the specific HTTP status code + response body for
// each `resolveUserFromRequest` failure reason, preserving the exact
// status/message pairs `authenticateToken` returned before this helper
// was extracted.
const AUTH_FAILURE_RESPONSES = {
  missing_token: { status: 401, error: 'Access token required' },
  token_revoked: { status: 401, error: 'Token has been revoked' },
  revocation_check_failed: { status: 401, error: 'Unable to verify token' },
  user_not_found: { status: 401, error: 'User not found' },
  // 401, not 403: the client sends a 401 back to the login page, and an expired login is exactly that case
  expired_token: { status: 401, error: 'Session expired' },
  invalid_signature: { status: 403, error: 'Invalid token' }
};

const authenticateToken = async (req, res, next) => {
  const { user, reason } = await resolveUserFromRequest(req);

  if (!user) {
    logAuthFailure(req, reason);
    const { status, error } = AUTH_FAILURE_RESPONSES[reason] || AUTH_FAILURE_RESPONSES.invalid_signature;
    return res.status(status).json({ error });
  }

  req.user = user;
  next();
};

const requireTeamAdmin = async (req, res, next) => {
  // Global Managers have implicit admin access to all teams
  if (req.user && req.user.is_global_manager) {
    return next();
  }

  const { teamId } = req.params;
  const Team = require('../models/Team');
  
  try {
    // Team.isAdmin compares against team_memberships.user_id, which is a
    // foreign key to the local users.id (req.user.userId), not the
    // Authentik id (req.user.id).
    const isAdmin = await Team.isAdmin(teamId, req.user.userId);
    if (!isAdmin) {
      logAuthFailure(req, 'team_admin_required');
      return res.status(403).json({ error: 'Team admin access required' });
    }
    next();
  } catch (error) {
    getLogger().error({ err: error, ip: getRequestIp(req), route: getRequestRoute(req) }, 'Team admin authorization check failed');
    res.status(500).json({ error: 'Authorization check failed' });
  }
};

module.exports = { authenticateToken, requireTeamAdmin, resolveUserFromRequest };