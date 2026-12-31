'use strict';

/** When a background job last succeeded, so another process can tell whether that job's data is current. */

const pool = require('../config/database');
const logger = require('../config/logger').createLogger('jobHeartbeat');

const HEARTBEATS = Object.freeze({
  AUTHENTIK_SYNC: 'authentik_sync',
  SUBSCRIPTION_POLL: 'subscription_poll'
});

/** Best-effort: a failure to record is logged and never fails the job that succeeded. */
async function recordHeartbeat(jobName, db = pool) {
  try {
    await db.query(
      `INSERT INTO job_heartbeats (job_name, last_success_at) VALUES ($1, now())
       ON CONFLICT (job_name) DO UPDATE SET last_success_at = EXCLUDED.last_success_at`,
      [jobName]
    );
  } catch (error) {
    logger.warn({ err: error, jobName }, 'Could not record the job heartbeat');
  }
}

module.exports = { HEARTBEATS, recordHeartbeat };
