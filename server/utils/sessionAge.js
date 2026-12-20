'use strict';
/**
 * Is this login token older than the longest session allowed?
 *
 * A `tak_session` JWT carries `iat` (the sign-in) in whole SECONDS. A token is too old when more than `maxAgeSeconds`
 * have passed since it was issued: `now - iat > maxAgeSeconds`. A token exactly `maxAgeSeconds` old is still accepted,
 * one second more is not.
 *
 * Total and fail-closed: a token whose `iat` is missing, not a finite number, or in the future by more than the
 * clock-skew allowance is too old (a token the server could not have issued is not one to trust). A non-finite `now` or
 * `maxAgeSeconds` also ends the token, so a broken clock or a broken setting never lengthens a session.
 *
 * Pure: the clock is a parameter, no database.
 *
 * @param {unknown} iat  the token's `iat` claim (seconds since the epoch)
 * @param {number} nowSeconds  the current time in seconds since the epoch
 * @param {number} maxAgeSeconds  the longest session, in seconds
 * @param {number} [skewSeconds=60]  how far in the future an `iat` may be before it is refused
 * @returns {boolean} true when the token must be refused
 */
function isOlderThanMaxAge(iat, nowSeconds, maxAgeSeconds, skewSeconds = 60) {
  if (typeof iat !== 'number' || !Number.isFinite(iat)) return true;
  if (typeof nowSeconds !== 'number' || !Number.isFinite(nowSeconds)) return true;
  if (typeof maxAgeSeconds !== 'number' || !Number.isFinite(maxAgeSeconds) || maxAgeSeconds <= 0) return true;
  if (iat - nowSeconds > skewSeconds) return true;
  return nowSeconds - iat > maxAgeSeconds;
}
module.exports = { isOlderThanMaxAge };
