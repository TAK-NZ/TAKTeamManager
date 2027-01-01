/**
 * The Sync_Worker's periodic work for joint channels.
 *
 * Every tick ends channels whose date has passed and re-checks every channel group against the database. Membership can
 * change in many places (a transfer, a team moving, a suspension, a deleted team) and this covers all of them; an
 * unchanged group is not written. Once an hour it sends the end-date reminders that are due.
 */
const pool = require('../config/database');
const logger = require('../config/logger').createLogger('JointChannelJob');
const { withJobLock, JOB_LOCK_KEYS } = require('../utils/jobLock');
const {
  isJointChannelsEnabled,
  JOINT_CHANNEL_SYNC_INTERVAL_MS,
  JOINT_CHANNEL_NOTICE_INTERVAL_MS
} = require('../config/jointChannels');
const channels = require('./JointChannelService');
const notices = require('./JointChannelNotices');
const { syncJointChannelGroup } = require('./JointChannelGroupSync');
const { today } = require('./DeploymentService');
const { writeAuditLog } = require('../utils/auditLog');

class JointChannelJob {
  constructor({ pool: dbPool = pool } = {}) {
    this.pool = dbPool;
    this.timer = null;
    this.running = false;
    this.lastNoticeRun = 0;
  }

  start() {
    if (this.timer) return;
    if (!isJointChannelsEnabled()) {
      logger.info('Joint channel job not started (JOINT_CHANNELS_ENABLED is not "true")');
      return;
    }
    this.timer = setInterval(() => this.runOnce(), JOINT_CHANNEL_SYNC_INTERVAL_MS);
    logger.info('Joint channel job started');
  }

  stop() {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    logger.info('Joint channel job stopped');
  }

  async runOnce() {
    if (this.running) return;
    this.running = true;
    try {
      await withJobLock(this.pool, JOB_LOCK_KEYS.JOINT_CHANNEL, () => this.tick());
    } catch (error) {
      logger.error({ err: error }, 'Joint channel job failed');
    } finally {
      this.running = false;
    }
  }

  async tick() {
    await this.endExpired();
    await this.syncGroups();
    if (Date.now() - this.lastNoticeRun >= JOINT_CHANNEL_NOTICE_INTERVAL_MS) {
      this.lastNoticeRun = Date.now();
      await notices.sendEndReminders({ db: this.pool, today: today() });
    }
  }

  async endExpired(date = today()) {
    const due = await this.pool.query(
      `SELECT j.id FROM joint_channels j
       WHERE j.ended_at IS NULL AND (
         j.ends_at < $1::date
         OR NOT EXISTS (SELECT 1 FROM joint_channel_organisations o WHERE o.joint_channel_id = j.id))`,
      [date]
    );
    for (const { id } of due.rows) {
      try {
        if (await channels.expire(id, date)) {
          await writeAuditLog({
            userId: null, action: 'joint_channel.end_date_reached', resourceType: 'joint_channel', resourceId: id, details: {}
          });
        }
      } catch (error) {
        logger.error({ err: error, jointChannelId: id }, 'Could not end a joint channel');
      }
    }
  }

  /** One failing channel must not stop the others. */
  async syncGroups() {
    const result = await this.pool.query('SELECT id FROM joint_channels ORDER BY id');
    for (const { id } of result.rows) {
      try {
        await syncJointChannelGroup(id, { db: this.pool });
      } catch (error) {
        logger.error({ err: error, jointChannelId: id }, 'Could not sync a joint channel group');
      }
    }
  }
}

module.exports = JointChannelJob;
