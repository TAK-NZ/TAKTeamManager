import { ContextEnvironmentConfig } from '../stack-config';

const positiveInteger = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 0;

/**
 * The environment variables for the inactive-account rules, from `app.inactivitySuspension` in cdk.json. The app (the
 * report) and the sync worker (the reminders and suspension) both need them. Every value is required: a missing or
 * invalid one fails the synth naming it, rather than leaving the deployed job to do nothing.
 */
export function inactivityEnvironment(
  settings: ContextEnvironmentConfig['app']['inactivitySuspension']
): Record<string, string> {
  const key = 'app.inactivitySuspension';
  if (!settings) throw new Error(`${key} is missing in cdk.json`);
  const { enabled, suspendAfterDays, adminSuspendAfterDays, reminderDays } = settings;
  if (typeof enabled !== 'boolean') throw new Error(`${key}.enabled must be true or false in cdk.json`);
  if (!positiveInteger(suspendAfterDays)) throw new Error(`${key}.suspendAfterDays must be a positive whole number in cdk.json`);
  if (!positiveInteger(adminSuspendAfterDays)) {
    throw new Error(`${key}.adminSuspendAfterDays must be a positive whole number in cdk.json`);
  }
  if (!Array.isArray(reminderDays) || reminderDays.length === 0 || !reminderDays.every(positiveInteger)) {
    throw new Error(`${key}.reminderDays must be a list of positive whole numbers in cdk.json`);
  }
  if (Math.max(...reminderDays) >= Math.min(suspendAfterDays, adminSuspendAfterDays)) {
    throw new Error(`${key}.reminderDays must all be shorter than both limits in cdk.json`);
  }
  return {
    INACTIVITY_SUSPENSION_ENABLED: String(enabled),
    INACTIVITY_SUSPEND_AFTER_DAYS: String(suspendAfterDays),
    INACTIVITY_ADMIN_SUSPEND_AFTER_DAYS: String(adminSuspendAfterDays),
    INACTIVITY_REMINDER_DAYS: reminderDays.join(',')
  };
}
