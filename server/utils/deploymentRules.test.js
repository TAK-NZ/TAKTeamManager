const rules = require('./deploymentRules');
const { STANDING_COUNTRY_CODES } = require('../config/deployments');

describe('deploymentRules naming', () => {
  it('builds an ASCII group name without commas', () => {
    expect(rules.groupName('TON', ' - ')).toBe('tak_Overseas - Tonga');
    expect(rules.groupName('TUR', ' - ')).toBe('tak_Overseas - Turkiye');
    expect(rules.groupName('SHN', ' - ')).toBe('tak_Overseas - Saint Helena Ascension and Tristan da Cunha');
    expect(rules.channelName('TUR', ' - ')).toBe('Overseas - Türkiye');
  });

  it('knows every standing country, and never offers New Zealand', () => {
    expect(STANDING_COUNTRY_CODES.every(rules.isSelectableCountry)).toBe(true);
    expect(rules.isSelectableCountry('NZL')).toBe(false);
    expect(rules.isSelectableCountry('XXX')).toBe(false);
  });

  it('accepts only real calendar dates', () => {
    expect(rules.isIsoDate('2027-02-28')).toBe(true);
    for (const value of ['2027-02-30', '2027-2-1', 'soon', undefined]) expect(rules.isIsoDate(value)).toBe(false);
  });
});

describe('dueReminder', () => {
  const days = [14, 3];

  it('sends each reminder once, closest first', () => {
    expect(rules.dueReminder(20, days, null)).toBeNull();
    expect(rules.dueReminder(14, days, null)).toBe(14);
    expect(rules.dueReminder(10, days, 14)).toBeNull();
    expect(rules.dueReminder(3, days, 14)).toBe(3);
    expect(rules.dueReminder(0, days, 3)).toBeNull();
  });

  it('sends only one to a deployment created inside both thresholds', () => {
    expect(rules.dueReminder(2, days, null)).toBe(3);
  });

  it('counts whole days across a daylight saving change', () => {
    expect(rules.daysBetween('2027-09-25', '2027-09-28')).toBe(3);
  });
});

describe('who takes over from a departed owner', () => {
  it('is the New Zealand organisation staying longest, never a foreign partner, and nobody on a standing channel', () => {
    const remaining = [{ team_id: 3, country_code: 'TON' }, { team_id: 2, country_code: null }];
    expect(rules.nextOwner(remaining, false)).toBe(2);
    expect(rules.nextOwner([remaining[0]], false)).toBeNull();
    expect(rules.nextOwner(remaining, true)).toBeNull();
  });
});
