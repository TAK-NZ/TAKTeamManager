'use strict';

const pool = require('../config/database');
const logger = require('../config/logger').createLogger('InactivityJob');
const { withJobLock, JOB_LOCK_KEYS } = require('../utils/jobLock');
const { isInactivitySuspensionEnabled } = require('../config/inactivity');
const InactivityService = require('./InactivityService');

const INTERVAL_MS = 60 * 60 * 1000;

/**
 * Runs the inactive-account rules (`InactivityService.run`) in the Sync_Worker, at start and then hourly, in one worker
 * at a time. Does not start unless `INACTIVITY_SUSPENSION_ENABLED` is `'true'`. Nothing is allowed to crash the worker.
 */
class InactivityJob {
  constructor({ pool: dbPool = pool } = {}) {
    this.pool = dbPool;
    this.timer = null;
  }

  start() {
    if (this.timer) return;
    if (!isInactivitySuspensionEnabled()) {
      logger.info('Inactive-account job not started (INACTIVITY_SUSPENSION_ENABLED is not "true")');
      return;
    }
    logger.info('Inactive-account job started');
    this.runOnce();
    this.timer = setInterval(() => this.runOnce(), INTERVAL_MS);
  }

  stop() {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    logger.info('Inactive-account job stopped');
  }

  async runOnce() {
    try {
      await withJobLock(this.pool, JOB_LOCK_KEYS.INACTIVITY, async () => {
        const result = await InactivityService.run({ db: this.pool });
        if (result.skipped) {
          logger.warn({ reasons: result.skipped }, 'Inactive-account run skipped; nothing sent or suspended');
        } else {
          logger.info(result, 'Inactive-account run completed');
        }
      });
    } catch (error) {
      logger.error({ err: error }, 'Inactive-account run failed');
    }
  }
}

module.exports = InactivityJob;
