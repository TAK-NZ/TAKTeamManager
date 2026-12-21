'use strict';
/**
 * The TLS option for every connection to the application database: the pool (`server/config/database.js`) and the
 * migration runner (`database/migrate-config.js`, used by `database/init.js` on every start in production).
 *
 * In production TLS is on and the server certificate is VERIFIED (`rejectUnauthorized: true`), against the CA bundle
 * `DB_CA_PATH` names when it is set (the Amazon RDS bundle baked into the image), otherwise against Node's own trust store.
 * Outside production there is no TLS (a local Postgres has no listener for it). `rejectUnauthorized: false` is never
 * returned, in any environment: the migration runner used to carry its own copy of this option that did exactly that.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {(path: string) => Buffer} [readFile]
 * @returns {false | { rejectUnauthorized: true, ca?: Buffer }}
 */
function resolveSslOption(env = process.env, readFile = require('fs').readFileSync) {
  if (env.NODE_ENV !== 'production') {
    return false;
  }
  const caPath = env.DB_CA_PATH;
  if (typeof caPath === 'string' && caPath.trim().length > 0) {
    return { rejectUnauthorized: true, ca: readFile(caPath) };
  }
  return { rejectUnauthorized: true };
}
module.exports = { resolveSslOption };
