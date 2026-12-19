const { isCloudTakSessionsEnabled, getCloudTakSessionsConfig } = require('../cloudtakSessions');

describe('isCloudTakSessionsEnabled', () => {
  it('is true only for the exact string "true"', () => {
    expect(isCloudTakSessionsEnabled({ CLOUDTAK_SESSIONS_ENABLED: 'true' })).toBe(true);
  });

  it.each(['TRUE', 'True', ' true ', 'true ', '1', 'yes', 'false', '', undefined])(
    'is false for %p, so a near miss never switches the feature on',
    (value) => {
      expect(isCloudTakSessionsEnabled({ CLOUDTAK_SESSIONS_ENABLED: value })).toBe(false);
    }
  );

  it('is independent of CLOUDTAK_ENABLED and CLOUDTAK_URL', () => {
    expect(isCloudTakSessionsEnabled({ CLOUDTAK_ENABLED: 'true', CLOUDTAK_URL: 'https://map.example.nz' })).toBe(false);
    expect(isCloudTakSessionsEnabled({ CLOUDTAK_SESSIONS_ENABLED: 'true' })).toBe(true);
  });
});

describe('getCloudTakSessionsConfig', () => {
  const GOOD = { CLOUDTAK_URL: 'https://map.example.nz', CLOUDTAK_SESSIONS_TOKEN: 'secret-token' };

  it('returns the CloudTAK URL and the token when both are set', () => {
    expect(getCloudTakSessionsConfig(GOOD)).toEqual({ baseUrl: 'https://map.example.nz', token: 'secret-token' });
  });

  it('trims whitespace around the token', () => {
    expect(getCloudTakSessionsConfig({ ...GOOD, CLOUDTAK_SESSIONS_TOKEN: '  secret-token\n' }).token).toBe('secret-token');
  });

  it.each([
    ['no URL', { CLOUDTAK_SESSIONS_TOKEN: 'secret-token' }],
    ['an invalid URL', { CLOUDTAK_URL: 'map.example.nz', CLOUDTAK_SESSIONS_TOKEN: 'secret-token' }],
    ['a non-http URL', { CLOUDTAK_URL: 'ftp://map.example.nz', CLOUDTAK_SESSIONS_TOKEN: 'secret-token' }],
    ['no token', { CLOUDTAK_URL: 'https://map.example.nz' }],
    ['a blank token', { CLOUDTAK_URL: 'https://map.example.nz', CLOUDTAK_SESSIONS_TOKEN: '   ' }]
  ])('is null with %s, so a half-configured deployment never calls out', (_label, env) => {
    expect(getCloudTakSessionsConfig(env)).toBeNull();
  });
});
