/**
 * Authentik's authenticator list, turned into what a person sees on their Dashboard.
 */
const TYPES = [
  ['authentik_stages_authenticator_webauthn.webauthndevice', 'passkey'],
  ['authentik_stages_authenticator_totp.totpdevice', 'totp'],
  ['authentik_stages_authenticator_static.staticdevice', 'recovery']
];
const TYPE_BY_MODEL = new Map(TYPES);
const ORDER = [...TYPES.map(([, type]) => type), 'other'];

/** Names Authentik gives by itself. They say nothing the type does not; a name the person chose does. */
const DEFAULT_NAMES = new Set(['WebAuthn Device', 'TOTP Authenticator', 'Static Token']);
/** "authentik: Unknown devices" stands for a passkey whose provider is not known. */
const isPlaceholder = (text) => text.startsWith('authentik:');

function detailOf(device) {
  const provider = String(device.extra_description || '');
  const name = String(device.name || '');
  const chosen = name === provider || DEFAULT_NAMES.has(name) ? '' : name;
  return [chosen, provider].filter((part) => part && !isPlaceholder(part)).join(' · ') || null;
}

/**
 * @param {Array<object>} devices `GET /authenticators/admin/all/` rows of ONE user
 * @returns {Array<{type: string, detail: string|null, addedAt: string|null, lastUsedAt: string|null}>}
 *   Confirmed authenticators only (an abandoned set-up is not one), passkeys first, oldest first. No Authentik id.
 */
function toSignInMethods(devices) {
  return devices
    .filter((device) => device.confirmed === true)
    .map((device) => ({
      type: TYPE_BY_MODEL.get(String(device.meta_model_name || '').toLowerCase()) || 'other',
      detail: detailOf(device),
      addedAt: device.created || null,
      lastUsedAt: device.last_used || null
    }))
    .sort((a, b) => ORDER.indexOf(a.type) - ORDER.indexOf(b.type) || String(a.addedAt).localeCompare(String(b.addedAt)));
}

module.exports = { toSignInMethods };
