/**
 * Statistics: which TAK client people connect with.
 *
 * `client_daily_activity`: one row per (calendar day in the DISPLAY timezone, `client_uid`, Client_Family) that the
 * Subscription_Poller saw connected. Counting distinct `user_id` per family gives the daily client mix on the
 * Statistics page. `user_id` is copied in when the row is written, so a history row survives DeviceSync deleting a stale
 * `tak_devices` row (the DAU chart joins the live table and loses such a day; this one does not).
 *
 *   family   one of server/utils/clientFamily.js CLIENT_FAMILIES. `uid_android`, `uid_ios`, `uid_windows` and `other` are
 *            coarse: the client was identified from the shape of its Client_Uid only. The poller replaces a coarse row of
 *            the same (day, client_uid) when it later learns the exact family, and never writes a coarse row beside an
 *            exact one, so a device is not counted twice in one day.
 *
 * `tak_devices.client_family`: the family of the latest connection, for "Connected now". Written by the
 * Subscription_Poller only (like `connected`), so the DeviceSync upsert must never list it. NULL: not identified since
 * this column existed; the read falls back to the Client_Uid shape.
 *
 * Backfill: every existing `device_daily_activity` row becomes a coarse row, classified here in SQL with the SAME four
 * patterns as server/utils/clientType.js (CloudTAK first; Android prefix; version-4 UUID; Windows SID). That keeps days
 * from before this migration on the chart. Rows whose device row is gone have no person to count and are skipped.
 *
 * Incremental migration on top of the squashed baseline; NEVER hand-edit schema.sql.
 */
exports.shorthands = undefined;
exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS public.client_daily_activity (
      day date NOT NULL,
      client_uid character varying(255) NOT NULL,
      family character varying(32) NOT NULL,
      user_id integer,
      PRIMARY KEY (day, client_uid, family)
    );

    COMMENT ON TABLE public.client_daily_activity IS
      'Statistics/client mix: one row per (calendar day in DISPLAY timezone, client_uid, Client_Family) the Subscription_Poller observed connected. user_id is copied at write time. A coarse family (uid_android, uid_ios, uid_windows, other: identified from the Client_Uid shape only) is replaced by the exact family when the poller learns it, and is never written beside an exact one.';

    CREATE INDEX IF NOT EXISTS idx_client_daily_activity_day
      ON public.client_daily_activity USING btree (day);

    ALTER TABLE public.tak_devices
      ADD COLUMN IF NOT EXISTS client_family character varying(32);

    COMMENT ON COLUMN public.tak_devices.client_family IS
      'Client_Family of the latest connection (server/utils/clientFamily.js), written by the Subscription_Poller only, and only while the device is connected. NULL: not identified yet; readers fall back to the Client_Uid shape. The DeviceSync upsert must never list this column.';

    INSERT INTO public.client_daily_activity (day, client_uid, family, user_id)
    SELECT a.day,
           a.client_uid,
           CASE
             WHEN a.client_uid ~* '\\(ETL\\)|\\(Web\\)|CloudTAK' THEN 'cloudtak'
             WHEN a.client_uid ~* '^ANDROID-' THEN 'uid_android'
             WHEN a.client_uid ~* '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN 'uid_ios'
             WHEN a.client_uid ~* '^S-1-5-21-[0-9]+-[0-9]+-[0-9]+-[0-9]+$' THEN 'uid_windows'
             ELSE 'other'
           END,
           d.user_id
      FROM public.device_daily_activity a
      JOIN public.tak_devices d ON d.client_uid = a.client_uid
     WHERE d.user_id IS NOT NULL
    ON CONFLICT DO NOTHING;
  `);
};
exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE public.tak_devices
      DROP COLUMN IF EXISTS client_family;
    DROP TABLE IF EXISTS public.client_daily_activity;
  `);
};
