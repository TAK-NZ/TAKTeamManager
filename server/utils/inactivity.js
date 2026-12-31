'use strict';

/**
 * Inactive accounts: what, if anything, to do with one account now.
 *
 * An account is due at `last activity + limit`. Reminders go out before that date, and the suspension date is never
 * earlier than one full first-reminder period after the first reminder, so an account that is already past its limit
 * when this is switched on still gets every reminder.
 *
 * A "notice" is the record that a first reminder was sent: the activity it was based on, the suspension date it named
 * and the last reminder tier sent. No account is suspended without one.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** The latest of the given instants, ignoring anything that is not a date; null when none is. */
function latestDate(...values) {
  let latest = null;
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) continue;
    if (latest === null || date.getTime() > latest.getTime()) latest = date;
  }
  return latest;
}

/**
 * @param {object} input
 * @param {Date} input.now
 * @param {Date} input.activityAt last activity
 * @param {number} input.limitDays
 * @param {number[]} input.reminderDays longest first
 * @param {{activityAt: Date, suspendOn: Date, lastTier: number}|null} input.notice
 * @returns {{action: 'none'}
 *   |{action: 'clear'}
 *   |{action: 'suspend', suspendOn: Date}
 *   |{action: 'remind', tier: number, suspendOn: Date, first: boolean}} `clear` means the notice no longer applies.
 */
function decideInactivity({ now, activityAt, limitDays, reminderDays, notice }) {
  const lead = reminderDays[0];
  const final = reminderDays[reminderDays.length - 1];
  const due = activityAt.getTime() + limitDays * DAY_MS;
  const nowMs = now.getTime();

  // A notice stops applying when the person has been active since, when the limit now ends later than the date it
  // named, or when that date is so long past that the job cannot have been running: start again with a first reminder
  // rather than suspend on a warning that old.
  const superseded = Boolean(notice) && (
    activityAt.getTime() > notice.activityAt.getTime()
    || due > notice.suspendOn.getTime()
    || nowMs - notice.suspendOn.getTime() > final * DAY_MS
  );
  const current = superseded ? null : notice;

  if (!current) {
    if (nowMs < due - lead * DAY_MS) return { action: notice ? 'clear' : 'none' };
    return { action: 'remind', tier: lead, suspendOn: new Date(Math.max(due, nowMs + lead * DAY_MS)), first: true };
  }

  const suspendOn = current.suspendOn;
  if (nowMs >= suspendOn.getTime()) {
    // The last reminder never went out (mail was failing): send it, and give the time it promises
    if (current.lastTier > final) {
      return { action: 'remind', tier: final, suspendOn: new Date(nowMs + final * DAY_MS), first: false };
    }
    return { action: 'suspend', suspendOn };
  }

  const daysLeft = Math.ceil((suspendOn.getTime() - nowMs) / DAY_MS);
  const dueTiers = reminderDays.filter((tier) => daysLeft <= tier && tier < current.lastTier);
  if (dueTiers.length === 0) return { action: 'none' };
  return { action: 'remind', tier: dueTiers[dueTiers.length - 1], suspendOn, first: false };
}

module.exports = { DAY_MS, latestDate, decideInactivity };
