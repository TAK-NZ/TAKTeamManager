'use strict';

/**
 * Has this login token been ended by a per-person cut-off?
 *
 * `users.sessions_valid_after` is the instant Lost device, suspend or Reset MFA ended every Team Manager session of a
 * person. A `tak_session` JWT carries `iat` in whole SECONDS, so the comparison is in whole seconds too: a token is
 * ended when `iat <= floor(cutoff in seconds)`.
 *
 * `<=` and not `<` on purpose, and it fails the safe way. A token issued in the same wall-clock second as the cut-off
 * cannot be told apart from one issued just before it, so it is ended. The cost is that a person who signs in again
 * within that very second is refused once; signing in through Authentik takes far longer than a second, so in practice
 * that never happens. The other choice (`<`) would leave a token from that same second working.
 *
 * Total and fail-closed: with a cut-off present, a token whose `iat` is missing, not a finite number, or whose cut-off
 * cannot be read, is ended. With no cut-off (null/undefined) nothing is ended, so a deployment that has never ended
 * anyone's sessions behaves exactly as before.
 *
 * Pure: no clock, no database.
 *
 * @param {unknown} iat  the token's `iat` claim (seconds since the epoch)
 * @param {Date|string|number|null|undefined} cutoff  `users.sessions_valid_after`
 * @returns {boolean} true when the token must be refused
 */
function isEndedByCutoff(iat, cutoff) {
  if (cutoff === null || cutoff === undefined) return false;
  let cutoffMs;
  try {
    cutoffMs = cutoff instanceof Date ? cutoff.getTime() : new Date(cutoff).getTime();
  } catch {
    // `new Date(symbol)` and an object whose valueOf throws: a cut-off that cannot be read ends the token
    return true;
  }
  if (!Number.isFinite(cutoffMs)) return true;
  if (typeof iat !== 'number' || !Number.isFinite(iat)) return true;
  return iat <= Math.floor(cutoffMs / 1000);
}

module.exports = { isEndedByCutoff };
