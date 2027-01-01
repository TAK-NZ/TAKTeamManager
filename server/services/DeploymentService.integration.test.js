/**
 * Overseas deployments against a real Postgres: who a deployment covers and what each role sees. The coverage rules
 * are SQL, which mocked tests cannot see. Run explicitly, with the database on localhost:15433.
 */
process.env.DB_HOST = process.env.DB_HOST || 'localhost';
process.env.DB_PORT = process.env.DB_PORT || '15433';
process.env.DB_USER = process.env.DB_USER || 'postgres';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'postgres123';
const DB_NAME = `deployment_test_${process.pid}_${Date.now()}`;
process.env.DB_NAME = DB_NAME;
process.env.DEPLOYMENT_CHANNELS_ENABLED = 'true';

// Only authentication is replaced: authorization runs for real, against the same database.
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
const { deleteAuditLogs } = require('../../database/testHelpers/auditLogCleanup');
const deployments = require('./DeploymentService');
const { membersOfDeployment, coverageOfUser } = require('./deploymentCoverage');
const joinRequests = require('./DeploymentRequestService');
const { mirrorGroupToCache } = require('./DeploymentGroupSync');
const notices = require('./DeploymentNotices');

let setupPool;
let nextPk = 100;
const ids = {};

async function team(name, { parent = null, visibility = 'public', country = null } = {}) {
  const { rows } = await pool.query(
    'INSERT INTO teams (name, parent_team_id, visibility, country_code) VALUES ($1, $2, $3, $4) RETURNING id',
    [name, parent, visibility, country]
  );
  ids[name] = rows[0].id;
  return rows[0].id;
}

/** A person with their one direct membership. */
async function person(name, teamName, { admin = false, status = 'active' } = {}) {
  const pk = nextPk++;
  const { rows } = await pool.query(
    `INSERT INTO users (authentik_user_id, username, email, first_name, account_status)
     VALUES ($1, $2, $3, $2, $4) RETURNING id`,
    [pk, name, `${name}@example.org`, status]
  );
  await pool.query('INSERT INTO team_memberships (user_id, team_id, role) VALUES ($1, $2, $3)',
    [rows[0].id, ids[teamName], admin ? 'admin' : 'member']);
  ids[name] = rows[0].id;
  ids[`${name}.pk`] = String(pk);
}

const move = (name, teamName) =>
  pool.query('UPDATE team_memberships SET team_id = $2 WHERE user_id = $1', [ids[name], ids[teamName]]);

const actor = (name, gm = false) => deployments.getActor({ userId: ids[name], is_global_manager: gm });
const members = async (id) => (await membersOfDeployment(id)).sort();
const pks = (...names) => names.map((n) => ids[`${n}.pk`]).sort();
const future = '2099-01-01';

beforeAll(async () => {
  setupPool = await createThrowawayDatabase(DB_NAME, 'DeploymentService.integration.test.js');
  runMigrationChain(DB_NAME, path.join(__dirname, '..', '..', 'database', 'migrations'));
}, 60000);

afterAll(async () => {
  await pool.end();
  await setupPool.end();
  await dropThrowawayDatabase(DB_NAME);
});

beforeEach(async () => {
  await deleteAuditLogs(pool, 'DELETE FROM audit_logs');
  for (const table of ['deployments', 'sync_operations', 'team_memberships', 'users', 'teams']) {
    await pool.query(`DELETE FROM ${table}`);
  }
  await team('Police');
  await team('Liaison', { parent: ids.Police });
  await team('Dive', { parent: ids.Liaison });
  await team('Fire');
  await team('Secret', { visibility: 'private' });
  await team('TongaPolice', { country: 'TON' });
  await person('paula', 'Police', { admin: true });
  await person('pat', 'Police');
  await person('lee', 'Liaison', { admin: true });
  await person('dan', 'Dive');
  await person('sue', 'Dive', { status: 'suspended' });
  await person('fran', 'Fire', { admin: true });
  await person('fred', 'Fire');
  await person('sam', 'Secret', { admin: true });
  await person('tina', 'TongaPolice', { admin: true });
  await person('gina', 'Police');
});

const createCanada = async (extra = {}) =>
  (await deployments.create(await actor('paula'), { countryCode: 'CAN', endsAt: future, ...extra })).id;

describe('who a deployment covers', () => {
  it('covers nobody until an organisation adds people', async () => {
    const id = await createCanada({ invite: [ids.Fire] });
    expect(await members(id)).toEqual([]);
  });

  it('follows a team and its sub-teams, without suspended accounts', async () => {
    const id = await createCanada();
    await deployments.addAddition(await actor('paula'), id, { organisationId: ids.Police, teamId: ids.Liaison });
    expect(await members(id)).toEqual(pks('lee', 'dan'));
    await move('pat', 'Dive');
    expect(await members(id)).toEqual(pks('lee', 'dan', 'pat'));
  });

  it('adds one person, and drops them when they leave the organisation', async () => {
    const id = await createCanada();
    await deployments.addAddition(await actor('paula'), id, { organisationId: ids.Police, userId: ids.pat });
    expect(await members(id)).toEqual(pks('pat'));
    await move('pat', 'Fire');
    expect(await members(id)).toEqual([]);
  });

  it('keeps a person while any addition still covers them', async () => {
    const id = await createCanada();
    const paula = await actor('paula');
    const everyone = await deployments.addAddition(paula, id, { organisationId: ids.Police, teamId: ids.Police });
    await deployments.addAddition(paula, id, { organisationId: ids.Police, userId: ids.dan });
    expect(await members(id)).toEqual(pks('paula', 'pat', 'lee', 'dan', 'gina'));
    await deployments.removeAddition(paula, id, everyone.id);
    expect(await members(id)).toEqual(pks('dan'));
  });

  it("refuses another organisation's people and teams", async () => {
    const id = await createCanada({ invite: [ids.Fire] });
    const paula = await actor('paula');
    await expect(deployments.addAddition(paula, id, { organisationId: ids.Police, userId: ids.fred }))
      .rejects.toThrow('That person does not belong to this organisation');
    await expect(deployments.addAddition(paula, id, { organisationId: ids.Police, teamId: ids.Fire }))
      .rejects.toThrow('That team does not belong to this organisation');
  });

  it("removes an organisation's people with the organisation, and everyone when it ends", async () => {
    const id = await createCanada({ invite: [ids.Fire] });
    await deployments.addAddition(await actor('paula'), id, { organisationId: ids.Police, userId: ids.pat });
    await deployments.addAddition(await actor('fran'), id, { organisationId: ids.Fire, userId: ids.fred });
    await deployments.removeOrganisation(await actor('paula'), id, ids.Fire);
    expect(await members(id)).toEqual(pks('pat'));
    await deployments.end(await actor('paula'), id);
    expect(await members(id)).toEqual([]);
    expect(await coverageOfUser(ids.pat)).toEqual([]);
  });

  it('enqueues a group sync for each change', async () => {
    const id = await createCanada();
    await deployments.addAddition(await actor('paula'), id, { organisationId: ids.Police, userId: ids.pat });
    const { rows } = await pool.query("SELECT payload FROM sync_operations WHERE operation_type = 'sync_deployment_group'");
    expect(rows.map((r) => r.payload.deployment_id)).toEqual([id, id]);
  });
});

describe('creating', () => {
  it('only an admin of the organisation itself counts, not of a sub-team', async () => {
    expect((await actor('paula')).isOrgAdmin).toBe(true);
    expect(await actor('lee')).toMatchObject({ isOrgAdmin: false, organisationId: ids.Police });
  });

  it('allows one active deployment per country, and reopens an ended one empty under the new owner', async () => {
    const id = await createCanada();
    await expect(deployments.create(await actor('fran'), { countryCode: 'CAN', endsAt: future }))
      .rejects.toMatchObject({ status: 409 });
    await deployments.end(await actor('paula'), id);
    const again = await deployments.create(await actor('fran'), { countryCode: 'CAN', endsAt: future });
    expect(again).toEqual({ id, reopened: true });
    const found = await deployments.findDeployment(id);
    expect(found).toMatchObject({ owner_team_id: ids.Fire, ends_at: future, ended_at: null });
    expect(await members(id)).toEqual([]);
  });

  it('keeps standing channels for a Global Manager, and rejects New Zealand and past dates', async () => {
    const paula = await actor('paula');
    await expect(deployments.create(paula, { countryCode: 'TON' })).rejects.toMatchObject({ status: 403 });
    await expect(deployments.create(paula, { countryCode: 'NZL', endsAt: future })).rejects.toMatchObject({ status: 400 });
    await expect(deployments.create(paula, { countryCode: 'CAN', endsAt: '2001-01-01' })).rejects.toThrow('today or later');
    const gm = await actor('gina', true);
    expect(await deployments.seedStanding(gm)).toEqual({ created: 11 });
    expect(await deployments.seedStanding(gm)).toEqual({ created: 0 });
  });

  it('lets an org admin invite public organisations only', async () => {
    await expect(createCanada({ invite: [ids.Secret] })).rejects.toThrow('private organisation');
    const id = await createCanada();
    await deployments.invite(await actor('gina', true), id, ids.Secret);
    expect((await deployments.detail(await actor('sam'), id)).organisations.map((o) => o.name))
      .toEqual(['Police', 'Secret']);
  });
});

describe('what each role sees', () => {
  it('shows names only for the viewer\'s own organisation, and head counts for others', async () => {
    const id = await createCanada({ invite: [ids.Fire] });
    await deployments.addAddition(await actor('fran'), id, { organisationId: ids.Fire, userId: ids.fred });
    const owner = await deployments.detail(await actor('paula'), id);
    expect(owner.additions).toEqual([]);
    expect(owner.organisations.find((o) => o.name === 'Fire').people).toBe(1);
    const fire = await deployments.detail(await actor('fran'), id);
    expect(fire.additions.map((a) => [a.type, a.name, a.people])).toEqual([['person', 'fred', 1]]);
    expect(fire.canManage).toBe(false);
  });

  it('answers 404 to a member and to an organisation that is not taking part', async () => {
    const id = await createCanada();
    await expect(deployments.detail(await actor('pat'), id)).rejects.toMatchObject({ status: 404 });
    await expect(deployments.detail(await actor('fran'), id)).rejects.toMatchObject({ status: 404 });
  });

  it('lists other deployments to New Zealand org admins only', async () => {
    await createCanada();
    expect((await deployments.overview(await actor('fran'))).otherDeployments.map((d) => d.countryCode))
      .toEqual(['CAN']);
    expect((await deployments.overview(await actor('tina'))).otherDeployments).toEqual([]);
    const memberView = await deployments.overview(await actor('fred'));
    expect(memberView.otherDeployments).toBeUndefined();
    expect(await deployments.navState(await actor('fred'))).toEqual({ visible: false });
  });

  it('shows a member their own deployments and what else their organisation is on', async () => {
    const id = await createCanada();
    await deployments.create(await actor('paula'), { countryCode: 'JPN', endsAt: future });
    await deployments.addAddition(await actor('paula'), id, { organisationId: ids.Police, teamId: ids.Liaison });
    const view = await deployments.overview(await actor('dan'));
    expect(view.mine.map((d) => [d.countryCode, d.stayTeam])).toEqual([['CAN', 'Liaison']]);
    expect(view.organisationAlso.map((d) => d.countryCode)).toEqual(['JPN']);
    expect(await deployments.navState(await actor('dan'))).toEqual({ visible: true });
  });
});

describe('the routes and their authorization', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/deployments', require('../routes/deployments'));

  const as = (name, gm = false) => {
    mockUser = { id: ids[name], userId: ids[name], is_global_manager: gm };
    return request(app);
  };
  const create = (name, body = {}) => as(name).post('/api/deployments').send({ countryCode: 'CAN', endsAt: future, ...body });

  it('answers 404 while the feature is off', async () => {
    process.env.DEPLOYMENT_CHANNELS_ENABLED = 'TRUE';
    try {
      expect((await as('paula').get('/api/deployments')).status).toBe(404);
    } finally {
      process.env.DEPLOYMENT_CHANNELS_ENABLED = 'true';
    }
  });

  it('lets only an admin of a New Zealand organisation (or a Global Manager) create', async () => {
    for (const name of ['pat', 'lee', 'tina']) expect((await create(name)).status).toBe(403);
    expect((await create('paula')).status).toBe(201);
    expect((await as('paula').post('/api/deployments/seed-standing')).status).toBe(403);
    expect((await as('gina', true).post('/api/deployments/seed-standing')).status).toBe(200);
  });

  it('lets only the owner manage, and each organisation change only its own people and date', async () => {
    const { id } = (await create('paula', { invite: [ids.Fire] })).body;
    const url = `/api/deployments/${id}`;
    const date = (name, organisationId) =>
      as(name).patch(`${url}/organisations/${organisationId}`).send({ endsAt: '2099-02-01' });

    expect((await as('fran').patch(url).send({ description: 'Ours' })).status).toBe(403);
    expect((await as('fran').post(`${url}/organisations`).send({ teamId: ids.TongaPolice })).status).toBe(403);
    expect((await date('fran', ids.Police)).status).toBe(403);
    expect((await date('paula', ids.Fire)).status).toBe(403);
    expect((await date('pat', ids.Police)).status).toBe(403);
    expect((await date('fran', ids.Fire)).status).toBe(200);
    expect((await date('gina', ids.Fire)).status).toBe(403);
    expect((await as('gina', true).patch(`${url}/organisations/${ids.Fire}`).send({ endsAt: '2099-03-01' })).status).toBe(200);
    // Closing the channel for everyone is not the owner's to do.
    expect((await as('paula').post(`${url}/end`)).status).toBe(403);
    expect((await as('fran').post(`${url}/end`)).status).toBe(403);

    const add = (name, organisationId, userId) => as(name).post(`${url}/additions`).send({ organisationId, userId });
    expect((await add('fran', ids.Police, ids.pat)).status).toBe(403);
    expect((await add('paula', ids.Fire, ids.fred)).status).toBe(403);
    expect((await add('pat', ids.Police, ids.pat)).status).toBe(403);
    const added = await add('fran', ids.Fire, ids.fred);
    expect(added.status).toBe(201);
    expect((await as('paula').delete(`${url}/additions/${added.body.id}`)).status).toBe(403);
    expect((await as('fran').delete(`${url}/additions/${added.body.id}`)).status).toBe(200);

    expect((await as('fran').get(`${url}/candidates?organisationId=${ids.Police}`)).status).toBe(403);
    expect((await as('fran').get(`${url}/candidates?organisationId=${ids.Fire}`)).body.users.map((u) => u.username))
      .toEqual(['fran', 'fred']);

    // An organisation leaves by itself; it cannot remove another.
    expect((await as('fran').delete(`${url}/organisations/${ids.Police}`)).status).toBe(403);
    expect((await as('fran').delete(`${url}/organisations/${ids.Fire}`)).status).toBe(200);
    expect((await as('gina', true).post(`${url}/end`)).status).toBe(200);
  });

  it('needs the right admin to approve a request to join', async () => {
    const { id } = (await create('paula')).body;
    const ask = (name, type) => as(name).post(`/api/deployments/${id}/requests`).send({ type });

    // Fire is not on it: a member cannot ask, its admin can ask for the organisation.
    expect((await ask('fred', 'member')).status).toBe(404);
    expect((await ask('fred', 'organisation')).status).toBe(403);
    expect((await ask('tina', 'organisation')).status).toBe(404);
    const organisation = await ask('fran', 'organisation');
    expect(organisation.status).toBe(201);
    expect((await ask('fran', 'organisation')).status).toBe(409);
    expect((await as('fran').post(`/api/deployments/requests/${organisation.body.id}/approve`)).status).toBe(403);
    expect((await as('paula').get('/api/deployments/requests')).body.requests.map((r) => [r.type, r.who]))
      .toEqual([['organisation', 'Fire']]);
    expect((await as('paula').post(`/api/deployments/requests/${organisation.body.id}/approve`)).status).toBe(200);

    // Now a Fire member can ask, and only Fire's admin decides it.
    const member = await ask('fred', 'member');
    expect(member.status).toBe(201);
    expect((await as('paula').post(`/api/deployments/requests/${member.body.id}/approve`)).status).toBe(403);
    expect((await as('fran').post(`/api/deployments/requests/${member.body.id}/approve`)).status).toBe(200);
    expect(await members(id)).toEqual(pks('fred'));
    expect((await ask('fred', 'member')).status).toBe(409);
    expect((await as('fran').get('/api/deployments/requests')).body.requests).toEqual([]);
  });

  it('drops waiting requests that a change settles, and offers "ask to join" for a taken country', async () => {
    const { id } = (await create('paula')).body;
    const taken = await create('fran');
    expect([taken.status, taken.body.deploymentId]).toEqual([409, id]);

    await as('fran').post(`/api/deployments/${id}/requests`).send({ type: 'organisation' });
    await deployments.invite(await actor('gina', true), id, ids.Fire);
    expect(await joinRequests.listDecidable(await actor('gina', true))).toEqual([]);

    await as('fred').post(`/api/deployments/${id}/requests`).send({ type: 'member' });
    await deployments.end(await actor('paula'), id);
    expect(await joinRequests.listDecidable(await actor('gina', true))).toEqual([]);
  });

  it("describes a deployment channel in the Dashboard's channel list", async () => {
    await create('paula', { description: 'Wildfire support' });
    const channels = express();
    channels.use('/api/channels', require('../routes/channels'));
    mockUser = { id: ids.pat, userId: ids.pat, groups: ['tak_Overseas - Canada'] };

    const res = await request(channels).get('/api/channels/descriptions');

    expect(res.body.channels).toEqual([{
      name: 'tak_Overseas - Canada',
      display_name: 'Overseas - Canada',
      description: 'Wildfire support (Bi-directional location sharing)'
    }]);
  });

  it('says what is wrong with bad input', async () => {
    const res = await create('paula', { endsAt: '2001-01-01' });
    expect([res.status, res.body.error]).toEqual([400, 'The end date must be today or later']);
  });
});

describe('end dates', () => {
  const sentTo = (mailer) => mailer.sendEmail.mock.calls.map((call) => call[0]).sort();

  it("reminds an organisation's admins once per threshold, and again after its date moves", async () => {
    const id = await createCanada({ endsAt: '2099-08-30' });
    const mailer = { sendEmail: jest.fn().mockResolvedValue({}) };
    const run = (today) => notices.sendEndReminders({ today, mailer, reminderDays: [14, 3] });

    expect(await run('2099-08-01')).toBe(0);
    expect(await run('2099-08-20')).toBe(1);
    expect(await run('2099-08-21')).toBe(0);
    expect(sentTo(mailer)).toEqual(['paula@example.org']);
    expect(mailer.sendEmail.mock.calls[0][2]).toMatchObject({
      deployment_name: 'Overseas - Canada', organisation_name: 'Police', end_date: '30 August 2099'
    });

    await deployments.setEndDate(await actor('paula'), id, ids.Police, '2099-09-02');
    expect(await run('2099-08-21')).toBe(1);
  });

  it('tries again when nothing could be delivered', async () => {
    await createCanada({ endsAt: '2099-08-30' });
    const mailer = { sendEmail: jest.fn().mockRejectedValue(new Error('smtp down')) };
    const run = () => notices.sendEndReminders({ today: '2099-08-28', mailer, reminderDays: [3] });
    expect(await run()).toBe(0);
    await run();
    expect(mailer.sendEmail).toHaveBeenCalledTimes(2);
  });

  it('keeps the channel for the whole of its end date, then empties it', async () => {
    const id = await createCanada({ endsAt: '2099-08-30' });
    await deployments.addAddition(await actor('paula'), id, { organisationId: ids.Police, userId: ids.pat });

    expect(await notices.endExpired({ today: '2099-08-30' })).toBe(0);
    expect(await members(id)).toEqual(pks('pat'));
    expect(await notices.endExpired({ today: '2099-08-31' })).toBe(1);
    expect(await members(id)).toEqual([]);
    expect(await notices.endExpired({ today: '2099-08-31' })).toBe(0);
  });
});

describe('yearly review of standing channels', () => {
  const inDays = (days) => new Date(Date.now() + days * 86400000);

  it("sends each organisation its own people once a year, and removes nobody", async () => {
    const gm = await actor('gina', true);
    const { id } = await deployments.create(gm, { countryCode: 'TON', invite: [ids.Police] });
    await deployments.addAddition(await actor('paula'), id, { organisationId: ids.Police, teamId: ids.Liaison });
    await createCanada();
    const mailer = { sendEmail: jest.fn().mockResolvedValue({}) };
    const run = (days) => notices.sendYearlyReviews({ now: inDays(days), mailer, intervalDays: 365 });

    expect(await run(364)).toBe(0);
    expect(await run(366)).toBe(1);
    expect(await run(367)).toBe(0);
    expect(await run(732)).toBe(1);
    expect(mailer.sendEmail.mock.calls[0][0]).toBe('paula@example.org');
    expect(mailer.sendEmail.mock.calls[0][2]).toMatchObject({
      deployment_name: 'Overseas - Tonga', organisation_name: 'Police', people_list: 'dan\nlee'
    });
    expect(await members(id)).toEqual(pks('lee', 'dan'));
  });
});

describe('the cached groups the Dashboard lists', () => {
  it('gains and loses the channel with the group, leaving other groups alone', async () => {
    await pool.query('DELETE FROM user_cache');
    for (const name of ['pat', 'dan', 'fred']) {
      await pool.query(
        'INSERT INTO user_cache (authentik_id, username, email, groups) VALUES ($1, $2, $3, $4)',
        [ids[`${name}.pk`], name, `${name}@example.org`,
          name === 'dan' ? null : name === 'fred' ? ['tak_Overseas - Tonga', 'tak_Teams - Fire'] : ['tak_Teams - Police']]
      );
    }
    const cached = async () => Object.fromEntries(
      (await pool.query('SELECT username, groups FROM user_cache')).rows.map((r) => [r.username, r.groups])
    );

    await mirrorGroupToCache('tak_Overseas - Tonga', pks('pat', 'dan'));
    await mirrorGroupToCache('tak_Overseas - Tonga', pks('pat', 'dan'));

    expect(await cached()).toEqual({
      pat: ['tak_Teams - Police', 'tak_Overseas - Tonga'],
      dan: ['tak_Overseas - Tonga'],
      fred: ['tak_Teams - Fire']
    });
  });
});

describe('a country channel shared by two organisations', () => {
  /** Police create Canada to 30 August; Fire join and stay to 30 September. Each has one person on it. */
  async function shared() {
    const id = await createCanada({ endsAt: '2099-08-30', invite: [ids.Fire] });
    await deployments.setEndDate(await actor('fran'), id, ids.Fire, '2099-09-30');
    await deployments.addAddition(await actor('paula'), id, { organisationId: ids.Police, userId: ids.pat });
    await deployments.addAddition(await actor('fran'), id, { organisationId: ids.Fire, userId: ids.fred });
    return id;
  }

  it('drops each organisation after its own date, and closes after the last', async () => {
    const id = await shared();
    expect((await deployments.findDeployment(id)).ends_at).toBe('2099-09-30');

    await notices.endExpired({ today: '2099-08-31' });
    expect(await members(id)).toEqual(pks('fred'));
    expect(await deployments.findDeployment(id)).toMatchObject({ ended_at: null, owner_team_id: ids.Fire });

    await notices.endExpired({ today: '2099-10-01' });
    expect(await members(id)).toEqual([]);
    expect((await deployments.findDeployment(id)).ended_at).not.toBeNull();
  });

  it('lets the owner leave without taking the channel from anyone else', async () => {
    const id = await shared();
    await deployments.removeOrganisation(await actor('paula'), id, ids.Police);
    expect(await members(id)).toEqual(pks('fred'));
    expect(await deployments.findDeployment(id)).toMatchObject({ ended_at: null, owner_team_id: ids.Fire });

    await deployments.removeOrganisation(await actor('fran'), id, ids.Fire);
    expect((await deployments.findDeployment(id)).ended_at).not.toBeNull();
  });

  it('hands a deployment with only a foreign partner left to the Global Managers', async () => {
    const id = await createCanada({ invite: [] });
    await deployments.invite(await actor('gina', true), id, ids.TongaPolice);
    await deployments.removeOrganisation(await actor('paula'), id, ids.Police);
    expect(await deployments.findDeployment(id)).toMatchObject({ ended_at: null, owner_team_id: null });
  });

  it("shows each person their own organisation's date", async () => {
    await shared();
    const until = async (name) => (await deployments.overview(await actor(name))).mine.map((d) => d.endsAt);
    expect(await until('pat')).toEqual(['2099-08-30']);
    expect(await until('fred')).toEqual(['2099-09-30']);
  });

  it('closes a channel nobody joined once its date has passed', async () => {
    const { id } = await deployments.create(await actor('gina', true), { countryCode: 'CAN', endsAt: '2099-08-30' });
    await notices.endExpired({ today: '2099-08-30' });
    expect((await deployments.findDeployment(id)).ended_at).toBeNull();
    await notices.endExpired({ today: '2099-08-31' });
    expect((await deployments.findDeployment(id)).ended_at).not.toBeNull();
  });

  it('has no end date to set on a standing channel, which stays open when everyone leaves', async () => {
    const gm = await actor('gina', true);
    const { id } = await deployments.create(gm, { countryCode: 'TON', ownerTeamId: ids.Police });
    await expect(deployments.setEndDate(gm, id, ids.Police, future)).rejects.toThrow('no end date');
    await deployments.removeOrganisation(gm, id, ids.Police);
    expect(await deployments.findDeployment(id)).toMatchObject({ ended_at: null, owner_team_id: null, ends_at: null });
  });
});

describe('leaving a deployment yourself', () => {
  const ask = async (name, id) => joinRequests.requestToJoin(await actor(name), id, 'member');
  const approve = async (requestId) => joinRequests.approve(await actor('paula'), requestId);
  const state = async (name) => {
    const [mine] = (await deployments.overview(await actor(name))).mine;
    return [mine.canLeave, mine.stayReason];
  };

  it('is for people who asked to join, and takes them off the channel', async () => {
    const id = await createCanada();
    await approve((await ask('pat', id)).id);
    expect(await state('pat')).toEqual([true, undefined]);
    expect((await deployments.detail(await actor('paula'), id)).additions.map((a) => a.requested)).toEqual([true]);

    await deployments.leave(await actor('pat'), id);

    expect(await members(id)).toEqual([]);
    await expect(ask('pat', id)).resolves.toMatchObject({ id: expect.any(Number) });
  });

  it('is not for people their organisation put on it, by name, team or whole organisation', async () => {
    const id = await createCanada();
    const paula = await actor('paula');
    const add = (target) => deployments.addAddition(paula, id, { organisationId: ids.Police, ...target });

    await add({ userId: ids.pat, requested: true });
    expect(await state('pat')).toEqual([false, 'added']);
    await add({ teamId: ids.Liaison });
    expect(await state('dan')).toEqual([false, 'team']);
    await add({ teamId: ids.Police });
    expect(await state('gina')).toEqual([false, 'organisation']);

    await expect(deployments.leave(await actor('pat'), id)).rejects.toMatchObject({ status: 403 });
    await expect(deployments.leave(await actor('fred'), id)).rejects.toMatchObject({ status: 404 });
  });

  it('stops being possible once an admin adds the person too', async () => {
    const id = await createCanada();
    const paula = await actor('paula');
    await approve((await ask('pat', id)).id);
    await deployments.addAddition(paula, id, { organisationId: ids.Police, userId: ids.pat });
    expect(await state('pat')).toEqual([false, 'added']);

    await approve((await ask('dan', id)).id);
    await deployments.addAddition(paula, id, { organisationId: ids.Police, teamId: ids.Liaison });
    expect(await state('dan')).toEqual([false, 'team']);
  });

  it('is for people who added themselves, until someone else adds them too', async () => {
    const id = await createCanada();
    const addGina = async (by) => deployments.addAddition(by, id, { organisationId: ids.Police, userId: ids.gina });
    await addGina(await actor('gina', true));
    expect(await state('gina')).toEqual([true, undefined]);
    await deployments.leave(await actor('gina'), id);
    expect(await members(id)).toEqual([]);
    await addGina(await actor('gina', true));
    await addGina(await actor('paula'));
    expect(await state('gina')).toEqual([false, 'added']);
    await expect(deployments.leave(await actor('gina'), id)).rejects.toMatchObject({ status: 403 });
  });
  it('lets a waiting request be withdrawn, only by its owner', async () => {
    const id = await createCanada();
    await ask('pat', id);
    await expect(joinRequests.withdraw(await actor('gina'), id, 'member')).rejects.toMatchObject({ status: 404 });
    await joinRequests.withdraw(await actor('pat'), id, 'member');
    expect(await joinRequests.listDecidable(await actor('paula'))).toEqual([]);

    await joinRequests.requestToJoin(await actor('fran'), id, 'organisation');
    await expect(joinRequests.withdraw(await actor('fred'), id, 'organisation')).rejects.toMatchObject({ status: 403 });
    await joinRequests.withdraw(await actor('fran'), id, 'organisation');
    expect(await joinRequests.listDecidable(await actor('paula'))).toEqual([]);
  });
});
