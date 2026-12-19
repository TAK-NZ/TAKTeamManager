/**
 * What an administrator is told when ending a person's login sessions did not fully work.
 *
 * Suspend and Reset MFA end the person's sessions after their own work is committed, best effort, and report the
 * outcome of each side next to their normal result. A failed side never undoes the suspension or the reset; the
 * administrator is pointed at Lost device, which can end the sessions again. Pure: no React, no clock.
 */

/** The sides of a sign-in, in the order the server ends them, with the words used for each. */
const SIDES = Object.freeze([
  { key: 'authentik', name: 'TAK.NZ sign-ins' },
  { key: 'ttm', name: 'TAK Team Manager sessions' },
  { key: 'cloudtak', name: 'CloudTAK sessions' }
])

/**
 * Which sides of `sessions` (`{ authentik, cloudtak }`, each `{ status }`) failed. A missing side, or one that was
 * skipped, did not fail.
 *
 * @param {unknown} sessions
 * @returns {string[]} the names of the failed sides, in server order
 */
export function failedSessionSides(sessions) {
  if (!sessions || typeof sessions !== 'object') return []
  return SIDES.filter(({ key }) => sessions[key] && sessions[key].status === 'failed').map(({ name }) => name)
}

/**
 * The warning to show after `doneText` (for example "Account suspended"), or null when nothing failed.
 *
 * @param {string} doneText what did succeed, without a full stop
 * @param {string} personName who it is about
 * @param {unknown} sessions the `{ authentik, cloudtak }` outcome from the server
 * @returns {string|null}
 */
export function sessionFailureWarning(doneText, personName, sessions) {
  const failed = failedSessionSides(sessions)
  if (failed.length === 0) return null
  const who = personName || 'this person'
  // "A", "A and B", "A, B and C"
  const list = failed.length <= 2 ? failed.join(' and ') : `${failed.slice(0, -1).join(', ')} and ${failed[failed.length - 1]}`
  return `${doneText}, but ${who}'s ${list} could not be ended. Open their Devices and use Lost device to try again.`
}
