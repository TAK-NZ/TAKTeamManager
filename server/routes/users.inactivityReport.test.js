/**
 * GET /api/users/inactivity-report: who may download it (through the real permission registry and authorization
 * middleware) and what it sends.
 */
const express = require('express');
const request = require('supertest');

jest.mock('../services/InactivityService', () => ({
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
