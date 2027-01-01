/**
 * Overseas deployment channels: the feature gate and the fixed country list.
 */

/** True ONLY for the exact string 'true'; off by default. Server-only, never in the public config. */
function isDeploymentChannelsEnabled(env = process.env) {
  return env.DEPLOYMENT_CHANNELS_ENABLED === 'true';
}

/**
 * The Pacific countries with a standing channel (no end date), as docs.tak.nz lists them. Every other country gets a
 * temporary channel that needs one.
 */
const STANDING_COUNTRY_CODES = Object.freeze([
  'COK', 'FJI', 'KIR', 'NIU', 'PNG', 'WSM', 'SLB', 'TKL', 'TON', 'TUV', 'VUT'
]);

/** Domestic channels are Response/Coordination, so New Zealand has no overseas channel. */
const EXCLUDED_COUNTRY_CODES = Object.freeze(['NZL']);

const DEPLOYMENT_CHANNEL_PREFIX = 'Overseas';

/** How often the worker re-checks every deployment group, to catch membership changes made elsewhere. */
const DEPLOYMENT_SYNC_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Days before a temporary deployment's end date on which the owner is reminded. No default in code: the value is in
 * cdk.json, and with it unset or unusable nobody is reminded (deployments still end on their date).
 */
function getReminderDays(env = process.env) {
  return String(env.DEPLOYMENT_REMINDER_DAYS || '')
    .split(',')
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isInteger(value) && value > 0);
}

/** Days between reviews of a standing channel's people. Unset or unusable means no reviews; the value is in cdk.json. */
function getReviewIntervalDays(env = process.env) {
  const value = Number(env.DEPLOYMENT_REVIEW_INTERVAL_DAYS || '');
  return Number.isInteger(value) && value > 0 ? value : null;
}

/** How often the worker looks for reminders and reviews that are due. */
const DEPLOYMENT_NOTICE_INTERVAL_MS = 60 * 60 * 1000;

module.exports = {
  getReminderDays,
  getReviewIntervalDays,
  DEPLOYMENT_NOTICE_INTERVAL_MS,
  isDeploymentChannelsEnabled,
  STANDING_COUNTRY_CODES,
  EXCLUDED_COUNTRY_CODES,
  DEPLOYMENT_CHANNEL_PREFIX,
  DEPLOYMENT_SYNC_INTERVAL_MS
};
