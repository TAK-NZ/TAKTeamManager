import { resolveRegion } from '../../lib/utils/resolve-region';

/**
 * TM-06 (`TAK-NZ/nzism-ca`): the CDK entry point must never silently deploy to a guessed region.
 */
describe('resolveRegion', () => {
  it('prefers CDK_DEFAULT_REGION over the context default', () => {
    expect(resolveRegion('us-west-2', 'ap-southeast-2')).toBe('us-west-2');
  });

  it('falls back to the context region (--context tak-region / tak-defaults.region) when CDK_DEFAULT_REGION is unset', () => {
    expect(resolveRegion(undefined, 'ap-southeast-2')).toBe('ap-southeast-2');
  });

  it('throws, naming how to set it, when neither source resolves a region', () => {
    expect(() => resolveRegion(undefined, undefined)).toThrow(/No AWS region could be resolved/);
    expect(() => resolveRegion(undefined, undefined)).toThrow(/tak-region/);
  });

  it('treats an empty string the same as unset (never an empty-string region)', () => {
    expect(() => resolveRegion('', '')).toThrow(/No AWS region could be resolved/);
  });

  it('never silently returns ap-southeast-2 when nothing was supplied (the old, removed default)', () => {
    expect(() => resolveRegion(undefined, undefined)).toThrow();
  });
});
