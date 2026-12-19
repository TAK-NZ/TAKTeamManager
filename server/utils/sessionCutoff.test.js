const { isEndedByCutoff } = require('./sessionCutoff');

// The cut-off is an instant (a Date from Postgres); the token's `iat` is in whole seconds. Independent of the
// subject: the expectations below are written out from the rule "ended when iat <= floor(cut-off seconds)".
const CUTOFF_SECONDS = 1_800_000_000;
const CUTOFF = new Date(CUTOFF_SECONDS * 1000 + 500); // half a second past the whole second

describe('isEndedByCutoff', () => {
  describe('boundary, at -1 / 0 / +1 second', () => {
    it.each([
      [-1, true, 'a second before'],
      [0, true, 'the same second (cannot be told from one issued just before)'],
      [1, false, 'a second after']
    ])('iat %i seconds from the cut-off second is ended=%p (%s)', (offset, ended) => {
      expect(isEndedByCutoff(CUTOFF_SECONDS + offset, CUTOFF)).toBe(ended);
    });

    it('treats a cut-off exactly on a whole second the same way', () => {
      const exact = new Date(CUTOFF_SECONDS * 1000);
      expect(isEndedByCutoff(CUTOFF_SECONDS - 1, exact)).toBe(true);
      expect(isEndedByCutoff(CUTOFF_SECONDS, exact)).toBe(true);
      expect(isEndedByCutoff(CUTOFF_SECONDS + 1, exact)).toBe(false);
    });

    it('compares in whole seconds: a token issued in the second AFTER a mid-second cut-off survives', () => {
      expect(isEndedByCutoff(CUTOFF_SECONDS + 1, new Date(CUTOFF_SECONDS * 1000 + 999))).toBe(false);
    });
  });

  describe('a broad range, far from the boundary', () => {
    it('ends tokens from long ago and keeps tokens from long after', () => {
      for (const days of [1, 7, 30, 365]) {
        expect(isEndedByCutoff(CUTOFF_SECONDS - days * 86400, CUTOFF)).toBe(true);
        expect(isEndedByCutoff(CUTOFF_SECONDS + days * 86400, CUTOFF)).toBe(false);
      }
    });
  });

  describe('no cut-off: behaves as before the column existed', () => {
    it.each([null, undefined])('ends nothing for %p, whatever the token says', (cutoff) => {
      for (const iat of [0, 1, CUTOFF_SECONDS, undefined, null, 'x', NaN]) {
        expect(isEndedByCutoff(iat, cutoff)).toBe(false);
      }
    });
  });

  describe('with a cut-off, fails closed on anything it cannot read', () => {
    it.each([undefined, null, NaN, Infinity, -Infinity, '1800000000', {}, [], true, Symbol('iat'), 10n])(
      'ends a token whose iat is %p',
      (iat) => {
        expect(isEndedByCutoff(iat, CUTOFF)).toBe(true);
      }
    );

    it.each(['not a date', NaN, {}, new Date('nope')])('ends every token when the cut-off is %p', (cutoff) => {
      expect(isEndedByCutoff(CUTOFF_SECONDS + 1_000_000, cutoff)).toBe(true);
    });
  });

  describe('accepts the forms a cut-off arrives in', () => {
    it('a Date, an ISO string and epoch milliseconds mean the same instant', () => {
      const ms = CUTOFF_SECONDS * 1000 + 500;
      for (const cutoff of [new Date(ms), new Date(ms).toISOString(), ms]) {
        expect(isEndedByCutoff(CUTOFF_SECONDS, cutoff)).toBe(true);
        expect(isEndedByCutoff(CUTOFF_SECONDS + 1, cutoff)).toBe(false);
      }
    });
  });

  it('never throws, whatever it is given', () => {
    const hostile = { valueOf() { throw new Error('boom'); }, toString() { throw new Error('boom'); } };
    for (const iat of [hostile, Symbol('x'), 5n, undefined]) {
      for (const cutoff of [hostile, Symbol('x'), 5n, undefined, new Date()]) {
        let result;
        // `new Date(symbol)` and friends can throw inside the Date constructor; the contract is "total".
        try {
          result = isEndedByCutoff(iat, cutoff);
        } catch (error) {
          throw new Error(`threw for iat=${String(iat && iat.constructor && iat.constructor.name)} cutoff=${String(cutoff && cutoff.constructor && cutoff.constructor.name)}: ${error.message}`);
        }
        expect(typeof result).toBe('boolean');
      }
    }
  });
});
