const fc = require('fast-check');
const { isOlderThanMaxAge } = require('./sessionAge');
const NOW = 1_800_000_000;
const MAX = 16 * 60 * 60;
describe('isOlderThanMaxAge', () => {
  describe('boundary, at -1 / 0 / +1 second around the limit', () => {
    it.each([
      [-1, false, 'a second inside the limit'],
      [0, false, 'exactly at the limit'],
      [1, true, 'a second past the limit']
    ])('a token %i seconds from the limit is too old=%p (%s)', (offset, tooOld) => {
      expect(isOlderThanMaxAge(NOW - MAX - offset, NOW, MAX)).toBe(tooOld);
    });
    it('a token just issued is accepted', () => {
      expect(isOlderThanMaxAge(NOW, NOW, MAX)).toBe(false);
    });
    it('a token of 15 hours is accepted and one of 7 days is refused', () => {
      expect(isOlderThanMaxAge(NOW - 15 * 3600, NOW, MAX)).toBe(false);
      expect(isOlderThanMaxAge(NOW - 7 * 86400, NOW, MAX)).toBe(true);
    });
  });
  describe('clock skew', () => {
    it('accepts an iat a few seconds in the future', () => {
      expect(isOlderThanMaxAge(NOW + 30, NOW, MAX)).toBe(false);
    });
    it('refuses an iat further in the future than the allowance', () => {
      expect(isOlderThanMaxAge(NOW + 61, NOW, MAX)).toBe(true);
      expect(isOlderThanMaxAge(NOW + 3600, NOW, MAX)).toBe(true);
    });
  });
  describe('fail-closed on anything unreadable', () => {
    it.each([undefined, null, NaN, Infinity, -Infinity, '1800000000', {}, [], true])('iat %p is refused', (iat) => {
      expect(isOlderThanMaxAge(iat, NOW, MAX)).toBe(true);
    });
    it.each([NaN, Infinity, undefined, null, '1800000000'])('a clock of %p refuses the token', (now) => {
      expect(isOlderThanMaxAge(NOW, now, MAX)).toBe(true);
    });
    it.each([0, -5, NaN, Infinity, undefined, null, '57600'])('a limit of %p refuses the token', (max) => {
      expect(isOlderThanMaxAge(NOW, NOW, max)).toBe(true);
    });
  });
  describe('property: age decides', () => {
    it('is too old exactly when the age is more than the limit (iat not in the future)', () => {
      fc.assert(fc.property(
        fc.integer({ min: 0, max: 100 * 86400 }),
        fc.integer({ min: 60, max: 30 * 86400 }),
        (age, max) => isOlderThanMaxAge(NOW - age, NOW, max) === (age > max)
      ));
    });
  });
});
