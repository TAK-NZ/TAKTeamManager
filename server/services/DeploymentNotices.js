/**
 * The date-driven side of deployments: remind each organisation before its end date on a temporary deployment, take it
 * off once the date has passed, and ask for a yearly review of standing channels. All are safe to repeat.
 */
const pool = require('../config/database');
const logger = require('../config/logger').createLogger('DeploymentNotices');
const EmailService = require('./EmailService');
const deployments = require('./DeploymentService');
const { channelName, dueReminder, daysBetween } = require('../utils/deploymentRules');
const { getReminderDays, getReviewIntervalDays, STANDING_COUNTRY_CODES } = require('../config/deployments');
const { namesCovered } = require('./deploymentCoverage');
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

/** Apply every end date before today: organisations leave, and a channel left with nobody closes. */
async function endExpired({ db = pool, today = deployments.today() } = {}) {
  const due = await db.query(
    `SELECT d.id, d.country_code FROM deployments d
     WHERE d.ended_at IS NULL AND (
       EXISTS (SELECT 1 FROM deployment_organisations o WHERE o.deployment_id = d.id AND o.ends_at < $1::date)
       OR (d.ends_at < $1::date AND NOT EXISTS (SELECT 1 FROM deployment_organisations o WHERE o.deployment_id = d.id))
     )`,
    [today]
  );
  const record = (action, deploymentId, details) =>
    writeAuditLog({ userId: null, action, resourceType: 'deployment', resourceId: deploymentId, details });
  let changed = 0;
  for (const row of due.rows) {
    try {
      const { organisationIds, ended } = await deployments.expire(row.id, today);
      for (const organisationId of organisationIds) {
        await record('deployment.organisation_end_date_reached', row.id, { countryCode: row.country_code, organisationId });
      }
      if (ended) await record('deployment.end_date_reached', row.id, { countryCode: row.country_code });
      changed += 1;
    } catch (error) {
      logger.error({ err: error, deploymentId: row.id }, 'Could not apply a deployment end date');
    }
  }
  return changed;
}

/** Remind each organisation's admins before its end date, or the Global Managers where it has none. */
async function sendEndReminders({ db = pool, today = deployments.today(), mailer, reminderDays = getReminderDays() } = {}) {
  if (reminderDays.length === 0) return 0;
  const result = await db.query(
    `SELECT o.deployment_id, o.team_id, o.ends_at::text AS ends_at, o.reminded_days,
            t.name AS organisation_name, d.country_code
     FROM deployment_organisations o
     JOIN deployments d ON d.id = o.deployment_id AND d.ended_at IS NULL
     JOIN teams t ON t.id = o.team_id
     WHERE o.ends_at >= $1::date`,
    [today]
  );
  let reminded = 0;
  for (const row of result.rows) {
    const threshold = dueReminder(daysBetween(today, row.ends_at), reminderDays, row.reminded_days);
    if (threshold === null) continue;
    let recipients = await organisationAdmins(row.team_id, db);
    if (recipients.length === 0) recipients = await globalManagers(db);
    const sent = await sendToEach(recipients, 'deployment_end_reminder', {
      deployment_name: channelName(row.country_code, resolveChannelFolderSeparator()),
      organisation_name: escapeHtml(row.organisation_name),
      end_date: longDate(row.ends_at),
      deployment_url: deploymentUrl(row.deployment_id)
    }, mailer || new EmailService());
    // Nothing delivered: leave it unmarked, so a later run tries again.
    if (sent > 0) {
      await db.query(
        'UPDATE deployment_organisations SET reminded_days = $3 WHERE deployment_id = $1 AND team_id = $2',
        [row.deployment_id, row.team_id, threshold]
      );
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
    const people = await namesCovered(row.deployment_id, row.team_id, db);
    if (people.length === 0) continue;
    let recipients = await organisationAdmins(row.team_id, db);
    if (recipients.length === 0) recipients = await globalManagers(db);
    const sent = await sendToEach(recipients, 'deployment_yearly_review', {
      deployment_name: channelName(row.country_code, resolveChannelFolderSeparator()),
      organisation_name: escapeHtml(row.organisation_name),
      people_list: people.map(escapeHtml).join('\n'),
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
