/**
 * The three row-scoped identifiers behind an administrator's view of a managed user's CloudTAK login sessions and the
 * Lost device action, exercised through the REAL Permission_Registry and the real `authorize()`:
 *
 *   cloudtak_sessions:read:managed   GET    /api/device-management/users/:userId/cloudtak-sessions
 *   cloudtak_sessions:end:managed    DELETE /api/device-management/users/:userId/cloudtak-sessions/:sessionId
 *   device_mgmt:lost_device:managed  POST   /api/device-management/users/:userId/lost-device
 *
 * Only the database-backed answer to "is this user managed by the caller" (`DeviceManagementService.isManagedUser`) is
 * mocked, so the test pins the wiring: registry entry -> resolver -> that one answer. A statically granted identifier
 * would satisfy the registry outright and never reach the resolver, so the last block pins that none of the three is a
 * static grant of an ordinary signed-in user.
 */
const mockWarn = jest.fn();
const mockError = jest.fn();
jest.mock('./requestContext', () => ({ getLogger: () => ({ warn: mockWarn, error: mockError }) }));
jest.mock('../models/Team', () => ({ isAdmin: jest.fn(), findById: jest.fn() }));
jest.mock('../config/database', () => ({ query: jest.fn() }));
jest.mock('../services/TeamVisibilityService', () => ({ isVisibleBranch: jest.fn() }));
jest.mock('../services/DeviceManagementService', () => ({
  isManagedUser: jest.fn(),
  findDeviceRow: jest.fn(),
  sameUserId: jest.fn()
}));

const express = require('express');
const request = require('supertest');
const DeviceManagementService = require('../services/DeviceManagementService');
const registry = require('../config/permissions.registry');
const authorize = require('./authorize');

const SESSION_ID = '0b2c4a8e-1f6d-4c52-9a7e-3d5b8c1e2f40';
const ROUTES = [
  ['get', '/api/device-management/users/:userId/cloudtak-sessions', 'GET /api/device-management/users/:userId/cloudtak-sessions', 'cloudtak_sessions:read:managed', '/api/device-management/users/42/cloudtak-sessions'],
  ['delete', '/api/device-management/users/:userId/cloudtak-sessions/:sessionId', 'DELETE /api/device-management/users/:userId/cloudtak-sessions/:sessionId', 'cloudtak_sessions:end:managed', `/api/device-management/users/42/cloudtak-sessions/${SESSION_ID}`],
  ['post', '/api/device-management/users/:userId/lost-device', 'POST /api/device-management/users/:userId/lost-device', 'device_mgmt:lost_device:managed', '/api/device-management/users/42/lost-device']
];

function buildApp(user) {
  const app = express();
  app.use((req, res, next) => {
    req.user = user;
    next();
  });
  for (const [method, path] of ROUTES) {
    app[method](path, authorize, (req, res) => res.status(200).json({ ok: true }));
  }
  return app;
}

const admin = { userId: 7, id: 'a-7', is_global_manager: false };
const globalManager = { userId: 8, id: 'a-8', is_global_manager: true };

describe.each(ROUTES)('%s %s', (method, path, routeKey, identifier, url) => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('is in the registry under its own identifier', () => {
    expect(registry.routes[routeKey]).toEqual([identifier]);
  });

  it('permits a Global_Manager without asking who is managed', async () => {
    const res = await request(buildApp(globalManager))[method](url);
    expect(res.status).toBe(200);
    expect(DeviceManagementService.isManagedUser).not.toHaveBeenCalled();
  });

  it('permits an administrator for whom the target is a Managed_User, asking about THAT user', async () => {
    DeviceManagementService.isManagedUser.mockResolvedValue(true);
    const res = await request(buildApp(admin))[method](url);
    expect(res.status).toBe(200);
    expect(DeviceManagementService.isManagedUser).toHaveBeenCalledWith(admin, '42');
  });

  it('denies an administrator for whom the target is not a Managed_User', async () => {
    DeviceManagementService.isManagedUser.mockResolvedValue(false);
    const res = await request(buildApp(admin))[method](url);
    expect(res.status).toBe(403);
  });

  it('denies a signed-in user with no admin role, whatever the answer would have been', async () => {
    DeviceManagementService.isManagedUser.mockResolvedValue(false);
    const res = await request(buildApp({ userId: 9, id: 'a-9', is_global_manager: false }))[method](url);
    expect(res.status).toBe(403);
  });

  it('fails CLOSED when the lookup throws, and logs it', async () => {
    DeviceManagementService.isManagedUser.mockRejectedValue(new Error('database down'));
    const res = await request(buildApp(admin))[method](url);
    expect(res.status).toBe(403);
    expect(mockWarn.mock.calls.length + mockError.mock.calls.length).toBeGreaterThan(0);
  });
});

describe('none of the three is a static grant', () => {
  it.each(ROUTES.map((r) => r[3]))('%s is not in roleDefaults.authenticated_user', (identifier) => {
    expect(registry.roleDefaults.authenticated_user).not.toContain(identifier);
  });
});
