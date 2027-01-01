/**
 * The Sync_Worker's delayed TAK Server group refresh: sends the usernames in `tak_group_refresh_queue` that are due.
 * See server/config/takGroupRefresh.js for why it waits.
 */
const pool = require('../config/database');
const logger = require('../config/logger').createLogger('TakGroupRefreshJob');
const { withJobLock, JOB_LOCK_KEYS } = require('../utils/jobLock');
const {
  getTakGroupRefreshDelaySeconds,
  TAK_GROUP_REFRESH_TICK_MS,
  TAK_GROUP_REFRESH_BATCH_SIZE,
  TAK_GROUP_REFRESH_GIVE_UP_MINUTES
} = require('../config/takGroupRefresh');

const MAX_ROWS_PER_TICK = 2000;

class TakGroupRefreshJob {
  constructor({ takServerService, pool: dbPool = pool } = {}) {
    this.takServerService = takServerService;
    this.pool = dbPool;
    this.timer = null;
    this.running = false;
  }

  start() {
    if (this.timer) return;
    const delaySeconds = getTakGroupRefreshDelaySeconds();
    if (delaySeconds === null) {
      logger.info('TAK group refresh not started (TAK_GROUP_REFRESH_DELAY_SECONDS unset, or device management off)');
      return;
    }
    this.timer = setInterval(() => this.runOnce(), TAK_GROUP_REFRESH_TICK_MS);
    logger.info({ delaySeconds }, 'TAK group refresh started');
  }

  stop() {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    logger.info('TAK group refresh stopped');
  }

  async runOnce() {
    if (this.running) return;
    this.running = true;
    try {
      await withJobLock(this.pool, JOB_LOCK_KEYS.TAK_GROUP_REFRESH, () => this.tick());
    } catch (error) {
      logger.error({ err: error }, 'TAK group refresh failed');
    } finally {
      this.running = false;
    }
  }

  async tick() {
    const dropped = await this.pool.query(
      'DELETE FROM tak_group_refresh_queue WHERE due_at < NOW() - make_interval(mins => $1)',
      [TAK_GROUP_REFRESH_GIVE_UP_MINUTES]
    );
    if (dropped.rowCount > 0) {
      logger.warn({ count: dropped.rowCount }, 'Dropped TAK group refreshes that could not be sent in time');
    }

    // due_at as text: a JavaScript Date drops the microseconds, and the delete below must match the row exactly.
    const due = await this.pool.query(
      'SELECT username, due_at::text AS due_at FROM tak_group_refresh_queue WHERE due_at <= NOW() ORDER BY due_at LIMIT $1',
      [MAX_ROWS_PER_TICK]
    );
    const usernames = [...new Set(due.rows.map((row) => row.username))];

    for (let start = 0; start < usernames.length; start += TAK_GROUP_REFRESH_BATCH_SIZE) {
      const batch = usernames.slice(start, start + TAK_GROUP_REFRESH_BATCH_SIZE);
      try {
        await this.takServerService.refreshUserGroups(batch);
      } catch (error) {
        // The rows stay, so the next tick tries again.
        logger.warn({ err: error, count: batch.length }, 'TAK Server did not accept a group refresh');
        return;
      }
      // Only the rows read above: a change queued since then still needs its own refresh.
      const sent = due.rows.filter((row) => batch.includes(row.username));
      await this.pool.query(
        `DELETE FROM tak_group_refresh_queue
         WHERE (username, due_at) IN (SELECT * FROM unnest($1::text[], $2::timestamptz[]))`,
        [sent.map((row) => row.username), sent.map((row) => row.due_at)]
      );
      logger.info({ count: batch.length }, 'Asked TAK Server to re-read groups');
    }
  }
}

module.exports = TakGroupRefreshJob;
