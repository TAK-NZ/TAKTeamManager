/**
 * `audit_logs` becomes append-only in the database, not only by the absence of an edit or delete route.
 *
 * Until now nothing stopped an UPDATE or DELETE that did not come through the application's own routes: a bug, an injected
 * statement, or a person with the application's database credentials could rewrite or remove an audit row, and the user
 * documentation says the log cannot be edited. Two triggers now refuse that:
 *
 *   - `audit_logs_append_only` (BEFORE UPDATE OR DELETE, per row) refuses every UPDATE, and every DELETE unless the
 *     transaction has set `app.audit_retention` to `on`.
 *   - `audit_logs_no_truncate` (BEFORE TRUNCATE) refuses TRUNCATE outright.
 *
 * The one sanctioned deletion is the retention job's, and it goes through `purge_expired_audit_logs(days)`, which sets that
 * setting for its own transaction only (`set_config(..., true)`) and deletes rows older than `days` days. INSERT is untouched.
 *
 * What this is, and is not. It stops the application, and anything that reaches the database as the application, from
 * changing or removing an audit row by accident or by a crafted statement that does not know the setting. It does not stop the
 * owner of the table: the application's database role owns `audit_logs`, can `SET app.audit_retention = 'on'`, can disable the
 * triggers, and a role with `session_replication_role = replica` skips them. Making the log tamper-proof against the
 * database owner needs the rows shipped somewhere the application cannot write (the audit export, tracked separately).
 *
 * Incremental migration on top of the squashed baseline; NEVER hand-edit schema.sql.
 */
exports.shorthands = undefined;
exports.up = (pgm) => {
  pgm.sql(`
    CREATE OR REPLACE FUNCTION public.audit_logs_append_only() RETURNS trigger
        LANGUAGE plpgsql
        AS $$
    BEGIN
      IF TG_OP = 'DELETE' AND current_setting('app.audit_retention', true) = 'on' THEN
        RETURN OLD;
      END IF;
      RAISE EXCEPTION 'audit_logs is append-only: % is not allowed', TG_OP
        USING ERRCODE = 'insufficient_privilege';
    END;
    $$;

    COMMENT ON FUNCTION public.audit_logs_append_only() IS
      'Trigger function behind audit_logs_append_only and audit_logs_no_truncate: refuses UPDATE, TRUNCATE, and DELETE unless the transaction set app.audit_retention to on (only purge_expired_audit_logs does).';

    CREATE TRIGGER audit_logs_append_only
        BEFORE UPDATE OR DELETE ON public.audit_logs
        FOR EACH ROW EXECUTE FUNCTION public.audit_logs_append_only();

    CREATE TRIGGER audit_logs_no_truncate
        BEFORE TRUNCATE ON public.audit_logs
        FOR EACH STATEMENT EXECUTE FUNCTION public.audit_logs_append_only();

    CREATE OR REPLACE FUNCTION public.purge_expired_audit_logs(retention_days integer) RETURNS integer
        LANGUAGE plpgsql
        AS $$
    DECLARE
      deleted integer;
    BEGIN
      IF retention_days IS NULL OR retention_days < 1 THEN
        RAISE EXCEPTION 'purge_expired_audit_logs: retention_days must be at least 1, got %', retention_days;
      END IF;
      -- Local to this transaction: gone at COMMIT or ROLLBACK, so it cannot leak into a later statement of the session
      PERFORM set_config('app.audit_retention', 'on', true);
      DELETE FROM public.audit_logs WHERE created_at < NOW() - INTERVAL '1 day' * retention_days;
      GET DIAGNOSTICS deleted = ROW_COUNT;
      RETURN deleted;
    END;
    $$;

    COMMENT ON FUNCTION public.purge_expired_audit_logs(integer) IS
      'The retention job''s way of deleting audit_logs rows older than retention_days days. The only sanctioned DELETE on audit_logs.';
  `);
};
exports.down = (pgm) => {
  pgm.sql(`
    DROP TRIGGER IF EXISTS audit_logs_no_truncate ON public.audit_logs;
    DROP TRIGGER IF EXISTS audit_logs_append_only ON public.audit_logs;
    DROP FUNCTION IF EXISTS public.purge_expired_audit_logs(integer);
    DROP FUNCTION IF EXISTS public.audit_logs_append_only();
  `);
};
