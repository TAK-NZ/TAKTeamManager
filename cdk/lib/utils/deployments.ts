import { ContextEnvironmentConfig } from '../stack-config';

const positiveInteger = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 0;

/**
 * The environment variables for overseas deployment channels, from `app.deploymentChannels` in cdk.json. The app (the
 * Deployments page) and the sync worker (the Authentik groups) both need them. Every value is required: a missing or
 * invalid one fails the synth naming it.
 */
export function deploymentEnvironment(
  settings: ContextEnvironmentConfig['app']['deploymentChannels']
): Record<string, string> {
  const key = 'app.deploymentChannels';
  if (!settings) throw new Error(`${key} is missing in cdk.json`);
  const { enabled, reminderDays, reviewIntervalDays } = settings;
  if (typeof enabled !== 'boolean') throw new Error(`${key}.enabled must be true or false in cdk.json`);
  if (!Array.isArray(reminderDays) || reminderDays.length === 0 || !reminderDays.every(positiveInteger)) {
    throw new Error(`${key}.reminderDays must be a list of positive whole numbers in cdk.json`);
  }
  if (!positiveInteger(reviewIntervalDays)) {
    throw new Error(`${key}.reviewIntervalDays must be a positive whole number in cdk.json`);
  }
  return {
    DEPLOYMENT_CHANNELS_ENABLED: String(enabled),
    DEPLOYMENT_REMINDER_DAYS: reminderDays.join(','),
    DEPLOYMENT_REVIEW_INTERVAL_DAYS: String(reviewIntervalDays)
  };
}
