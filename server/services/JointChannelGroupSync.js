/**
 * Keeps one joint channel's Authentik group equal to the people the channel covers. As for a deployment channel, the
 * group is wholly owned by Team Manager and written as a full replacement of its members. An ended channel covers
 * nobody, so its group is emptied and kept.
 */
const pool = require('../config/database');
const logger = require('../config/logger').createLogger('JointChannelGroupSync');
const { authentik, ensureNamedGroup, mirrorGroupToCache } = require('./DeploymentGroupSync');
const { replaceGroupMembers } = require('./OwnedGroupReconciler');
const { membersOfChannel } = require('./jointChannelCoverage');
const { groupName } = require('../utils/jointChannelRules');
const { resolveChannelFolderSeparator } = require('../utils/channelFolderSeparator');
const { LOCATION_SHARING_DESCRIPTION_SUFFIX } = require('../config/constants');

const groupDescription = (channel) => `${channel.description || 'Joint channel'}${LOCATION_SHARING_DESCRIPTION_SUFFIX}`;

const groupAttributes = (channel) => ({ channel_type: 'joint', description: groupDescription(channel) });

/**
 * @param {number} channelId
 * @param {{refreshDescription?: boolean, db?: object}} [options]
 */
async function syncJointChannelGroup(channelId, { refreshDescription = false, db = pool } = {}) {
  const result = await db.query('SELECT id, name, description, group_id FROM joint_channels WHERE id = $1', [channelId]);
  const channel = result.rows[0];
  if (!channel) return;
  const name = groupName(channel.name, resolveChannelFolderSeparator());

  let groupId = channel.group_id;
  if (!groupId) {
    groupId = await ensureNamedGroup(name, groupAttributes(channel));
    await db.query('UPDATE joint_channels SET group_id = $1 WHERE id = $2', [groupId, channel.id]);
    logger.info({ jointChannelId: channelId, groupId }, 'Joint channel group ready');
  }
  if (refreshDescription) {
    await authentik('write', `/core/groups/${encodeURIComponent(groupId)}/`, {
      method: 'PATCH',
      body: JSON.stringify({ attributes: groupAttributes(channel) })
    });
  }

  // A failed query throws here, before anything is written.
  const members = await membersOfChannel(channel.id, db);
  await replaceGroupMembers(groupId, members, { jointChannelId: channelId }, { dryRun: false });
  await mirrorGroupToCache(name, members, db);
}

module.exports = { syncJointChannelGroup, groupDescription };
