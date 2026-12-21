/**
 * Real-Postgres guard for `1791300000000_audit-logs-append-only.cjs`.
 *
 * `audit_logs` may be INSERTed into and read, and nothing else: UPDATE, TRUNCATE and every DELETE are refused by a trigger,
 * except a DELETE in a transaction that set `app.audit_retention` to `on`, which only `purge_expired_audit_logs` (the
 * retention job's function) and the test helper do. The mocked unit tests of the job cannot see any of this.
 *
 * Excluded from `npm test` (`*.integration.test.js`). Run explicitly:
 *
 *   npx jest database/migrations/__tests__/auditLogsAppendOnly.integration.test.js \
 *     --testPathIgnorePatterns=/node_modules/ /client/
 */
const fs = require('fs');
const path = require('path');
const {
  createThrowawayDatabase,
  dropThrowawayDatabase,
  runMigrationChain
} = require('../../testHelpers/throwawayDatabase');
const { deleteAuditLogs } = require('../../testHelpers/auditLogCleanup');
const MIGRATIONS_DIR = path.join(__dirname, '..');
const MIGRATION_FILE = '1791300000000_audit-logs-append-only.cjs';
const migrationPresent = fs.existsSync(path.join(MIGRATIONS_DIR, MIGRATION_FILE));
const STEPS_FROM_THIS_MIGRATION = migrationPresent
  ? fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.cjs') && f >= MIGRATION_FILE).length
  : 0;
const ORIGINAL_ENV = {
  DB_HOST: process.env.DB_HOST,
  DB_PORT: process.env.DB_PORT,
  DB_USER: process.env.DB_USER,
  DB_PASSWORD: process.env.DB_PASSWORD
};
process.env.DB_HOST = process.env.DB_HOST || 'localhost';
process.env.DB_PORT = process.env.DB_PORT || '15433';
process.env.DB_USER = process.env.DB_USER || 'postgres';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'postgres123';
const describeIfPresent = migrationPresent ? describe : describe.skip;
describeIfPresent('audit_logs is append-only', () => {
  const DB_NAME = `audit_append_only_test_${Date.now()}`;
  let pool;
  const refused = async (promise) => {
    const error = await promise.then(() => null, (e) => e);
    expect(error).not.toBeNull();
    expect(error.code).toBe('42501');
    expect(error.message).toMatch(/audit_logs is append-only/);
  };
  const count = async (where = 'true') => (await pool.query(`SELECT count(*)::int AS n FROM audit_logs WHERE ${where}`)).rows[0].n;
  const insert = (action, createdAt = null) =>
    pool.query(
      `INSERT INTO audit_logs (action, resource_type, details, created_at) VALUES ($1, 'test', '{}', COALESCE($2::timestamp, now())) RETURNING id`,
      [action, createdAt]
    );
  beforeAll(async () => {
    pool = await createThrowawayDatabase(DB_NAME, 'The audit_logs append-only guard');
    runMigrationChain(DB_NAME, MIGRATIONS_DIR);
  }, 180000);
  afterAll(async () => {
    if (pool) await pool.end();
    await dropThrowawayDatabase(DB_NAME);
    Object.assign(process.env, ORIGINAL_ENV);
  });
  it('still lets rows be inserted and read', async () => {
    const { rows } = await insert('first');
    expect(rows[0].id).toBeGreaterThan(0);
    expect(await count("action = 'first'")).toBe(1);
  });
  it('refuses an UPDATE, whatever it changes', async () => {
    await insert('keep-update');
    await refused(pool.query("UPDATE audit_logs SET action = 'tampered' WHERE action = 'keep-update'"));
    await refused(pool.query("UPDATE audit_logs SET details = '{\"x\":1}' WHERE action = 'keep-update'"));
    await refused(pool.query('UPDATE audit_logs SET user_id = NULL'));
    expect(await count("action = 'keep-update'")).toBe(1);
  });
  it('refuses a DELETE, with or without a WHERE clause', async () => {
    await insert('keep-delete');
    await refused(pool.query("DELETE FROM audit_logs WHERE action = 'keep-delete'"));
    await refused(pool.query('DELETE FROM audit_logs'));
    expect(await count("action = 'keep-delete'")).toBe(1);
  });
  it('refuses a TRUNCATE', async () => {
    await refused(pool.query('TRUNCATE audit_logs'));
    await refused(pool.query('TRUNCATE audit_logs, users CASCADE'));
    expect(await count()).toBeGreaterThan(0);
  });
  it('refuses a DELETE when the setting is not exactly "on", and an UPDATE even when it is', async () => {
    await insert('keep-flag');
    for (const value of ['off', 'ON', 'true', '1', '']) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT set_config($1, $2, true)', ['app.audit_retention', value]);
        await refused(client.query("DELETE FROM audit_logs WHERE action = 'keep-flag'"));
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    }
    // each in its own transaction: a refused statement aborts the one it is in
    for (const statement of ["UPDATE audit_logs SET action = 'x' WHERE action = 'keep-flag'", 'TRUNCATE audit_logs']) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL app.audit_retention = 'on'");
        await refused(client.query(statement));
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    }
    expect(await count("action = 'keep-flag'")).toBe(1);
  });
  it('the permission is local to its transaction: a DELETE after COMMIT is refused again', async () => {
    await insert('keep-leak');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL app.audit_retention = 'on'");
      await client.query('COMMIT');
      // same session, next statement
      await refused(client.query("DELETE FROM audit_logs WHERE action = 'keep-leak'"));
    } finally {
      client.release();
    }
    expect(await count("action = 'keep-leak'")).toBe(1);
  });
  it('purge_expired_audit_logs deletes only rows older than the retention period and reports how many', async () => {
    await insert('old-a', '2020-01-01 00:00:00');
    await insert('old-b', '2020-06-01 00:00:00');
    await insert('recent');
    const before = await count();
    const { rows } = await pool.query('SELECT purge_expired_audit_logs($1::integer) AS deleted', [365]);
    expect(rows[0].deleted).toBe(2);
    expect(await count()).toBe(before - 2);
    expect(await count("action IN ('old-a', 'old-b')")).toBe(0);
    expect(await count("action = 'recent'")).toBe(1);
  });
  it('purge_expired_audit_logs refuses a retention of less than a day, so it can never empty the table', async () => {
    await expect(pool.query('SELECT purge_expired_audit_logs(0)')).rejects.toThrow(/at least 1/);
    await expect(pool.query('SELECT purge_expired_audit_logs(-5)')).rejects.toThrow(/at least 1/);
    await expect(pool.query('SELECT purge_expired_audit_logs(NULL)')).rejects.toThrow(/at least 1/);
    expect(await count()).toBeGreaterThan(0);
  });
  it('purge leaves the session without the permission (it was transaction-local)', async () => {
    await insert('keep-after-purge');
    const client = await pool.connect();
    try {
      await client.query('SELECT purge_expired_audit_logs(365)');
      await refused(client.query("DELETE FROM audit_logs WHERE action = 'keep-after-purge'"));
    } finally {
      client.release();
    }
  });
  it('the test helper deletes through the same permission', async () => {
    const { rows } = await insert('helper-row');
    const result = await deleteAuditLogs(pool, 'DELETE FROM audit_logs WHERE id = $1', [rows[0].id]);
    expect(result.rowCount).toBe(1);
    expect(await count("action = 'helper-row'")).toBe(0);
  });
  it('is reversible: down removes the triggers and functions, up puts them back', async () => {
    runMigrationChain(DB_NAME, MIGRATIONS_DIR, { direction: 'down', count: STEPS_FROM_THIS_MIGRATION });
    const gone = await pool.query(
      `SELECT (SELECT count(*)::int FROM pg_trigger WHERE tgrelid = 'public.audit_logs'::regclass AND NOT tgisinternal) AS triggers,
              to_regproc('public.purge_expired_audit_logs') AS purge,
              to_regproc('public.audit_logs_append_only') AS guard`
    );
    expect(gone.rows[0]).toEqual({ triggers: 0, purge: null, guard: null });
    await insert('while-down');
    await pool.query("DELETE FROM audit_logs WHERE action = 'while-down'");
    runMigrationChain(DB_NAME, MIGRATIONS_DIR);
    await refused(pool.query('DELETE FROM audit_logs'));
  });
});
