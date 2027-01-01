/**
 * Joint channels: private, time-limited channels shared between organisations.
 *
 * Two rules shape everything here. A channel does not exist for anyone but Global Managers, the admins of the
 * organisations on it and the people it covers, so every refusal to anyone else is a 404. And a new organisation sees
 * the callsigns and positions of everyone already on the channel, so each organisation with people there approves it
 * first (see `waitingFor` in server/utils/jointChannelRules.js).
 *
 * Every change to who is on a channel takes a lock on its row and enqueues `sync_joint_channel_group` inside its own
 * transaction.
 */
const pool = require('../config/database');
const EventPublisher = require('./EventPublisher');
const notices = require('./JointChannelNotices');
const deployments = require('./DeploymentService');
const rules = require('../utils/jointChannelRules');
const { nextOwner } = require('../utils/deploymentRules');
const { resolveChannelFolderSeparator } = require('../utils/channelFolderSeparator');
const { jointCoverageOfUser, jointCoverageCounts } = require('./jointChannelCoverage');

const { getActor, today, transaction } = deployments;

class JointChannelError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.name = 'JointChannelError';
    this.status = status;
    this.extra = extra;
  }
}
const notFound = () => new JointChannelError(404, 'Channel not found');
const forbidden = (message) => new JointChannelError(403, message);

const enqueueSync = (client, channelId, actorUserId, extra = {}) =>
  EventPublisher.publishOperation('sync_joint_channel_group', { joint_channel_id: channelId, ...extra }, actorUserId, client);

const SELECT_CHANNEL = `
  SELECT j.id, j.name, j.description, j.owner_team_id, o.name AS owner_name,
         j.ends_at::text AS ends_at, j.ended_at, j.group_id
  FROM joint_channels j LEFT JOIN teams o ON o.id = j.owner_team_id`;

async function findChannel(id, db = pool) {
  const result = await db.query(`${SELECT_CHANNEL} WHERE j.id = $1`, [id]);
  return result.rows[0] || null;
}

const participantIds = async (channelId, db = pool) =>
  (await db.query('SELECT team_id FROM joint_channel_organisations WHERE joint_channel_id = $1', [channelId]))
    .rows.map((row) => row.team_id);

/** The channel, if it exists as far as this actor is concerned. */
async function requireVisible(actor, id, db = pool) {
  const channel = await findChannel(id, db);
  if (!channel || !rules.canSee(actor, await participantIds(id, db))) throw notFound();
  return channel;
}

/** As requireVisible, holding the channel's row so that changes to who is on it happen one at a time. */
async function lockVisible(actor, id, client) {
  await client.query('SELECT 1 FROM joint_channels WHERE id = $1 FOR UPDATE', [id]);
  return requireVisible(actor, id, client);
}

function requireActive(channel) {
  if (channel.ended_at) throw new JointChannelError(409, 'This channel has ended');
}

function requireManage(actor, channel) {
  if (!rules.canManage(actor, channel)) {
    throw forbidden(`Only the admins of ${channel.owner_name || 'the owning organisation'} or a Global Manager can do this`);
  }
}

function present(channel) {
  return {
    id: channel.id,
    name: rules.channelName(channel.name, resolveChannelFolderSeparator()),
    description: channel.description,
    owner: channel.owner_team_id ? { id: channel.owner_team_id, name: channel.owner_name } : null,
    endsAt: channel.ends_at,
    endedAt: channel.ended_at
  };
}

async function requireOrganisation(teamId, client) {
  const result = await client.query(
    'SELECT id, name, visibility FROM teams WHERE id = $1 AND parent_team_id IS NULL',
    [teamId]
  );
  if (!result.rows[0]) throw new JointChannelError(400, 'Choose an organisation from the list');
  return result.rows[0];
}

/** A Global Manager can invite any organisation; an org admin only public ones. */
async function requireInvitable(actor, teamId, client) {
  const organisation = await requireOrganisation(teamId, client);
  if (!actor.isGlobalManager && organisation.visibility !== 'public') {
    // A private organisation the caller cannot see is reported like one that does not exist.
    throw new JointChannelError(400, 'Choose an organisation from the list');
  }
  return organisation;
}

const addOrganisation = (client, channelId, teamId, actorUserId) =>
  client.query(
    `INSERT INTO joint_channel_organisations (joint_channel_id, team_id, invited_by)
     VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [channelId, teamId, actorUserId]
  );

// ---- invitations --------------------------------------------------------------------------------------------------

const organisationsWithPeople = async (channelId, db) =>
  (await db.query('SELECT DISTINCT organisation_id FROM joint_channel_additions WHERE joint_channel_id = $1', [channelId]))
    .rows.map((row) => row.organisation_id);

/** Pending invitations with who has approved and who still has to. */
async function pendingInvitations(db, channelId = null) {
  const result = await db.query(
    `SELECT i.id, i.joint_channel_id, i.team_id, t.name AS organisation_name, i.inviting_team_id,
            it.name AS inviting_name, NULLIF(trim(concat_ws(' ', u.first_name, u.last_name)), '') AS invited_by_name,
            i.invited_at,
            ARRAY(SELECT a.team_id FROM joint_channel_approvals a WHERE a.invitation_id = i.id) AS approved_by,
            ARRAY(SELECT DISTINCT p.organisation_id FROM joint_channel_additions p
                  WHERE p.joint_channel_id = i.joint_channel_id) AS with_people
     FROM joint_channel_invitations i
     JOIN joint_channels j ON j.id = i.joint_channel_id AND j.ended_at IS NULL
     JOIN teams t ON t.id = i.team_id
     LEFT JOIN teams it ON it.id = i.inviting_team_id
     LEFT JOIN users u ON u.id = i.invited_by
     WHERE $1::integer IS NULL OR i.joint_channel_id = $1
     ORDER BY i.invited_at, i.id`,
    [channelId]
  );
  return result.rows.map((row) => ({
    ...row,
    waiting: rules.waitingFor(row.with_people, row.inviting_team_id, row.approved_by)
  }));
}

/** Let in every invited organisation that nobody is left to approve. Returns their team ids. */
async function admitApproved(client, channelId, actorUserId) {
  const admitted = [];
  for (const invitation of await pendingInvitations(client, channelId)) {
    if (invitation.waiting.length > 0) continue;
    await addOrganisation(client, channelId, invitation.team_id, actorUserId);
    await client.query('DELETE FROM joint_channel_invitations WHERE id = $1', [invitation.id]);
    admitted.push(invitation.team_id);
  }
  return admitted;
}

/** Emails go after the commit and are not waited for. */
const afterCommit = (send) => {
  send().catch(() => {});
};
const tellAdmitted = (channelId, teamIds) => {
  if (teamIds.length > 0) afterCommit(() => notices.invited(channelId, teamIds));
};

async function invite(actor, id, teamId) {
  const outcome = await transaction(async (client) => {
    const channel = await lockVisible(actor, id, client);
    requireActive(channel);
    requireManage(actor, channel);
    await requireInvitable(actor, teamId, client);
    const participants = await participantIds(id, client);
    if (participants.includes(teamId)) {
      throw new JointChannelError(409, 'That organisation is already on this channel');
    }
    const invitingTeamId = actor.isOrgAdmin && participants.includes(actor.organisationId) ? actor.organisationId : null;
    const saved = await client.query(
      `INSERT INTO joint_channel_invitations (joint_channel_id, team_id, inviting_team_id, invited_by)
       VALUES ($1, $2, $3, $4) ON CONFLICT (joint_channel_id, team_id) DO NOTHING RETURNING id`,
      [id, teamId, invitingTeamId, actor.userId]
    );
    if (!saved.rows[0]) throw new JointChannelError(409, 'That organisation has already been invited');
    const admitted = await admitApproved(client, id, actor.userId);
    const waiting = admitted.includes(teamId)
      ? []
      : rules.waitingFor(await organisationsWithPeople(id, client), invitingTeamId, []);
    return { admitted, waiting, invitingTeamId };
  });
  tellAdmitted(id, outcome.admitted);
  if (outcome.waiting.length > 0) {
    afterCommit(() => notices.approvalRequested(id, {
      invitedTeamId: teamId, invitingTeamId: outcome.invitingTeamId, approverIds: outcome.waiting
    }));
  }
  return { pending: outcome.waiting.length > 0 };
}

async function withdrawInvitation(actor, id, invitationId) {
  await transaction(async (client) => {
    requireManage(actor, await lockVisible(actor, id, client));
    const removed = await client.query(
      'DELETE FROM joint_channel_invitations WHERE joint_channel_id = $1 AND id = $2 RETURNING id',
      [id, invitationId]
    );
    if (!removed.rows[0]) throw new JointChannelError(404, 'That invitation is no longer waiting');
  });
}

/** Whether this actor decides for `organisationId`. */
const decidesFor = (actor, organisationId) => rules.canManagePeople(actor, organisationId);

/** The invitation, if this actor has a decision to make on it for this organisation. Otherwise 404. */
async function findDecision(actor, invitationId, organisationId, db = pool) {
  if (!decidesFor(actor, organisationId)) return null;
  const invitation = (await pendingInvitations(db)).find((row) => row.id === Number(invitationId));
  return invitation && invitation.waiting.includes(organisationId) ? invitation : null;
}

async function lockDecision(actor, invitationId, organisationId, client) {
  const first = await findDecision(actor, invitationId, organisationId, client);
  if (!first) throw new JointChannelError(404, 'That request is no longer waiting for you');
  await client.query('SELECT 1 FROM joint_channels WHERE id = $1 FOR UPDATE', [first.joint_channel_id]);
  // Read again: it may have been decided or withdrawn while we waited for the lock.
  const invitation = await findDecision(actor, invitationId, organisationId, client);
  if (!invitation) throw new JointChannelError(404, 'That request is no longer waiting for you');
  return invitation;
}

async function approve(actor, invitationId, organisationId) {
  const outcome = await transaction(async (client) => {
    const invitation = await lockDecision(actor, invitationId, organisationId, client);
    await client.query(
      `INSERT INTO joint_channel_approvals (invitation_id, team_id, approved_by)
       VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [invitation.id, organisationId, actor.userId]
    );
    return {
      channelId: invitation.joint_channel_id,
      admitted: await admitApproved(client, invitation.joint_channel_id, actor.userId)
    };
  });
  tellAdmitted(outcome.channelId, outcome.admitted);
  return { id: outcome.channelId, admitted: outcome.admitted.length > 0 };
}

async function decline(actor, invitationId, organisationId) {
  const invitation = await transaction(async (client) => {
    const found = await lockDecision(actor, invitationId, organisationId, client);
    await client.query('DELETE FROM joint_channel_invitations WHERE id = $1', [found.id]);
    return found;
  });
  afterCommit(() => notices.declined(invitation.joint_channel_id, {
    invitedTeamId: invitation.team_id, decliningTeamId: organisationId
  }));
  return { id: invitation.joint_channel_id };
}

/** The approvals this actor can give: one row per invitation and organisation still to answer. */
async function listApprovals(actor) {
  if (!actor.isGlobalManager && !actor.isOrgAdmin) return [];
  const rows = [];
  const counts = await jointCoverageCounts();
  for (const invitation of await pendingInvitations(pool)) {
    for (const organisationId of invitation.waiting.filter((teamId) => decidesFor(actor, teamId))) {
      const channel = await findChannel(invitation.joint_channel_id);
      const organisations = await pool.query(
        `SELECT t.id, t.name FROM joint_channel_organisations o JOIN teams t ON t.id = o.team_id
         WHERE o.joint_channel_id = $1 ORDER BY t.name`,
        [channel.id]
      );
      const ownAdditions = await additionsOf(channel.id, [organisationId]);
      rows.push({
        id: `${invitation.id}-${organisationId}`,
        invitationId: invitation.id,
        channelId: channel.id,
        channelName: present(channel).name,
        organisation: { id: organisationId, name: organisations.rows.find((o) => o.id === organisationId)?.name },
        invited: invitation.organisation_name,
        invitedBy: invitation.inviting_name || 'A Global Manager',
        invitedByPerson: invitation.invited_by_name,
        invitedAt: invitation.invited_at,
        onChannel: organisations.rows.map((o) => o.name),
        yourPeople: counts.find((c) => c.joint_channel_id === channel.id && c.organisation_id === organisationId
          && c.addition_id === null)?.people || 0,
        yourPrivateTeams: ownAdditions.filter((a) => a.isPrivate).map((a) => a.name)
      });
    }
  }
  return rows;
}

// ---- who is on it --------------------------------------------------------------------------------------------------

/**
 * The private teams sharing would reveal: those at or above the team (below the organisation), and for a team those
 * under it too, because its members come along.
 */
async function privateTeamsTouched({ organisationId, teamId = null, userId = null }, db = pool) {
  const result = await db.query(
    `WITH RECURSIVE start AS (
       SELECT COALESCE($1::integer,
         (SELECT team_id FROM team_memberships WHERE user_id = $2 AND inherited_from_team_id IS NULL)) AS id
     ),
     up AS (
       SELECT t.id, t.parent_team_id, t.name, t.visibility FROM teams t JOIN start s ON t.id = s.id
       UNION ALL
       SELECT t.id, t.parent_team_id, t.name, t.visibility FROM teams t JOIN up ON t.id = up.parent_team_id
     ),
     down AS (
       SELECT t.id, t.name, t.visibility FROM teams t WHERE t.parent_team_id = $1::integer
       UNION ALL
       SELECT t.id, t.name, t.visibility FROM teams t JOIN down d ON t.parent_team_id = d.id
     )
     SELECT name FROM up WHERE visibility = 'private' AND id <> $3
     UNION
     SELECT name FROM down WHERE visibility = 'private'
     ORDER BY name`,
    [teamId, userId, organisationId]
  );
  return result.rows.map((row) => row.name);
}

async function additionsOf(channelId, organisationIds, db = pool) {
  const result = await db.query(
    `SELECT a.id, a.organisation_id, a.team_id, a.user_id, a.added_at, t.name AS team_name,
            NULLIF(trim(concat_ws(' ', u.first_name, u.last_name)), '') AS user_name, u.username,
            NULLIF(trim(concat_ws(' ', b.first_name, b.last_name)), '') AS added_by_name
     FROM joint_channel_additions a
     LEFT JOIN teams t ON t.id = a.team_id
     LEFT JOIN users u ON u.id = a.user_id
     LEFT JOIN users b ON b.id = a.added_by
     WHERE a.joint_channel_id = $1 AND a.organisation_id = ANY($2::int[])
     ORDER BY a.added_at, a.id`,
    [channelId, organisationIds]
  );
  const additions = [];
  for (const a of result.rows) {
    const hidden = await privateTeamsTouched(
      { organisationId: a.organisation_id, teamId: a.team_id, userId: a.user_id }, db
    );
    additions.push({
      id: a.id,
      organisationId: a.organisation_id,
      type: a.user_id ? 'person' : 'team',
      name: a.user_id ? a.user_name || a.username : a.team_name,
      isPrivate: hidden.length > 0,
      addedBy: a.added_by_name,
      addedAt: a.added_at
    });
  }
  return additions;
}

/** A callsign of someone the addition covers, to show what the others will see. */
async function exampleCallsign({ teamId, userId }, db) {
  const result = await db.query(
    `SELECT uc.tak_callsign FROM team_memberships tm
     JOIN users u ON u.id = tm.user_id
     JOIN user_cache uc ON uc.authentik_id = u.authentik_user_id::text
     WHERE uc.tak_callsign IS NOT NULL AND (tm.user_id = $2 OR tm.team_id = $1)
     ORDER BY tm.user_id LIMIT 1`,
    [teamId, userId]
  );
  return result.rows[0]?.tak_callsign || null;
}

/** Add one of an organisation's people or teams. Not the organisation itself: joint channels are for named people. */
async function addAddition(actor, id, { organisationId, userId = null, teamId = null, acknowledgePrivate = false }) {
  const outcome = await transaction(async (client) => {
    const channel = await lockVisible(actor, id, client);
    requireActive(channel);
    if (!rules.canManagePeople(actor, organisationId)) {
      throw forbidden("Only that organisation's admins or a Global Manager can add its people");
    }
    if (Boolean(userId) === Boolean(teamId)) throw new JointChannelError(400, 'Choose either a person or a team');
    if (teamId === organisationId) {
      throw new JointChannelError(400, 'A joint channel takes teams and people, not a whole organisation');
    }
    const participants = await participantIds(id, client);
    if (!participants.includes(organisationId)) {
      throw new JointChannelError(400, 'That organisation is not on this channel');
    }
    const startTeam = userId
      ? '(SELECT team_id FROM team_memberships WHERE user_id = $1 AND inherited_from_team_id IS NULL)'
      : '$1::integer';
    const within = await client.query(
      `WITH RECURSIVE chain AS (
         SELECT id, parent_team_id FROM teams WHERE id = ${startTeam}
         UNION ALL
         SELECT t.id, t.parent_team_id FROM teams t JOIN chain c ON t.id = c.parent_team_id
       )
       SELECT 1 FROM chain WHERE id = $2`,
      [userId || teamId, organisationId]
    );
    if (within.rows.length === 0) {
      throw new JointChannelError(400, `That ${userId ? 'person' : 'team'} does not belong to this organisation`);
    }

    const hidden = await privateTeamsTouched({ organisationId, teamId, userId }, client);
    if (hidden.length > 0 && !acknowledgePrivate) {
      const partners = await client.query(
        `SELECT t.name FROM teams t WHERE t.id <> $2 AND t.id IN (
           SELECT team_id FROM joint_channel_organisations WHERE joint_channel_id = $1
           UNION SELECT team_id FROM joint_channel_invitations WHERE joint_channel_id = $1)
         ORDER BY t.name`,
        [id, organisationId]
      );
      throw new JointChannelError(409, 'This shares a private team. Confirm that this is what the team wants.', {
        code: 'private_team',
        privateTeams: hidden,
        partners: partners.rows.map((row) => row.name),
        exampleCallsign: await exampleCallsign({ teamId, userId }, client)
      });
    }

    const hadPeople = (await organisationsWithPeople(id, client)).includes(organisationId);
    const saved = await client.query(
      `INSERT INTO joint_channel_additions (joint_channel_id, organisation_id, team_id, user_id, added_by)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING id`,
      [id, organisationId, teamId, userId, actor.userId]
    );
    await enqueueSync(client, Number(id), actor.userId);
    // With its first people on the channel, this organisation now has a say on invitations already waiting.
    const newlyAsked = hadPeople || !saved.rows[0]
      ? []
      : (await pendingInvitations(client, id)).filter((i) => i.waiting.includes(organisationId));
    return { additionId: saved.rows[0]?.id ?? null, newlyAsked };
  });
  for (const invitation of outcome.newlyAsked) {
    afterCommit(() => notices.approvalRequested(id, {
      invitedTeamId: invitation.team_id, invitingTeamId: invitation.inviting_team_id, approverIds: [organisationId]
    }));
  }
  return { additionId: outcome.additionId };
}

async function removeAddition(actor, id, additionId) {
  const admitted = await transaction(async (client) => {
    await lockVisible(actor, id, client);
    const found = await client.query(
      'SELECT organisation_id FROM joint_channel_additions WHERE joint_channel_id = $1 AND id = $2',
      [id, additionId]
    );
    if (!found.rows[0]) throw new JointChannelError(404, 'That entry is not on this channel');
    if (!rules.canManagePeople(actor, found.rows[0].organisation_id)) {
      throw forbidden("Only that organisation's admins or a Global Manager can remove its people");
    }
    await client.query('DELETE FROM joint_channel_additions WHERE id = $1', [additionId]);
    await enqueueSync(client, Number(id), actor.userId);
    return admitApproved(client, id, actor.userId);
  });
  tellAdmitted(id, admitted);
}

// ---- the channel itself ---------------------------------------------------------------------------------------------

/** End a channel: nobody is on it any more, its group is emptied and kept, and its name stays taken. */
async function endWithClient(client, id, actorUserId) {
  await client.query('UPDATE joint_channels SET ended_at = now() WHERE id = $1', [id]);
  await client.query('DELETE FROM joint_channel_invitations WHERE joint_channel_id = $1', [id]);
  await client.query('DELETE FROM joint_channel_organisations WHERE joint_channel_id = $1', [id]);
  await enqueueSync(client, Number(id), actorUserId);
}

async function end(actor, id) {
  await transaction(async (client) => {
    const channel = await lockVisible(actor, id, client);
    requireActive(channel);
    requireManage(actor, channel);
    await endWithClient(client, id, actor.userId);
  });
}

/** An organisation leaves, or is removed. */
async function removeOrganisation(actor, id, teamId) {
  const admitted = await transaction(async (client) => {
    const channel = await lockVisible(actor, id, client);
    requireActive(channel);
    if (!rules.canManage(actor, channel) && !rules.canManagePeople(actor, teamId)) {
      throw forbidden('Only the owning organisation can remove another one');
    }
    const removed = await client.query(
      'DELETE FROM joint_channel_organisations WHERE joint_channel_id = $1 AND team_id = $2 RETURNING team_id',
      [id, teamId]
    );
    if (!removed.rows[0]) throw new JointChannelError(404, 'That organisation is not on this channel');
    await client.query(
      `DELETE FROM joint_channel_approvals a USING joint_channel_invitations i
       WHERE a.invitation_id = i.id AND i.joint_channel_id = $1 AND a.team_id = $2`,
      [id, teamId]
    );
    const remaining = await client.query(
      `SELECT o.team_id, t.country_code FROM joint_channel_organisations o JOIN teams t ON t.id = o.team_id
       WHERE o.joint_channel_id = $1 ORDER BY o.joined_at, o.team_id`,
      [id]
    );
    if (remaining.rows.length === 0) {
      await endWithClient(client, id, actor.userId);
      return [];
    }
    if (channel.owner_team_id === teamId) {
      await client.query('UPDATE joint_channels SET owner_team_id = $2 WHERE id = $1', [id, nextOwner(remaining.rows, false)]);
    }
    await enqueueSync(client, Number(id), actor.userId);
    return admitApproved(client, id, actor.userId);
  });
  tellAdmitted(id, admitted);
}

function requireEndDate(endsAt) {
  const problem = rules.endDateProblem(endsAt, today());
  if (problem) throw new JointChannelError(400, problem);
}

async function create(actor, { name, description, endsAt, ownerTeamId, invite: invitees = [] }) {
  if (!rules.canCreate(actor)) throw forbidden('Only a New Zealand organisation admin can create a joint channel');
  const cleaned = rules.cleanName(name);
  if (!rules.isValidName(cleaned)) throw new JointChannelError(400, rules.NAME_RULE);
  requireEndDate(endsAt);
  const owner = actor.isGlobalManager ? ownerTeamId || null : actor.organisationId;
  if (!owner) throw new JointChannelError(400, 'Choose the owning organisation');
  const others = [...new Set(invitees)].filter((teamId) => teamId !== owner);
  if (others.length === 0) throw new JointChannelError(400, 'Choose at least one organisation to share with');

  const id = await transaction(async (client) => {
    await requireOrganisation(owner, client);
    const saved = await client.query(
      `INSERT INTO joint_channels (name, name_key, description, owner_team_id, ends_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (name_key) DO NOTHING RETURNING id`,
      [cleaned, rules.nameKey(cleaned), description || null, owner, endsAt, actor.userId]
    );
    // Says no more than this: the name may belong to a channel the caller must not learn about.
    if (!saved.rows[0]) throw new JointChannelError(409, 'That name is not available. Choose another.');
    const channelId = saved.rows[0].id;
    await addOrganisation(client, channelId, owner, actor.userId);
    for (const teamId of others) {
      await requireInvitable(actor, teamId, client);
      // Nobody is on a new channel, so there is nobody to ask.
      await addOrganisation(client, channelId, teamId, actor.userId);
    }
    await enqueueSync(client, channelId, actor.userId);
    return channelId;
  });
  tellAdmitted(id, others);
  return { id };
}

async function update(actor, id, { description, endsAt }) {
  await transaction(async (client) => {
    const channel = await lockVisible(actor, id, client);
    requireActive(channel);
    requireManage(actor, channel);
    if (endsAt !== undefined && endsAt !== channel.ends_at) requireEndDate(endsAt);
    await client.query(
      `UPDATE joint_channels SET description = $2, ends_at = $3,
         reminded_days = CASE WHEN ends_at IS DISTINCT FROM $3::date THEN NULL ELSE reminded_days END
       WHERE id = $1`,
      [id, description === undefined ? channel.description : description || null, endsAt || channel.ends_at]
    );
    if (description !== undefined) await enqueueSync(client, Number(id), actor.userId, { refresh_description: true });
  });
}

/** End every channel whose date has passed (the date itself is still covered) or that has no organisation left. */
async function expire(id, date) {
  return transaction(async (client) => {
    await client.query('SELECT 1 FROM joint_channels WHERE id = $1 FOR UPDATE', [id]);
    const channel = await findChannel(id, client);
    if (!channel || channel.ended_at) return false;
    if (channel.ends_at >= date && (await participantIds(id, client)).length > 0) return false;
    await endWithClient(client, id, null);
    return true;
  });
}

// ---- reading -------------------------------------------------------------------------------------------------------

async function loadAll(db = pool) {
  const [channels, organisations, counts] = await Promise.all([
    db.query(SELECT_CHANNEL),
    db.query(
      `SELECT o.joint_channel_id, o.team_id, t.name FROM joint_channel_organisations o
       JOIN teams t ON t.id = o.team_id ORDER BY t.name`
    ),
    jointCoverageCounts(db)
  ]);
  return channels.rows.map((row) => {
    const taking = organisations.rows.filter((o) => o.joint_channel_id === row.id);
    const byOrganisation = new Map(
      counts.filter((c) => c.joint_channel_id === row.id && c.addition_id === null)
        .map((c) => [c.organisation_id, c.people])
    );
    return {
      row,
      organisations: taking,
      byOrganisation,
      people: [...byOrganisation.values()].reduce((sum, n) => sum + n, 0)
    };
  });
}

const byName = (a, b) => a.name.localeCompare(b.name);
const namesExcept = (organisations, teamId) => organisations.filter((o) => o.team_id !== teamId).map((o) => o.name);

/** The Joint Channels page for this viewer. Each section is present only for the roles that may see it. */
async function overview(actor) {
  const [all, coverage] = await Promise.all([loadAll(), jointCoverageOfUser(actor.userId)]);
  const active = all.filter((d) => !d.row.ended_at);
  const coveredIds = new Set(coverage.map((c) => c.joint_channel_id));
  const result = {
    isGlobalManager: actor.isGlobalManager,
    isOrgAdmin: actor.isOrgAdmin,
    canCreate: rules.canCreate(actor),
    organisation: actor.organisationId ? { id: actor.organisationId, name: actor.organisationName } : null,
    mine: active.filter((d) => coveredIds.has(d.row.id)).map((d) => {
      const team = coverage.find((c) => c.joint_channel_id === d.row.id && c.via_team_id !== null);
      return {
        ...present(d.row),
        sharedWith: namesExcept(d.organisations, actor.organisationId),
        addedThrough: team ? team.via_team_name : null
      };
    }).sort(byName)
  };
  if (actor.isOrgAdmin) {
    result.organisationChannels = active
      .filter((d) => d.organisations.some((o) => o.team_id === actor.organisationId))
      .map((d) => ({
        ...present(d.row),
        sharedWith: namesExcept(d.organisations, actor.organisationId),
        organisationPeople: d.byOrganisation.get(actor.organisationId) || 0
      }))
      .sort(byName);
  }
  if (actor.isGlobalManager) {
    result.allChannels = all
      .map((d) => ({ ...present(d.row), organisationCount: d.organisations.length, people: d.people }))
      .sort(byName);
  }
  return result;
}

/** Whether the menu shows Joint Channels: never a hint to anyone who has nothing to do with one. */
async function navState(actor) {
  if (actor.isGlobalManager || rules.canCreate(actor)) return { visible: true };
  if ((await jointCoverageOfUser(actor.userId)).length > 0) return { visible: true };
  if (!actor.isOrgAdmin) return { visible: false };
  // A foreign partner's admin: shown once their organisation is on a channel, or is asked to approve.
  const result = await pool.query(
    `SELECT EXISTS (
       SELECT 1 FROM joint_channel_organisations o JOIN joint_channels j ON j.id = o.joint_channel_id
       WHERE o.team_id = $1 AND j.ended_at IS NULL
     ) AS present`,
    [actor.organisationId]
  );
  return { visible: Boolean(result.rows[0]?.present) };
}

/** One channel, for a Global Manager or an org admin of a participating organisation. Others get 404. */
async function detail(actor, id) {
  const channel = await requireVisible(actor, id);
  const organisations = await pool.query(
    `SELECT o.team_id AS id, t.name, o.joined_at FROM joint_channel_organisations o
     JOIN teams t ON t.id = o.team_id WHERE o.joint_channel_id = $1 ORDER BY t.name`,
    [id]
  );
  const counts = (await jointCoverageCounts()).filter((c) => c.joint_channel_id === channel.id);
  const peopleOf = (predicate) => counts.find(predicate)?.people || 0;
  const open = !channel.ended_at;
  const manage = open && rules.canManage(actor, channel);
  // Names only for the organisations whose people this viewer manages; everyone else is a head count.
  const mine = organisations.rows.map((o) => o.id).filter((teamId) => rules.canManagePeople(actor, teamId));
  const invitations = await pendingInvitations(pool, channel.id);
  const names = new Map(organisations.rows.map((o) => [o.id, o.name]));
  const additions = await additionsOf(channel.id, mine);
  const today_ = today();
  return {
    ...present(channel),
    canManage: manage,
    isGlobalManager: actor.isGlobalManager,
    latestEndDate: rules.maxEndDate(today_),
    organisations: organisations.rows.map((o) => ({
      id: o.id,
      name: o.name,
      joinedAt: o.joined_at,
      isOwner: o.id === channel.owner_team_id,
      isOwn: o.id === actor.organisationId,
      people: peopleOf((c) => c.organisation_id === o.id && c.addition_id === null),
      canRemove: open && (rules.canManage(actor, channel) || rules.canManagePeople(actor, o.id)),
      canManagePeople: open && mine.includes(o.id)
    })),
    invitations: invitations.map((i) => ({
      id: i.id,
      organisation: { id: i.team_id, name: i.organisation_name },
      invitedAt: i.invited_at,
      waitingFor: i.waiting.map((teamId) => names.get(teamId)).filter(Boolean).sort(),
      approved: i.approved_by.map((teamId) => names.get(teamId)).filter(Boolean).sort(),
      canWithdraw: manage
    })),
    additions: additions.map((a) => ({ ...a, people: peopleOf((c) => c.addition_id === a.id) }))
  };
}

/** What the create and invite pickers offer. */
async function options(actor) {
  const organisations = await pool.query(
    `SELECT id, name FROM teams
     WHERE parent_team_id IS NULL AND ($1::boolean OR visibility = 'public')
     ORDER BY name`,
    [actor.isGlobalManager]
  );
  const date = today();
  return { organisations: organisations.rows, earliestEndDate: date, latestEndDate: rules.maxEndDate(date) };
}

/** The people and teams one organisation can add. */
async function candidates(actor, id, organisationId) {
  await requireVisible(actor, id);
  if (!rules.canManagePeople(actor, organisationId) || !(await participantIds(id)).includes(organisationId)) {
    throw forbidden("Only that organisation's admins or a Global Manager can list its people");
  }
  return deployments.candidates(organisationId);
}

module.exports = {
  JointChannelError,
  getActor,
  findChannel,
  participantIds,
  findDecision,
  overview,
  navState,
  detail,
  options,
  candidates,
  create,
  update,
  end,
  expire,
  invite,
  withdrawInvitation,
  approve,
  decline,
  listApprovals,
  removeOrganisation,
  addAddition,
  removeAddition,
  privateTeamsTouched
};
