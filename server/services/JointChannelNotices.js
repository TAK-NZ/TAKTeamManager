/**
 * The emails about joint channels. Each is best-effort: a change that has committed is never undone or reported as
 * failed because an email could not be sent. Only admins of organisations on the channel (or that must approve a new
 * one) are written to, so the channel stays unlisted.
 */
const pool = require('../config/database');
const logger = require('../config/logger').createLogger('JointChannelNotices');
const EmailService = require('./EmailService');
const { organisationAdmins, globalManagers, sendToEach, longDate } = require('./DeploymentNotices');
const { channelName } = require('../utils/jointChannelRules');
const { daysBetween, dueReminder } = require('../utils/deploymentRules');
const { getJointReminderDays } = require('../config/jointChannels');
const { resolveChannelFolderSeparator } = require('../utils/channelFolderSeparator');

const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const appUrl = (path) => `${process.env.FRONTEND_URL || ''}${path}`;
const channelUrl = (id) => appUrl(`/joint-channels/${id}`);

/** The organisation's admins, or the Global Managers where it has none with an email address. */
async function adminsOf(teamId, db) {
  const admins = teamId ? await organisationAdmins(teamId, db) : [];
  return admins.length > 0 ? admins : globalManagers(db);
}

async function loadChannel(channelId, db) {
  const result = await db.query(
    `SELECT j.id, j.name, j.ends_at::text AS ends_at, j.owner_team_id,
            ARRAY(SELECT t.name FROM joint_channel_organisations o JOIN teams t ON t.id = o.team_id
                  WHERE o.joint_channel_id = j.id ORDER BY t.name) AS organisation_names
     FROM joint_channels j WHERE j.id = $1`,
    [channelId]
  );
  const row = result.rows[0];
  return row && { ...row, fullName: channelName(row.name, resolveChannelFolderSeparator()) };
}

const teamName = async (teamId, db) =>
  (await db.query('SELECT name FROM teams WHERE id = $1', [teamId])).rows[0]?.name || 'An organisation';

async function quietly(what, work) {
  try {
    await work();
  } catch (error) {
    logger.error({ err: error }, `Could not send ${what}`);
  }
}

/** Tell the admins of organisations that have joined, so they can add their people. */
const invited = (channelId, teamIds, { db = pool, mailer } = {}) =>
  quietly('a joint channel invitation', async () => {
    const channel = await loadChannel(channelId, db);
    if (!channel) return;
    for (const teamId of teamIds) {
      const name = await teamName(teamId, db);
      await sendToEach(await adminsOf(teamId, db), 'joint_channel_invited', {
        channel_name: channel.fullName,
        organisation_name: escapeHtml(name),
        partner_names: escapeHtml(channel.organisation_names.filter((other) => other !== name).join(', ')),
        end_date: longDate(channel.ends_at),
        channel_url: channelUrl(channel.id)
      }, mailer || new EmailService());
    }
  });

/** Ask each organisation in `approverIds` to approve or decline the invited one. */
const approvalRequested = (channelId, { invitedTeamId, invitingTeamId, approverIds }, { db = pool, mailer } = {}) =>
  quietly('a joint channel approval request', async () => {
    const channel = await loadChannel(channelId, db);
    if (!channel) return;
    const variables = {
      channel_name: channel.fullName,
      organisation_name: escapeHtml(await teamName(invitedTeamId, db)),
      inviting_name: invitingTeamId ? escapeHtml(await teamName(invitingTeamId, db)) : 'A Global Manager',
      tasks_url: appUrl('/tasks')
    };
    for (const teamId of approverIds) {
      await sendToEach(await adminsOf(teamId, db), 'joint_channel_approval_request', variables, mailer || new EmailService());
    }
  });

const declined = (channelId, { invitedTeamId, decliningTeamId }, { db = pool, mailer } = {}) =>
  quietly('a declined joint channel invitation', async () => {
    const channel = await loadChannel(channelId, db);
    if (!channel) return;
    await sendToEach(await adminsOf(channel.owner_team_id, db), 'joint_channel_invitation_declined', {
      channel_name: channel.fullName,
      organisation_name: escapeHtml(await teamName(invitedTeamId, db)),
      declining_name: escapeHtml(await teamName(decliningTeamId, db)),
      channel_url: channelUrl(channel.id)
    }, mailer || new EmailService());
  });

/** Remind every participating organisation's admins before the end date. Safe to repeat. */
async function sendEndReminders({ db = pool, today, mailer, reminderDays = getJointReminderDays() } = {}) {
  if (reminderDays.length === 0) return 0;
  const result = await db.query(
    `SELECT id, reminded_days, ends_at::text AS ends_at FROM joint_channels
     WHERE ended_at IS NULL AND ends_at >= $1::date`,
    [today]
  );
  let reminded = 0;
  for (const row of result.rows) {
    const threshold = dueReminder(daysBetween(today, row.ends_at), reminderDays, row.reminded_days);
    if (threshold === null) continue;
    const channel = await loadChannel(row.id, db);
    const organisations = await db.query('SELECT team_id FROM joint_channel_organisations WHERE joint_channel_id = $1', [row.id]);
    let sent = 0;
    for (const { team_id: teamId } of organisations.rows) {
      sent += await sendToEach(await adminsOf(teamId, db), 'joint_channel_end_reminder', {
        channel_name: channel.fullName,
        end_date: longDate(row.ends_at),
        channel_url: channelUrl(row.id)
      }, mailer || new EmailService());
    }
    // Nothing delivered: leave it unmarked, so a later run tries again.
    if (sent > 0) {
      await db.query('UPDATE joint_channels SET reminded_days = $2 WHERE id = $1', [row.id, threshold]);
      reminded += 1;
    }
  }
  return reminded;
}

module.exports = { invited, approvalRequested, declined, sendEndReminders };
