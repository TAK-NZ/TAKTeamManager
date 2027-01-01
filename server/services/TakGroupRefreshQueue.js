/**
 * Records whose TAK groups have changed, for TakGroupRefreshJob to send to TAK Server once the change has reached LDAP
 * (see server/config/takGroupRefresh.js).
 *
 * Due times are rounded up to the minute, so the many writes of one bulk change give one row per person, and a person
 * who changes again later gets a second row and therefore a second refresh.
 *
 * Nothing here throws: a refresh only shortens a delay, so it must never fail the membership change that asked for it.
 */
const pool = require('../config/database');
const logger = require('../config/logger').createLogger('TakGroupRefreshQueue');
const { getTakGroupRefreshDelaySeconds } = require('../config/takGroupRefresh');

const DUE_AT_SQL = "date_trunc('minute', NOW()) + INTERVAL '1 minute' + make_interval(secs => $2)";

async function insert(usernameSource, values, db) {
  const delaySeconds = getTakGroupRefreshDelaySeconds();
  if (delaySeconds === null || values.length === 0) return;
  try {
    await db.query(
      `INSERT INTO tak_group_refresh_queue (username, due_at)
       SELECT username, ${DUE_AT_SQL} FROM ${usernameSource}
       ON CONFLICT DO NOTHING`,
      [values, delaySeconds]
    );
  } catch (error) {
    logger.warn({ err: error, count: values.length }, 'Could not queue a TAK Server group refresh');
  }
}

/** @param {Array<string>} usernames - TAK Server usernames, which are case-sensitive. */
async function queueUsernames(usernames, { db = pool } = {}) {
  const names = [...new Set((usernames || []).filter((name) => typeof name === 'string' && name !== ''))];
  await insert('unnest($1::text[]) AS changed(username)', names, db);
}

/** @param {Array<number|string>} authentikPks - Authentik user pks; a pk with no local user is ignored. */
async function queueAuthentikUsers(authentikPks, { db = pool } = {}) {
  const pks = [...new Set((authentikPks || []).map(String))];
  await insert('users WHERE authentik_user_id::text = ANY($1::text[])', pks, db);
}

module.exports = { queueUsernames, queueAuthentikUsers };
