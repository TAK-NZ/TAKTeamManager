/**
 * Joint channels against a real Postgres, through the real routes, permissions and services: who can tell a channel
 * exists, who may change it, whose approval a new organisation needs, and who ends up in the Authentik group. Only
 * sign-in, email and Authentik are replaced. Run explicitly, with the database on localhost:15433.
 */
process.env.DB_HOST = process.env.DB_HOST || 'localhost';
process.env.DB_PORT = process.env.DB_PORT || '15433';
process.env.DB_USER = process.env.DB_USER || 'postgres';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'postgres123';
const DB_NAME = `joint_test_${process.pid}_${Date.now()}`;
process.env.DB_NAME = DB_NAME;
process.env.JOINT_CHANNELS_ENABLED = 'true';
process.env.AUTHENTIK_URL = 'http://authentik.invalid';

let mockUser = null;
jest.mock('../middleware/auth', () => ({
  authenticateToken: (req, res, next) => {
    req.user = mockUser;
    next();
  }
}));
const mockSent = [];
jest.mock('./EmailService', () => jest.fn().mockImplementation(() => ({
  sendEmail: async (to, templateKey, variables) => { mockSent.push({ to, templateKey, variables }); }
})));
// Authentik: a group per name, whose members are whatever was last written.
const mockGroups = new Map();
jest.mock('../utils/fetchWithTimeout', () => ({
  DEFAULT_FETCH_TIMEOUT_MS: 10000,
  fetchWithTimeout: jest.fn(async (url, options = {}) => {
    const reply = (body) => ({ ok: true, status: 200, json: async () => body });
    const byId = url.match(/\/core\/groups\/(group-\d+)\//);
    if (options.method === 'PATCH') {
      const group = mockGroups.get(byId[1]);
      Object.assign(group, JSON.parse(options.body));
      return reply({});
    }
    if (options.method === 'POST') {
      const pk = `group-${mockGroups.size + 1}`;
      mockGroups.set(pk, { pk, users: [], ...JSON.parse(options.body) });
      return reply({ pk });
    }
    if (byId) {
      return reply({ users_obj: (mockGroups.get(byId[1]).users || []).map((pk) => ({ pk, username: `u${pk}` })) });
    }
    return reply({ results: [] });
  })
}));

const path = require('path');
const express = require('express');
const request = require('supertest');
const {
  createThrowawayDatabase, dropThrowawayDatabase, runMigrationChain
} = require('../../database/testHelpers/throwawayDatabase');
const pool = require('../config/database');
const channels = require('./JointChannelService');
const notices = require('./JointChannelNotices');
const JointChannelJob = require('./JointChannelJob');
const { membersOfChannel } = require('./jointChannelCoverage');
const { syncJointChannelGroup } = require('./JointChannelGroupSync');
const { today } = require('./DeploymentService');

let setup;
let app;
let next = 100;
const ids = {};
const pks = {};

const id = async (sql, values) => (await pool.query(sql, values)).rows[0].id;

async function team(name, { parent = null, visibility = 'public' } = {}) {
  ids[name] = await id(
    'INSERT INTO teams (name, parent_team_id, visibility) VALUES ($1, $2, $3) RETURNING id',
    [name, parent && ids[parent], visibility]
  );
}

/** A person with their one direct membership. */
async function person(name, teamName, { admin = false } = {}) {
  pks[name] = next += 1;
  ids[name] = await id(
    'INSERT INTO users (authentik_user_id, username, email, first_name) VALUES ($1, $2, $3, $2) RETURNING id',
    [pks[name], name, `${name}@example.org`]
  );
  await pool.query('INSERT INTO team_memberships (user_id, team_id, role) VALUES ($1, $2, $3)',
    [ids[name], ids[teamName], admin ? 'admin' : 'member']);
}

const ORGS = ['police', 'customs', 'doc', 'defence', 'secret', 'other'];

beforeAll(async () => {
  setup = await createThrowawayDatabase(DB_NAME);
  await runMigrationChain(DB_NAME, path.resolve(__dirname, '../../database/migrations'));
  app = express();
  app.use(express.json());
  app.use('/api/joint-channels', require('../routes/jointChannels'));
  for (const org of ORGS) {
    await team(org, { visibility: org === 'secret' ? 'private' : 'public' });
    await person(`${org}Admin`, org, { admin: true });
    await person(`${org}Member`, org);
  }
  await team('harbour', { parent: 'police', visibility: 'private' });
  await team('roads', { parent: 'police' });
  await person('hana', 'harbour');
  await person('rua', 'roads');
  await person('gm', 'other');
}, 120000);

afterAll(async () => {
  await pool.end();
  await dropThrowawayDatabase(setup, DB_NAME);
}, 60000);

beforeEach(async () => {
  mockSent.length = 0;
  await pool.query('DELETE FROM joint_channels');
  await pool.query('DELETE FROM sync_operations');
});

const as = (name) => {
  mockUser = { id: ids[name], userId: ids[name], is_global_manager: name === 'gm' };
  const send = (method) => (url, body) => {
    mockUser = { id: ids[name], userId: ids[name], is_global_manager: name === 'gm' };
    return request(app)[method](`/api/joint-channels${url}`).send(body);
  };
  return { get: send('get'), post: send('post'), patch: send('patch'), del: send('delete') };
};

const later = (days) => new Date(Date.parse(`${today()}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

async function createChannel(partners = ['customs'], name = 'Kauri') {
  const res = await as('policeAdmin').post('', { name, endsAt: later(30), invite: partners.map((p) => ids[p]) });
  expect(res.body).toEqual({ id: expect.any(Number) });
  return res.body.id;
}
const add = (admin, channelId, org, target) =>
  as(admin).post(`/${channelId}/additions`, { organisationId: ids[org], ...target });
const invite = (admin, channelId, org) => as(admin).post(`/${channelId}/invitations`, { teamId: ids[org] });
const approve = (admin, invitationId, org) =>
  as(admin).post(`/approvals/${invitationId}/approve`, { organisationId: ids[org] });
const participants = async (channelId) =>
  (await channels.participantIds(channelId)).map((teamId) => ORGS.find((o) => ids[o] === teamId)).sort();
const approvalsFor = async (admin) => (await as(admin).get('/approvals')).body.approvals;
const members = async (channelId) => (await membersOfChannel(channelId)).map(Number).sort();
const people = (...names) => names.map((n) => pks[n]).sort();
/** Who got a template. Emails are sent after the response, so wait for them to arrive. */
async function recipients(templateKey, count = 1) {
  const sent = () => mockSent.filter((m) => m.templateKey === templateKey).map((m) => m.to).sort();
  for (let i = 0; i < 300 && sent().length < count; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  return sent();
}

describe('who can tell a channel exists', () => {
  it('answers admins of organisations on it and Global Managers, and 404 to everyone else', async () => {
    const channel = await createChannel();
    for (const viewer of ['policeAdmin', 'customsAdmin', 'gm']) {
      expect((await as(viewer).get(`/${channel}`)).status).toBe(200);
    }
    for (const viewer of ['docAdmin', 'policeMember', 'hana', 'otherMember']) {
      expect((await as(viewer).get(`/${channel}`)).status).toBe(404);
      expect((await as(viewer).post(`/${channel}/end`)).status).toBe(404);
      expect((await add(viewer, channel, 'police', { userId: ids.rua })).status).toBe(404);
    }
    expect((await as('docAdmin').get('/999999')).status).toBe(404);
  });

  it('lists it only for those it concerns', async () => {
    const channel = await createChannel();
    await add('policeAdmin', channel, 'police', { teamId: ids.roads });
    const overview = async (viewer) => (await as(viewer).get('')).body;

    expect((await overview('rua')).mine).toMatchObject([{ name: 'Joint - Kauri', addedThrough: 'roads', sharedWith: ['customs'] }]);
    expect((await overview('policeMember')).mine).toEqual([]);
    expect((await overview('policeMember')).organisationChannels).toBeUndefined();
    expect((await overview('docAdmin')).organisationChannels).toEqual([]);
    expect((await overview('customsAdmin')).organisationChannels).toMatchObject([{ id: channel, organisationPeople: 0 }]);
    expect((await as('policeMember').get('/nav')).body).toEqual({ visible: false });
    expect((await as('rua').get('/nav')).body).toEqual({ visible: true });
  });

  it("shows names only of the viewer's own organisation", async () => {
    const channel = await createChannel();
    await add('policeAdmin', channel, 'police', { userId: ids.rua });
    const seen = (await as('customsAdmin').get(`/${channel}`)).body;
    expect(seen.additions).toEqual([]);
    expect(seen.organisations.find((o) => o.name === 'police').people).toBe(1);
  });

  it('is gone entirely while the feature is off', async () => {
    process.env.JOINT_CHANNELS_ENABLED = 'false';
    try {
      expect((await as('gm').get('')).status).toBe(404);
    } finally {
      process.env.JOINT_CHANNELS_ENABLED = 'true';
    }
  });
});

describe('creating a channel', () => {
  const create = (body, as_ = 'policeAdmin') =>
    as(as_).post('', { name: 'Kauri', endsAt: later(30), invite: [ids.customs], ...body });

  it('is for organisation admins and Global Managers', async () => {
    expect((await create({}, 'policeMember')).status).toBe(403);
    expect((await create({ ownerTeamId: ids.police }, 'gm')).status).toBe(201);
  });

  it('never reuses a name, however it is spelled, even after the channel has ended', async () => {
    const channel = await createChannel(['customs'], 'Tōtara');
    await as('policeAdmin').post(`/${channel}/end`);
    for (const name of ['Totara', 'tōtara', '  TOTARA ']) {
      const res = await create({ name });
      expect([res.status, res.body.error]).toEqual([409, 'That name is not available. Choose another.']);
    }
  });

  it.each(['x', 'Kauri_READ', 'Æsir', 'a'.repeat(41), 'Kauri, two'])('refuses the name %p', async (name) => {
    expect((await create({ name })).status).toBe(400);
  });

  it('needs an end date within 12 months', async () => {
    expect((await create({ endsAt: later(-1) })).status).toBe(400);
    expect((await create({ endsAt: later(400) })).body.error).toBe('The end date can be at most 12 months away');
  });

  it('cannot be used to find a private organisation', async () => {
    const hidden = await create({ invite: [ids.secret] });
    const missing = await create({ name: 'Rimu', invite: [999999] });
    expect([hidden.status, hidden.body.error]).toEqual([missing.status, missing.body.error]);
    expect((await as('policeAdmin').get('/options')).body.organisations.map((o) => o.name)).not.toContain('secret');
  });

  it('lets a private organisation create one and invite a public one', async () => {
    const res = await create({ invite: [ids.police] }, 'secretAdmin');
    expect(res.status).toBe(201);
    expect(await participants(res.body.id)).toEqual(['police', 'secret']);
  });

  it('tells the invited organisations', async () => {
    await createChannel(['customs', 'doc']);
    expect(await recipients('joint_channel_invited', 2)).toEqual(['customsAdmin@example.org', 'docAdmin@example.org']);
  });
});

describe('adding people', () => {
  let channel;
  beforeEach(async () => {
    channel = await createChannel();
  });

  it('takes teams and people of that organisation, never the whole organisation', async () => {
    expect((await add('policeAdmin', channel, 'police', { teamId: ids.police })).status).toBe(400);
    expect((await add('policeAdmin', channel, 'police', { userId: ids.customsMember })).status).toBe(400);
    expect((await add('policeAdmin', channel, 'customs', { userId: ids.customsMember })).status).toBe(403);
    expect((await add('customsAdmin', channel, 'customs', { userId: ids.customsMember })).status).toBe(201);
    expect(await members(channel)).toEqual(people('customsMember'));
  });

  it('asks before sharing a private team, whether added itself or through one of its people', async () => {
    for (const target of [{ teamId: ids.harbour }, { userId: ids.hana }]) {
      const asked = await add('policeAdmin', channel, 'police', target);
      expect([asked.status, asked.body.code, asked.body.privateTeams, asked.body.partners])
        .toEqual([409, 'private_team', ['harbour'], ['customs']]);
    }
    expect(await members(channel)).toEqual([]);
    expect((await add('policeAdmin', channel, 'police', { teamId: ids.harbour, acknowledgePrivate: true })).status).toBe(201);
    expect(await members(channel)).toEqual(people('hana'));
  });

  it('asks when a team holds a private team below it', async () => {
    await team('parentOfHidden', { parent: 'customs' });
    await team('hiddenChild', { parent: 'parentOfHidden', visibility: 'private' });
    const asked = await add('customsAdmin', channel, 'customs', { teamId: ids.parentOfHidden });
    expect(asked.body.privateTeams).toEqual(['hiddenChild']);
  });

  it('drops people who move to another organisation or are suspended', async () => {
    await add('policeAdmin', channel, 'police', { teamId: ids.roads });
    await person('wiremu', 'roads');
    expect(await members(channel)).toEqual(people('rua', 'wiremu'));
    await pool.query('UPDATE team_memberships SET team_id = $2 WHERE user_id = $1', [ids.wiremu, ids.doc]);
    await pool.query("UPDATE users SET account_status = 'suspended' WHERE id = $1", [ids.rua]);
    expect(await members(channel)).toEqual([]);
    await pool.query("UPDATE users SET account_status = 'active' WHERE id = $1", [ids.rua]);
  });

  it('writes the Authentik group and empties it when the channel ends', async () => {
    await add('policeAdmin', channel, 'police', { userId: ids.rua });
    await syncJointChannelGroup(channel);
    const group = [...mockGroups.values()].find((g) => g.name === 'tak_Joint - Kauri');
    expect(group.users).toEqual([pks.rua]);
    await as('policeAdmin').post(`/${channel}/end`);
    await syncJointChannelGroup(channel);
    expect(group.users).toEqual([]);
  });
});

describe('a new organisation on a channel in use', () => {
  let channel;
  beforeEach(async () => {
    channel = await createChannel(['customs', 'doc']);
    await add('policeAdmin', channel, 'police', { userId: ids.rua });
    await add('customsAdmin', channel, 'customs', { userId: ids.customsMember });
    mockSent.length = 0;
  });
  const pending = async () => (await as('policeAdmin').get(`/${channel}`)).body.invitations;

  it('waits for every other organisation with people there, and no one else', async () => {
    expect((await invite('policeAdmin', channel, 'defence')).body).toEqual({ pending: true });
    expect(await participants(channel)).toEqual(['customs', 'doc', 'police']);
    expect((await as('defenceAdmin').get(`/${channel}`)).status).toBe(404);
    expect(await pending()).toMatchObject([{ waitingFor: ['customs'], approved: [] }]);
    expect(await recipients('joint_channel_approval_request')).toEqual(['customsAdmin@example.org']);

    const [request_] = await approvalsFor('customsAdmin');
    expect(request_).toMatchObject({ channelName: 'Joint - Kauri', invited: 'defence', invitedBy: 'police', yourPeople: 1 });
    expect((await approve('customsAdmin', request_.invitationId, 'customs')).body).toMatchObject({ admitted: true });
    expect(await participants(channel)).toEqual(['customs', 'defence', 'doc', 'police']);
    expect((await as('defenceAdmin').get(`/${channel}`)).status).toBe(200);
  });

  it('can only be answered by the organisation asked', async () => {
    await invite('policeAdmin', channel, 'defence');
    const [{ id: invitationId }] = await pending();
    for (const [admin, org] of [['docAdmin', 'doc'], ['defenceAdmin', 'defence'], ['docAdmin', 'customs'], ['customsMember', 'customs']]) {
      expect((await approve(admin, invitationId, org)).status).toBe(404);
    }
    expect(await approvalsFor('docAdmin')).toEqual([]);
    expect(await participants(channel)).not.toContain('defence');
  });

  it('needs all of them, and one decline drops it', async () => {
    await add('docAdmin', channel, 'doc', { userId: ids.docMember });
    await invite('policeAdmin', channel, 'defence');
    const [{ id: invitationId }] = await pending();
    expect((await approve('customsAdmin', invitationId, 'customs')).body).toMatchObject({ admitted: false });
    expect(await pending()).toMatchObject([{ waitingFor: ['doc'], approved: ['customs'] }]);
    mockSent.length = 0;
    expect((await as('docAdmin').post(`/approvals/${invitationId}/decline`, { organisationId: ids.doc })).status).toBe(200);
    expect(await pending()).toEqual([]);
    expect(await participants(channel)).not.toContain('defence');
    expect(await recipients('joint_channel_invitation_declined')).toEqual(['policeAdmin@example.org']);
  });

  it('also asks an organisation that adds its first people while it waits', async () => {
    await invite('policeAdmin', channel, 'defence');
    // Let the invitation's own email arrive before looking for the next one.
    await recipients('joint_channel_approval_request');
    mockSent.length = 0;
    await add('docAdmin', channel, 'doc', { userId: ids.docMember });
    const [{ id: invitationId }] = await pending();
    expect(await recipients('joint_channel_approval_request')).toEqual(['docAdmin@example.org']);
    await approve('customsAdmin', invitationId, 'customs');
    expect(await participants(channel)).not.toContain('defence');
    await approve('docAdmin', invitationId, 'doc');
    expect(await participants(channel)).toContain('defence');
  });

  it('lets it in once nobody is left to ask', async () => {
    await invite('policeAdmin', channel, 'defence');
    const [{ additions }] = [(await as('customsAdmin').get(`/${channel}`)).body];
    await as('customsAdmin').del(`/${channel}/additions/${additions[0].id}`);
    expect(await participants(channel)).toContain('defence');
  });

  it('asks the owner too when a Global Manager invites', async () => {
    await invite('gm', channel, 'defence');
    expect(await pending()).toMatchObject([{ waitingFor: ['customs', 'police'] }]);
  });

  it('can be withdrawn by the owner only', async () => {
    await invite('policeAdmin', channel, 'defence');
    const [{ id: invitationId }] = await pending();
    expect((await as('customsAdmin').del(`/${channel}/invitations/${invitationId}`)).status).toBe(403);
    expect((await invite('customsAdmin', channel, 'other')).status).toBe(403);
    expect((await as('policeAdmin').del(`/${channel}/invitations/${invitationId}`)).status).toBe(200);
    expect(await pending()).toEqual([]);
  });
});

describe('leaving and ending', () => {
  let channel;
  beforeEach(async () => {
    channel = await createChannel(['customs']);
  });
  const leave = (admin, org) => as(admin).del(`/${channel}/organisations/${ids[org]}`);
  const row = async () => channels.findChannel(channel);

  it('lets an organisation leave, passing ownership on, and closes with the last one', async () => {
    expect((await leave('customsAdmin', 'police')).status).toBe(403);
    expect((await leave('policeAdmin', 'police')).status).toBe(200);
    expect((await row()).owner_team_id).toBe(ids.customs);
    expect((await as('policeAdmin').get(`/${channel}`)).status).toBe(404);
    expect((await leave('customsAdmin', 'customs')).status).toBe(200);
    expect((await row()).ended_at).not.toBeNull();
  });

  it('ends only for the owner or a Global Manager, and takes no further changes', async () => {
    expect((await as('customsAdmin').post(`/${channel}/end`)).status).toBe(403);
    expect((await as('policeAdmin').post(`/${channel}/end`)).status).toBe(200);
    expect((await invite('gm', channel, 'doc')).status).toBe(409);
    expect((await as('policeAdmin').get(`/${channel}`)).status).toBe(404);
    expect((await as('gm').get('')).body.allChannels).toMatchObject([{ id: channel, endedAt: expect.any(String) }]);
  });

  it('ends after its date, not on it', async () => {
    const job = new JointChannelJob();
    await job.endExpired(later(30));
    expect((await row()).ended_at).toBeNull();
    await job.endExpired(later(31));
    expect((await row()).ended_at).not.toBeNull();
  });

  it('reminds every organisation on it once per threshold', async () => {
    const send = () => notices.sendEndReminders({ today: later(20), reminderDays: [14, 3] });
    expect(await send()).toBe(1);
    expect(await send()).toBe(0);
    expect(await recipients('joint_channel_end_reminder', 2)).toEqual(['customsAdmin@example.org', 'policeAdmin@example.org']);
    await as('policeAdmin').patch(`/${channel}`, { endsAt: later(33) });
    expect(await send()).toBe(1);
  });
});
