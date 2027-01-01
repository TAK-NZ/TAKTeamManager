/**
 * The date-driven side of deployments: remind the people responsible before a temporary deployment ends, and end it
 * once its end date has passed. Both are safe to repeat.
 */
const pool = require('../config/database');
const logger = require('../config/logger').createLogger('DeploymentNotices');
const EmailService = require('./EmailService');
const deployments = require('./DeploymentService');
const { channelName, dueReminder, daysBetween } = require('../utils/deploymentRules');
const { getReminderDays, getReviewIntervalDays, STANDING_COUNTRY_CODES } = require('../config/deployments');
const { coverageCte } = require('./deploymentCoverage');
const { resolveChannelFolderSeparator } = require('../utils/channelFolderSeparator');
const { writeAuditLog } = require('../utils/auditLog');

const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** `2027-08-30` as "30 August 2027". */
const longDate = (isoDate) =>
  new Intl.DateTimeFormat('en-NZ', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(`${isoDate}T00:00:00Z`));

const deploymentUrl = (id) => `${process.env.FRONTEND_URL || ''}/deployments/${id}`;

/** Active admins of an organisation who have an email address. */
async function organisationAdmins(organisationId, db) {
  const result = await db.query(
    `SELECT u.id, u.email, u.first_name, u.username
     FROM team_memberships tm JOIN users u ON u.id = tm.user_id
     WHERE tm.team_id = $1 AND tm.role = 'admin' AND tm.inherited_from_team_id IS NULL
       AND u.account_status = 'active' AND u.email IS NOT NULL`,
    [organisationId]
  );
  return result.rows;
}

async function globalManagers(db) {
  const result = await db.query(
    `SELECT u.id, u.email, u.first_name, u.username
     FROM users u JOIN user_cache uc ON uc.authentik_id = u.authentik_user_id::text
     WHERE uc.is_admin = true AND u.account_status = 'active' AND u.email IS NOT NULL`
  );
  return result.rows;
}

/** Send one template to each recipient. Returns how many went out; a failure is logged and does not stop the rest. */
async function sendToEach(recipients, templateKey, variables, mailer) {
  let sent = 0;
  for (const recipient of recipients) {
    try {
      await mailer.sendEmail(recipient.email, templateKey, {
        first_name: escapeHtml(recipient.first_name || recipient.username),
        ...variables
      }, { targetUserId: recipient.id });
      sent += 1;
    } catch (error) {
      logger.error({ err: error, templateKey, userId: recipient.id }, 'Could not send a deployment email');
    }
  }
  return sent;
}

/** End every temporary deployment whose end date is before today (the end date itself is still covered). */
async function endExpired({ db = pool, today = deployments.today() } = {}) {
  const expired = await db.query(
    'SELECT id, country_code FROM deployments WHERE ended_at IS NULL AND ends_at < $1::date',
    [today]
  );
  for (const row of expired.rows) {
    try {
      await deployments.transaction((client) => deployments.endWithClient(client, row.id, null));
      await writeAuditLog({
        userId: null,
        action: 'deployment.end_date_reached',
        resourceType: 'deployment',
        resourceId: row.id,
        details: { countryCode: row.country_code }
      });
    } catch (error) {
      logger.error({ err: error, deploymentId: row.id }, 'Could not end an expired deployment');
    }
  }
  return expired.rows.length;
}

/** Remind the owner's admins, or the Global Managers where there are none. */
async function sendEndReminders({ db = pool, today = deployments.today(), mailer, reminderDays = getReminderDays() } = {}) {
  if (reminderDays.length === 0) return 0;
  const result = await db.query(
    `SELECT id, country_code, owner_team_id, ends_at::text AS ends_at, reminded_days
     FROM deployments WHERE ended_at IS NULL AND ends_at >= $1::date`,
    [today]
  );
  let reminded = 0;
  for (const row of result.rows) {
    const threshold = dueReminder(daysBetween(today, row.ends_at), reminderDays, row.reminded_days);
    if (threshold === null) continue;
    let recipients = row.owner_team_id ? await organisationAdmins(row.owner_team_id, db) : [];
    if (recipients.length === 0) recipients = await globalManagers(db);
    const sent = await sendToEach(recipients, 'deployment_end_reminder', {
      deployment_name: channelName(row.country_code, resolveChannelFolderSeparator()),
      end_date: longDate(row.ends_at),
      deployment_url: deploymentUrl(row.id)
    }, mailer || new EmailService());
    // Nothing delivered: leave it unmarked, so a later run tries again.
    if (sent > 0) {
      await db.query('UPDATE deployments SET reminded_days = $2 WHERE id = $1', [row.id, threshold]);
      reminded += 1;
    }
  }
  return reminded;
}

/**
 * Ask each organisation on a standing channel to look over its people, one interval after it joined or was last
 * asked. Only a reminder: nothing is removed.
 */
async function sendYearlyReviews({ db = pool, now = new Date(), mailer, intervalDays = getReviewIntervalDays() } = {}) {
  if (intervalDays === null) return 0;
  const due = await db.query(
    `SELECT o.deployment_id, o.team_id, t.name AS organisation_name, d.country_code
     FROM deployment_organisations o
     JOIN deployments d ON d.id = o.deployment_id AND d.ended_at IS NULL
     JOIN teams t ON t.id = o.team_id
     WHERE d.country_code = ANY($1::text[])
       AND COALESCE(o.review_sent_at, o.joined_at) <= $2::timestamptz - make_interval(days => $3::int)`,
    [STANDING_COUNTRY_CODES, now, intervalDays]
  );
  let reviews = 0;
  for (const row of due.rows) {
    const people = await db.query(
      `${coverageCte()}
       SELECT DISTINCT COALESCE(NULLIF(trim(concat_ws(' ', u.first_name, u.last_name)), ''), u.username) AS name
       FROM covered JOIN users u ON u.id = covered.user_id
       WHERE covered.deployment_id = $1 AND covered.organisation_id = $2
       ORDER BY name`,
      [row.deployment_id, row.team_id]
    );
    if (people.rows.length === 0) continue;
    let recipients = await organisationAdmins(row.team_id, db);
    if (recipients.length === 0) recipients = await globalManagers(db);
    const sent = await sendToEach(recipients, 'deployment_yearly_review', {
      deployment_name: channelName(row.country_code, resolveChannelFolderSeparator()),
      organisation_name: escapeHtml(row.organisation_name),
      people_list: people.rows.map((person) => escapeHtml(person.name)).join('\n'),
      deployment_url: deploymentUrl(row.deployment_id)
    }, mailer || new EmailService());
    if (sent > 0) {
      await db.query(
        'UPDATE deployment_organisations SET review_sent_at = $3 WHERE deployment_id = $1 AND team_id = $2',
        [row.deployment_id, row.team_id, now]
      );
      reviews += 1;
    }
  }
  return reviews;
}

module.exports = {
  sendYearlyReviews, endExpired, sendEndReminders, organisationAdmins, globalManagers, sendToEach, deploymentUrl, longDate };
