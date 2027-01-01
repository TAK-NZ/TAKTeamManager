const { toSignInMethods } = require('./authenticators');

const device = (model, extra) => ({
  meta_model_name: `authentik_stages_authenticator_${model}`, confirmed: true, name: '', extra_description: null,
  created: '2027-01-01T00:00:00Z', last_used: null, pk: '7', ...extra
});

describe('toSignInMethods', () => {
  it('names the type, orders passkeys first then oldest first, and passes no Authentik id on', () => {
    const methods = toSignInMethods([
      device('static.staticdevice', { name: 'Static Token' }),
      device('totp.totpdevice', { name: 'TOTP Authenticator', last_used: '2027-02-01T00:00:00Z' }),
      device('webauthn.webauthndevice', { name: 'iCloud Keychain', extra_description: 'iCloud Keychain', created: '2027-03-01T00:00:00Z' }),
      device('webauthn.webauthndevice', { name: 'WebAuthn Device' })
    ]);
    expect(methods.map((m) => [m.type, m.detail])).toEqual([
      ['passkey', null], ['passkey', 'iCloud Keychain'], ['totp', null], ['recovery', null]
    ]);
    expect(methods[2]).toEqual({ type: 'totp', detail: null, addedAt: '2027-01-01T00:00:00Z', lastUsedAt: '2027-02-01T00:00:00Z' });
  });

  it('shows a name the person chose, beside the provider, and drops the unknown-provider placeholder', () => {
    const passkey = (name, provider) =>
      toSignInMethods([device('webauthn.webauthndevice', { name, extra_description: provider })])[0].detail;
    expect(passkey('Work key', 'YubiKey 5')).toBe('Work key · YubiKey 5');
    expect(passkey('authentik: Unknown devices', 'authentik: Unknown devices')).toBeNull();
    expect(passkey('Old phone', 'authentik: Unknown devices')).toBe('Old phone');
  });

  it('leaves out a set-up that was never finished, and keeps a kind it does not know', () => {
    expect(toSignInMethods([
      device('totp.totpdevice', { confirmed: false }),
      device('sms.smsdevice', {})
    ]).map((m) => m.type)).toEqual(['other']);
  });
});
