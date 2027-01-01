/**
 * "Daily active" must not change when a Device is removed later.
 *
 * DeviceSync deletes a Device's row once it has no live certificate (revoked or expired). This runs the poller's own
 * activity writes, then DeviceSync's own delete, then reads GET /api/statistics, against a real Postgres. Run
 * explicitly, with the database on localhost:15433.
 */
process.env.DB_HOST = process.env.DB_HOST || 'localhost';
process.env.DB_PORT = process.env.DB_PORT || '15433';
process.env.DB_USER = process.env.DB_USER || 'postgres';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'postgres123';
const DB_NAME = `dau_test_${process.pid}_${Date.now()}`;
process.env.DB_NAME = DB_NAME;

jest.mock('../middleware/auth', () => ({
  authenticateToken: (req, _res, next) => {
    req.user = { id: 1, userId: 1, is_global_manager: true };
    next();
  }
}));
jest.mock('../middleware/authorize', () => (_req, _res, next) => next());

const path = require('path');
const express = require('express');
const request = require('supertest');
const {
  createThrowawayDatabase, dropThrowawayDatabase, runMigrationChain
} = require('../../database/testHelpers/throwawayDatabase');
const pool = require('../config/database');
const SubscriptionPoller = require('../services/SubscriptionPoller');
const DeviceSync = require('../services/DeviceSync');
const statisticsRouter = require('./statistics');

const app = express();
app.use('/api/statistics', statisticsRouter);

let setupPool;
let poller;

async function addDevice(username, clientUid, { teamDevice = false } = {}) {
  const { rows: [user] } = await pool.query(
    `INSERT INTO users (username, email, is_team_device) VALUES ($1, $2, $3) RETURNING id`,
    [username, teamDevice ? null : `${username}@example.org`, teamDevice]
  );
  await pool.query('INSERT INTO tak_devices (client_uid, user_id, cert_id) VALUES ($1, $2, $3)',
    [clientUid, user.id, user.id]);
}

/** What one poll writes about a connected Device. */
async function connected(clientUid) {
  await poller.recordDailyActivity([clientUid]);
  await poller.recordClientFamily([clientUid], clientUid, 'ATAK-CIV');
}

const today = async () => {
  const response = await request(app).get('/api/statistics?window=8');
  expect(response.status).toBe(200);
  const { dau_users: users, dau_team_devices: teamDevices } = response.body.series.at(-1);
  return { users, teamDevices };
};

beforeAll(async () => {
  setupPool = await createThrowawayDatabase(DB_NAME, 'statistics.deletedDevice.integration.test.js');
  runMigrationChain(DB_NAME, path.join(__dirname, '..', '..', 'database', 'migrations'));
  poller = new SubscriptionPoller({ takServerService: {}, pool });
}, 60000);

afterAll(async () => {
  await pool.end();
  await setupPool.end();
  await dropThrowawayDatabase(DB_NAME);
});

beforeEach(async () => {
  for (const table of ['client_daily_activity', 'device_daily_activity', 'tak_devices', 'users']) {
    await pool.query(`DELETE FROM ${table}`);
  }
});

it('still counts a person and a team device after DeviceSync removes their devices', async () => {
  await addDevice('kea', 'kea@example.org (Web)');
  await addDevice('hall-tablet', 'ANDROID-hall', { teamDevice: true });
  await connected('kea@example.org (Web)');
  await connected('ANDROID-hall');
  expect(await today()).toEqual({ users: 1, teamDevices: 1 });

  // Neither has a live certificate any more
  await new DeviceSync({ takServerService: {}, pool }).deleteStaleDevices([]);
  expect((await pool.query('SELECT 1 FROM tak_devices')).rows).toHaveLength(0);

  expect(await today()).toEqual({ users: 1, teamDevices: 1 });
});

it('keeps counting a team device whose account is deleted with it', async () => {
  await addDevice('hall-tablet', 'ANDROID-hall', { teamDevice: true });
  await connected('ANDROID-hall');
  await pool.query('DELETE FROM tak_devices');
  await pool.query('DELETE FROM users');
  expect(await today()).toEqual({ users: 0, teamDevices: 1 });
});

it('fills in the owner when a Device is matched to a user later the same day', async () => {
  await pool.query(`INSERT INTO tak_devices (client_uid, user_id, cert_id) VALUES ('ANDROID-new', NULL, 1)`);
  await poller.recordDailyActivity(['ANDROID-new']);
  await pool.query(`INSERT INTO users (username, email) VALUES ('kea', 'kea@example.org')`);
  await pool.query(`UPDATE tak_devices SET user_id = (SELECT id FROM users WHERE username = 'kea')`);
  await poller.recordDailyActivity(['ANDROID-new']);
  await pool.query('DELETE FROM tak_devices');
  expect(await today()).toEqual({ users: 1, teamDevices: 0 });
});

it('counts a person once, however many of their records say they were active', async () => {
  await addDevice('kea', 'ANDROID-one');
  await pool.query(
    'INSERT INTO tak_devices (client_uid, user_id, cert_id) SELECT $1, id, 999 FROM users WHERE username = $2',
    ['ANDROID-two', 'kea']);
  await connected('ANDROID-one');
  await connected('ANDROID-two');
  expect(await today()).toEqual({ users: 1, teamDevices: 0 });
});

describe('the migration that fills in history already lost', () => {
  const migrations = path.join(__dirname, '..', '..', 'database', 'migrations');

  it('recovers the owner from the Device, the client mix or the CloudTAK certificate name', async () => {
    runMigrationChain(DB_NAME, migrations, { direction: 'down', count: 1 });
    const add = async (username, teamDevice = false) => (await pool.query(
      `INSERT INTO users (username, email, is_team_device) VALUES ($1, $2, $3) RETURNING id`,
      [username, `${username}@example.org`, teamDevice])).rows[0].id;
    const present = await add('present');
    const mixed = await add('mixed', true);
    const named = await add('named');
    await pool.query(`INSERT INTO tak_devices (client_uid, user_id, cert_id) VALUES ('ANDROID-present', $1, 1)`,
      [present]);
    await pool.query(`INSERT INTO client_daily_activity (day, client_uid, family, user_id)
                      VALUES ('2026-01-02', 'ANDROID-gone', 'atak', $1)`, [mixed]);
    // The last two cannot be answered: a data feed's certificate, and a phone nothing recorded an owner for
    await pool.query(`INSERT INTO device_daily_activity (day, client_uid) VALUES
      ('2026-01-01', 'ANDROID-present'), ('2026-01-01', 'ANDROID-gone'), ('2026-01-01', 'Named@example.org (ETL)'),
      ('2026-01-01', 'Flood gauges (ETL)'), ('2026-01-01', 'ANDROID-unknown')`);

    runMigrationChain(DB_NAME, migrations);

    const { rows } = await pool.query('SELECT client_uid, user_id, is_team_device FROM device_daily_activity');
    expect(Object.fromEntries(rows.map((r) => [r.client_uid, [r.user_id, r.is_team_device]]))).toEqual({
      'ANDROID-present': [present, false],
      'ANDROID-gone': [mixed, true],
      'Named@example.org (ETL)': [named, false],
      'Flood gauges (ETL)': [null, null],
      'ANDROID-unknown': [null, null]
    });
  }, 60000);
});

it('still counts activity that only the device table recorded', async () => {
  await addDevice('kea', 'ANDROID-one');
  await poller.recordDailyActivity(['ANDROID-one']);
  expect(await today()).toEqual({ users: 1, teamDevices: 0 });
});
