/**
 * Route tests for the CloudTAK login session routes of `server/routes/deviceManagement.js`:
 * `GET /me/cloudtak-sessions` and `DELETE /me/cloudtak-sessions/:sessionId`.
 *
 * `authenticateToken` and `authorize` are stubbed, as in `deviceManagement.test.js`: the real
 * Permission_Registry entries are covered by the registry tests. `CloudTakSessionService` is
 * mocked at its static-method boundary (its own behaviour is in
 * `server/services/__tests__/CloudTakSessionService.test.js`); its error classes stay real
 * because the handlers branch on `error.name`.
 */
jest.mock('../../config/database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));

let mockUser = { id: 7, userId: 7, username: 'chris@example.test' };
jest.mock('../../middleware/auth', () => ({
  authenticateToken: (req, res, next) => {
    req.user = mockUser;
    next();
  }
}));
jest.mock('../../middleware/authorize', () => (req, res, next) => next());
jest.mock('../../middleware/requestContext', () => ({
  getLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() })
}));
jest.mock('../../services/EventPublisher', () => ({ publishOperation: jest.fn() }));
jest.mock('../../services/DeviceManagementService', () => ({
  listOwnDevices: jest.fn()
}));
jest.mock('../../services/CloudTakSessionService', () => {
  const actual = jest.requireActual('../../services/CloudTakSessionService');
  return Object.assign(
    { listSessions: jest.fn(), endSession: jest.fn() },
    {
      CloudTakUnavailableError: actual.CloudTakUnavailableError,
      CloudTakSessionNotFoundError: actual.CloudTakSessionNotFoundError,
      SESSION_ID_PATTERN: actual.SESSION_ID_PATTERN
    }
  );
});

const express = require('express');
const request = require('supertest');
const pool = require('../../config/database');
const CloudTakSessionService = require('../../services/CloudTakSessionService');

const { CloudTakUnavailableError, CloudTakSessionNotFoundError } = CloudTakSessionService;
const SESSION_ID = '0b2c4a8e-1f6d-4c52-9a7e-3d5b8c1e2f40';
const LIST_URL = '/api/device-management/me/cloudtak-sessions';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/device-management', require('../deviceManagement'));
  return app;
}

const originalFlag = process.env.CLOUDTAK_SESSIONS_ENABLED;

describe('CloudTAK login session routes', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    mockUser = { id: 7, userId: 7, username: 'chris@example.test' };
    process.env.CLOUDTAK_SESSIONS_ENABLED = 'true';
    CloudTakSessionService.listSessions.mockResolvedValue({ total: 1, page: 0, limit: 10, sessions: [{ id: SESSION_ID }] });
    CloudTakSessionService.endSession.mockResolvedValue(undefined);
    app = buildApp();
  });

  afterAll(() => {
    if (originalFlag === undefined) delete process.env.CLOUDTAK_SESSIONS_ENABLED;
    else process.env.CLOUDTAK_SESSIONS_ENABLED = originalFlag;
  });

  describe('with CLOUDTAK_SESSIONS_ENABLED not exactly "true"', () => {
    it.each([undefined, '', 'TRUE', '1', 'false', ' true '])('answers 404 on both routes for %p and never calls CloudTAK', async (value) => {
      if (value === undefined) delete process.env.CLOUDTAK_SESSIONS_ENABLED;
      else process.env.CLOUDTAK_SESSIONS_ENABLED = value;

      const list = await request(app).get(LIST_URL);
      const del = await request(app).delete(`${LIST_URL}/${SESSION_ID}`);

      expect(list.status).toBe(404);
      expect(del.status).toBe(404);
      expect(CloudTakSessionService.listSessions).not.toHaveBeenCalled();
      expect(CloudTakSessionService.endSession).not.toHaveBeenCalled();
    });

    it('does not depend on DEVICE_MGMT_ENABLED', async () => {
      delete process.env.DEVICE_MGMT_ENABLED;
      const res = await request(app).get(LIST_URL);
      expect(res.status).toBe(200);
    });
  });

  describe('GET /me/cloudtak-sessions', () => {
    it('lists the sessions of the caller, using req.user.username', async () => {
      const res = await request(app).get(`${LIST_URL}?page=1&limit=5`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ total: 1, page: 0, limit: 10, sessions: [{ id: SESSION_ID }] });
      expect(CloudTakSessionService.listSessions).toHaveBeenCalledWith('chris@example.test', { page: '1', limit: '5' });
    });

    it('takes no user name from the request, so a caller cannot name another person', async () => {
      await request(app).get(`${LIST_URL}?username=someone-else@example.test&user=x`);
      expect(CloudTakSessionService.listSessions).toHaveBeenCalledTimes(1);
      expect(CloudTakSessionService.listSessions.mock.calls[0][0]).toBe('chris@example.test');
      expect(JSON.stringify(CloudTakSessionService.listSessions.mock.calls[0])).not.toContain('someone-else');
    });

    it.each(['page=-1', 'page=x', 'limit=0', 'limit=51', 'limit=abc'])('answers 400 for %s without calling CloudTAK', async (query) => {
      const res = await request(app).get(`${LIST_URL}?${query}`);
      expect(res.status).toBe(400);
      expect(CloudTakSessionService.listSessions).not.toHaveBeenCalled();
    });

    it('answers 502 when CloudTAK cannot be used, without leaking why', async () => {
      CloudTakSessionService.listSessions.mockRejectedValue(new CloudTakUnavailableError('CloudTAK did not answer'));
      const res = await request(app).get(LIST_URL);
      expect(res.status).toBe(502);
      expect(res.body.error).toBe('CloudTAK did not answer');
    });

    it('answers 500 with a generic message for anything unexpected', async () => {
      CloudTakSessionService.listSessions.mockRejectedValue(new Error('boom: secret-token'));
      const res = await request(app).get(LIST_URL);
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain('secret-token');
    });
  });

  describe('DELETE /me/cloudtak-sessions/:sessionId', () => {
    it('ends the session of the caller and audits it with the session id only', async () => {
      const res = await request(app).delete(`${LIST_URL}/${SESSION_ID}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ended: true });
      expect(CloudTakSessionService.endSession).toHaveBeenCalledWith('chris@example.test', SESSION_ID);

      const [sql, params] = pool.query.mock.calls.at(-1);
      expect(sql).toMatch(/INSERT INTO audit_logs/);
      expect(params[0]).toBe(7);
      expect(params[1]).toBe('cloudtak_session.end');
      expect(params[2]).toBe('user');
      expect(params[3]).toBe(7);
      expect(JSON.parse(params[4])).toEqual({ sessionId: SESSION_ID });
    });

    it.each(['not-a-session', '123', '0b2c4a8e-1f6d-4c52-9a7e-3d5b8c1e2f4'])('answers 400 for the id %p without calling CloudTAK', async (id) => {
      const res = await request(app).delete(`${LIST_URL}/${id}`);
      expect(res.status).toBe(400);
      expect(CloudTakSessionService.endSession).not.toHaveBeenCalled();
    });

    it('answers 404 and writes no audit row when CloudTAK has no such session', async () => {
      CloudTakSessionService.endSession.mockRejectedValue(new CloudTakSessionNotFoundError());
      const res = await request(app).delete(`${LIST_URL}/${SESSION_ID}`);
      expect(res.status).toBe(404);
      expect(pool.query).not.toHaveBeenCalled();
    });

    it('answers 502 and writes no audit row when CloudTAK cannot be used', async () => {
      CloudTakSessionService.endSession.mockRejectedValue(new CloudTakUnavailableError('CloudTAK could not end the session'));
      const res = await request(app).delete(`${LIST_URL}/${SESSION_ID}`);
      expect(res.status).toBe(502);
      expect(pool.query).not.toHaveBeenCalled();
    });
  });
});
