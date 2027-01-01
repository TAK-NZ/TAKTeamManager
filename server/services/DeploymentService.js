/**
 * Overseas deployments: what each role sees, and every change to them.
 *
 * Route-level authorization lives in server/middleware/authorize.js (the `deployment:*` resolvers). The methods here
 * enforce the rules that depend on the data: uniqueness per country, end dates, which organisations can be invited and
 * which people and teams an organisation may add.
 *
 * Every change enqueues `sync_deployment_group` inside its own transaction.
 */
const pool = require('../config/database');
const EventPublisher = require('./EventPublisher');
const rules = require('../utils/deploymentRules');
const { STANDING_COUNTRY_CODES } = require('../config/deployments');
const { resolveChannelFolderSeparator } = require('../utils/channelFolderSeparator');
const { coverageOfUser, coverageCounts } = require('./deploymentCoverage');

class DeploymentError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.name = 'DeploymentError';
    this.status = status;
    this.extra = extra;
  }
}

const today = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: process.env.DISPLAY_TIMEZONE || 'Pacific/Auckland' }).format(new Date());

async function transaction(work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

const enqueueSync = (client, deploymentId, actorUserId, extra = {}) =>
  EventPublisher.publishOperation('sync_deployment_group', { deployment_id: deploymentId, ...extra }, actorUserId, client);

/** The viewer's standing for deployments, from their one direct membership. */
async function getActor(user, db = pool) {
  const result = await db.query(
    `WITH RECURSIVE chain AS (
       SELECT t.id, t.parent_team_id, t.name, t.country_code, tm.role, t.id AS direct_id
       FROM team_memberships tm JOIN teams t ON t.id = tm.team_id
       WHERE tm.user_id = $1 AND tm.inherited_from_team_id IS NULL
       UNION ALL
       SELECT t.id, t.parent_team_id, t.name, t.country_code, c.role, c.direct_id
       FROM chain c JOIN teams t ON t.id = c.parent_team_id
     )
     SELECT id, name, country_code, role, direct_id FROM chain WHERE parent_team_id IS NULL`,
    [user.userId]
  );
  const organisation = result.rows[0];
  return {
    userId: user.userId,
    isGlobalManager: Boolean(user.is_global_manager),
    organisationId: organisation ? organisation.id : null,
    organisationName: organisation ? organisation.name : null,
    isOrgAdmin: Boolean(organisation && organisation.role === 'admin' && organisation.direct_id === organisation.id),
    isNzOrganisation: Boolean(organisation && !organisation.country_code)
  };
}

async function findDeployment(id, db = pool) {
  const result = await db.query(
    `SELECT d.id, d.country_code, d.description, d.owner_team_id, o.name AS owner_name,
            d.ends_at::text AS ends_at, d.ended_at, d.group_id
     FROM deployments d LEFT JOIN teams o ON o.id = d.owner_team_id
     WHERE d.id = $1`,
    [id]
  );
  return result.rows[0] || null;
}

async function requireDeployment(id, db = pool) {
  const deployment = await findDeployment(id, db);
  if (!deployment) throw new DeploymentError(404, 'Deployment not found');
  return deployment;
}

const requireActive = (deployment) => {
  if (deployment.ended_at) {
    throw new DeploymentError(409, 'This deployment has ended. Create it again to reopen it.');
  }
};

function present(deployment) {
  return {
    id: deployment.id,
    countryCode: deployment.country_code,
    name: rules.channelName(deployment.country_code, resolveChannelFolderSeparator()),
    description: deployment.description,
    standing: rules.isStandingCountry(deployment.country_code),
    owner: deployment.owner_team_id ? { id: deployment.owner_team_id, name: deployment.owner_name } : null,
    endsAt: deployment.ends_at,
    endedAt: deployment.ended_at
  };
}

/** Every deployment with its participating organisations and head counts. There are at most a few hundred rows. */
async function loadAll(db = pool) {
  const [deployments, participants, counts] = await Promise.all([
    db.query(
      `SELECT d.id, d.country_code, d.description, d.owner_team_id, o.name AS owner_name,
              d.ends_at::text AS ends_at, d.ended_at, d.group_id
       FROM deployments d LEFT JOIN teams o ON o.id = d.owner_team_id`
    ),
    db.query('SELECT deployment_id, team_id, ends_at::text AS ends_at FROM deployment_organisations'),
    coverageCounts(db)
  ]);
  return deployments.rows.map((row) => {
    const taking = participants.rows.filter((p) => p.deployment_id === row.id);
    const organisationIds = taking.map((p) => p.team_id);
    const endDates = new Map(taking.map((p) => [p.team_id, p.ends_at]));
    const byOrganisation = new Map(
      counts
        .filter((c) => c.deployment_id === row.id && c.addition_id === null)
        .map((c) => [c.organisation_id, c.people])
    );
    return {
      row,
      organisationIds,
      endDates,
      byOrganisation,
      people: [...byOrganisation.values()].reduce((sum, n) => sum + n, 0)
    };
  });
}

const byName = (a, b) => a.name.localeCompare(b.name);

/** A deployment as one organisation has it: with that organisation's end date. */
const presentFor = (d, organisationId) => ({ ...present(d.row), endsAt: d.endDates.get(organisationId) ?? null });

/** The Deployments page for this viewer. Each section is present only for the roles that may see it. */
/** When this viewer (`member`) or their organisation (`organisation`) asked to join each deployment. */
async function pendingRequests(actor) {
  const result = await pool.query(
    `SELECT deployment_id, user_id, requested_at FROM deployment_join_requests
     WHERE user_id = $1 OR (user_id IS NULL AND organisation_id = $2)`,
    [actor.userId, actor.organisationId]
  );
  const byDeployment = (rows) => new Map(rows.map((r) => [r.deployment_id, r.requested_at]));
  return {
    member: byDeployment(result.rows.filter((r) => r.user_id !== null)),
    organisation: byDeployment(result.rows.filter((r) => r.user_id === null))
  };
}

async function overview(actor) {
  const [all, coverage, requested] = await Promise.all([
    loadAll(),
    coverageOfUser(actor.userId),
    pendingRequests(actor)
  ]);
  const mineIds = new Set(coverage.map((c) => c.deployment_id));
  const active = all.filter((d) => !d.row.ended_at);
  const ours = (d) => actor.organisationId !== null && d.organisationIds.includes(actor.organisationId);

  const mine = active
    .filter((d) => mineIds.has(d.row.id))
    .map((d) => {
      const through = coverage.filter((c) => c.deployment_id === d.row.id);
      // Covered through more than one organisation, the latest date is the one that counts.
      const dates = through.map((c) => d.endDates.get(c.organisation_id)).filter(Boolean).sort();
      return { ...present(d.row), endsAt: dates.at(-1) ?? null, ...rules.leaveState(through) };
    })
    .sort(byName);

  const result = {
    isGlobalManager: actor.isGlobalManager,
    isOrgAdmin: actor.isOrgAdmin,
    canCreate: rules.canCreate(actor),
    organisation: actor.organisationId ? { id: actor.organisationId, name: actor.organisationName } : null,
    mine,
    organisationAlso: active
      .filter((d) => ours(d) && !mineIds.has(d.row.id))
      .map((d) => ({ ...presentFor(d, actor.organisationId), requestedAt: requested.member.get(d.row.id) || null }))
      .sort(byName)
  };

  if (actor.isOrgAdmin) {
    result.organisationDeployments = active
      .filter(ours)
      .map((d) => ({
        ...presentFor(d, actor.organisationId),
        organisationPeople: d.byOrganisation.get(actor.organisationId) || 0
      }))
      .sort(byName);
    // Foreign partner organisations do not see where New Zealand agencies are deployed.
    result.otherDeployments = actor.isNzOrganisation
      ? active
          .filter((d) => !ours(d))
          .map((d) => ({ ...present(d.row), requestedAt: requested.organisation.get(d.row.id) || null }))
          .sort(byName)
      : [];
  }

  if (actor.isGlobalManager) {
    result.allDeployments = all
      .map((d) => ({ ...present(d.row), organisationCount: d.organisationIds.length, people: d.people }))
      .sort(byName);
    result.missingStanding = STANDING_COUNTRY_CODES.filter((code) => !all.some((d) => d.row.country_code === code));
  }
  return result;
}

/** Whether the menu shows Deployments: always for Global Managers and org admins, otherwise only when there is something on it. */
async function navState(actor) {
  if (actor.isGlobalManager || actor.isOrgAdmin) return { visible: true };
  const coverage = await coverageOfUser(actor.userId);
  if (coverage.length > 0) return { visible: true };
  if (actor.organisationId === null) return { visible: false };
  const result = await pool.query(
    `SELECT EXISTS (
       SELECT 1 FROM deployment_organisations o JOIN deployments d ON d.id = o.deployment_id
       WHERE o.team_id = $1 AND d.ended_at IS NULL
     ) AS present`,
    [actor.organisationId]
  );
  return { visible: Boolean(result.rows[0]?.present) };
}

/** One deployment, for a Global Manager or an org admin of a participating organisation. Others get 404. */
async function detail(actor, id) {
  const deployment = await requireDeployment(id);
  const organisations = await pool.query(
    `SELECT o.team_id AS id, t.name, o.joined_at, o.ends_at::text AS ends_at
     FROM deployment_organisations o JOIN teams t ON t.id = o.team_id
     WHERE o.deployment_id = $1 ORDER BY t.name`,
    [id]
  );
  const participantIds = organisations.rows.map((o) => o.id);
  if (!rules.canViewDetail(actor, participantIds)) {
    throw new DeploymentError(404, 'Deployment not found');
  }
  const counts = (await coverageCounts()).filter((c) => c.deployment_id === deployment.id);
  const visibleOrganisations = participantIds.filter((teamId) => rules.canManagePeople(actor, teamId));

  // Names only for the organisations whose people this viewer manages; everyone else is a head count.
  const additions = await pool.query(
    `SELECT a.id, a.organisation_id, a.team_id, a.user_id, a.added_at, a.requested,
            t.name AS team_name,
            NULLIF(trim(concat_ws(' ', u.first_name, u.last_name)), '') AS user_name, u.username,
            NULLIF(trim(concat_ws(' ', b.first_name, b.last_name)), '') AS added_by_name
     FROM deployment_additions a
     LEFT JOIN teams t ON t.id = a.team_id
     LEFT JOIN users u ON u.id = a.user_id
     LEFT JOIN users b ON b.id = a.added_by
     WHERE a.deployment_id = $1 AND a.organisation_id = ANY($2::int[])
     ORDER BY a.added_at`,
    [id, visibleOrganisations]
  );

  const peopleOf = (predicate) => counts.find(predicate)?.people || 0;
  const open = !deployment.ended_at;
  const temporary = !rules.isStandingCountry(deployment.country_code);
  return {
    ...present(deployment),
    canManage: rules.canManage(actor, deployment) && open,
    canEnd: actor.isGlobalManager && temporary && open,
    isGlobalManager: actor.isGlobalManager,
    organisations: organisations.rows.map((o) => ({
      id: o.id,
      name: o.name,
      joinedAt: o.joined_at,
      isOwner: o.id === deployment.owner_team_id,
      isOwn: o.id === actor.organisationId,
      endsAt: o.ends_at,
      canSetEndDate: temporary && open && rules.canManagePeople(actor, o.id),
      people: peopleOf((c) => c.organisation_id === o.id && c.addition_id === null),
      canRemove: rules.canRemoveOrganisation(actor, deployment, o.id),
      canManagePeople: visibleOrganisations.includes(o.id)
    })),
    additions: additions.rows.map((a) => ({
      id: a.id,
      organisationId: a.organisation_id,
      type: a.user_id ? 'person' : a.team_id === a.organisation_id ? 'organisation' : 'team',
      name: a.user_id ? a.user_name || a.username : a.team_name,
      people: peopleOf((c) => c.addition_id === a.id),
      addedBy: a.added_by_name,
      addedAt: a.added_at,
      requested: a.requested
    }))
  };
}

async function requireOrganisation(teamId, client) {
  const result = await client.query(
    'SELECT id, name, visibility, country_code FROM teams WHERE id = $1 AND parent_team_id IS NULL',
    [teamId]
  );
  if (!result.rows[0]) throw new DeploymentError(400, 'Only an organisation can take part in a deployment');
  return result.rows[0];
}

/** A Global Manager can invite any organisation; an org admin only public ones (private ones ask to join). */
async function requireInvitable(actor, teamId, client) {
  const organisation = await requireOrganisation(teamId, client);
  if (!actor.isGlobalManager && organisation.visibility !== 'public') {
    throw new DeploymentError(403, 'Only a Global Manager can invite a private organisation');
  }
  return organisation;
}

/** An organisation joins with the deployment's current end date. Joining settles any request it had waiting. */
async function addParticipant(client, deploymentId, teamId, actorUserId) {
  await client.query(
    `INSERT INTO deployment_organisations (deployment_id, team_id, invited_by, ends_at)
     SELECT id, $2, $3, ends_at FROM deployments WHERE id = $1
     ON CONFLICT (deployment_id, team_id) DO NOTHING`,
    [deploymentId, teamId, actorUserId]
  );
  await client.query(
    'DELETE FROM deployment_join_requests WHERE deployment_id = $1 AND organisation_id = $2 AND user_id IS NULL',
    [deploymentId, teamId]
  );
}

/** Serialise changes to who takes part: two organisations leaving at once must still close the channel. */
async function lockDeployment(id, client) {
  await client.query('SELECT 1 FROM deployments WHERE id = $1 FOR UPDATE', [id]);
  return requireDeployment(id, client);
}

/**
 * After organisations have left or changed their dates: a temporary channel closes with its last organisation, its end
 * date is the latest of theirs, and a departed owner is replaced.
 */
async function settle(client, deployment, actorUserId) {
  const remaining = await client.query(
    `SELECT o.team_id, o.ends_at::text AS ends_at, t.country_code
     FROM deployment_organisations o JOIN teams t ON t.id = o.team_id
     WHERE o.deployment_id = $1
     ORDER BY o.ends_at DESC NULLS LAST, o.joined_at, o.team_id`,
    [deployment.id]
  );
  const standing = rules.isStandingCountry(deployment.country_code);
  if (remaining.rows.length === 0 && !standing) {
    await endWithClient(client, deployment.id, actorUserId);
    return;
  }
  let owner = deployment.owner_team_id;
  if (owner !== null && !remaining.rows.some((organisation) => organisation.team_id === owner)) {
    owner = rules.nextOwner(remaining.rows, standing);
  }
  await client.query('UPDATE deployments SET owner_team_id = $2, ends_at = $3 WHERE id = $1', [
    deployment.id,
    owner,
    standing ? null : remaining.rows[0].ends_at
  ]);
  await enqueueSync(client, deployment.id, actorUserId);
}

function requireFutureDate(endsAt) {
  if (!rules.isIsoDate(endsAt) || endsAt < today()) {
    throw new DeploymentError(400, 'The end date must be today or later');
  }
}

/** What the create and invite pickers offer. */
async function options(actor) {
  const organisations = await pool.query(
    `SELECT id, name FROM teams
     WHERE parent_team_id IS NULL AND ($1::boolean OR visibility = 'public')
     ORDER BY name`,
    [actor.isGlobalManager]
  );
  const countries = rules
    .selectableCountries()
    .filter((country) => actor.isGlobalManager || !country.standing);
  return { countries, organisations: organisations.rows };
}

/**
 * Create a deployment, or reopen an ended one for the same country. An org admin's organisation becomes the owner; a
 * Global Manager may name one.
 */
async function create(actor, { countryCode, endsAt, description, ownerTeamId, invite = [] }) {
  if (!rules.isSelectableCountry(countryCode)) {
    throw new DeploymentError(400, 'Choose a country');
  }
  const standing = rules.isStandingCountry(countryCode);
  if (standing && !actor.isGlobalManager) {
    throw new DeploymentError(403, 'Only a Global Manager can create a standing channel');
  }
  if (standing && endsAt) {
    throw new DeploymentError(400, 'A standing channel has no end date');
  }
  if (!standing) requireFutureDate(endsAt);
  const owner = actor.isGlobalManager ? ownerTeamId || null : actor.organisationId;

  return transaction(async (client) => {
    const existing = await client.query(
      'SELECT id, ended_at FROM deployments WHERE country_code = $1 FOR UPDATE',
      [countryCode]
    );
    const previous = existing.rows[0];
    if (previous && !previous.ended_at) {
      throw new DeploymentError(409, 'There is already a deployment for this country. Ask to join it instead.', {
        deploymentId: previous.id
      });
    }
    if (owner) await requireOrganisation(owner, client);

    const values = [countryCode, description || null, owner, standing ? null : endsAt, actor.userId];
    const saved = await client.query(
      previous
        ? `UPDATE deployments SET description = $2, owner_team_id = $3, ends_at = $4, created_by = $5,
             ended_at = NULL, created_at = now()
           WHERE country_code = $1 RETURNING id`
        : `INSERT INTO deployments (country_code, description, owner_team_id, ends_at, created_by)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      values
    );
    const id = saved.rows[0].id;
    if (owner) await addParticipant(client, id, owner, actor.userId);
    for (const teamId of invite) {
      await requireInvitable(actor, teamId, client);
      await addParticipant(client, id, teamId, actor.userId);
    }
    await enqueueSync(client, id, actor.userId, previous ? { refresh_description: true } : {});
    return { id, reopened: Boolean(previous) };
  });
}

/** Create every standing channel that does not exist yet. */
async function seedStanding(actor) {
  return transaction(async (client) => {
    let created = 0;
    for (const code of STANDING_COUNTRY_CODES) {
      const saved = await client.query(
        `INSERT INTO deployments (country_code, created_by) VALUES ($1, $2)
         ON CONFLICT (country_code) DO NOTHING RETURNING id`,
        [code, actor.userId]
      );
      if (saved.rows[0]) {
        created += 1;
        await enqueueSync(client, saved.rows[0].id, actor.userId);
      }
    }
    return { created };
  });
}

async function update(actor, id, { description, ownerTeamId }) {
  return transaction(async (client) => {
    const deployment = await requireDeployment(id, client);
    requireActive(deployment);
    let owner = deployment.owner_team_id;
    if (ownerTeamId !== undefined) {
      if (!actor.isGlobalManager) throw new DeploymentError(403, 'Only a Global Manager can change the owner');
      owner = ownerTeamId;
      if (owner) {
        await requireOrganisation(owner, client);
        await addParticipant(client, id, owner, actor.userId);
      }
    }
    await client.query('UPDATE deployments SET description = $2, owner_team_id = $3 WHERE id = $1', [
      id,
      description === undefined ? deployment.description : description || null,
      owner
    ]);
    if (description !== undefined) {
      await enqueueSync(client, id, actor.userId, { refresh_description: true });
    }
  });
}

/** Close a temporary channel: nobody takes part any more, and its group is emptied but kept. */
async function endWithClient(client, id, actorUserId) {
  await client.query('UPDATE deployments SET ended_at = now() WHERE id = $1', [id]);
  await client.query('DELETE FROM deployment_organisations WHERE deployment_id = $1', [id]);
  await client.query('DELETE FROM deployment_join_requests WHERE deployment_id = $1', [id]);
  await enqueueSync(client, id, actorUserId);
}

async function end(actor, id) {
  return transaction(async (client) => {
    const deployment = await requireDeployment(id, client);
    requireActive(deployment);
    if (rules.isStandingCountry(deployment.country_code)) {
      throw new DeploymentError(400, 'A standing channel cannot be ended');
    }
    await endWithClient(client, id, actor.userId);
  });
}

async function invite(actor, id, teamId) {
  return transaction(async (client) => {
    requireActive(await requireDeployment(id, client));
    await requireInvitable(actor, teamId, client);
    await addParticipant(client, id, teamId, actor.userId);
  });
}

/** An organisation leaves, or is removed. */
async function removeOrganisation(actor, id, teamId) {
  return transaction(async (client) => {
    const deployment = await lockDeployment(id, client);
    const removed = await client.query(
      'DELETE FROM deployment_organisations WHERE deployment_id = $1 AND team_id = $2 RETURNING team_id',
      [id, teamId]
    );
    if (!removed.rows[0]) throw new DeploymentError(404, 'That organisation is not on this deployment');
    await client.query(
      'DELETE FROM deployment_join_requests WHERE deployment_id = $1 AND organisation_id = $2',
      [id, teamId]
    );
    await settle(client, deployment, actor.userId);
  });
}

/** One organisation's end date on a temporary deployment. */
async function setEndDate(actor, id, teamId, endsAt) {
  return transaction(async (client) => {
    const deployment = await lockDeployment(id, client);
    requireActive(deployment);
    if (rules.isStandingCountry(deployment.country_code)) {
      throw new DeploymentError(400, 'A standing channel has no end date');
    }
    requireFutureDate(endsAt);
    const saved = await client.query(
      `UPDATE deployment_organisations SET ends_at = $3,
         reminded_days = CASE WHEN ends_at IS DISTINCT FROM $3::date THEN NULL ELSE reminded_days END
       WHERE deployment_id = $1 AND team_id = $2 RETURNING team_id`,
      [id, teamId, endsAt]
    );
    if (!saved.rows[0]) throw new DeploymentError(404, 'That organisation is not on this deployment');
    await settle(client, deployment, actor.userId);
  });
}

/**
 * Apply the end dates that have passed on one deployment (an end date itself is still covered). Organisations past
 * theirs leave; a channel with nobody on it closes once its own date has passed.
 */
async function expire(id, today) {
  return transaction(async (client) => {
    const deployment = await lockDeployment(id, client);
    if (deployment.ended_at) return { organisationIds: [], ended: false };
    const left = await client.query(
      'DELETE FROM deployment_organisations WHERE deployment_id = $1 AND ends_at < $2::date RETURNING team_id',
      [id, today]
    );
    const organisationIds = left.rows.map((row) => row.team_id);
    if (organisationIds.length > 0) {
      await client.query(
        'DELETE FROM deployment_join_requests WHERE deployment_id = $1 AND organisation_id = ANY($2::int[])',
        [id, organisationIds]
      );
      await settle(client, deployment, null);
    } else if (deployment.ends_at && deployment.ends_at < today) {
      const taking = await client.query('SELECT 1 FROM deployment_organisations WHERE deployment_id = $1', [id]);
      if (taking.rows.length === 0) await endWithClient(client, id, null);
    }
    const after = await requireDeployment(id, client);
    return { organisationIds, ended: Boolean(after.ended_at) };
  });
}

/** Add one of an organisation's people, or one of its teams (the organisation itself means everyone). */
async function addAdditionWithClient(client, actorUserId, id, { organisationId, userId, teamId, requested = false }) {
  if (Boolean(userId) === Boolean(teamId)) {
    throw new DeploymentError(400, 'Choose either a person or a team');
  }
  const participating = await client.query(
    'SELECT 1 FROM deployment_organisations WHERE deployment_id = $1 AND team_id = $2',
    [id, organisationId]
  );
  if (participating.rows.length === 0) {
    throw new DeploymentError(400, 'That organisation is not on this deployment');
  }
  const startTeam = userId
    ? `(SELECT team_id FROM team_memberships WHERE user_id = $1 AND inherited_from_team_id IS NULL)`
    : `$1::integer`;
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
    throw new DeploymentError(400, `That ${userId ? 'person' : 'team'} does not belong to this organisation`);
  }
  const saved = await client.query(
    `INSERT INTO deployment_additions (deployment_id, organisation_id, team_id, user_id, added_by, requested)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING RETURNING id`,
    [id, organisationId, teamId || null, userId || null, actorUserId, requested]
  );
  // An admin adding someone who had joined by request makes it the organisation's decision.
  if (!saved.rows[0] && userId && !requested) {
    await client.query(
      'UPDATE deployment_additions SET requested = false, added_by = $3 WHERE deployment_id = $1 AND user_id = $2',
      [id, userId, actorUserId]
    );
  }
  if (userId) {
    await client.query('DELETE FROM deployment_join_requests WHERE deployment_id = $1 AND user_id = $2', [id, userId]);
  }
  await enqueueSync(client, Number(id), actorUserId);
  return { id: saved.rows[0]?.id ?? null };
}

async function addAddition(actor, id, target) {
  return transaction(async (client) => {
    requireActive(await requireDeployment(id, client));
    // Named field by field: only approving a request may mark an addition as the person's own.
    const { organisationId, userId, teamId } = target;
    return addAdditionWithClient(client, actor.userId, id, { organisationId, userId, teamId });
  });
}

async function removeAddition(actor, id, additionId) {
  return transaction(async (client) => {
    const removed = await client.query(
      'DELETE FROM deployment_additions WHERE deployment_id = $1 AND id = $2 RETURNING id',
      [id, additionId]
    );
    if (!removed.rows[0]) throw new DeploymentError(404, 'That entry is not on this deployment');
    await enqueueSync(client, id, actor.userId);
  });
}

/** A person takes themselves off a deployment they asked to join or added themselves to. */
async function leave(actor, id) {
  return transaction(async (client) => {
    const deployment = await lockDeployment(id, client);
    requireActive(deployment);
    const covering = (await coverageOfUser(actor.userId, client)).filter((c) => c.deployment_id === deployment.id);
    if (covering.length === 0) throw new DeploymentError(404, 'You are not on this deployment');
    if (!rules.leaveState(covering).canLeave) {
      throw new DeploymentError(403, 'Someone else put you on this deployment, so only an administrator can take you off');
    }
    await client.query('DELETE FROM deployment_additions WHERE deployment_id = $1 AND user_id = $2', [id, actor.userId]);
    await enqueueSync(client, deployment.id, actor.userId);
    return { id: deployment.id };
  });
}

/** The people and teams of one organisation, for the "Add person" and "Add team" pickers. */
async function candidates(organisationId) {
  const teams = await pool.query(
    `WITH RECURSIVE tree AS (
       SELECT id, name::text AS name FROM teams WHERE id = $1 AND parent_team_id IS NULL
       UNION ALL
       SELECT t.id, tree.name || ' / ' || t.name FROM teams t JOIN tree ON t.parent_team_id = tree.id
     )
     SELECT id, name FROM tree ORDER BY name`,
    [organisationId]
  );
  const users = await pool.query(
    `SELECT u.id, COALESCE(NULLIF(trim(concat_ws(' ', u.first_name, u.last_name)), ''), u.username) AS name, u.username
     FROM team_memberships tm JOIN users u ON u.id = tm.user_id
     WHERE tm.inherited_from_team_id IS NULL AND tm.team_id = ANY($1::int[]) AND u.account_status = 'active'
     ORDER BY name`,
    [teams.rows.map((team) => team.id)]
  );
  return { users: users.rows, teams: teams.rows.filter((team) => team.id !== Number(organisationId)) };
}

module.exports = {
  DeploymentError,
  today,
  transaction,
  enqueueSync,
  getActor,
  findDeployment,
  requireDeployment,
  requireActive,
  present,
  overview,
  navState,
  detail,
  options,
  create,
  seedStanding,
  update,
  end,
  endWithClient,
  invite,
  removeOrganisation,
  setEndDate,
  expire,
  leave,
  addAddition,
  addAdditionWithClient,
  removeAddition,
  candidates,
  addParticipant
};
