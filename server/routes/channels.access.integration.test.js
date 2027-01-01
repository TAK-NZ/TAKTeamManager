/**
 * Who holds a custom channel, against a real Postgres: what is queued when a member's permission changes, when they
 * are removed, and when they move away from the channel's team; and who may list its members. Routes, authorization,
 * models and services run for real; only sign-in is replaced. Run explicitly, with the database on localhost:15433.
 */
process.env.DB_HOST = process.env.DB_HOST || 'localhost';
process.env.DB_PORT = process.env.DB_PORT || '15433';
process.env.DB_USER = process.env.DB_USER || 'postgres';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'postgres123';
const DB_NAME = `channel_access_${process.pid}_${Date.now()}`;
process.env.DB_NAME = DB_NAME;
process.env.BULK_GROUP_RECONCILE_ENABLED = 'true';

let mockUser = null;
jest.mock('../middleware/auth', () => ({
  authenticateToken: (req, res, next) => {
    req.user = mockUser;
    next();
  }
}));

const path = require('path');
const express = require('express');
const request = require('supertest');
const {
  createThrowawayDatabase, dropThrowawayDatabase, runMigrationChain
} = require('../../database/testHelpers/throwawayDatabase');
const pool = require('../config/database');
const { TeamTransferService } = require('../services/TeamTransferService');
const Team = require('../models/Team');
const channelsRouter = require('./channels');

let setup;
let app;
let next = 0;

beforeAll(async () => {
  setup = await createThrowawayDatabase(DB_NAME);
  await runMigrationChain(DB_NAME, path.resolve(__dirname, '../../database/migrations'));
  app = express();
  app.use(express.json());
  app.use('/api/channels', channelsRouter);
}, 120000);

afterAll(async () => {
  await pool.end();
  await dropThrowawayDatabase(setup, DB_NAME);
}, 60000);

const id = async (sql, values) => (await pool.query(sql, values)).rows[0].id;

const team = (parent = null) => {
  next += 1;
  return id('INSERT INTO teams (name, callsign_prefix, parent_team_id) VALUES ($1, $2, $3) RETURNING id',
    [`Team ${next}`, `T${next}`, parent]);
};

async function person(teamId, { role = 'member', ancestors = [] } = {}) {
  next += 1;
  const userId = await id(
    'INSERT INTO users (authentik_user_id, username, email, first_name) VALUES ($1, $2, $3, $2) RETURNING id',
    [1000 + next, `person${next}`, `person${next}@example.org`]
  );
  await pool.query('INSERT INTO team_memberships (user_id, team_id, role) VALUES ($1, $2, $3)', [userId, teamId, role]);
  for (const ancestor of ancestors) {
    await pool.query(
      "INSERT INTO team_memberships (user_id, team_id, role, inherited_from_team_id) VALUES ($1, $2, 'inherited', $3)",
      [userId, ancestor, teamId]
    );
  }
  return userId;
}

async function customChannel(teamId) {
  next += 1;
  const groups = { rw: `rw-${next}`, read: `read-${next}`, write: `write-${next}` };
  groups.id = await id(
    `INSERT INTO channels (team_id, name, display_name, is_primary, authentik_group_id, authentik_read_group_id, authentik_write_group_id)
     VALUES ($1, $2, $2, false, $3, $4, $5) RETURNING id`,
    [teamId, `channel${next}`, groups.rw, groups.read, groups.write]
  );
  return groups;
}

const signIn = (userId) => { mockUser = { id: userId, userId }; };
const setPermission = (channel, userId, permission) =>
  request(app).post(`/api/channels/${channel.id}/members`).send({ userId, permission }).expect(201);
const clearQueue = () => pool.query('DELETE FROM sync_operations');
const queued = async () => (await pool.query('SELECT operation_type, payload FROM sync_operations ORDER BY id')).rows;
const groupsLeft = async () =>
  (await queued()).filter((op) => op.operation_type === 'remove_user_from_group').map((op) => op.payload.target_group_id).sort();

describe('changing or removing a member of a custom channel', () => {
  let channel;
  let member;

  beforeEach(async () => {
    const teamId = await team();
    signIn(await person(teamId, { role: 'admin' }));
    member = await person(teamId);
    channel = await customChannel(teamId);
    await setPermission(channel, member, 'read_write');
    await clearQueue();
  });

  it('takes the person out of the other two groups when their permission changes', async () => {
    await setPermission(channel, member, 'read');
    expect(await groupsLeft()).toEqual([channel.rw, channel.write].sort());
    const added = (await queued()).filter((op) => op.operation_type === 'add_user_to_group');
    expect(added.map((op) => op.payload.target_group_id)).toEqual([channel.read]);
  });

  it('takes them out of all three groups when they are removed', async () => {
    await request(app).delete(`/api/channels/${channel.id}/members/${member}`).expect(200);
    expect(await groupsLeft()).toEqual([channel.rw, channel.read, channel.write].sort());
  });
});

describe('moving away from the team that owns a custom channel', () => {
  it('a transfer takes the person out of its groups and rewrites no custom channel', async () => {
    const source = await team();
    const destination = await team();
    const admin = await person(source, { role: 'admin' });
    const member = await person(source);
    const channel = await customChannel(source);
    signIn(admin);
    await setPermission(channel, member, 'read');
    await clearQueue();

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await TeamTransferService.executeTransfer(client, {
        userId: member, destinationTeamId: destination, actorId: admin, actorIsGlobalManager: true
      });
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    expect(await groupsLeft()).toEqual([channel.rw, channel.read, channel.write].sort());
    const rewrites = (await queued()).filter(
      (op) => op.operation_type === 'reconcile_owned_group' && op.payload.channel_id === channel.id
    );
    expect(rewrites).toEqual([]);
  });

  it("moving a team takes its members out of the old parent's custom channels", async () => {
    const oldParent = await team();
    const newParent = await team();
    const moved = await team(oldParent);
    const admin = await person(oldParent, { role: 'admin' });
    const member = await person(moved, { ancestors: [oldParent] });
    const channel = await customChannel(oldParent);
    signIn(admin);
    await setPermission(channel, member, 'read_write');
    await clearQueue();

    // Both parents are Organisations, and a team may only move within one, so nest them under a common one.
    const org = await team();
    await pool.query('UPDATE teams SET parent_team_id = $1 WHERE id = ANY($2)', [org, [oldParent, newParent]]);
    await Team.update(moved, { parent_team_id: newParent });

    expect(await groupsLeft()).toEqual([channel.rw, channel.read, channel.write].sort());
    const left = await pool.query('SELECT 1 FROM channel_memberships WHERE channel_id = $1', [channel.id]);
    expect(left.rows).toEqual([]);
  });
});

describe('GET /api/channels/:channelId/members', () => {
  it('answers admins of the team and Global Managers, and nobody else', async () => {
    const teamId = await team();
    const admin = await person(teamId, { role: 'admin' });
    const member = await person(teamId);
    const outsider = await person(await team());
    const channel = await customChannel(teamId);
    const list = () => request(app).get(`/api/channels/${channel.id}/members`);

    signIn(admin);
    await setPermission(channel, member, 'read');
    expect((await list()).status).toBe(200);
    mockUser = { id: outsider, userId: outsider, is_global_manager: true };
    expect((await list()).status).toBe(200);
    for (const other of [member, outsider]) {
      signIn(other);
      expect((await list()).status).toBe(403);
    }
  });
});

describe('GET /api/channels/team/:teamId', () => {
  it('answers those who can see the team, and 404 to everyone else', async () => {
    const organisation = await team();
    const hidden = await team(organisation);
    await pool.query("UPDATE teams SET visibility = 'private' WHERE id = $1", [hidden]);
    const member = await person(hidden, { ancestors: [organisation] });
    const orgAdmin = await person(organisation, { role: 'admin' });
    const colleague = await person(organisation);
    const outsider = await person(await team());
    await customChannel(hidden);
    const list = () => request(app).get(`/api/channels/team/${hidden}`);

    // The visibility rule: a member of a team above a private team sees it; another Organisation never does.
    for (const viewer of [member, orgAdmin, colleague]) {
      signIn(viewer);
      const res = await list();
      expect(res.status).toBe(200);
      expect(res.body.channels).toHaveLength(1);
    }
    mockUser = { id: outsider, userId: outsider, is_global_manager: true };
    expect((await list()).status).toBe(200);
    signIn(outsider);
    expect((await list()).status).toBe(404);
  });
});
