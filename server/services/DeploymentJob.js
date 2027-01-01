/**
 * The Sync_Worker's periodic work for overseas deployments.
 *
 * Every tick re-checks every deployment group against the database. Membership can change in many places (a transfer,
 * a team moving, a suspension, a deleted team) and this covers all of them; an unchanged group is not written. Each
 * tick also ends deployments whose date has passed, and once an hour it sends the reminders and reviews that are due.
 */
const pool = require('../config/database');
const logger = require('../config/logger').createLogger('DeploymentJob');
const { withJobLock, JOB_LOCK_KEYS } = require('../utils/jobLock');
const {
  isDeploymentChannelsEnabled,
  DEPLOYMENT_SYNC_INTERVAL_MS,
  DEPLOYMENT_NOTICE_INTERVAL_MS
} = require('../config/deployments');
const notices = require('./DeploymentNotices');
const { syncDeploymentGroup } = require('./DeploymentGroupSync');

class DeploymentJob {
  constructor({ pool: dbPool = pool } = {}) {
    this.pool = dbPool;
    this.timer = null;
    this.running = false;
    this.lastNoticeRun = 0;
  }

  start() {
    if (this.timer) return;
    if (!isDeploymentChannelsEnabled()) {
      logger.info('Deployment job not started (DEPLOYMENT_CHANNELS_ENABLED is not "true")');
      return;
    }
    this.timer = setInterval(() => this.runOnce(), DEPLOYMENT_SYNC_INTERVAL_MS);
    logger.info('Deployment job started');
  }

  stop() {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    logger.info('Deployment job stopped');
  }

  async runOnce() {
    if (this.running) return;
    this.running = true;
    try {
      await withJobLock(this.pool, JOB_LOCK_KEYS.DEPLOYMENT, () => this.tick());
    } catch (error) {
      logger.error({ err: error }, 'Deployment job failed');
    } finally {
      this.running = false;
    }
  }

  async tick() {
    await notices.endExpired({ db: this.pool });
    await this.syncGroups();
    if (Date.now() - this.lastNoticeRun >= DEPLOYMENT_NOTICE_INTERVAL_MS) {
      this.lastNoticeRun = Date.now();
      await this.sendNotices();
    }
  }

  async sendNotices() {
    await notices.sendEndReminders({ db: this.pool });
    await notices.sendYearlyReviews({ db: this.pool });
  }

  /** One failing deployment must not stop the others. */
  async syncGroups() {
    const result = await this.pool.query('SELECT id FROM deployments ORDER BY id');
    for (const { id } of result.rows) {
      try {
        await syncDeploymentGroup(id, { db: this.pool });
      } catch (error) {
        logger.error({ err: error, deploymentId: id }, 'Could not sync a deployment group');
      }
    }
  }
}

module.exports = DeploymentJob;
