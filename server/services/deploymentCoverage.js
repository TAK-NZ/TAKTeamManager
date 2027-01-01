/**
 * Who a deployment channel covers, defined ONCE. The group sync, the per-user global channel reconcile and every
 * count on the Deployments page build on this CTE.
 *
 * A person is covered while their account is active, the organisation that added them is still in their own team
 * chain, and the addition names them or a team in that chain (the organisation's own id covers everyone in it).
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
    SELECT a.deployment_id, a.organisation_id, a.id AS addition_id, a.team_id AS via_team_id, c.user_id
    FROM deployment_additions a
    JOIN deployments d ON d.id = a.deployment_id AND d.ended_at IS NULL
    JOIN chain c ON (c.team_id = a.team_id OR (c.user_id = a.user_id AND c.team_id = a.organisation_id))
    JOIN chain org ON org.user_id = c.user_id AND org.team_id = a.organisation_id
    JOIN users u ON u.id = c.user_id AND u.account_status = 'active'
  )`;

/** `userFilter` is a fixed SQL fragment chosen by the callers below, never caller input. */
const coverageCte = (userFilter = '') => COVERAGE_CTE.replace('__USER_FILTER__', userFilter);

/** Authentik pks of everyone a deployment's group should hold. */
async function membersOfDeployment(deploymentId, db = pool) {
  const result = await db.query(
    `${coverageCte()}
     SELECT DISTINCT u.authentik_user_id
     FROM covered JOIN users u ON u.id = covered.user_id
     WHERE covered.deployment_id = $1 AND u.authentik_user_id IS NOT NULL`,
    [deploymentId]
  );
  return result.rows.map((row) => String(row.authentik_user_id));
}

/** The additions covering one person: which deployments they are on, and through what. */
async function coverageOfUser(userId, db = pool) {
  const result = await db.query(
    `${coverageCte('AND tm.user_id = $1')}
     SELECT covered.deployment_id, covered.organisation_id, covered.addition_id, covered.via_team_id,
            t.name AS via_team_name, a.requested,
            a.added_by = covered.user_id AS self_added, d.group_id
     FROM covered
     JOIN deployments d ON d.id = covered.deployment_id
     JOIN deployment_additions a ON a.id = covered.addition_id
     LEFT JOIN teams t ON t.id = covered.via_team_id`,
    [userId]
  );
  return result.rows;
}

/** Head counts: per (deployment, organisation), and per addition. */
async function coverageCounts(db = pool) {
  const result = await db.query(
    `${coverageCte()}
     SELECT deployment_id, organisation_id, NULL::integer AS addition_id, COUNT(DISTINCT user_id)::integer AS people
     FROM covered GROUP BY deployment_id, organisation_id
     UNION ALL
     SELECT deployment_id, organisation_id, addition_id, COUNT(DISTINCT user_id)::integer
     FROM covered GROUP BY deployment_id, organisation_id, addition_id`
  );
  return result.rows;
}

/** The names of the people one organisation has on a deployment, for the yearly review. */
async function namesCovered(deploymentId, organisationId, db = pool) {
  const result = await db.query(
    `${coverageCte()}
     SELECT DISTINCT COALESCE(NULLIF(trim(concat_ws(' ', u.first_name, u.last_name)), ''), u.username) AS name
     FROM covered JOIN users u ON u.id = covered.user_id
     WHERE covered.deployment_id = $1 AND covered.organisation_id = $2
     ORDER BY name`,
    [deploymentId, organisationId]
  );
  return result.rows.map((row) => row.name);
}

module.exports = { membersOfDeployment, coverageOfUser, coverageCounts, namesCovered };
