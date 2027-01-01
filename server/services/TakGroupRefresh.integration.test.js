/**
 * The TAK group refresh queue against a real Postgres: what the SQL queues, when it falls due and what the job removes,
 * and that a full group replace queues exactly the people it added or removed. Run explicitly, with the database on
 * localhost:15433.
 */
process.env.DB_HOST = process.env.DB_HOST || 'localhost';
process.env.DB_PORT = process.env.DB_PORT || '15433';
process.env.DB_USER = process.env.DB_USER || 'postgres';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'postgres123';
const DB_NAME = `refresh_test_${process.pid}_${Date.now()}`;
process.env.DB_NAME = DB_NAME;
process.env.DEVICE_MGMT_ENABLED = 'true';
process.env.TAK_GROUP_REFRESH_DELAY_SECONDS = '360';
process.env.AUTHENTIK_URL = 'http://authentik.invalid';

// Only Authentik is replaced: the group before the replace holds pks 101 and 102.
jest.mock('../utils/fetchWithTimeout', () => ({
  DEFAULT_FETCH_TIMEOUT_MS: 10000,
  fetchWithTimeout: jest.fn(async (url, options) => ({
    ok: true,
    status: 200,
    json: async () => (options.method === 'GET'
      ? { users_obj: [{ pk: 101, username: 'stays' }, { pk: 102, username: 'leaves' }] }
      : {})
  }))
}));

const path = require('path');
const {
  createThrowawayDatabase, dropThrowawayDatabase, runMigrationChain
} = require('../../database/testHelpers/throwawayDatabase');
const pool = require('../config/database');
const queue = require('./TakGroupRefreshQueue');
const TakGroupRefreshJob = require('./TakGroupRefreshJob');
const { replaceGroupMembers } = require('./OwnedGroupReconciler');

let setupPool;
const queued = async () =>
  (await pool.query('SELECT username FROM tak_group_refresh_queue ORDER BY username')).rows.map((r) => r.username);
// Microseconds on purpose: the job has to remove exactly the rows it sent.
const makeDue = () => pool.query("UPDATE tak_group_refresh_queue SET due_at = NOW() - INTERVAL '1.000123 seconds'");

beforeAll(async () => {
  setupPool = await createThrowawayDatabase(DB_NAME);
  await runMigrationChain(DB_NAME, path.resolve(__dirname, '../../database/migrations'));
  for (const [pk, username] of [[101, 'stays'], [102, 'leaves'], [103, 'joins']]) {
    await pool.query(
      'INSERT INTO users (authentik_user_id, username, email, first_name) VALUES ($1, $2, $3, $2)',
      [pk, username, `${username}@example.org`]
    );
  }
}, 120000);

afterAll(async () => {
  await pool.end();
  await dropThrowawayDatabase(setupPool, DB_NAME);
}, 60000);

beforeEach(() => pool.query('DELETE FROM tak_group_refresh_queue'));

it('queues a change once per person per minute, due after the delay', async () => {
  await queue.queueUsernames(['joins']);
  await queue.queueUsernames(['joins']);
  await queue.queueAuthentikUsers([101, '103', 999]);
  const { rows } = await pool.query(
    'SELECT username, EXTRACT(EPOCH FROM (due_at - NOW())) AS seconds FROM tak_group_refresh_queue ORDER BY username'
  );
  // Two rows for one person only if the calls straddled a minute boundary.
  expect([...new Set(rows.map((r) => r.username))]).toEqual(['joins', 'stays']);
  for (const row of rows) {
    expect(Number(row.seconds)).toBeGreaterThan(359);
    expect(Number(row.seconds)).toBeLessThanOrEqual(420);
  }
});

it('queues the people a full group replace added or removed, and nobody else', async () => {
  await replaceGroupMembers('group-uuid', [101, 103], {}, { dryRun: false });
  expect(await queued()).toEqual(['joins', 'leaves']);
});

it('sends nothing before the delay has passed, then sends and removes each row', async () => {
  const send = jest.fn();
  const job = new TakGroupRefreshJob({ takServerService: { refreshUserGroups: send } });
  await queue.queueUsernames(['joins', 'leaves']);

  await job.runOnce();
  expect(send).not.toHaveBeenCalled();

  await makeDue();
  await job.runOnce();
  expect(send.mock.calls[0][0].sort()).toEqual(['joins', 'leaves']);
  expect(await queued()).toEqual([]);
});

it('keeps a refused refresh and drops one that is too old', async () => {
  const job = new TakGroupRefreshJob({
    takServerService: { refreshUserGroups: jest.fn().mockRejectedValue(new Error('unreachable')) }
  });
  await queue.queueUsernames(['joins']);
  await makeDue();
  await job.runOnce();
  expect(await queued()).toEqual(['joins']);

  await pool.query("UPDATE tak_group_refresh_queue SET due_at = NOW() - INTERVAL '21 minutes'");
  await job.runOnce();
  expect(await queued()).toEqual([]);
});
