'use strict';

const { isInactivitySuspensionEnabled, getInactivitySettings } = require('./inactivity');

const env = (overrides = {}) => ({
  INACTIVITY_SUSPEND_AFTER_DAYS: '365',
  INACTIVITY_ADMIN_SUSPEND_AFTER_DAYS: '183',
  INACTIVITY_REMINDER_DAYS: '60,30,7',
  ...overrides
});

describe('isInactivitySuspensionEnabled', () => {
  it('is on only for the exact string "true"', () => {
    expect(isInactivitySuspensionEnabled({ INACTIVITY_SUSPENSION_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', '1', ' true ', 'false']) {
      expect(isInactivitySuspensionEnabled({ INACTIVITY_SUSPENSION_ENABLED: value })).toBe(false);
    }
  });
});

describe('getInactivitySettings', () => {
  it('reads the limits and sorts the reminder days, longest first', () => {
    expect(getInactivitySettings(env({ INACTIVITY_REMINDER_DAYS: '7, 60,30,30' })))
      .toEqual({ userDays: 365, adminDays: 183, reminderDays: [60, 30, 7] });
  });

  it.each([
    ['a missing limit', { INACTIVITY_SUSPEND_AFTER_DAYS: undefined }],
    ['a zero limit', { INACTIVITY_ADMIN_SUSPEND_AFTER_DAYS: '0' }],
    ['a negative limit', { INACTIVITY_SUSPEND_AFTER_DAYS: '-5' }],
    ['no reminder days', { INACTIVITY_REMINDER_DAYS: '' }],
    ['an unreadable reminder day', { INACTIVITY_REMINDER_DAYS: '60,soon' }],
    ['a first reminder as long as a limit', { INACTIVITY_REMINDER_DAYS: '183,7' }]
  ])('refuses %s', (_name, overrides) => {
    expect(getInactivitySettings(env(overrides))).toBeNull();
  });
});
