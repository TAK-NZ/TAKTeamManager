/**
 * The delayed TAK Server group refresh.
 *
 * TAK Server reads a connected client's LDAP groups again only every `updateinterval` (about 17 minutes in the TAK.NZ
 * stacks). `POST /Marti/api/groups/update` makes it read them at once, but Authentik's LDAP outpost serves a cached
 * directory for up to 5 minutes, so a refresh sent with the change reads the old groups. It has to wait longer than
 * the outpost's refresh interval.
 */
const { isDeviceMgmtEnabled } = require('./deviceMgmt');

/** How often the Sync_Worker looks for refreshes that are due. */
const TAK_GROUP_REFRESH_TICK_MS = 30_000;

/** Usernames per request: TAK Server looks each connected one up in LDAP before it answers. */
const TAK_GROUP_REFRESH_BATCH_SIZE = 50;

/** A refresh that could not be sent for this long is dropped; TAK Server has re-read the groups by itself by then. */
const TAK_GROUP_REFRESH_GIVE_UP_MINUTES = 20;

/**
 * Seconds to wait after a membership change before asking TAK Server to re-read it, or `null` when the refresh is off:
 * `TAK_GROUP_REFRESH_DELAY_SECONDS` unset or not a positive whole number, or device management (which holds the TAK
 * Server credential) disabled.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number|null}
 */
function getTakGroupRefreshDelaySeconds(env = process.env) {
  const raw = String(env.TAK_GROUP_REFRESH_DELAY_SECONDS ?? '').trim();
  if (!/^[1-9]\d*$/.test(raw)) return null;
  return isDeviceMgmtEnabled() ? Number(raw) : null;
}

module.exports = {
  getTakGroupRefreshDelaySeconds,
  TAK_GROUP_REFRESH_TICK_MS,
  TAK_GROUP_REFRESH_BATCH_SIZE,
  TAK_GROUP_REFRESH_GIVE_UP_MINUTES
};
