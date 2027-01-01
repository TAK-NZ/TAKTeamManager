/**
 * Asking to join a deployment. Joining shows the positions of everyone active on the channel, so every request is
 * approved by someone: a member's by their own org admins, an organisation's by the owner's admins (Global Managers if
 * there is no owner). Global Managers can decide either.
 */
const pool = require('../config/database');
const deployments = require('./DeploymentService');
const rules = require('../utils/deploymentRules');
const { resolveChannelFolderSeparator } = require('../utils/channelFolderSeparator');
const { coverageOfUser } = require('./deploymentCoverage');

const { DeploymentError, transaction } = deployments;

const notFound = () => new DeploymentError(404, 'Deployment not found');

async function participates(client, deploymentId, organisationId) {
  const result = await client.query(
    'SELECT 1 FROM deployment_organisations WHERE deployment_id = $1 AND team_id = $2',
    [deploymentId, organisationId]
  );
  return result.rows.length > 0;
}

/** `type` is 'member' (the person asks for themselves) or 'organisation' (an org admin asks for the organisation). */
async function requestToJoin(actor, deploymentId, type) {
  if (actor.organisationId === null) {
    throw new DeploymentError(400, 'You need to belong to an organisation first');
  }
  return transaction(async (client) => {
    const deployment = await deployments.requireDeployment(deploymentId, client);
    deployments.requireActive(deployment);
    const ours = await participates(client, deploymentId, actor.organisationId);

    if (type === 'member') {
      // A deployment the organisation is not on is none of a member's business.
      if (!ours) throw notFound();
      const coverage = await coverageOfUser(actor.userId, client);
      if (coverage.some((c) => c.deployment_id === deployment.id)) {
        throw new DeploymentError(409, 'You are already on this deployment');
      }
    } else {
      if (!actor.isOrgAdmin) throw new DeploymentError(403, 'Only an org admin can ask for the organisation to join');
      if (ours) throw new DeploymentError(409, 'Your organisation is already on this deployment');
      if (!actor.isNzOrganisation) throw notFound();
    }

    const saved = await client.query(
      `INSERT INTO deployment_join_requests (deployment_id, organisation_id, user_id, requested_by)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING id`,
      [deploymentId, actor.organisationId, type === 'member' ? actor.userId : null, actor.userId]
    );
    if (!saved.rows[0]) throw new DeploymentError(409, 'That request is already waiting for approval');
    return { id: saved.rows[0].id };
  });
}

const canDecide = (actor, request) =>
  request.user_id === null
    ? rules.canManage(actor, request)
    : rules.canManagePeople(actor, request.organisation_id);

const REQUEST_SELECT = `
  SELECT r.id, r.deployment_id, r.organisation_id, r.user_id, r.requested_at,
         d.country_code, d.owner_team_id, o.name AS organisation_name,
         NULLIF(trim(concat_ws(' ', u.first_name, u.last_name)), '') AS user_name, u.username,
         NULLIF(trim(concat_ws(' ', b.first_name, b.last_name)), '') AS requested_by_name
  FROM deployment_join_requests r
  JOIN deployments d ON d.id = r.deployment_id
  JOIN teams o ON o.id = r.organisation_id
  LEFT JOIN users u ON u.id = r.user_id
  LEFT JOIN users b ON b.id = r.requested_by`;

const present = (row) => ({
  id: row.id,
  deploymentId: row.deployment_id,
  deploymentName: rules.channelName(row.country_code, resolveChannelFolderSeparator()),
  type: row.user_id === null ? 'organisation' : 'member',
  who: row.user_id === null ? row.organisation_name : row.user_name || row.username,
  organisationName: row.organisation_name,
  requestedBy: row.requested_by_name,
  requestedAt: row.requested_at
});

/** The requests this person can approve or decline. */
async function listDecidable(actor, db = pool) {
  if (!actor.isGlobalManager && !actor.isOrgAdmin) return [];
  const result = await db.query(`${REQUEST_SELECT} ORDER BY r.requested_at`);
  return result.rows.filter((row) => canDecide(actor, row)).map(present);
}

async function findRequest(requestId, db = pool) {
  const result = await db.query(`${REQUEST_SELECT} WHERE r.id = $1`, [requestId]);
  return result.rows[0] || null;
}

const deleteRequest = (client, requestId) =>
  client.query('DELETE FROM deployment_join_requests WHERE id = $1', [requestId]);

async function approve(actor, requestId) {
  return transaction(async (client) => {
    const request = await findRequest(requestId, client);
    if (!request) throw new DeploymentError(404, 'That request has already been decided');
    deployments.requireActive(await deployments.requireDeployment(request.deployment_id, client));
    if (request.user_id === null) {
      await deployments.addParticipant(client, request.deployment_id, request.organisation_id, actor.userId);
    } else {
      await deployments.addAdditionWithClient(client, actor.userId, request.deployment_id, {
        organisationId: request.organisation_id,
        userId: request.user_id,
        requested: true
      });
    }
    await deleteRequest(client, requestId);
    return { id: request.deployment_id };
  });
}

async function decline(actor, requestId) {
  return transaction(async (client) => {
    const request = await findRequest(requestId, client);
    if (!request) throw new DeploymentError(404, 'That request has already been decided');
    await deleteRequest(client, requestId);
    return { id: request.deployment_id };
  });
}

/** Take back a waiting request: a person their own, an org admin the organisation's. */
async function withdraw(actor, deploymentId, type) {
  if (type === 'organisation' && !actor.isOrgAdmin) {
    throw new DeploymentError(403, "Only an org admin can withdraw the organisation's request");
  }
  const removed = type === 'member'
    ? await pool.query(
        'DELETE FROM deployment_join_requests WHERE deployment_id = $1 AND user_id = $2 RETURNING id',
        [deploymentId, actor.userId]
      )
    : await pool.query(
        'DELETE FROM deployment_join_requests WHERE deployment_id = $1 AND organisation_id = $2 AND user_id IS NULL RETURNING id',
        [deploymentId, actor.organisationId]
      );
  if (!removed.rows[0]) throw new DeploymentError(404, 'There is no request waiting to withdraw');
  return { id: Number(deploymentId) };
}

module.exports = { requestToJoin, listDecidable, findRequest, canDecide, approve, decline, withdraw };
