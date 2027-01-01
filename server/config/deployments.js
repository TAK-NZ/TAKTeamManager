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

module.exports = {
  isDeploymentChannelsEnabled,
  STANDING_COUNTRY_CODES,
  EXCLUDED_COUNTRY_CODES,
  DEPLOYMENT_CHANNEL_PREFIX,
  DEPLOYMENT_SYNC_INTERVAL_MS
};
