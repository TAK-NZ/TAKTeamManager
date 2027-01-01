'use strict';

/**
 * Inactive accounts: who is due, and why.
 *
 * Activity is the latest of the person's last sign-in (mirrored from Authentik into `user_cache.last_login`), the last
 * TAK Server connection of any of their devices, and the day the account was last unsuspended. A certificate connection
 * does not update the sign-in date, so both are needed. `users.created_at` counts only for an account with none of the
 * three: it is when Team Manager made its record, which can be long after the account itself was made and used.
 *
 * An `(ETL)` certificate counts only when it is named after the person (CloudTAK's own login certificate can carry that
 * suffix); any other is a data feed, which must not keep an account active.
 *
 * Team devices, service accounts and accounts that are not active are never considered. The rules for what happens to a
 * due account are in `server/utils/inactivity.js`.
 */

const pool = require('../config/database');
const logger = require('../config/logger').createLogger('InactivityService');
const EmailService = require('./EmailService');
const AccountLifecycleService = require('./AccountLifecycleService');
const { writeAuditLog } = require('../utils/auditLog');
const { isDeviceMgmtEnabled } = require('../config/deviceMgmt');
const { isIgnoredAuthentikUsername } = require('../config/authentikSyncIgnore');
const { getInactivitySettings } = require('../config/inactivity');
const { latestDate, decideInactivity } = require('../utils/inactivity');
const { HEARTBEATS } = require('./jobHeartbeat');

/** Both sources run every few minutes; older than this and a recent sign-in or connection may be missing. */
const MAX_DATA_AGE_MS = 2 * 60 * 60 * 1000;

const REPORT_COLUMNS = Object.freeze([
  'username', 'first_name', 'last_name', 'team', 'role', 'last_sign_in', 'last_device_connection', 'last_activity',
  'limit_days', 'suspend_on', 'last_reminder_days_before', 'note'
]);

const ACCOUNTS_SQL = `
  SELECT u.id, u.username, u.email, u.first_name, u.last_name, u.created_at, u.reactivated_at,
         uc.last_login, COALESCE(uc.is_admin, false) AS is_global_manager,
         dm.team_id AS direct_team_id, t.name AS team_name,
         EXISTS (SELECT 1 FROM team_memberships a
                  WHERE a.user_id = u.id AND a.role = 'admin' AND a.inherited_from_team_id IS NULL) AS is_team_admin,
         d.device_last_seen_at, COALESCE(d.device_connected, false) AS device_connected,
         n.activity_at AS notice_activity_at, n.suspend_on AS notice_suspend_on, n.last_tier AS notice_last_tier
    FROM users u
    JOIN user_cache uc ON uc.authentik_id = u.authentik_user_id::text
    LEFT JOIN team_memberships dm ON dm.user_id = u.id AND dm.inherited_from_team_id IS NULL
    LEFT JOIN teams t ON t.id = dm.team_id
    LEFT JOIN (
      SELECT td.user_id, MAX(td.last_seen_at) AS device_last_seen_at, BOOL_OR(td.connected) AS device_connected
        FROM tak_devices td
        JOIN users du ON du.id = td.user_id
       WHERE td.client_uid NOT ILIKE '%(ETL)%' OR lower(td.client_uid) = lower(du.username || ' (ETL)')
       GROUP BY td.user_id
    ) d ON d.user_id = u.id
    LEFT JOIN inactivity_notices n ON n.user_id = u.id
   WHERE u.account_status = 'active'
     AND u.is_team_device = false
     AND u.authentik_user_id IS NOT NULL
   ORDER BY u.id`;

/**
 * For each of the given teams, the active admins of it and of every team above it, with how far up each one is.
 */
const TEAM_ADMINS_SQL = `
  WITH RECURSIVE chain AS (
    SELECT id AS start_id, id, parent_team_id, 0 AS distance FROM teams WHERE id = ANY($1::int[])
    UNION ALL
    SELECT c.start_id, t.id, t.parent_team_id, c.distance + 1
      FROM chain c JOIN teams t ON t.id = c.parent_team_id
     WHERE c.distance < 10
  )
  SELECT c.start_id, c.distance, u.id, u.email, u.first_name, u.username
    FROM chain c
    JOIN team_memberships tm ON tm.team_id = c.id AND tm.role = 'admin' AND tm.inherited_from_team_id IS NULL
    JOIN users u ON u.id = tm.user_id
   WHERE u.account_status = 'active' AND u.is_team_device = false`;

/** Names are typed by people and the email body is sent as HTML. */
function escapeHtml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Emails and the report name the same calendar day: the deployment's, not UTC's. */
const timeZone = () => process.env.DIGEST_TIMEZONE || 'Pacific/Auckland';

function formatDate(date) {
  return new Intl.DateTimeFormat('en-NZ', { day: 'numeric', month: 'long', year: 'numeric', timeZone: timeZone() })
    .format(date);
}

/** `YYYY-MM-DD` for the report, or '' for no date. */
function isoDay(value) {
  if (!value) return '';
  return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: timeZone() })
    .format(new Date(value));
}

let defaultMailer = null;
function getMailer() {
  defaultMailer = defaultMailer ?? new EmailService();
  return defaultMailer;
}

class InactivityService {
  /**
   * One pass over every account: send the reminders that are due, and suspend the accounts whose date has passed. Does
   * nothing when the settings are incomplete or the activity data is not current.
   *
   * A notice is written only after its email has been handed to the mail server, so a send that fails is tried again on
   * the next pass and the account is not moved any closer to suspension by it.
   *
   * @returns {Promise<{skipped: string[]}|{reminded: number, suspended: number, failed: number}>}
   */
  static async run({ db = pool, now = new Date(), mailer } = {}) {
    const settings = getInactivitySettings();
    if (!settings) return { skipped: ['The inactive-account limits and reminder days are not configured'] };
    const problems = await InactivityService.dataProblems({ db, now });
    if (problems.length > 0) return { skipped: problems };

    const send = mailer ?? getMailer();
    const evaluated = await InactivityService.evaluate({ db, now, settings });
    let activeGlobalManagers = evaluated.filter((e) => e.account.is_global_manager).length;
    // Team admins are told with the second reminder: by then the first one has not been acted on
    const adminTier = settings.reminderDays[1] ?? settings.reminderDays[0];
    const result = { reminded: 0, suspended: 0, failed: 0 };
    const tellAdmins = [];

    for (const { account, activityAt, notice, decision } of evaluated) {
      // The last Global Manager is never suspended, so is not told they will be
      const protectedAccount = account.is_global_manager && activeGlobalManagers === 1;
      try {
        if (decision.action === 'clear' || (protectedAccount && notice)) {
          await db.query('DELETE FROM inactivity_notices WHERE user_id = $1', [account.id]);
        } else if (!protectedAccount && decision.action === 'remind') {
          await send.sendEmail(account.email, 'inactivity_reminder', {
            first_name: escapeHtml(account.first_name || account.username),
            username: escapeHtml(account.username),
            suspend_date: formatDate(decision.suspendOn),
            sign_in_url: `${process.env.FRONTEND_URL || ''}/`
          }, { targetUserId: account.id });
          await db.query(
            `INSERT INTO inactivity_notices (user_id, activity_at, suspend_on, last_tier, updated_at)
             VALUES ($1, $2, $3, $4, now())
             ON CONFLICT (user_id) DO UPDATE SET activity_at = EXCLUDED.activity_at,
               suspend_on = EXCLUDED.suspend_on, last_tier = EXCLUDED.last_tier, updated_at = now()`,
            [account.id, activityAt, decision.suspendOn, decision.tier]
          );
          result.reminded += 1;
          if (decision.tier === adminTier) tellAdmins.push({ account, suspendOn: decision.suspendOn });
        } else if (!protectedAccount && decision.action === 'suspend') {
          // No acting user: a null user_id is how the audit log records a system action
          await AccountLifecycleService.suspendAccount(account.id, { userId: null });
          result.suspended += 1;
          if (account.is_global_manager) activeGlobalManagers -= 1;
          await writeAuditLog({
            userId: null,
            action: 'user.inactivity_suspended',
            resourceType: 'user',
            resourceId: account.id,
            details: { lastActivityAt: activityAt.toISOString(), remindedForSuspensionOn: notice.suspendOn.toISOString() }
          });
          await db.query('DELETE FROM inactivity_notices WHERE user_id = $1', [account.id]);
        }
      } catch (error) {
        result.failed += 1;
        logger.error({ err: error, userId: account.id }, 'Could not process an inactive account');
      }
    }

    await InactivityService.notifyTeamAdmins(tellAdmins, { db, mailer: send });
    return result;
  }

  /**
   * One email to each team admin, listing the people concerned. The admins are those of the person's team, or of the
   * nearest team above it that has one. Best-effort: the person's own reminder has already gone.
   */
  static async notifyTeamAdmins(entries, { db = pool, mailer } = {}) {
    const teamIds = [...new Set(entries.map((e) => e.account.direct_team_id).filter(Boolean))];
    if (teamIds.length === 0) return;

    try {
      const { rows } = await db.query(TEAM_ADMINS_SQL, [teamIds]);
      const byAdmin = new Map();
      for (const { account, suspendOn } of entries) {
        const admins = rows.filter((r) => r.start_id === account.direct_team_id && r.id !== account.id && r.email);
        if (admins.length === 0) continue;
        const nearest = Math.min(...admins.map((r) => r.distance));
        const name = [account.first_name, account.last_name].filter(Boolean).join(' ') || account.username;
        const line = `${escapeHtml(name)} (${escapeHtml(account.username)}), ${escapeHtml(account.team_name)}, `
          + `to be suspended on ${formatDate(suspendOn)}`;
        for (const admin of admins.filter((r) => r.distance === nearest)) {
          if (!byAdmin.has(admin.id)) byAdmin.set(admin.id, { admin, lines: [] });
          byAdmin.get(admin.id).lines.push(line);
        }
      }

      for (const { admin, lines } of byAdmin.values()) {
        try {
          await mailer.sendEmail(admin.email, 'inactivity_admin_notice', {
            first_name: escapeHtml(admin.first_name || admin.username),
            account_list: lines.join('\n')
          }, { targetUserId: admin.id });
        } catch (error) {
          logger.error({ err: error, adminUserId: admin.id }, 'Could not tell a team admin about inactive accounts');
        }
      }
    } catch (error) {
      logger.error({ err: error }, 'Could not look up team admins for inactive accounts');
    }
  }

  /**
   * Why the activity data cannot be trusted right now. Empty when it can.
   *
   * @param {{db?: {query: Function}, now?: Date}} [options]
   * @returns {Promise<string[]>}
   */
  static async dataProblems({ db = pool, now = new Date() } = {}) {
    if (!isDeviceMgmtEnabled()) {
      return ['Device management is off, so TAK Server connections are not recorded'];
    }
    const { rows } = await db.query('SELECT job_name, last_success_at FROM job_heartbeats');
    const lastSuccess = new Map(rows.map((row) => [row.job_name, new Date(row.last_success_at).getTime()]));
    const stale = (name) => !(now.getTime() - (lastSuccess.get(name) ?? -Infinity) <= MAX_DATA_AGE_MS);
    const problems = [];
    if (stale(HEARTBEATS.AUTHENTIK_SYNC)) problems.push('The Authentik sync has not succeeded in the last 2 hours');
    if (stale(HEARTBEATS.SUBSCRIPTION_POLL)) {
      problems.push('The TAK Server connection poll has not succeeded in the last 2 hours');
    }
    return problems;
  }

  /**
   * Every account the rules apply to, with what they say about it now.
   *
   * @param {{db?: {query: Function}, now?: Date, settings: {userDays: number, adminDays: number, reminderDays: number[]}}} options
   */
  static async evaluate({ db = pool, now = new Date(), settings }) {
    const { rows } = await db.query(ACCOUNTS_SQL);
    const accounts = rows.filter((row) => !isIgnoredAuthentikUsername(row.username));

    return accounts.map((row) => {
      // A device connected right now is activity now, whatever time TAK Server last reported for it
      const deviceAt = row.device_connected ? now : row.device_last_seen_at;
      const activityAt = latestDate(row.last_login, deviceAt, row.reactivated_at) ?? latestDate(row.created_at) ?? now;
      const limitDays = row.is_global_manager || row.is_team_admin ? settings.adminDays : settings.userDays;
      const notice = row.notice_suspend_on
        ? {
          activityAt: new Date(row.notice_activity_at),
          suspendOn: new Date(row.notice_suspend_on),
          lastTier: row.notice_last_tier
        }
        : null;
      const decision = decideInactivity({ now, activityAt, limitDays, reminderDays: settings.reminderDays, notice });
      return { account: row, activityAt, limitDays, notice, decision };
    });
  }

  /**
   * The accounts that have been reminded or are due a reminder, soonest suspension first, with the last Global Manager
   * (never suspended) at the end. Read-only, and the same whether or not suspension is switched on: with it off,
   * `suspendOn` is the date each account would get if it were switched on now.
   *
   * @returns {Promise<{problems: string[]}|{accounts: object[], settings: object}>} `problems` when a list would not be
   *   true.
   */
  static async list({ db = pool, now = new Date() } = {}) {
    const settings = getInactivitySettings();
    if (!settings) return { problems: ['The inactive-account limits and reminder days are not configured'] };
    const problems = await InactivityService.dataProblems({ db, now });
    if (problems.length > 0) return { problems };

    const evaluated = await InactivityService.evaluate({ db, now, settings });
    const activeGlobalManagers = evaluated.filter((e) => e.account.is_global_manager).length;

    const accounts = evaluated
      .filter((e) => e.decision.action === 'remind' || e.decision.action === 'suspend'
        || (e.decision.action === 'none' && e.notice))
      .map(({ account, activityAt, limitDays, notice, decision }) => {
        const lastGlobalManager = account.is_global_manager && activeGlobalManagers === 1;
        const reminded = notice && !(decision.action === 'remind' && decision.first);
        return {
          userId: account.id,
          username: account.username,
          firstName: account.first_name ?? '',
          lastName: account.last_name ?? '',
          team: account.team_name ?? '',
          role: account.is_global_manager ? 'Global Manager' : account.is_team_admin ? 'Team admin' : 'User',
          lastSignIn: account.last_login ?? null,
          lastDeviceConnection: account.device_last_seen_at ?? null,
          lastActivity: activityAt,
          limitDays,
          suspendOn: lastGlobalManager ? null : (decision.suspendOn ?? notice.suspendOn),
          reminderSentDaysBefore: reminded && !lastGlobalManager ? notice.lastTier : null,
          lastGlobalManager
        };
      })
      .sort((a, b) => (a.suspendOn?.getTime() ?? Infinity) - (b.suspendOn?.getTime() ?? Infinity));

    return { accounts, settings };
  }

  /**
   * `list()` as the rows of the CSV download.
   *
   * @returns {Promise<{problems: string[]}|{rows: object[]}>}
   */
  static async report(options) {
    const result = await InactivityService.list(options);
    if (result.problems) return result;

    return {
      rows: result.accounts.map((a) => ({
        username: a.username,
        first_name: a.firstName,
        last_name: a.lastName,
        team: a.team,
        role: a.role,
        last_sign_in: isoDay(a.lastSignIn),
        last_device_connection: isoDay(a.lastDeviceConnection),
        last_activity: isoDay(a.lastActivity),
        limit_days: a.limitDays,
        suspend_on: isoDay(a.suspendOn),
        last_reminder_days_before: a.reminderSentDaysBefore ?? '',
        note: a.lastGlobalManager ? 'Last Global Manager: never suspended' : ''
      }))
    };
  }
}

module.exports = InactivityService;
module.exports.MAX_DATA_AGE_MS = MAX_DATA_AGE_MS;
module.exports.REPORT_COLUMNS = REPORT_COLUMNS;
