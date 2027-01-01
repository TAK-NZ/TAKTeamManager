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
