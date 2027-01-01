/**
 * Keep who was active with each `device_daily_activity` row, so history survives the Device.
 *
 * The Statistics page found a row's owner by joining `tak_devices` when it was read. DeviceSync deletes a Device's row
 * once it has no live certificate (revoked or expired), so every past day that Device had been active stopped counting.
 * `user_id` and `is_team_device` are now written with the row, as `client_daily_activity` already does for `user_id`.
 * No foreign key: the row must outlive the user too.
 *
 * Existing rows are filled in, including those whose Device has already gone, from (in order): the Device's row; the
 * client-mix rows, which kept the owner; and, for a CloudTAK certificate (`<username or email> (Web)` or `(ETL)`), the
 * one account with that name. A row none of these can answer stays empty and is not counted, as before.
 */
exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE public.device_daily_activity
      ADD COLUMN IF NOT EXISTS user_id integer,
      ADD COLUMN IF NOT EXISTS is_team_device boolean;
    COMMENT ON COLUMN public.device_daily_activity.user_id IS
      'Owner of the Device when it was seen. Written with the row so history survives the Device and the user. NULL: not known.';

    UPDATE public.device_daily_activity a
       SET user_id = u.id, is_team_device = u.is_team_device
      FROM public.tak_devices d
      JOIN public.users u ON u.id = d.user_id
     WHERE d.client_uid = a.client_uid AND a.user_id IS NULL;

    -- The mix row for the same day if there is one, otherwise the latest for that Client_Uid
    UPDATE public.device_daily_activity a
       SET user_id = u.id, is_team_device = u.is_team_device
      FROM public.users u
     WHERE a.user_id IS NULL
       AND u.id = (SELECT c.user_id FROM public.client_daily_activity c
                    WHERE c.client_uid = a.client_uid AND c.user_id IS NOT NULL
                    ORDER BY (c.day = a.day) DESC, c.day DESC LIMIT 1);

    UPDATE public.device_daily_activity a
       SET user_id = m.id, is_team_device = m.is_team_device
      FROM (
        SELECT x.client_uid, MIN(u.id) AS id, bool_or(u.is_team_device) AS is_team_device
          FROM (SELECT DISTINCT client_uid FROM public.device_daily_activity
                 WHERE user_id IS NULL AND client_uid ~ ' \\((Web|ETL)\\)$') x
          JOIN public.users u
            ON lower(left(x.client_uid, -6)) IN (lower(u.username), lower(u.email))
         GROUP BY x.client_uid
        HAVING COUNT(*) = 1
      ) m
     WHERE a.client_uid = m.client_uid AND a.user_id IS NULL;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE public.device_daily_activity
      DROP COLUMN IF EXISTS user_id,
      DROP COLUMN IF EXISTS is_team_device;
  `);
};
