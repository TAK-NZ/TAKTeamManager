/**
 * Real-Postgres test of `Team.update` moving a team to another parent
 * (GitHub issue #79).
 *
 * A moved team's members used to keep their inherited membership in the old
 * ancestors and get none in the new ones, so the old parent's Members tab and
 * channel still listed them. This runs the whole chain against a real
 * database: members join through `TeamMembershipService.addUserToTeam` (which
 * writes the inherited rows and channel memberships), then the team is moved
 * with `Team.update` and the persisted rows are read back.
 *
 * Hierarchy:
 *
 *   Org
 *   |- Alpha
 *   |   `- Mover
 *   |       `- Deep
 *   `- Bravo
 *   Other Org
 *
 * `EventPublisher.publishOperation` and the reconcile enqueuer are mocked, as
 * in `TeamMembershipService.integration.test.js`; no Authentik is involved.
 *
 * Connection convention: same as the other integration tests (local Docker
 * Postgres on port 15433 unless DB_* is set).
 */
const ORIGINAL_ENV = {
  DB_HOST: process.env.DB_HOST,
  DB_PORT: process.env.DB_PORT,
  DB_NAME: process.env.DB_NAME,
  DB_USER: process.env.DB_USER,
  DB_PASSWORD: process.env.DB_PASSWORD
};
process.env.DB_HOST = process.env.DB_HOST || 'localhost';
process.env.DB_PORT = process.env.DB_PORT || '15433';
process.env.DB_NAME = process.env.DB_NAME || 'tak_team_manager';
process.env.DB_USER = process.env.DB_USER || 'postgres';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'postgres123';

jest.mock('../services/EventPublisher', () => ({
  publishOperation: jest.fn().mockResolvedValue('op-id'),
  publishReconcileOwnedGroup: jest.fn().mockResolvedValue('op-id')
}));

const crypto = require('crypto');
const pool = require('../config/database');
const EventPublisher = require('../services/EventPublisher');
const TeamMembershipService = require('../services/TeamMembershipService');
const Team = require('./Team');

describe('Team.update re-parent keeps inherited memberships in step (issue #79), against a real Postgres database', () => {
  const suffix = crypto.randomUUID().slice(0, 8);
  const teamIds = {};
  const channelIds = {};
  const userIds = {};

  const insertTeam = async (key, name, parentKey, prefix) => {
    const result = await pool.query(
      'INSERT INTO teams (name, callsign_prefix, parent_team_id) VALUES ($1, $2, $3) RETURNING id',
      [`${name} ${suffix}`, prefix, parentKey ? teamIds[parentKey] : null]
    );
    teamIds[key] = result.rows[0].id;
    const channel = await pool.query(
      'INSERT INTO channels (name, display_name, team_id, is_primary) VALUES ($1, $2, $3, true) RETURNING id',
      [`${key}-${suffix}`, `${key}-${suffix}`, teamIds[key]]
    );
    channelIds[key] = channel.rows[0].id;
  };

  const insertUser = async (key) => {
    const username = `reparent-${key}-${suffix}`;
    const result = await pool.query(
      'INSERT INTO users (username, email) VALUES ($1, $2) RETURNING id',
      [username, `${username}@example.invalid`]
    );
    userIds[key] = result.rows[0].id;
  };

  const teamRowsFor = async (userKey) => {
    const result = await pool.query(
      `SELECT team_id, role, inherited_from_team_id FROM team_memberships WHERE user_id = $1 ORDER BY team_id`,
      [userIds[userKey]]
    );
    return result.rows;
  };
  const memberTeamKeys = async (userKey) => {
    const byId = Object.fromEntries(Object.entries(teamIds).map(([key, id]) => [id, key]));
    return (await teamRowsFor(userKey)).map((row) => byId[row.team_id]).sort();
  };
  const channelKeys = async (userKey) => {
    const byId = Object.fromEntries(Object.entries(channelIds).map(([key, id]) => [id, key]));
    const result = await pool.query('SELECT channel_id FROM channel_memberships WHERE user_id = $1', [userIds[userKey]]);
    return result.rows.map((row) => byId[row.channel_id]).sort();
  };

  const parentOf = async (key) =>
    (await pool.query('SELECT parent_team_id FROM teams WHERE id = $1', [teamIds[key]])).rows[0].parent_team_id;

  beforeAll(async () => {
    try {
      await pool.query('SELECT 1');
    } catch (error) {
      throw new Error(
        `Real Postgres test database is not reachable at ${process.env.DB_HOST}:${process.env.DB_PORT}/${process.env.DB_NAME}. ` +
          `Underlying error: ${error.message}`,
        { cause: error }
      );
    }
    await insertTeam('org', 'Reparent Org', null, `RO${suffix.slice(0, 4).toUpperCase()}`);
    await insertTeam('alpha', 'Alpha', 'org', null);
    await insertTeam('mover', 'Mover', 'alpha', null);
    await insertTeam('deep', 'Deep', 'mover', null);
    await insertTeam('bravo', 'Bravo', 'org', null);
    await insertTeam('other', 'Reparent Other Org', null, `RX${suffix.slice(0, 4).toUpperCase()}`);
    for (const key of ['inMover', 'inDeep', 'inAlpha']) {
      await insertUser(key);
    }
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    await pool.query('UPDATE teams SET parent_team_id = $1 WHERE id = $2', [teamIds.alpha, teamIds.mover]);
    for (const key of Object.keys(userIds)) {
      await TeamMembershipService.removeUserFromTeam(userIds[key], null);
    }
    await TeamMembershipService.addUserToTeam(userIds.inMover, teamIds.mover, 'member', null);
    await TeamMembershipService.addUserToTeam(userIds.inDeep, teamIds.deep, 'member', null);
    await TeamMembershipService.addUserToTeam(userIds.inAlpha, teamIds.alpha, 'member', null);
    jest.clearAllMocks();
  });

  afterAll(async () => {
    const ids = Object.values(userIds);
    await pool.query('DELETE FROM channel_memberships WHERE user_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM team_memberships WHERE user_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM users WHERE id = ANY($1)', [ids]);
    await pool.query('DELETE FROM channels WHERE id = ANY($1)', [Object.values(channelIds)]);
    // Children first: teams.parent_team_id is a foreign key.
    for (const key of ['deep', 'mover', 'bravo', 'alpha', 'org', 'other']) {
      await pool.query('DELETE FROM teams WHERE id = $1', [teamIds[key]]);
    }
    await pool.end();
    for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('starts with members inheriting through the old parent', async () => {
    expect(await memberTeamKeys('inMover')).toEqual(['alpha', 'mover', 'org']);
    expect(await memberTeamKeys('inDeep')).toEqual(['alpha', 'deep', 'mover', 'org']);
  });

  it('moves the members of the team and of its sub-teams out of the old parent and into the new one', async () => {
    await Team.update(teamIds.mover, { parent_team_id: teamIds.bravo });

    expect(await parentOf('mover')).toBe(teamIds.bravo);
    expect(await memberTeamKeys('inMover')).toEqual(['bravo', 'mover', 'org']);
    expect(await memberTeamKeys('inDeep')).toEqual(['bravo', 'deep', 'mover', 'org']);

    // The rows stay inherited, pointing at each member's own direct team.
    const rows = await teamRowsFor('inDeep');
    const bravoRow = rows.find((row) => row.team_id === teamIds.bravo);
    expect(bravoRow.role).toBe('inherited');
    expect(bravoRow.inherited_from_team_id).toBe(teamIds.deep);
    expect(rows.filter((row) => row.inherited_from_team_id === null)).toHaveLength(1);

    // The old parent's channel loses them, the new parent's channel gains them,
    // and the Organisation's channel keeps them.
    expect(await channelKeys('inMover')).toEqual(['bravo', 'mover', 'org']);
    expect(await channelKeys('inDeep')).toEqual(['bravo', 'deep', 'mover', 'org']);
  });

  it('leaves a member of the old parent itself alone', async () => {
    await Team.update(teamIds.mover, { parent_team_id: teamIds.bravo });

    expect(await memberTeamKeys('inAlpha')).toEqual(['alpha', 'org']);
    expect(await channelKeys('inAlpha')).toEqual(['alpha', 'org']);
  });

  it('enqueues a reconcile for the old and the new parent channels, in the same transaction', async () => {
    process.env.BULK_GROUP_RECONCILE_ENABLED = 'true';
    try {
      await Team.update(teamIds.mover, { parent_team_id: teamIds.bravo });
    } finally {
      delete process.env.BULK_GROUP_RECONCILE_ENABLED;
    }

    const reconciled = EventPublisher.publishReconcileOwnedGroup.mock.calls.map((call) => call[0].channel_id).sort();
    expect(reconciled).toEqual([channelIds.alpha, channelIds.bravo].sort());
  });

  it('moves a team back and forth without leaving stale rows', async () => {
    await Team.update(teamIds.mover, { parent_team_id: teamIds.bravo });
    await Team.update(teamIds.mover, { parent_team_id: teamIds.alpha });

    expect(await memberTeamKeys('inDeep')).toEqual(['alpha', 'deep', 'mover', 'org']);
    expect(await channelKeys('inDeep')).toEqual(['alpha', 'deep', 'mover', 'org']);
  });

  it('changes nothing for an update that does not move the team', async () => {
    await Team.update(teamIds.mover, { description: 'Edited', parent_team_id: teamIds.alpha });
    await Team.update(teamIds.mover, { description: 'Edited again' });

    expect(await parentOf('mover')).toBe(teamIds.alpha);
    expect(await memberTeamKeys('inMover')).toEqual(['alpha', 'mover', 'org']);
  });

  it.each([
    ['into another Organisation', () => ({ parent_team_id: teamIds.other }), /different Organisation/],
    ['to the top level as a new Organisation', () => ({ parent_team_id: null }), /cannot be turned into an Organisation/],
    ['underneath itself', () => ({ parent_team_id: teamIds.mover }), /underneath itself/],
    ['underneath one of its own sub-teams', () => ({ parent_team_id: teamIds.deep }), /underneath itself/]
  ])('refuses to move a team %s and changes nothing', async (_label, update, message) => {
    await expect(Team.update(teamIds.mover, update())).rejects.toThrow(Team.TeamReparentNotAllowedError);
    await expect(Team.update(teamIds.mover, update())).rejects.toThrow(message);

    expect(await parentOf('mover')).toBe(teamIds.alpha);
    expect(await memberTeamKeys('inMover')).toEqual(['alpha', 'mover', 'org']);
  });

  it('refuses to move an Organisation underneath another team', async () => {
    await expect(Team.update(teamIds.other, { parent_team_id: teamIds.bravo })).rejects.toThrow(
      Team.TeamReparentNotAllowedError
    );
    expect(await parentOf('other')).toBeNull();
  });

  it('keeps the parent when an update does not mention it', async () => {
    await Team.update(teamIds.mover, { description: 'No parent in this request' });

    expect(await parentOf('mover')).toBe(teamIds.alpha);
  });
});
