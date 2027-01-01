/**
 * Who a joint channel covers, defined once for the group sync and every count. The same rule as a deployment channel:
 * a person is covered while their account is active, the organisation that added them is still in their own team
 * chain, and the addition names them or a team in that chain.
 */
const pool = require('../config/database');

const COVERAGE_CTE = `
  WITH RECURSIVE chain AS (
    SELECT tm.user_id, t.id AS team_id, t.parent_team_id
    FROM team_memberships tm JOIN teams t ON t.id = tm.team_id
    WHERE tm.inherited_from_team_id IS NULL __USER_FILTER__
    UNION ALL
    SELECT c.user_id, t.id, t.parent_team_id
    FROM chain c JOIN teams t ON t.id = c.parent_team_id
  ),
  covered AS (
    SELECT a.joint_channel_id, a.organisation_id, a.id AS addition_id, a.team_id AS via_team_id, c.user_id
    FROM joint_channel_additions a
    JOIN joint_channels j ON j.id = a.joint_channel_id AND j.ended_at IS NULL
    JOIN chain c ON (c.team_id = a.team_id OR (c.user_id = a.user_id AND c.team_id = a.organisation_id))
    JOIN chain org ON org.user_id = c.user_id AND org.team_id = a.organisation_id
    JOIN users u ON u.id = c.user_id AND u.account_status = 'active'
  )`;

/** `userFilter` is a fixed SQL fragment chosen by the callers below, never caller input. */
const coverageCte = (userFilter = '') => COVERAGE_CTE.replace('__USER_FILTER__', userFilter);

/** Authentik pks of everyone a channel's group should hold. */
async function membersOfChannel(channelId, db = pool) {
  const result = await db.query(
    `${coverageCte()}
     SELECT DISTINCT u.authentik_user_id
     FROM covered JOIN users u ON u.id = covered.user_id
     WHERE covered.joint_channel_id = $1 AND u.authentik_user_id IS NOT NULL`,
    [channelId]
  );
  return result.rows.map((row) => String(row.authentik_user_id));
}

/** The additions covering one person: which channels they are on, and through what. */
async function jointCoverageOfUser(userId, db = pool) {
  const result = await db.query(
    `${coverageCte('AND tm.user_id = $1')}
     SELECT covered.joint_channel_id, covered.organisation_id, covered.via_team_id, t.name AS via_team_name, j.group_id
     FROM covered
     JOIN joint_channels j ON j.id = covered.joint_channel_id
     LEFT JOIN teams t ON t.id = covered.via_team_id`,
    [userId]
  );
  return result.rows;
}

/** Head counts: per (channel, organisation), and per addition. */
async function jointCoverageCounts(db = pool) {
  const result = await db.query(
    `${coverageCte()}
     SELECT joint_channel_id, organisation_id, NULL::integer AS addition_id, COUNT(DISTINCT user_id)::integer AS people
     FROM covered GROUP BY joint_channel_id, organisation_id
     UNION ALL
     SELECT joint_channel_id, organisation_id, addition_id, COUNT(DISTINCT user_id)::integer
     FROM covered GROUP BY joint_channel_id, organisation_id, addition_id`
  );
  return result.rows;
}

module.exports = { membersOfChannel, jointCoverageOfUser, jointCoverageCounts };
