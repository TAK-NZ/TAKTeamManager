/**
 * database/migrate-config.js: no fallback credentials, and TLS that verifies the server certificate in production.
 * `database/init.js` runs the migrations with this config on every start.
 */
const { buildDbConfig } = require('./migrate-config');
const BASE = { DB_HOST: 'db.example.test', DB_PORT: '5433', DB_NAME: 'tm', DB_USER: 'app', DB_PASSWORD: 's3cret' };
describe('migrate-config', () => {
  it('uses the DB_* variables as given', () => {
    expect(buildDbConfig({ ...BASE })).toMatchObject({
      host: 'db.example.test', port: '5433', database: 'tm', user: 'app', password: 's3cret', ssl: false,
      'migrations-dir': 'database/migrations', 'migrations-table': 'pgmigrations', 'migration-file-language': 'cjs'
    });
  });
  it('keeps the local defaults for host, port and database name only', () => {
    expect(buildDbConfig({ DB_USER: 'app', DB_PASSWORD: 'x' })).toMatchObject({ host: 'localhost', port: 5432, database: 'tak_team_manager' });
  });
  it.each([
    [{ DB_PASSWORD: 'x' }, 'DB_USER'],
    [{ DB_USER: 'app' }, 'DB_PASSWORD'],
    [{}, 'DB_USER and DB_PASSWORD'],
    [{ DB_USER: '', DB_PASSWORD: '' }, 'DB_USER and DB_PASSWORD']
  ])('throws, naming what is missing, with no default user or password: %j', (env, named) => {
    expect(() => buildDbConfig(env)).toThrow(named);
    try { buildDbConfig(env) } catch (error) { expect(error.message).not.toMatch(/postgres/i) }
  });
  it('verifies the server certificate in production, whether or not a CA bundle is named', () => {
    expect(buildDbConfig({ ...BASE, NODE_ENV: 'production' }).ssl).toEqual({ rejectUnauthorized: true });
  });
  it('never sets rejectUnauthorized: false', () => {
    for (const NODE_ENV of ['production', 'development', 'test', undefined]) {
      expect(JSON.stringify(buildDbConfig({ ...BASE, NODE_ENV }).ssl)).not.toContain('"rejectUnauthorized":false');
    }
  });
  it('does not throw when the module is only required (db is read when used)', () => {
    const saved = { u: process.env.DB_USER, p: process.env.DB_PASSWORD };
    delete process.env.DB_USER; delete process.env.DB_PASSWORD;
    try {
      jest.isolateModules(() => {
        // a checkout's own .env would put the variables straight back
        jest.doMock('dotenv', () => ({ config: () => ({}) }));
        const config = require('./migrate-config');
        expect(() => config.db).toThrow('DB_USER and DB_PASSWORD');
      });
    } finally {
      if (saved.u !== undefined) process.env.DB_USER = saved.u;
      if (saved.p !== undefined) process.env.DB_PASSWORD = saved.p;
    }
  });
});
