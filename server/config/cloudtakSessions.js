const { resolveCloudTakUrl } = require('../utils/cloudtakUrl');

/**
 * CloudTAK login sessions enablement flag (server-side only).
 *
 * `isCloudTakSessionsEnabled` derives the flag from the `CLOUDTAK_SESSIONS_ENABLED`
 * environment variable. It is true ONLY when the value is exactly the string `'true'`;
 * an unset, empty or any-other value (including `'TRUE'`, `' true '`, `'1'`) yields false.
 *
 * It gates listing and ending the caller's CloudTAK login sessions on My Devices. It is
 * independent of `CLOUDTAK_ENABLED` (the Authentik agency-group sync) and of
 * `CLOUDTAK_URL` (the public link on the Downloads page): enabling one never enables
 * another.
 *
 * Read on the SERVER ONLY. It is deliberately NOT surfaced through the
 * Public_Config_Endpoint (`GET /api/config/public`); the client finds out by asking for
 * the sessions and treating a 404 as "feature off".
 *
 * @param {NodeJS.ProcessEnv} [env=process.env] Environment source; injectable for testing.
 * @returns {boolean} true iff `env.CLOUDTAK_SESSIONS_ENABLED === 'true'`.
 */
function isCloudTakSessionsEnabled(env = process.env) {
  return env.CLOUDTAK_SESSIONS_ENABLED === 'true';
}

/**
 * Where and how to call the CloudTAK session manager API.
 *
 * The base URL is `CLOUDTAK_URL`, the same value the Downloads page links to. The token is
 * `CLOUDTAK_SESSIONS_TOKEN`, CloudTAK's `SESSION_MANAGER_TOKEN`: it lists and ends login
 * sessions and opens nothing else in CloudTAK. Never log it.
 *
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @returns {{ baseUrl: string, token: string } | null} null when either part is missing,
 *   so a half-configured deployment answers as "not available" rather than calling out.
 */
function getCloudTakSessionsConfig(env = process.env) {
  const baseUrl = resolveCloudTakUrl(env.CLOUDTAK_URL);
  const token = typeof env.CLOUDTAK_SESSIONS_TOKEN === 'string' ? env.CLOUDTAK_SESSIONS_TOKEN.trim() : '';
  if (!baseUrl || !token) return null;
  return { baseUrl: baseUrl.trim(), token };
}

module.exports = { isCloudTakSessionsEnabled, getCloudTakSessionsConfig };
