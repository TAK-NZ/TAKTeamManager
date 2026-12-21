/**
 * Supporting index for the CloudTAK sub-family breakdown (Statistics page).
 *
 * The new `recordCloudTakSubFamilies()` step (`server/services/SubscriptionPoller.js`) and the live "Connected now" fan-out
 * (`server/services/CloudTakClientMixService.js`, via `server/routes/statistics.js`) both need to ask "which users are
 * currently CloudTAK-connected" -- a scan nothing before this feature performed. `idx_tak_devices_cloudtak_connected`
 * serves exactly that: a partial index on `client_family` restricted to the rows the query actually wants (connected,
 * non-revoked), so the scan touches only CloudTAK's own connected rows rather than the whole table.
 *
 * Precautionary, not a response to a measured slow query -- this app has never been deployed outside dev/test (see
 * `tech.md`) -- but cheap and fully reversible, so it is added ahead of the read it supports rather than after.
 *
 * No column or table change. `client_daily_activity`'s existing `client_uid varchar(255)` and `family varchar(32)`
 * columns are already wide enough for a CloudTAK session UUID and the new `cloudtak_ios`/`cloudtak_android`/
 * `cloudtak_desktop_web` family keys (see the task's design-notes.md, point 3) -- nothing here touches that table.
 *
 * Incremental migration on top of the squashed baseline; NEVER hand-edit schema.sql.
 */
exports.shorthands = undefined;
exports.up = (pgm) => {
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS idx_tak_devices_cloudtak_connected
      ON public.tak_devices (client_family)
      WHERE connected = true AND revoked = false;

    COMMENT ON INDEX public.idx_tak_devices_cloudtak_connected IS
      'Serves "which users are currently CloudTAK-connected" (the CloudTAK sub-family breakdown: SubscriptionPoller.recordCloudTakSubFamilies and the live "Connected now" fan-out in CloudTakClientMixService/statistics.js) -- a scan restricted to connected, non-revoked rows, which is all that query ever needs.';
  `);
};
exports.down = (pgm) => {
  pgm.sql(`
    DROP INDEX IF EXISTS public.idx_tak_devices_cloudtak_connected;
  `);
};
