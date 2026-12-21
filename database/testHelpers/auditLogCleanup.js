'use strict';
/**
 * Test helper: delete `audit_logs` rows an integration test created.
 *
 * `audit_logs` is append-only in the database (migration 1791300000000): a trigger refuses UPDATE, TRUNCATE and every DELETE
 * except one made in a transaction that set `app.audit_retention` to `on`. An integration test that seeded or provoked audit
 * rows cleans them up through this helper, which does exactly that for one statement. Production code does not use it: the
 * retention job calls `purge_expired_audit_logs`.
 *
 * @param {{ connect: Function }} pool  a pg Pool
 * @param {string} sql  a DELETE FROM audit_logs ... statement
 * @param {Array} [params]
 * @returns {Promise<import('pg').QueryResult>}
 */
async function deleteAuditLogs(pool, sql, params = []) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL app.audit_retention = 'on'");
    const result = await client.query(sql, params);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
module.exports = { deleteAuditLogs };
