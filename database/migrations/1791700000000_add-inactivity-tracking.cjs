/**
 * Add what the inactive-account reminders and suspension need to remember.
 *
 *   - `users.reactivated_at`: when the account was last unsuspended. Unsuspending counts as activity, so an account
 *     suspended for inactivity is not suspended again on the next run.
 *   - `inactivity_notices`: one row for a person who has been sent a first reminder. No account is suspended for
 *     inactivity without one.
 *   - `job_heartbeats`: when the Authentik sync and the TAK Server connection poll last succeeded. Nothing is sent or
 *     suspended on activity data that has stopped updating.
 */
exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE public.users
      ADD COLUMN reactivated_at timestamp with time zone;
    COMMENT ON COLUMN public.users.reactivated_at IS 'When the account was last unsuspended. Counts as activity for the inactive-account rules. NULL: never unsuspended.';

    CREATE TABLE public.inactivity_notices (
      user_id integer PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
      activity_at timestamp with time zone NOT NULL,
      suspend_on timestamp with time zone NOT NULL,
      last_tier integer NOT NULL,
      updated_at timestamp with time zone NOT NULL DEFAULT now()
    );

    CREATE TABLE public.job_heartbeats (
      job_name text PRIMARY KEY,
      last_success_at timestamp with time zone NOT NULL
    );
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TABLE IF EXISTS public.job_heartbeats;
    DROP TABLE IF EXISTS public.inactivity_notices;
    ALTER TABLE public.users DROP COLUMN IF EXISTS reactivated_at;
  `);
};
