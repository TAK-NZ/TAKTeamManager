/**
 * Joint channels (private, time-limited channels shared between organisations): the feature gate and its limits.
 */

/** True ONLY for the exact string 'true'; off by default. Server-only, never in the public config. */
function isJointChannelsEnabled(env = process.env) {
  return env.JOINT_CHANNELS_ENABLED === 'true';
}

const JOINT_CHANNEL_PREFIX = 'Joint';

/** How far ahead an end date may be. A channel is renewed by moving the date. */
const JOINT_CHANNEL_MAX_MONTHS = 12;

/** How often the worker re-checks every joint channel group and end date. */
const JOINT_CHANNEL_SYNC_INTERVAL_MS = 5 * 60 * 1000;

/** How often the worker looks for reminders that are due. */
const JOINT_CHANNEL_NOTICE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Days before the end date on which admins are reminded. No default in code: the value is in cdk.json, and with it
 * unset or unusable nobody is reminded (channels still end on their date).
 */
function getJointReminderDays(env = process.env) {
  return String(env.JOINT_CHANNEL_REMINDER_DAYS || '')
    .split(',')
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isInteger(value) && value > 0);
}

module.exports = {
  isJointChannelsEnabled,
  getJointReminderDays,
  JOINT_CHANNEL_PREFIX,
  JOINT_CHANNEL_MAX_MONTHS,
  JOINT_CHANNEL_SYNC_INTERVAL_MS,
  JOINT_CHANNEL_NOTICE_INTERVAL_MS
};
