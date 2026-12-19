/**
 * Add `users.sessions_valid_after`.
 *
 * The `tak_session` cookie is a JWT valid for up to JWT_EXPIRES_IN. Logout revokes one token at a time
 * (`token_revocations`, by `jti`); Lost device, Reset MFA and suspend need to end every cookie a person has at once.
 *
 * This column is a per-person cut-off: a token issued at or before it is refused (`server/utils/sessionCutoff.js`).
 * It is set by `UserSessionService.endTtmSessions` (Lost device, Reset MFA, suspend) and moves only forward.
 *
 * NULL means no cut-off: every token is judged by its signature, expiry and `token_revocations` alone, exactly as
 * before this column existed.
 *
 * Incremental migration on top of the squashed baseline; NEVER hand-edit schema.sql.
 */
exports.shorthands = undefined;
exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE public.users
      ADD COLUMN sessions_valid_after timestamp with time zone;
    COMMENT ON COLUMN public.users.sessions_valid_after IS 'Per-person cut-off for Team Manager login cookies: a tak_session JWT whose iat is at or before this instant (compared in whole seconds) is refused. Set by UserSessionService.endTtmSessions when an administrator or the person ends their sessions (Lost device), and by suspend and Reset MFA. Only ever moves forward. NULL: no cut-off.';
  `);
};
exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE public.users
      DROP COLUMN IF EXISTS sessions_valid_after;
  `);
};
