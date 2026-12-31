'use strict';

const { DAY_MS, latestDate, decideInactivity } = require('./inactivity');

const NOW = new Date('2027-06-01T00:00:00Z');
const REMINDERS = [60, 30, 7];
const daysAgo = (n) => new Date(NOW.getTime() - n * DAY_MS);
const daysAhead = (n) => new Date(NOW.getTime() + n * DAY_MS);
const decide = (activityDaysAgo, notice = null) => decideInactivity({
  now: NOW, activityAt: daysAgo(activityDaysAgo), limitDays: 365, reminderDays: REMINDERS, notice
});
const notice = (activityDaysAgo, suspendInDays, lastTier) => ({
  activityAt: daysAgo(activityDaysAgo), suspendOn: daysAhead(suspendInDays), lastTier
});

describe('latestDate', () => {
  it('takes the latest, ignoring missing and unreadable values', () => {
    expect(latestDate(null, '2027-01-01T00:00:00Z', 'nonsense', new Date('2026-01-01T00:00:00Z'), undefined))
      .toEqual(new Date('2027-01-01T00:00:00Z'));
    expect(latestDate(null, undefined)).toBeNull();
  });
});

describe('decideInactivity', () => {
  it('does nothing until the first reminder period starts', () => {
    expect(decide(304)).toEqual({ action: 'none' });
  });

  it('sends the first reminder 60 days before the limit and names the limit date', () => {
    expect(decide(305)).toEqual({ action: 'remind', tier: 60, suspendOn: daysAhead(60), first: true });
  });

  it('gives an account already past its limit the full 60 days', () => {
    expect(decide(900)).toEqual({ action: 'remind', tier: 60, suspendOn: daysAhead(60), first: true });
  });

  it('sends each later reminder once, when its day comes', () => {
    expect(decide(334, notice(334, 31, 60))).toEqual({ action: 'none' });
    expect(decide(335, notice(335, 30, 60))).toMatchObject({ action: 'remind', tier: 30, first: false });
    expect(decide(336, notice(336, 29, 30))).toEqual({ action: 'none' });
    expect(decide(358, notice(358, 7, 30))).toMatchObject({ action: 'remind', tier: 7 });
    expect(decide(359, notice(359, 6, 7))).toEqual({ action: 'none' });
  });

  it('sends only the most urgent reminder when several are overdue', () => {
    expect(decide(360, notice(360, 5, 60))).toMatchObject({ action: 'remind', tier: 7 });
  });

  it('suspends on the date once the last reminder has gone out', () => {
    expect(decide(365, notice(365, 0, 7))).toMatchObject({ action: 'suspend' });
  });

  it('sends the last reminder, with its 7 days, instead of suspending when it never went out', () => {
    expect(decide(366, notice(366, -1, 30))).toEqual({ action: 'remind', tier: 7, suspendOn: daysAhead(7), first: false });
  });

  it('starts again rather than suspend on a warning older than the last reminder period', () => {
    expect(decide(500, notice(500, -8, 7))).toMatchObject({ action: 'remind', tier: 60, first: true });
  });

  it('forgets the notice when the person has been active since', () => {
    expect(decide(1, notice(365, 0, 7))).toEqual({ action: 'clear' });
  });

  it('forgets the notice when the limit now ends later than the date it named', () => {
    // Was a team admin (183 days), is now an ordinary user (365)
    expect(decide(200, notice(200, 3, 7))).toEqual({ action: 'clear' });
  });

  it('never suspends an account that has had no reminder, however old its activity', () => {
    for (const age of [365, 366, 1000, 10000]) {
      expect(decide(age).action).toBe('remind');
    }
  });
});
