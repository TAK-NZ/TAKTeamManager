// Configuration for node-pg-migrate.
//
// Reuses the same DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD environment
// variables already used by server/config/database.js and
// server/workers/syncWorker.js, instead of requiring a separate
// DATABASE_URL, so no additional environment variables need to be
// documented in .env.example.
//
// Usage (see package.json "migrate*" scripts):
//   npx node-pg-migrate up   --config-file database/migrate-config.js
//   npx node-pg-migrate down --config-file database/migrate-config.js
//
// No fallback credentials: DB_USER and DB_PASSWORD must be set (a local checkout gets them from .env), so a missing
// value fails here with a clear message instead of trying a well-known default password against whatever DB_HOST is.
// The host, port and database name keep their local defaults, which are not secrets.
//
// `db` is read when it is used (a getter), not when this file is first required, so requiring it never throws.
//
// TLS comes from server/config/databaseSsl.js, the same option the application's pool uses: in production the server
// certificate is verified. This file used to set `{ rejectUnauthorized: false }` in production, and database/init.js runs
// the migrations with it on every start.
require('dotenv').config();
const { resolveSslOption } = require('../server/config/databaseSsl');
function buildDbConfig(env = process.env) {
  const missing = ['DB_USER', 'DB_PASSWORD'].filter((name) => !env[name]);
  if (missing.length > 0) {
    throw new Error(`database/migrate-config.js: ${missing.join(' and ')} must be set (see .env.example)`);
  }
  return {
    host: env.DB_HOST || 'localhost',
    port: env.DB_PORT || 5432,
    database: env.DB_NAME || 'tak_team_manager',
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    ssl: resolveSslOption(env),
    // node-pg-migrate options (read from this same "db" config section)
    'migrations-dir': 'database/migrations',
    'migrations-table': 'pgmigrations',
    'migration-file-language': 'cjs'
  };
}
module.exports = {
  get db() {
    return buildDbConfig();
  },
  buildDbConfig
};
