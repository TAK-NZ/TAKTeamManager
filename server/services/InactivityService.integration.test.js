/**
 * The inactive-account rules against a real Postgres: which accounts the query returns and which activity it counts.
 * The mocked tests cannot see the SQL. Run explicitly, with the database on localhost:15433.
 */
process.env.DB_HOST = process.env.DB_HOST || 'localhost';
process.env.DB_PORT = process.env.DB_PORT || '15433';
process.env.DB_USER = process.env.DB_USER || 'postgres';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'postgres123';
const DB_NAME = `inactivity_test_${process.pid}_${Date.now()}`;
process.env.DB_NAME = DB_NAME;
process.env.DEVICE_MGMT_ENABLED = 'true';
process.env.AUTHENTIK_SYNC_IGNORED_USERNAME_PREFIXES = 'svc-';
process.env.INACTIVITY_SUSPEND_AFTER_DAYS = '365';
process.env.INACTIVITY_ADMIN_SUSPEND_AFTER_DAYS = '183';
process.env.INACTIVITY_REMINDER_DAYS = '60,30,7';

const path = require('path');
const {
  createThrowawayDatabase, dropThrowawayDatabase, runMigrationChain
} = require('../../database/testHelpers/throwawayDatabase');
const pool = require('../config/database');
const InactivityService = require('./InactivityService');
const AccountLifecycleService = require('./AccountLifecycleService');
const { recordHeartbeat, HEARTBEATS } = require('./jobHeartbeat');

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (n) => new Date(Date.now() - n * DAY_MS);

let setupPool;
let nextPk = 1000;

async function addAccount(username, {
  created = 800, login = null, admin = false, status = 'active', teamDevice = false, devices = [], reactivated = null
} = {}) {
  const pk = nextPk++;
  const { rows: [user] } = await pool.query(
    `INSERT INTO users (authentik_user_id, username, email, first_name, account_status, is_team_device, created_at, reactivated_at)
     VALUES ($1, $2, $3, $2, $4, $5, $6, $7) RETURNING id`,
    [pk, username, teamDevice ? null : `${username}@example.org`, status, teamDevice, daysAgo(created),
      reactivated === null ? null : daysAgo(reactivated)]
  );
  await pool.query(
    `INSERT INTO user_cache (authentik_id, username, email, last_login, is_admin, is_team_device)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [String(pk), username, teamDevice ? null : `${username}@example.org`, login === null ? null : daysAgo(login),
      admin, teamDevice]
  );
  for (const [index, device] of devices.entries()) {
    await pool.query(
      `INSERT INTO tak_devices (client_uid, user_id, cert_id, last_seen_at, connected) VALUES ($1, $2, $3, $4, $5)`,
      [device.uid, user.id, pk * 10 + index, device.seen === undefined ? null : daysAgo(device.seen),
        device.connected === true]
    );
  }
  return user.id;
}

beforeAll(async () => {
  setupPool = await createThrowawayDatabase(DB_NAME, 'InactivityService.integration.test.js');
  runMigrationChain(DB_NAME, path.join(__dirname, '..', '..', 'database', 'migrations'));
}, 60000);

afterAll(async () => {
  await pool.end();
  await setupPool.end();
  await dropThrowawayDatabase(DB_NAME);
});

beforeEach(async () => {
  await pool.query('DELETE FROM inactivity_notices');
  await pool.query('DELETE FROM tak_devices');
  await pool.query('DELETE FROM team_memberships');
  await pool.query('DELETE FROM users');
  await pool.query('DELETE FROM user_cache');
  await pool.query('DELETE FROM job_heartbeats');
});

async function current() {
  await recordHeartbeat(HEARTBEATS.AUTHENTIK_SYNC);
  await recordHeartbeat(HEARTBEATS.SUBSCRIPTION_POLL);
}

const usernames = (report) => report.rows.map((row) => row.username).sort();

describe('InactivityService.report', () => {
  it('refuses to report on data that has stopped updating', async () => {
    expect((await InactivityService.report()).problems).toHaveLength(2);
    await recordHeartbeat(HEARTBEATS.AUTHENTIK_SYNC);
    expect((await InactivityService.report()).problems).toEqual([
      'The TAK Server connection poll has not succeeded in the last 2 hours'
    ]);
    await pool.query(`UPDATE job_heartbeats SET last_success_at = now() - interval '3 hours'`);
    expect((await InactivityService.report()).problems).toHaveLength(2);
  });

  it('counts sign-ins, device connections, creation and unsuspension as activity', async () => {
    await current();
    await addAccount('old-login', { login: 400 });
    await addAccount('recent-login', { login: 10 });
    await addAccount('recent-device', { login: 400, devices: [{ uid: 'ANDROID-1', seen: 10 }] });
    await addAccount('connected-now', { login: 400, devices: [{ uid: 'ANDROID-2', seen: 400, connected: true }] });
    await addAccount('new-never-signed-in', { created: 10 });
    await addAccount('just-unsuspended', { login: 400, reactivated: 1 });
    expect(usernames(await InactivityService.report())).toEqual(['old-login']);
  });

  it('does not let a recently made record hide old activity: the record date only stands in when there is nothing else', async () => {
    await current();
    await addAccount('old-login-new-record', { created: 10, login: 400 });
    await addAccount('old-device-new-record', { created: 10, devices: [{ uid: 'ANDROID-3', seen: 400 }] });
    await addAccount('never-used-old-record', { created: 400 });
    await addAccount('never-used-new-record', { created: 10 });
    expect(usernames(await InactivityService.report()))
      .toEqual(['never-used-old-record', 'old-device-new-record', 'old-login-new-record']);
  });

  it('counts an (ETL) certificate only when it is named after the person', async () => {
    await current();
    await addAccount('feed-owner', { login: 400, devices: [{ uid: 'Flood Gauges (ETL)', seen: 0, connected: true }] });
    await addAccount('web-person', { login: 400, devices: [{ uid: 'web-person (ETL)', seen: 1 }] });
    expect(usernames(await InactivityService.report())).toEqual(['feed-owner']);
  });

  it('names days in the deployment time zone, as the emails do', async () => {
    await current();
    const id = await addAccount('member', { login: 400 });
    // 11:30 UTC on 1 March is already 2 March in New Zealand
    await pool.query(`UPDATE user_cache SET last_login = '2025-03-01 11:30:00' WHERE username = 'member'`);
    await pool.query(`UPDATE users SET created_at = '2024-01-01' WHERE id = $1`, [id]);
    expect((await InactivityService.report()).rows[0]).toMatchObject({ last_sign_in: '2025-03-02' });
  });

  it('leaves out team devices, service accounts and accounts that are not active', async () => {
    await current();
    await addAccount('a-device', { teamDevice: true });
    await addAccount('svc-feed', { login: 400 });
    await addAccount('already-suspended', { login: 400, status: 'suspended' });
    await addAccount('gone', { login: 400, status: 'orphaned' });
    expect((await InactivityService.report()).rows).toEqual([]);
  });

  it('gives team admins and Global Managers the shorter limit, and protects the last Global Manager', async () => {
    await current();
    await addAccount('member', { login: 200 });
    const adminId = await addAccount('team-admin', { login: 200 });
    const { rows: [team] } = await pool.query(`INSERT INTO teams (name) VALUES ('Team A') RETURNING id`);
    await pool.query(`INSERT INTO team_memberships (user_id, team_id, role) VALUES ($1, $2, 'admin')`,
      [adminId, team.id]);
    await addAccount('only-global', { login: 200, admin: true });

    const report = await InactivityService.report();
    expect(usernames(report)).toEqual(['only-global', 'team-admin']);
    expect(report.rows.find((r) => r.username === 'team-admin'))
      .toMatchObject({ role: 'Team admin', team: 'Team A', limit_days: 183, note: '' });
    expect(report.rows.find((r) => r.username === 'only-global'))
      .toMatchObject({ suspend_on: '', note: 'Last Global Manager: never suspended' });
  });
});

describe('InactivityService.run', () => {
  const sent = [];
  let failFor = null;
  const mailer = {
    sendEmail: async (to, template, variables) => {
      if (to === failFor) throw new Error('SMTP is down');
      sent.push({ to, template, variables });
    }
  };
  const run = (now) => InactivityService.run({ mailer, now });
  /** Heartbeats are written with the database clock; move them to the pretend time. */
  const currentAt = async (now) => {
    await current();
    await pool.query('UPDATE job_heartbeats SET last_success_at = $1', [now]);
  };
  const later = (days) => new Date(Date.now() + days * DAY_MS);
  const notices = async () => (await pool.query('SELECT user_id, last_tier FROM inactivity_notices')).rows;

  beforeEach(() => {
    sent.length = 0;
    failFor = null;
  });

  it('sends the three reminders once each, and tells the team admin with the second', async () => {
    const adminId = await addAccount('boss', { login: 1 });
    const memberId = await addAccount('member', { login: 400 });
    const { rows: [parent] } = await pool.query(`INSERT INTO teams (name) VALUES ('Parent') RETURNING id`);
    const { rows: [child] } = await pool.query(
      `INSERT INTO teams (name, parent_team_id) VALUES ('<Child>', $1) RETURNING id`, [parent.id]);
    await pool.query(`INSERT INTO team_memberships (user_id, team_id, role) VALUES ($1, $2, 'admin')`,
      [adminId, parent.id]);
    await pool.query(`INSERT INTO team_memberships (user_id, team_id, role) VALUES ($1, $2, 'member')`,
      [memberId, child.id]);

    for (const day of [0, 1, 30, 31, 53, 54]) {
      await currentAt(later(day));
      // The admin keeps signing in
      await pool.query(`UPDATE user_cache SET last_login = $1 WHERE username = 'boss'`, [later(day)]);
      await run(later(day));
    }

    expect(sent.map((m) => [m.to, m.template])).toEqual([
      ['member@example.org', 'inactivity_reminder'],
      ['member@example.org', 'inactivity_reminder'],
      ['boss@example.org', 'inactivity_admin_notice'],
      ['member@example.org', 'inactivity_reminder']
    ]);
    expect(sent[2].variables.account_list).toContain('member (member), &lt;Child&gt;, to be suspended on ');
    expect(await notices()).toEqual([{ user_id: memberId, last_tier: 7 }]);
  });

  it('keeps no notice for a reminder that could not be sent, and tries again', async () => {
    await addAccount('member', { login: 400 });
    failFor = 'member@example.org';
    await current();
    expect(await run()).toEqual({ reminded: 0, suspended: 0, failed: 1 });
    expect(await notices()).toEqual([]);
    failFor = null;
    expect(await run()).toEqual({ reminded: 1, suspended: 0, failed: 0 });
  });

  it('forgets the notice once the person signs in or connects', async () => {
    await addAccount('member', { login: 400 });
    await current();
    await run();
    await pool.query(`UPDATE user_cache SET last_login = now()`);
    await run();
    expect(await notices()).toEqual([]);
  });

  it('sends nothing when the data is not current', async () => {
    await addAccount('member', { login: 400 });
    expect((await run()).skipped).toHaveLength(2);
    expect(sent).toEqual([]);
  });

  it('uses the seeded templates, with every placeholder filled', async () => {
    await addAccount('member', { login: 400 });
    await current();
    await run();
    const { rows } = await pool.query(
      `SELECT subject_template, body_template FROM email_templates WHERE template_key = 'inactivity_reminder'`);
    const placeholders = (rows[0].subject_template + rows[0].body_template).match(/\{\{\w+\}\}/g);
    expect(placeholders.map((p) => p.slice(2, -2)).filter((name) => !sent[0].variables[name])).toEqual([]);
  });
});

describe('InactivityService.run suspending', () => {
  const mailer = { sendEmail: async () => {} };
  const later = (days) => new Date(Date.now() + days * DAY_MS);
  const runAt = async (days) => {
    await current();
    await pool.query('UPDATE job_heartbeats SET last_success_at = $1', [later(days)]);
    return InactivityService.run({ mailer, now: later(days) });
  };
  const status = async (id) => (await pool.query('SELECT account_status FROM users WHERE id = $1', [id])).rows[0].account_status;

  beforeAll(() => {
    // Suspension calls Authentik after it commits; there is none here
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ results: [], pagination: {} }) });
  });

  it('suspends on the date, audits why, and does not suspend again after an unsuspend', async () => {
    const id = await addAccount('member', { login: 400 });
    for (const day of [0, 30, 53]) await runAt(day);
    expect(await status(id)).toBe('active');

    expect(await runAt(61)).toMatchObject({ suspended: 1, failed: 0 });
    expect(await status(id)).toBe('suspended');
    const audit = await pool.query(
      `SELECT user_id FROM audit_logs WHERE action = 'user.inactivity_suspended' AND resource_id = $1`, [id]);
    expect(audit.rows).toEqual([{ user_id: null }]);
    const revoke = await pool.query(`SELECT 1 FROM sync_operations WHERE operation_type = 'revoke_tak_certificates'`);
    expect(revoke.rows).toHaveLength(1);

    await AccountLifecycleService.unsuspendAccount(id, { userId: null });
    expect(await runAt(62)).toEqual({ reminded: 0, suspended: 0, failed: 0 });
    expect(await status(id)).toBe('active');
  });

  it('suspends nobody on the first run, however long they have been inactive', async () => {
    const id = await addAccount('long-gone', { login: 3000, created: 4000 });
    expect(await runAt(0)).toEqual({ reminded: 1, suspended: 0, failed: 0 });
    expect(await status(id)).toBe('active');
  });

  it('never suspends the last Global Manager', async () => {
    const first = await addAccount('global-one', { login: 400, admin: true });
    const second = await addAccount('global-two', { login: 400, admin: true });
    for (const day of [0, 30, 53, 61, 62]) await runAt(day);
    expect([await status(first), await status(second)].sort()).toEqual(['active', 'suspended']);
  });
});
