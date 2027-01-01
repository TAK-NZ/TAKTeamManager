/**
 * Keeps one deployment's Authentik group equal to the people its deployment covers.
 *
 * The group is wholly owned by Team Manager, so it is written as a full replacement of its members. That does not
 * depend on the BULK_GROUP_RECONCILE_* rollout flags: a deployment channel has no other way to get members. An ended
 * deployment covers nobody, so its group is emptied and kept.
 */
const pool = require('../config/database');
const logger = require('../config/logger').createLogger('DeploymentGroupSync');
const { fetchWithTimeout } = require('../utils/fetchWithTimeout');
const authentikRequest = require('./authentikRequest');
const { classifyFailure } = require('../workers/failureClassification');
const { AuthentikApiError } = require('../workers/apiErrors');
const { replaceGroupMembers } = require('./OwnedGroupReconciler');
const { membersOfDeployment } = require('./deploymentCoverage');
const { groupName } = require('../utils/deploymentRules');
const { resolveChannelFolderSeparator } = require('../utils/channelFolderSeparator');
const { LOCATION_SHARING_DESCRIPTION_SUFFIX } = require('../config/constants');

const groupAttributes = (deployment) => ({
  channel_type: 'deployment',
  description: `${deployment.description || 'Overseas deployment'}${LOCATION_SHARING_DESCRIPTION_SUFFIX}`
});

async function authentik(kind, path, options = {}) {
  const response = await authentikRequest.run({ kind }, () =>
    fetchWithTimeout(`${process.env.AUTHENTIK_URL}/api/v3${path}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${process.env.AUTHENTIK_API_TOKEN}`,
        'Content-Type': 'application/json'
      }
    })
  );
  if (!response.ok) {
    throw new AuthentikApiError(
      `Deployment group request failed: ${response.status} ${response.statusText}`,
      classifyFailure(response.status)
    );
  }
  return response.json();
}

/** Create the group, or adopt one already carrying its name (a retry after a crash, or a hand-made group). */
async function ensureGroup(deployment) {
  const name = groupName(deployment.country_code, resolveChannelFolderSeparator());
  const found = await authentik('read', `/core/groups/?name=${encodeURIComponent(name)}&include_users=false`);
  const existing = (found.results || []).find((group) => group.name === name);
  if (existing) return existing.pk;
  const created = await authentik('write', '/core/groups/', {
    method: 'POST',
    body: JSON.stringify({ name, attributes: groupAttributes(deployment) })
  });
  return created.pk;
}

/**
 * @param {number} deploymentId
 * @param {{refreshDescription?: boolean, db?: object}} [options]
 */
async function syncDeploymentGroup(deploymentId, { refreshDescription = false, db = pool } = {}) {
  const result = await db.query(
    'SELECT id, country_code, description, group_id FROM deployments WHERE id = $1',
    [deploymentId]
  );
  const deployment = result.rows[0];
  if (!deployment) return;

  let groupId = deployment.group_id;
  if (!groupId) {
    groupId = await ensureGroup(deployment);
    await db.query('UPDATE deployments SET group_id = $1 WHERE id = $2', [groupId, deployment.id]);
    logger.info({ deploymentId, groupId }, 'Deployment group ready');
  }
  if (refreshDescription) {
    await authentik('write', `/core/groups/${encodeURIComponent(groupId)}/`, {
      method: 'PATCH',
      body: JSON.stringify({ attributes: groupAttributes(deployment) })
    });
  }

  // A failed query throws here, before anything is written.
  const members = await membersOfDeployment(deployment.id, db);
  await replaceGroupMembers(groupId, members, { deploymentId }, { dryRun: false });
}

module.exports = { syncDeploymentGroup, ensureGroup, groupAttributes };
