/**
 * Route tests for an administrator's view of a managed user's CloudTAK login sessions, and the Lost device action, in
 * `server/routes/deviceManagement.js`:
 *
 *   GET    /users/:userId/cloudtak-sessions
 *   DELETE /users/:userId/cloudtak-sessions/:sessionId
 *   POST   /users/:userId/lost-device
 *
 * `authenticateToken` and `authorize` are stubbed, as in the neighbouring route tests: the real registry entries and the
 * row-scoped resolvers are covered by `permissions.registry.*` and `authorize.managedSessions.test.js`. The services
 * are mocked at their static-method boundary; their error classes stay real because the handlers branch on
 * `error.name`/`instanceof`.
 */
jest.mock('../../config/database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));
let mockUser = { id: 'a-1', userId: 7, username: 'admin@example.test', is_global_manager: false };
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
  listOwnDevices: jest.fn(),
  assertManagedUser: jest.fn(),
  assertCanRevokeManaged: jest.fn()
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
jest.mock('../../services/UserSessionService', () => ({ getTarget: jest.fn() }));
jest.mock('../../services/LostDeviceService', () => {
  const actual = jest.requireActual('../../services/LostDeviceService');
  return Object.assign({ run: jest.fn() }, {
    LostDeviceError: actual.LostDeviceError,
    STEP_ORDER: actual.STEP_ORDER
  });
});

const express = require('express');
const request = require('supertest');
const pool = require('../../config/database');
const DeviceManagementService = require('../../services/DeviceManagementService');
const CloudTakSessionService = require('../../services/CloudTakSessionService');
const UserSessionService = require('../../services/UserSessionService');
const LostDeviceService = require('../../services/LostDeviceService');
const { CloudTakUnavailableError, CloudTakSessionNotFoundError } = CloudTakSessionService;
const { LostDeviceError } = LostDeviceService;

const SESSION_ID = '0b2c4a8e-1f6d-4c52-9a7e-3d5b8c1e2f40';
const SESSIONS_URL = '/api/device-management/users/42/cloudtak-sessions';
const LOST_URL = '/api/device-management/users/42/lost-device';
const notManaged = () => Object.assign(new Error('You can only view devices for users you directly manage.'), { name: 'NotManagedUserError' });

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/device-management', require('../deviceManagement'));
  return app;
}

const saved = {
  sessions: process.env.CLOUDTAK_SESSIONS_ENABLED,
  device: process.env.DEVICE_MGMT_ENABLED,
  revoke: process.env.DEVICE_MGMT_REVOKE_ENABLED
};
function restore(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

describe('managed user CloudTAK login session routes and Lost device', () => {
  let app;
  beforeEach(() => {
    jest.clearAllMocks();
    mockUser = { id: 'a-1', userId: 7, username: 'admin@example.test', is_global_manager: false };
    process.env.CLOUDTAK_SESSIONS_ENABLED = 'true';
    process.env.DEVICE_MGMT_ENABLED = 'true';
    process.env.DEVICE_MGMT_REVOKE_ENABLED = 'true';
    DeviceManagementService.assertManagedUser.mockResolvedValue(undefined);
    DeviceManagementService.assertCanRevokeManaged.mockResolvedValue({});
    UserSessionService.getTarget.mockResolvedValue({ id: 42, username: 'pat' });
    CloudTakSessionService.listSessions.mockResolvedValue({ total: 1, page: 0, limit: 10, sessions: [{ id: SESSION_ID }] });
    CloudTakSessionService.endSession.mockResolvedValue(undefined);
    LostDeviceService.run.mockResolvedValue({ status: 'completed', userId: 42, steps: { authentik: { status: 'ok', ended: 1 } } });
    app = buildApp();
  });
  afterAll(() => {
    restore('CLOUDTAK_SESSIONS_ENABLED', saved.sessions);
    restore('DEVICE_MGMT_ENABLED', saved.device);
    restore('DEVICE_MGMT_REVOKE_ENABLED', saved.revoke);
  });

  describe('with CLOUDTAK_SESSIONS_ENABLED not exactly "true"', () => {
    it.each([undefined, '', 'TRUE', '1', 'false', ' true '])('answers 404 on both session routes for %p and never calls CloudTAK or reads the user', async (value) => {
      if (value === undefined) delete process.env.CLOUDTAK_SESSIONS_ENABLED;
      else process.env.CLOUDTAK_SESSIONS_ENABLED = value;
      const list = await request(app).get(SESSIONS_URL);
      const del = await request(app).delete(`${SESSIONS_URL}/${SESSION_ID}`);
      expect(list.status).toBe(404);
      expect(del.status).toBe(404);
      expect(CloudTakSessionService.listSessions).not.toHaveBeenCalled();
      expect(CloudTakSessionService.endSession).not.toHaveBeenCalled();
      expect(UserSessionService.getTarget).not.toHaveBeenCalled();
      expect(DeviceManagementService.assertManagedUser).not.toHaveBeenCalled();
    });
  });

  describe('GET /users/:userId/cloudtak-sessions', () => {
    it('lists the sessions of the managed user, using the username read from the database', async () => {
      const res = await request(app).get(`${SESSIONS_URL}?page=1&limit=5`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ total: 1, page: 0, limit: 10, sessions: [{ id: SESSION_ID }] });
      expect(UserSessionService.getTarget).toHaveBeenCalledWith('42');
      expect(CloudTakSessionService.listSessions).toHaveBeenCalledWith('pat', { page: '1', limit: '5' });
    });

    it('never takes the username from the request', async () => {
      await request(app).get(`${SESSIONS_URL}?username=someone-else&user=x`);
      expect(JSON.stringify(CloudTakSessionService.listSessions.mock.calls)).not.toContain('someone-else');
      expect(CloudTakSessionService.listSessions.mock.calls[0][0]).toBe('pat');
    });

    it('denies a user the administrator does not manage BEFORE any CloudTAK call or user read', async () => {
      DeviceManagementService.assertManagedUser.mockRejectedValue(notManaged());
      const res = await request(app).get(SESSIONS_URL);
      expect(res.status).toBe(403);
      expect(DeviceManagementService.assertManagedUser).toHaveBeenCalledWith(mockUser, '42');
      expect(UserSessionService.getTarget).not.toHaveBeenCalled();
      expect(CloudTakSessionService.listSessions).not.toHaveBeenCalled();
    });

    it('asks who is managed before it calls CloudTAK', async () => {
      await request(app).get(SESSIONS_URL);
      expect(DeviceManagementService.assertManagedUser.mock.invocationCallOrder[0])
        .toBeLessThan(CloudTakSessionService.listSessions.mock.invocationCallOrder[0]);
    });

    it.each(['/users/abc/cloudtak-sessions', '/users/1.5/cloudtak-sessions'])('answers 400 for the user id in %s', async (path) => {
      const res = await request(app).get(`/api/device-management${path}`);
      expect(res.status).toBe(400);
      expect(CloudTakSessionService.listSessions).not.toHaveBeenCalled();
    });

    it.each(['page=-1', 'page=x', 'limit=0', 'limit=51'])('answers 400 for %s', async (query) => {
      const res = await request(app).get(`${SESSIONS_URL}?${query}`);
      expect(res.status).toBe(400);
      expect(CloudTakSessionService.listSessions).not.toHaveBeenCalled();
    });

    it('answers 404 when the user row is gone', async () => {
      UserSessionService.getTarget.mockResolvedValue(null);
      const res = await request(app).get(SESSIONS_URL);
      expect(res.status).toBe(404);
      expect(CloudTakSessionService.listSessions).not.toHaveBeenCalled();
    });

    it('answers 502 when CloudTAK cannot be used, without leaking why', async () => {
      CloudTakSessionService.listSessions.mockRejectedValue(new CloudTakUnavailableError('CloudTAK did not answer'));
      const res = await request(app).get(SESSIONS_URL);
      expect(res.status).toBe(502);
      expect(res.body.error).toBe('CloudTAK did not answer');
    });

    it('answers 500 with a generic message for anything unexpected', async () => {
      CloudTakSessionService.listSessions.mockRejectedValue(new Error('boom: secret-token'));
      const res = await request(app).get(SESSIONS_URL);
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain('secret-token');
    });
  });

  describe('DELETE /users/:userId/cloudtak-sessions/:sessionId', () => {
    it('ends the session of the managed user and audits it with the target user id and session id only', async () => {
      const res = await request(app).delete(`${SESSIONS_URL}/${SESSION_ID}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ended: true });
      expect(CloudTakSessionService.endSession).toHaveBeenCalledWith('pat', SESSION_ID);
      const [sql, params] = pool.query.mock.calls.at(-1);
      expect(sql).toMatch(/INSERT INTO audit_logs/);
      expect(params[0]).toBe(7);
      expect(params[1]).toBe('cloudtak_session.end');
      expect(params[2]).toBe('user');
      expect(params[3]).toBe(42);
      expect(JSON.parse(params[4])).toEqual({ sessionId: SESSION_ID, targetUserId: 42 });
    });

    it('denies a user the administrator does not manage BEFORE any CloudTAK call, and audits nothing', async () => {
      DeviceManagementService.assertManagedUser.mockRejectedValue(notManaged());
      const res = await request(app).delete(`${SESSIONS_URL}/${SESSION_ID}`);
      expect(res.status).toBe(403);
      expect(CloudTakSessionService.endSession).not.toHaveBeenCalled();
      expect(pool.query).not.toHaveBeenCalled();
    });

    it.each(['not-a-session', '123', '0b2c4a8e-1f6d-4c52-9a7e-3d5b8c1e2f4'])('answers 400 for the id %p without calling CloudTAK', async (id) => {
      const res = await request(app).delete(`${SESSIONS_URL}/${id}`);
      expect(res.status).toBe(400);
      expect(CloudTakSessionService.endSession).not.toHaveBeenCalled();
    });

    it('answers 404 and writes no audit row when CloudTAK has no such session', async () => {
      CloudTakSessionService.endSession.mockRejectedValue(new CloudTakSessionNotFoundError());
      const res = await request(app).delete(`${SESSIONS_URL}/${SESSION_ID}`);
      expect(res.status).toBe(404);
      expect(pool.query).not.toHaveBeenCalled();
    });

    it('answers 502 and writes no audit row when CloudTAK cannot be used', async () => {
      CloudTakSessionService.endSession.mockRejectedValue(new CloudTakUnavailableError('CloudTAK could not end the session'));
      const res = await request(app).delete(`${SESSIONS_URL}/${SESSION_ID}`);
      expect(res.status).toBe(502);
      expect(pool.query).not.toHaveBeenCalled();
    });
  });

  describe('POST /users/:userId/lost-device', () => {
    it('answers 404 when device management is off, and does nothing', async () => {
      delete process.env.DEVICE_MGMT_ENABLED;
      const res = await request(app).post(LOST_URL).send({ confirmation: 'pat' });
      expect(res.status).toBe(404);
      expect(LostDeviceService.run).not.toHaveBeenCalled();
      expect(DeviceManagementService.assertManagedUser).not.toHaveBeenCalled();
    });

    it('does not depend on CLOUDTAK_SESSIONS_ENABLED: the Authentik sign-out and the revoke still make sense', async () => {
      delete process.env.CLOUDTAK_SESSIONS_ENABLED;
      const res = await request(app).post(LOST_URL).send({ confirmation: 'pat' });
      expect(res.status).toBe(200);
      expect(LostDeviceService.run).toHaveBeenCalledTimes(1);
    });

    it('runs the action for a managed user and returns the per-step result', async () => {
      const res = await request(app).post(LOST_URL).send({ confirmation: 'pat' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'completed', userId: 42, steps: { authentik: { status: 'ok', ended: 1 } } });
      expect(DeviceManagementService.assertManagedUser).toHaveBeenCalledWith(mockUser, '42');
      expect(LostDeviceService.run).toHaveBeenCalledWith(
        '42', mockUser, { confirmation: 'pat', clientUid: undefined, sessionId: undefined, steps: undefined }
      );
    });

    it('denies an unmanaged user before the action runs', async () => {
      DeviceManagementService.assertManagedUser.mockRejectedValue(notManaged());
      const res = await request(app).post(LOST_URL).send({ confirmation: 'pat' });
      expect(res.status).toBe(403);
      expect(LostDeviceService.run).not.toHaveBeenCalled();
    });

    it('with a certificate: checks both legs, then the arming gate, then runs', async () => {
      const res = await request(app).post(LOST_URL).send({ confirmation: 'pat', clientUid: 'ANDROID-abc' });
      expect(res.status).toBe(200);
      expect(DeviceManagementService.assertCanRevokeManaged).toHaveBeenCalledWith(mockUser, '42', 'ANDROID-abc');
      expect(LostDeviceService.run.mock.calls[0][2]).toMatchObject({ clientUid: 'ANDROID-abc' });
    });

    it('answers 403 naming the capability when revocation is disarmed, and runs nothing (not even the sign-out)', async () => {
      delete process.env.DEVICE_MGMT_REVOKE_ENABLED;
      const res = await request(app).post(LOST_URL).send({ confirmation: 'pat', clientUid: 'ANDROID-abc' });
      expect(res.status).toBe(403);
      expect(res.body.capability).toBe('DEVICE_MGMT_REVOKE_ENABLED');
      expect(LostDeviceService.run).not.toHaveBeenCalled();
    });

    it('does not need the revoke flag when no certificate is chosen', async () => {
      delete process.env.DEVICE_MGMT_REVOKE_ENABLED;
      const res = await request(app).post(LOST_URL).send({ confirmation: 'pat' });
      expect(res.status).toBe(200);
    });

    it('a CloudTAK certificate is refused with 409 before any step', async () => {
      DeviceManagementService.assertCanRevokeManaged.mockRejectedValue(
        Object.assign(new Error('A CloudTAK certificate cannot be revoked'), { name: 'DeviceNotRevocableError' })
      );
      const res = await request(app).post(LOST_URL).send({ confirmation: 'pat', clientUid: 'pat (Web)' });
      expect(res.status).toBe(409);
      expect(LostDeviceService.run).not.toHaveBeenCalled();
    });

    it('a device that is not the target\'s is refused with 403', async () => {
      DeviceManagementService.assertCanRevokeManaged.mockRejectedValue(
        Object.assign(new Error('not yours'), { name: 'DeviceNotOwnedError' })
      );
      const res = await request(app).post(LOST_URL).send({ confirmation: 'pat', clientUid: 'someone-elses' });
      expect(res.status).toBe(403);
      expect(LostDeviceService.run).not.toHaveBeenCalled();
    });

    it('answers 502 with the same per-step body when a step did not finish, so the administrator can run it again', async () => {
      LostDeviceService.run.mockResolvedValue({
        status: 'incomplete', userId: 42,
        steps: { authentik: { status: 'ok', ended: 1 }, cloudtak: { status: 'failed', error: 'CloudTAK did not end the sessions' } }
      });
      const res = await request(app).post(LOST_URL).send({ confirmation: 'pat' });
      expect(res.status).toBe(502);
      expect(res.body).toMatchObject({ error: 'Lost device did not finish; run it again', status: 'incomplete' });
      expect(res.body.steps.cloudtak.status).toBe('failed');
    });

    it.each([
      [400, 'Type the username of the person exactly to confirm'],
      [403, 'Only a Global Manager can use Lost device on an administrator'],
      [404, 'User not found']
    ])('maps a refusal of the service to %i with its own message', async (status, message) => {
      LostDeviceService.run.mockRejectedValue(new LostDeviceError(message, status));
      const res = await request(app).post(LOST_URL).send({ confirmation: 'wrong' });
      expect(res.status).toBe(status);
      expect(res.body).toEqual({ error: message });
    });

    it('answers 500 with a generic message, and no internal detail, for anything unexpected', async () => {
      LostDeviceService.run.mockRejectedValue(new Error('db password hunter2'));
      const res = await request(app).post(LOST_URL).send({ confirmation: 'pat' });
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain('hunter2');
    });

    describe('validation (400, nothing runs)', () => {
      const cases = [
        ['no body', {}],
        ['a non-integer user id', null],
        ['an empty clientUid', { confirmation: 'pat', clientUid: '' }],
        ['a clientUid that is not text', { confirmation: 'pat', clientUid: 5 }],
        ['a session id that is not a UUID', { confirmation: 'pat', sessionId: 'abc' }],
        ['steps that is not a list', { confirmation: 'pat', steps: 'cloudtak' }],
        ['an empty list of steps', { confirmation: 'pat', steps: [] }],
        ['an unknown step', { confirmation: 'pat', steps: ['cloudtak', 'wipe'] }],
        ['too many steps', { confirmation: 'pat', steps: ['authentik', 'ttm', 'cloudtak', 'certificate', 'authentik'] }]
      ];
      it.each(cases)('%s', async (label, body) => {
        const url = body === null ? '/api/device-management/users/abc/lost-device' : LOST_URL;
        const res = await request(app).post(url).send(body === null ? { confirmation: 'pat' } : body);
        expect(res.status).toBe(400);
        expect(LostDeviceService.run).not.toHaveBeenCalled();
        expect(DeviceManagementService.assertManagedUser).not.toHaveBeenCalled();
      });
    });

    it('passes the chosen session and steps through, for a retry of one step', async () => {
      await request(app).post(LOST_URL).send({ confirmation: 'pat', sessionId: SESSION_ID, steps: ['cloudtak'] });
      expect(LostDeviceService.run.mock.calls[0][2]).toEqual({
        confirmation: 'pat', clientUid: undefined, sessionId: SESSION_ID, steps: ['cloudtak']
      });
    });
  });
});
