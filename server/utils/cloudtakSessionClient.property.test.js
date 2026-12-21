// Feature: client-mix-by-device, Property 1: classifyCloudTakSessionFamily is total
// **Validates:** the function's own contract
'use strict';

const fc = require('fast-check');
const { test } = require('@fast-check/jest');

const { CLOUDTAK_SUBFAMILIES, classifyCloudTakSessionFamily } = require('./cloudtakSessionClient');

const VALID_VALUES = new Set(Object.values(CLOUDTAK_SUBFAMILIES));

describe('classifyCloudTakSessionFamily property', () => {
  test.prop([fc.anything()], { numRuns: 300 })(
    'never throws and always returns one of CLOUDTAK_SUBFAMILIES, for any whole-object input',
    (input) => {
      const result = classifyCloudTakSessionFamily(input);
      expect(VALID_VALUES.has(result)).toBe(true);
    }
  );

  test.prop([
    fc.oneof(
      fc.constant(null),
      fc.constant(undefined),
      fc.anything()
    )
  ], { numRuns: 300 })(
    'never throws for an arbitrary user_agent field value',
    (userAgent) => {
      const result = classifyCloudTakSessionFamily({ user_agent: userAgent });
      expect(VALID_VALUES.has(result)).toBe(true);
    }
  );

  it('never throws for null or undefined as the whole input', () => {
    expect(VALID_VALUES.has(classifyCloudTakSessionFamily(null))).toBe(true);
    expect(VALID_VALUES.has(classifyCloudTakSessionFamily(undefined))).toBe(true);
  });
});
