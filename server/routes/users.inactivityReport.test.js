/**
 * GET /api/users/inactivity and /inactivity-report: who may read them (through the real permission registry and authorization
 * middleware) and what it sends.
 */
const express = require('express');
const request = require('supertest');

jest.mock('../services/InactivityService', () => ({
  list: jest.fn(),
  report: jest.fn(),
  REPORT_COLUMNS: ['username', 'first_name', 'suspend_on']
}));
jest.mock('../middleware/auth', () => ({
  authenticateToken: (req, _res, next) => {
    req.user = { userId: 1, is_global_manager: req.headers['x-test-global'] === 'true', isAdmin: false };
    next();
  }
}));
jest.mock('../config/database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }), connect: jest.fn() }));

const InactivityService = require('../services/InactivityService');
const usersRouter = require('./users');

const app = express();
app.use('/api/users', usersRouter);
const get = (global) => request(app).get('/api/users/inactivity-report').set('x-test-global', String(global));

beforeEach(() => InactivityService.report.mockReset());

it('is refused to anyone but a Global_Manager', async () => {
  const response = await get(false);
  expect(response.status).toBe(403);
  expect(InactivityService.report).not.toHaveBeenCalled();
});

it('downloads the report as CSV, with names that look like formulas escaped', async () => {
  InactivityService.report.mockResolvedValue({
    rows: [{ username: 'kiwi', first_name: '=HYPERLINK("x")', suspend_on: '2027-08-01' }]
  });
  const response = await get(true);
  expect(response.status).toBe(200);
  expect(response.headers['content-type']).toContain('text/csv');
  expect(response.headers['content-disposition']).toContain('inactive-accounts.csv');
  expect(response.text).toContain('username,first_name,suspend_on');
  expect(response.text).toContain(`"'=HYPERLINK(""x"")"`);
});

it('says why when the report would not be true', async () => {
  InactivityService.report.mockResolvedValue({ problems: ['Device management is off'] });
  const response = await get(true);
  expect(response.status).toBe(503);
  expect(response.body).toEqual({ error: 'Device management is off' });
});

describe('GET /api/users/inactivity', () => {
  const list = (global, query = '') => request(app).get(`/api/users/inactivity${query}`).set('x-test-global', String(global));
  const settings = { userDays: 365, adminDays: 183, reminderDays: [60, 30, 7] };
  const accounts = [{ username: 'one' }, { username: 'two' }, { username: 'three' }];

  beforeEach(() => {
    InactivityService.list.mockReset();
    delete process.env.INACTIVITY_SUSPENSION_ENABLED;
  });

  it('is refused to anyone but a Global_Manager', async () => {
    expect((await list(false)).status).toBe(403);
    expect(InactivityService.list).not.toHaveBeenCalled();
  });

  it('pages the accounts and says whether suspension is on', async () => {
    InactivityService.list.mockResolvedValue({ accounts, settings });
    const response = await list(true, '?page=2&pageSize=2');
    expect(response.body).toEqual({
      suspensionEnabled: false,
      settings,
      accounts: [{ username: 'three' }],
      pagination: { page: 2, pageSize: 2, total: 3 }
    });
    process.env.INACTIVITY_SUSPENSION_ENABLED = 'true';
    expect((await list(true)).body.suspensionEnabled).toBe(true);
  });

  it('says why when the list would not be true', async () => {
    InactivityService.list.mockResolvedValue({ problems: ['Device management is off'] });
    const response = await list(true);
    expect(response.status).toBe(503);
    expect(response.body.problems).toEqual(['Device management is off']);
  });
});
