/**
 * A full group write against a real Postgres: accounts recorded as orphaned are not sent to Authentik, however many
 * there are. Authentik allows only a few unknown ids before a group write is abandoned, so sending them used to fail
 * groups after each restart. Run explicitly, with the database on localhost:15433.
 */
process.env.DB_HOST = process.env.DB_HOST || 'localhost';
process.env.DB_PORT = process.env.DB_PORT || '15433';
process.env.DB_USER = process.env.DB_USER || 'postgres';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'postgres123';
const DB_NAME = `orphaned_test_${process.pid}_${Date.now()}`;
process.env.DB_NAME = DB_NAME;
process.env.AUTHENTIK_URL = 'http://authentik.invalid';

// Authentik: pks 1 and 2 exist; anything from 100 up does not, and it names one unknown pk per refused write.
const mockWrites = [];
jest.mock('../utils/fetchWithTimeout', () => ({
  DEFAULT_FETCH_TIMEOUT_MS: 10000,
  fetchWithTimeout: jest.fn(async (url, options) => {
    const user = url.match(/\/core\/users\/(\d+)\//);
    if (user) return Number(user[1]) >= 100 ? { ok: false, status: 404 } : { ok: true, status: 200 };
    if (options.method === 'GET') return { ok: true, status: 200, json: async () => ({ users_obj: [] }) };
    const { users } = JSON.parse(options.body);
    mockWrites.push(users);
    const unknown = users.find((pk) => pk >= 100);
    if (unknown === undefined) return { ok: true, status: 200 };
    const body = JSON.stringify({ users: [`Invalid pk "${unknown}" - object does not exist.`] });
    return { ok: false, status: 400, statusText: 'Bad Request', text: async () => body };
  })
}));

const path = require('path');
const {
  createThrowawayDatabase, dropThrowawayDatabase, runMigrationChain
} = require('../../database/testHelpers/throwawayDatabase');
const pool = require('../config/database');
const { replaceGroupMembers, desiredBchReadMembers } = require('./OwnedGroupReconciler');

let setupPool;

beforeAll(async () => {
  setupPool = await createThrowawayDatabase(DB_NAME);
  await runMigrationChain(DB_NAME, path.resolve(__dirname, '../../database/migrations'));
  const insert = (pk, status) => pool.query(
    'INSERT INTO users (authentik_user_id, username, email, first_name, account_status) VALUES ($1, $2, $3, $2, $4)',
    [pk, `u${pk}`, `u${pk}@example.org`, status]
  );
  await insert(1, 'active');
  await insert(2, 'suspended');
  for (let pk = 100; pk < 116; pk += 1) await insert(pk, 'orphaned');
}, 120000);

afterAll(async () => {
  await pool.end();
  await dropThrowawayDatabase(setupPool, DB_NAME);
}, 60000);

it('writes an everyone group in one request, with 16 orphaned records on file', async () => {
  const desired = await desiredBchReadMembers(0);
  expect(desired).toHaveLength(18);
  await replaceGroupMembers('group-uuid', desired, {}, { dryRun: false });
  expect(mockWrites.map((users) => [...users].sort((a, b) => a - b))).toEqual([[1, 2]]);
});
