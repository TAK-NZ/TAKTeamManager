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
            d.ends_at::text AS ends_at, d.ended_at, d.listed, d.group_id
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
    endedAt: deployment.ended_at,
    listed: deployment.listed
  };
}

/** Every deployment with its participating organisations and head counts. There are at most a few hundred rows. */
async function loadAll(db = pool) {
  const [deployments, participants, counts] = await Promise.all([
    db.query(
      `SELECT d.id, d.country_code, d.description, d.owner_team_id, o.name AS owner_name,
              d.ends_at::text AS ends_at, d.ended_at, d.listed, d.group_id
       FROM deployments d LEFT JOIN teams o ON o.id = d.owner_team_id`
    ),
    db.query('SELECT deployment_id, team_id FROM deployment_organisations'),
    coverageCounts(db)
  ]);
  return deployments.rows.map((row) => {
    const organisationIds = participants.rows.filter((p) => p.deployment_id === row.id).map((p) => p.team_id);
    const byOrganisation = new Map(
      counts
        .filter((c) => c.deployment_id === row.id && c.addition_id === null)
        .map((c) => [c.organisation_id, c.people])
    );
    return {
      row,
      organisationIds,
      byOrganisation,
      people: [...byOrganisation.values()].reduce((sum, n) => sum + n, 0)
    };
  });
}

const byName = (a, b) => a.name.localeCompare(b.name);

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
      const team = through.find((c) => c.via_team_id !== null && c.via_team_id !== c.organisation_id);
      return { ...present(d.row), addedThrough: team ? team.via_team_name : null };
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
      .map((d) => ({ ...present(d.row), requestedAt: requested.member.get(d.row.id) || null }))
      .sort(byName)
  };

  if (actor.isOrgAdmin) {
    result.organisationDeployments = active
      .filter(ours)
      .map((d) => ({
        ...present(d.row),
        organisationPeople: d.byOrganisation.get(actor.organisationId) || 0,
        canManage: rules.canManage(actor, d.row)
      }))
      .sort(byName);
    // Foreign partner organisations do not see where New Zealand agencies are deployed.
    result.otherDeployments = actor.isNzOrganisation
      ? active
          .filter((d) => !ours(d) && d.row.listed)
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
    `SELECT o.team_id AS id, t.name, o.joined_at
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
    `SELECT a.id, a.organisation_id, a.team_id, a.user_id, a.added_at,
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
  return {
    ...present(deployment),
    canManage: rules.canManage(actor, deployment) && !deployment.ended_at,
    isGlobalManager: actor.isGlobalManager,
    organisations: organisations.rows.map((o) => ({
      id: o.id,
      name: o.name,
      joinedAt: o.joined_at,
      isOwner: o.id === deployment.owner_team_id,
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
      addedAt: a.added_at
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

/** Joining settles any request the organisation had waiting. */
async function addParticipant(client, deploymentId, teamId, actorUserId) {
  await client.query(
    `INSERT INTO deployment_organisations (deployment_id, team_id, invited_by) VALUES ($1, $2, $3)
     ON CONFLICT (deployment_id, team_id) DO NOTHING`,
    [deploymentId, teamId, actorUserId]
  );
  await client.query(
    'DELETE FROM deployment_join_requests WHERE deployment_id = $1 AND organisation_id = $2 AND user_id IS NULL',
    [deploymentId, teamId]
  );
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
async function create(actor, { countryCode, endsAt, description, listed = true, ownerTeamId, invite = [] }) {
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
      'SELECT id, ended_at, listed FROM deployments WHERE country_code = $1 FOR UPDATE',
      [countryCode]
    );
    const previous = existing.rows[0];
    if (previous && !previous.ended_at) {
      // An unlisted deployment is not pointed at by id; only a Global Manager can bring someone in.
      throw new DeploymentError(
        409,
        previous.listed || actor.isGlobalManager
          ? 'There is already a deployment for this country. Ask to join it instead.'
          : 'There is already a deployment for this country. Ask a Global Manager to add your organisation.',
        previous.listed ? { deploymentId: previous.id } : undefined
      );
    }
    if (owner) await requireOrganisation(owner, client);

    const values = [countryCode, description || null, owner, standing ? null : endsAt, listed !== false, actor.userId];
    const saved = await client.query(
      previous
        ? `UPDATE deployments SET description = $2, owner_team_id = $3, ends_at = $4, listed = $5, created_by = $6,
             ended_at = NULL, created_at = now(), reminded_days = NULL
           WHERE country_code = $1 RETURNING id`
        : `INSERT INTO deployments (country_code, description, owner_team_id, ends_at, listed, created_by)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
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

async function update(actor, id, { endsAt, description, listed, ownerTeamId }) {
  return transaction(async (client) => {
    const deployment = await requireDeployment(id, client);
    requireActive(deployment);
    if (endsAt !== undefined) {
      if (rules.isStandingCountry(deployment.country_code)) {
        throw new DeploymentError(400, 'A standing channel has no end date');
      }
      requireFutureDate(endsAt);
    }
    let owner = deployment.owner_team_id;
    if (ownerTeamId !== undefined) {
      if (!actor.isGlobalManager) throw new DeploymentError(403, 'Only a Global Manager can change the owner');
      owner = ownerTeamId;
      if (owner) {
        await requireOrganisation(owner, client);
        await addParticipant(client, id, owner, actor.userId);
      }
    }
    await client.query(
      `UPDATE deployments SET ends_at = $2, description = $3, listed = $4, owner_team_id = $5,
         reminded_days = CASE WHEN ends_at IS DISTINCT FROM $2::date THEN NULL ELSE reminded_days END
       WHERE id = $1`,
      [
        id,
        endsAt === undefined ? deployment.ends_at : endsAt,
        description === undefined ? deployment.description : description || null,
        listed === undefined ? deployment.listed : Boolean(listed),
        owner
      ]
    );
    if (description !== undefined) {
      await enqueueSync(client, id, actor.userId, { refresh_description: true });
    }
  });
}

/** End a temporary deployment: nobody takes part any more, and its group is emptied but kept. */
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

async function removeOrganisation(actor, id, teamId) {
  return transaction(async (client) => {
    const deployment = await requireDeployment(id, client);
    if (deployment.owner_team_id === teamId) {
      throw new DeploymentError(400, 'The owner cannot be removed. End the deployment instead.');
    }
    const removed = await client.query(
      'DELETE FROM deployment_organisations WHERE deployment_id = $1 AND team_id = $2 RETURNING team_id',
      [id, teamId]
    );
    if (!removed.rows[0]) throw new DeploymentError(404, 'That organisation is not on this deployment');
    await client.query(
      'DELETE FROM deployment_join_requests WHERE deployment_id = $1 AND organisation_id = $2',
      [id, teamId]
    );
    await enqueueSync(client, id, actor.userId);
  });
}

/** Add one of an organisation's people, or one of its teams (the organisation itself means everyone). */
async function addAdditionWithClient(client, actorUserId, id, { organisationId, userId, teamId }) {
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
    `INSERT INTO deployment_additions (deployment_id, organisation_id, team_id, user_id, added_by)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING id`,
    [id, organisationId, teamId || null, userId || null, actorUserId]
  );
  if (userId) {
    await client.query('DELETE FROM deployment_join_requests WHERE deployment_id = $1 AND user_id = $2', [id, userId]);
  }
  await enqueueSync(client, Number(id), actorUserId);
  return { id: saved.rows[0]?.id ?? null };
}

async function addAddition(actor, id, target) {
  return transaction(async (client) => {
    requireActive(await requireDeployment(id, client));
    return addAdditionWithClient(client, actor.userId, id, target);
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

/** The people and teams of one organisation, for the "Add person" and "Add team" pickers. */
async function candidates(organisationId) {
  const teams = await pool.query(
    `WITH RECURSIVE tree AS (
       SELECT id, parent_team_id, name, name::text AS path FROM teams WHERE id = $1 AND parent_team_id IS NULL
       UNION ALL
       SELECT t.id, t.parent_team_id, t.name, tree.path || ' / ' || t.name FROM teams t JOIN tree ON t.parent_team_id = tree.id
     )
     SELECT id, path AS name FROM tree ORDER BY path`,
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
  addAddition,
  addAdditionWithClient,
  removeAddition,
  candidates,
  addParticipant
};
