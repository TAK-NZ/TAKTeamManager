'use strict';

/**
 * Inactive accounts: the switch and the settings.
 *
 * `INACTIVITY_SUSPENSION_ENABLED` arms the reminder emails AND the suspension (a reminder names a suspension date, so
 * one without the other would be untrue). True only for the exact string `'true'`; off by default. The report of who is
 * due is read-only and does not depend on it.
 *
 * The limits and reminder days have no default here: they are written out in `cdk/cdk.json` (and `.env.example` for
 * local runs). With a value missing or invalid, nothing is sent and nobody is suspended.
 */

function isInactivitySuspensionEnabled(env = process.env) {
  return env.INACTIVITY_SUSPENSION_ENABLED === 'true';
}

function positiveInteger(raw) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null;
  const n = parseInt(raw, 10);
  return n > 0 ? n : null;
}

/**
 * @returns {{userDays: number, adminDays: number, reminderDays: number[]}|null} `reminderDays` is sorted, longest first.
 *   null when anything is missing or invalid, including a first reminder that is not shorter than both limits.
 */
function getInactivitySettings(env = process.env) {
  const userDays = positiveInteger(env.INACTIVITY_SUSPEND_AFTER_DAYS);
  const adminDays = positiveInteger(env.INACTIVITY_ADMIN_SUSPEND_AFTER_DAYS);
  if (userDays === null || adminDays === null || typeof env.INACTIVITY_REMINDER_DAYS !== 'string') return null;

  const parsed = env.INACTIVITY_REMINDER_DAYS.split(',').map(positiveInteger);
  if (parsed.length === 0 || parsed.includes(null)) return null;
  const reminderDays = [...new Set(parsed)].sort((a, b) => b - a);
  if (reminderDays[0] >= Math.min(userDays, adminDays)) return null;

  return { userDays, adminDays, reminderDays };
}

module.exports = { isInactivitySuspensionEnabled, getInactivitySettings };
