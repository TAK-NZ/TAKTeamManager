const express = require('express');
const { query, validationResult } = require('express-validator');
const { authenticateToken } = require('../middleware/auth');
const authorize = require('../middleware/authorize');
const { getLogger } = require('../middleware/requestContext');
const pool = require('../config/database');
const { getIgnoredUsernamePrefixes } = require('../config/authentikSyncIgnore');
const { escapeLikePattern } = require('../utils/directoryScope');
const { familyFromClientUid } = require('../utils/clientFamily');
const router = express.Router();

/**
 * server/routes/statistics.js
 *
 * `GET /api/statistics?window=8|30|90|365` — time series backing the
 * Statistics page. Authorization is enforced centrally by `authorize.js`
 * via the Permission_Registry's `statistics:read` entry, which is a STATIC
 * GRANT TO EVERY AUTHENTICATED USER (`roleDefaults.authenticated_user`) —
 * unlike the Global_Manager-only `audit_log:read` / `admin:stats:read`.
 * That is a deliberate, documented choice (deployment-wide aggregate counts
 * only, no per-user or per-team detail). No inline role check is duplicated
 * here.
 *
 * Returns one row per calendar day across the window (oldest → newest), with
 * every day in range present (gap-filled) so the client charts a continuous
 * axis. Each row carries:
 *   - dau_users         distinct human users that connected to TAK Server that
 *                       day (device_daily_activity → tak_devices.user_id →
 *                       users, is_team_device = false, excluding ignored-prefix
 *                       usernames — the SAME population the /admin "Total
 *                       Users" count uses).
 *   - dau_team_devices  distinct Team_Owned_Devices that connected that day
 *                       (same join, is_team_device = true).
 *   - total_users / total_teams / total_team_devices / total_channels
 *                       the daily snapshot of the four /admin totals from
 *                       `daily_stats` (null for a day with no snapshot — e.g.
 *                       before capture began and before the backfill ran).
 *
 * Day bucketing is in the DISPLAY timezone (matching the writers and the
 * client), and the window is [today-(N-1) .. today] inclusive in that zone.
 * DAU counts are computed here from the append-only `device_daily_activity`
 * rows; the totals are read straight from the snapshot table.
 */

// The only permitted window sizes (days). A frozen allow-list: an
// out-of-list value is a 400, and the value is used only as a bound on a
// generated day series, never interpolated as SQL.
const ALLOWED_WINDOWS = Object.freeze([8, 30, 90, 365]);

/**
 * The client mix: which TAK client people connect with (server/utils/clientFamily.js).
 *
 *   now   people connected at this moment, per Client_Family. `tak_devices.client_family` (written by the
 *         Subscription_Poller while a device is connected) decides; a device with none yet is read from the shape of its
 *         Client_Uid. `total` is DISTINCT people, so it can be lower than the sum of the families (a person on two kinds
 *         of client is in both).
 *   days  per calendar day of the window (gap-filled, oldest to newest), people per family from
 *         `client_daily_activity`.
 *
 * The same population as the Users series: human users only (`is_team_device = false`), ignored-prefix usernames left
 * out. Families with no people are omitted from the maps.
 *
 * @returns {Promise<{ now: { total: number, families: Object<string, number> }, days: Array<{ day: string, families: Object<string, number> }> }>}
 */
async function fetchClientMix(windowDays, displayTimezone, ignoredPrefixPatterns, dayList) {
  const [nowResult, dailyResult] = await Promise.all([
    pool.query(
      `SELECT d.client_uid, d.client_family, d.user_id
         FROM tak_devices d
         JOIN users u ON u.id = d.user_id
        WHERE d.connected = true
          AND d.revoked = false
          AND u.is_team_device = false
          AND NOT (u.username LIKE ANY($1::text[]))`,
      [ignoredPrefixPatterns]
    ),
    pool.query(
      `SELECT to_char(a.day, 'YYYY-MM-DD') AS day, a.family, COUNT(DISTINCT a.user_id)::int AS people
         FROM client_daily_activity a
         JOIN users u ON u.id = a.user_id
        WHERE a.day >= ((now() AT TIME ZONE $2)::date - ($1::int - 1))
          AND u.is_team_device = false
          AND NOT (u.username LIKE ANY($3::text[]))
        GROUP BY a.day, a.family`,
      [windowDays, displayTimezone, ignoredPrefixPatterns]
    )
  ]);
  const peopleByFamily = new Map();
  const everyone = new Set();
  for (const row of nowResult.rows) {
    const family = row.client_family || familyFromClientUid(row.client_uid);
    if (!peopleByFamily.has(family)) peopleByFamily.set(family, new Set());
    peopleByFamily.get(family).add(row.user_id);
    everyone.add(row.user_id);
  }
  const nowFamilies = {};
  for (const [family, people] of peopleByFamily) nowFamilies[family] = people.size;
  const byDay = new Map(dayList.map((day) => [day, {}]));
  for (const row of dailyResult.rows) {
    const bucket = byDay.get(row.day);
    if (bucket) bucket[row.family] = Number(row.people);
  }
  return {
    now: { total: everyone.size, families: nowFamilies },
    days: dayList.map((day) => ({ day, families: byDay.get(day) }))
  };
}

router.get('/', authenticateToken, authorize, [
  query('window').optional().isInt().toInt()
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  // Default to the smallest window when unspecified; reject anything not on
  // the allow-list (a 400 before the query runs).
  const windowDays = req.query.window === undefined ? 8 : req.query.window;
  if (!ALLOWED_WINDOWS.includes(windowDays)) {
    return res.status(400).json({
      error: `Invalid window. Allowed: ${ALLOWED_WINDOWS.join(', ')}`
    });
  }

  try {
    const displayTimezone = process.env.DISPLAY_TIMEZONE || 'Pacific/Auckland';
    const ignoredPrefixPatterns = getIgnoredUsernamePrefixes().map(
      (prefix) => `${escapeLikePattern(prefix)}%`
    );

    // One row per day in [today-(N-1) .. today] (display zone), LEFT JOINed to:
    //   - the DAU split, computed from device_daily_activity joined to the
    //     device's owning user (is_team_device decides the bucket; the users
    //     half also excludes ignored-prefix usernames to match /admin's user
    //     population). COUNT(DISTINCT users.id) so a user with several devices
    //     active the same day counts once.
    //   - the daily_stats snapshot totals for that day.
    // No bind parameter is interpolated as SQL; $1 bounds the series, $2 is the
    // zone literal used by AT TIME ZONE, $3 is the escaped ignored-prefix array.
    const result = await pool.query(
      `
      WITH days AS (
        SELECT ((now() AT TIME ZONE $2)::date - offs) AS day
        FROM generate_series(0, $1::int - 1) AS offs
      ),
      dau AS (
        SELECT
          a.day,
          COUNT(DISTINCT u.id) FILTER (
            WHERE u.is_team_device = false
              AND NOT (u.username LIKE ANY($3::text[]))
          ) AS dau_users,
          COUNT(DISTINCT u.id) FILTER (
            WHERE u.is_team_device = true
          ) AS dau_team_devices
        FROM device_daily_activity a
        JOIN tak_devices d ON d.client_uid = a.client_uid
        JOIN users u ON u.id = d.user_id
        GROUP BY a.day
      )
      SELECT
        to_char(days.day, 'YYYY-MM-DD') AS day,
        COALESCE(dau.dau_users, 0)::int AS dau_users,
        COALESCE(dau.dau_team_devices, 0)::int AS dau_team_devices,
        ds.total_users,
        ds.total_teams,
        ds.total_team_devices,
        ds.total_channels
      FROM days
      LEFT JOIN dau ON dau.day = days.day
      LEFT JOIN daily_stats ds ON ds.day = days.day
      ORDER BY days.day ASC
      `,
      [windowDays, displayTimezone, ignoredPrefixPatterns]
    );

    // total_* are null for days with no snapshot; leave them null (the client
    // renders a gap) rather than coercing to 0, which would misrepresent
    // "no data" as "zero teams".
    const series = result.rows.map((row) => ({
      day: row.day,
      dau_users: row.dau_users,
      dau_team_devices: row.dau_team_devices,
      total_users: row.total_users === null ? null : Number(row.total_users),
      total_teams: row.total_teams === null ? null : Number(row.total_teams),
      total_team_devices: row.total_team_devices === null ? null : Number(row.total_team_devices),
      total_channels: row.total_channels === null ? null : Number(row.total_channels)
    }));

    // The client mix is additive: if it cannot be read, the three charts above still load, and the page leaves its
    // cards out (`clients: null`).
    let clients = null;
    try {
      clients = await fetchClientMix(windowDays, displayTimezone, ignoredPrefixPatterns, series.map((row) => row.day));
    } catch (clientError) {
      getLogger().error({ err: clientError }, 'Failed to fetch the client mix for the statistics');
    }
    res.json({ window: windowDays, series, clients });
  } catch (error) {
    getLogger().error({ err: error }, 'Failed to fetch statistics');
    res.status(500).json({ error: 'Failed to fetch statistics' });
  }
});

module.exports = router;
