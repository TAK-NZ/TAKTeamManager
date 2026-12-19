/**
 * Route tests for "I lost my phone", `POST /api/device-management/me/lost-device` in
 * `server/routes/deviceManagement.js`: the caller signs THEMSELVES out.
 *
 * `authenticateToken` and `authorize` are stubbed, as in the neighbouring route tests (the real registry entry is
 * covered by the registry tests); the per-person rate limiter is stubbed to pass through here and tested on its own
 * in `server/middleware/rateLimiters.test.js`. The services are mocked at their static-method boundary; the error
 * classes stay real because the handlers branch on `error.name` / `instanceof`.
 */
jest.mock('../../config/database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));
let mockUser = { id: 'a-1', userId: 42, username: 'pat', is_global_manager: false };
jest.mock('../../middleware/auth', () => ({
  authenticateToken: (req, res, next) => {
    req.user = mockUser;
    next();
  }
}));
jest.mock('../../middleware/authorize', () => (req, res, next) => next());
jest.mock('../../middleware/rateLimiters', () => ({ lostDeviceSelfLimiter: (req, res, next) => next() }));
jest.mock('../../middleware/requestContext', () => ({
  getLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() })
}));
jest.mock('../../services/EventPublisher', () => ({ publishOperation: jest.fn() }));
jest.mock('../../services/DeviceManagementService', () => ({
  listOwnDevices: jest.fn(),
  assertManagedUser: jest.fn(),
  assertCanRevokeManaged: jest.fn(),
  assertCanRevokeOwn: jest.fn()
}));
jest.mock('../../services/CloudTakSessionService', () => {
  const actual = jest.requireActual('../../services/CloudTakSessionService');
  return Object.assign({ listSessions: jest.fn(), endSession: jest.fn() }, {
    CloudTakUnavailableError: actual.CloudTakUnavailableError,
    CloudTakSessionNotFoundError: actual.CloudTakSessionNotFoundError,
    SESSION_ID_PATTERN: actual.SESSION_ID_PATTERN
  });
});
jest.mock('../../services/UserSessionService', () => ({ getTarget: jest.fn() }));
jest.mock('../../services/LostDeviceService', () => {
  const actual = jest.requireActual('../../services/LostDeviceService');
  return Object.assign({ run: jest.fn(), runOwn: jest.fn() }, {
    LostDeviceError: actual.LostDeviceError,
    STEP_ORDER: actual.STEP_ORDER
  });
});

const express = require('express');
const request = require('supertest');
const DeviceManagementService = require('../../services/DeviceManagementService');
const LostDeviceService = require('../../services/LostDeviceService');
const { LostDeviceError } = LostDeviceService;

const URL = '/api/device-management/me/lost-device';
const OK = { status: 'completed', userId: 42, steps: { authentik: { status: 'ok', ended: 2 }, ttm: { status: 'ok' } } };

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/device-management', require('../deviceManagement'));
  return app;
}

const saved = { device: process.env.DEVICE_MGMT_ENABLED, revoke: process.env.DEVICE_MGMT_REVOKE_ENABLED, sessions: process.env.CLOUDTAK_SESSIONS_ENABLED };
function restore(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

describe('POST /me/lost-device ("I lost my phone")', () => {
  let app;
  beforeEach(() => {
    jest.clearAllMocks();
    mockUser = { id: 'a-1', userId: 42, username: 'pat', is_global_manager: false };
    process.env.DEVICE_MGMT_ENABLED = 'true';
    process.env.DEVICE_MGMT_REVOKE_ENABLED = 'true';
    DeviceManagementService.assertCanRevokeOwn.mockResolvedValue({});
    LostDeviceService.runOwn.mockResolvedValue(OK);
    app = buildApp();
  });
  afterAll(() => {
    restore('DEVICE_MGMT_ENABLED', saved.device);
    restore('DEVICE_MGMT_REVOKE_ENABLED', saved.revoke);
    restore('CLOUDTAK_SESSIONS_ENABLED', saved.sessions);
  });

  it('answers 404 when device management is off, and does nothing', async () => {
    delete process.env.DEVICE_MGMT_ENABLED;
    const res = await request(app).post(URL).send({ confirmation: 'pat' });
    expect(res.status).toBe(404);
    expect(LostDeviceService.runOwn).not.toHaveBeenCalled();
  });

  it('does not depend on CLOUDTAK_SESSIONS_ENABLED: the CloudTAK step is skipped by the service, the rest runs', async () => {
    delete process.env.CLOUDTAK_SESSIONS_ENABLED;
    const res = await request(app).post(URL).send({ confirmation: 'pat' });
    expect(res.status).toBe(200);
  });

  it('signs the CALLER out, and returns the per-step result', async () => {
    const res = await request(app).post(URL).send({ confirmation: 'pat' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(OK);
    expect(LostDeviceService.runOwn).toHaveBeenCalledWith(mockUser, { confirmation: 'pat', clientUid: undefined, steps: undefined });
    expect(LostDeviceService.run).not.toHaveBeenCalled();
  });

  it('can name nobody else: a user id, username or session id in the body or the URL never reaches the service', async () => {
    await request(app).post(`${URL}?userId=99&username=other`).send({
      confirmation: 'pat', userId: 99, targetUserId: 99, username: 'other', sessionId: '0b2c4a8e-1f6d-4c52-9a7e-3d5b8c1e2f40'
    });
    const [actingUser, passed] = LostDeviceService.runOwn.mock.calls[0];
    expect(actingUser).toBe(mockUser);
    expect(Object.keys(passed).sort()).toEqual(['clientUid', 'confirmation', 'steps']);
    expect(JSON.stringify(LostDeviceService.runOwn.mock.calls)).not.toContain('other');
  });

  describe('with a certificate', () => {
    it('checks ownership of the caller\'s own device first, then arming, then runs', async () => {
      const res = await request(app).post(URL).send({ confirmation: 'pat', clientUid: 'ANDROID-abc' });
      expect(res.status).toBe(200);
      expect(DeviceManagementService.assertCanRevokeOwn).toHaveBeenCalledWith(42, 'ANDROID-abc');
      expect(DeviceManagementService.assertCanRevokeManaged).not.toHaveBeenCalled();
      expect(DeviceManagementService.assertCanRevokeOwn.mock.invocationCallOrder[0])
        .toBeLessThan(LostDeviceService.runOwn.mock.invocationCallOrder[0]);
    });

    it('answers 403 naming the capability when revocation is disarmed, and signs nobody out', async () => {
      delete process.env.DEVICE_MGMT_REVOKE_ENABLED;
      const res = await request(app).post(URL).send({ confirmation: 'pat', clientUid: 'ANDROID-abc' });
      expect(res.status).toBe(403);
      expect(res.body.capability).toBe('DEVICE_MGMT_REVOKE_ENABLED');
      expect(LostDeviceService.runOwn).not.toHaveBeenCalled();
    });

    it('does not need the revoke flag when no certificate is chosen', async () => {
      delete process.env.DEVICE_MGMT_REVOKE_ENABLED;
      expect((await request(app).post(URL).send({ confirmation: 'pat' })).status).toBe(200);
    });

    it('a CloudTAK certificate is refused with 409, and a device that is not the caller\'s with 403, before any step', async () => {
      DeviceManagementService.assertCanRevokeOwn.mockRejectedValueOnce(
        Object.assign(new Error('A CloudTAK certificate cannot be revoked'), { name: 'DeviceNotRevocableError' })
      );
      expect((await request(app).post(URL).send({ confirmation: 'pat', clientUid: 'pat (Web)' })).status).toBe(409);
      DeviceManagementService.assertCanRevokeOwn.mockRejectedValueOnce(
        Object.assign(new Error('not yours'), { name: 'DeviceNotOwnedError' })
      );
      expect((await request(app).post(URL).send({ confirmation: 'pat', clientUid: 'someone-elses' })).status).toBe(403);
      expect(LostDeviceService.runOwn).not.toHaveBeenCalled();
    });
  });

  it('answers 502 with the same per-step body when a step did not finish', async () => {
    LostDeviceService.runOwn.mockResolvedValue({
      status: 'incomplete', userId: 42,
      steps: { authentik: { status: 'ok', ended: 1 }, ttm: { status: 'ok' }, cloudtak: { status: 'failed', error: 'CloudTAK did not end the sessions' } }
    });
    const res = await request(app).post(URL).send({ confirmation: 'pat' });
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ error: 'Signing you out did not finish', status: 'incomplete' });
    expect(res.body.steps.cloudtak.status).toBe('failed');
  });

  it.each([
    [400, 'Type your username exactly to confirm'],
    [400, 'This account is not linked to a sign-in account'],
    [404, 'User not found']
  ])('maps a refusal of the service to %i with its own message', async (status, message) => {
    LostDeviceService.runOwn.mockRejectedValue(new LostDeviceError(message, status));
    const res = await request(app).post(URL).send({ confirmation: 'wrong' });
    expect(res.status).toBe(status);
    expect(res.body).toEqual({ error: message });
  });

  it('answers 500 with a generic message, and no internal detail, for anything unexpected', async () => {
    LostDeviceService.runOwn.mockRejectedValue(new Error('db password hunter2'));
    const res = await request(app).post(URL).send({ confirmation: 'pat' });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('hunter2');
  });

  it.each([
    ['no body', {}],
    ['an empty clientUid', { confirmation: 'pat', clientUid: '' }],
    ['a clientUid that is not text', { confirmation: 'pat', clientUid: 5 }],
    ['steps that is not a list', { confirmation: 'pat', steps: 'ttm' }],
    ['an empty list of steps', { confirmation: 'pat', steps: [] }],
    ['an unknown step', { confirmation: 'pat', steps: ['ttm', 'wipe'] }],
    ['too many steps', { confirmation: 'pat', steps: ['authentik', 'ttm', 'cloudtak', 'certificate', 'authentik'] }]
  ])('answers 400 for %s, and nothing runs', async (_label, body) => {
    const res = await request(app).post(URL).send(body);
    expect(res.status).toBe(400);
    expect(LostDeviceService.runOwn).not.toHaveBeenCalled();
    expect(DeviceManagementService.assertCanRevokeOwn).not.toHaveBeenCalled();
  });

  it('passes steps through, for a retry of only the Team Manager step', async () => {
    await request(app).post(URL).send({ confirmation: 'pat', steps: ['ttm'] });
    expect(LostDeviceService.runOwn.mock.calls[0][1]).toEqual({ confirmation: 'pat', clientUid: undefined, steps: ['ttm'] });
  });
});
