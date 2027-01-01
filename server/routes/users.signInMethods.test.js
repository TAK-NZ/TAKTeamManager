/**
 * GET /api/users/me/authenticators, through the real AuthentikService method. Only its HTTP client is replaced.
 */
jest.mock('../middleware/auth', () => ({
  authenticateToken: (req, res, next) => {
    req.user = { userId: 9, id: req.headers['x-authentik-id'] ?? '31' };
    next();
  },
  requireTeamAdmin: (req, res, next) => next()
}));
jest.mock('../middleware/authorize', () => (req, res, next) => next());

const express = require('express');
const request = require('supertest');
const authentikService = require('../services/authentik');
const usersRouter = require('./users');

const get = (headers = {}) => {
  const app = express();
  app.use('/api/users', usersRouter);
  return request(app).get('/api/users/me/authenticators').set(headers);
};
const passkey = {
  pk: '4', name: 'iCloud Keychain', extra_description: 'iCloud Keychain', confirmed: true,
  meta_model_name: 'authentik_stages_authenticator_webauthn.webauthndevice',
  created: '2027-01-01T00:00:00Z', last_used: null
};

describe('GET /api/users/me/authenticators', () => {
  let calls;
  beforeEach(() => {
    calls = jest.spyOn(authentikService.client, 'get').mockImplementation(async (url) => (
      url === '/authenticators/admin/all/' ? { data: [passkey] } : { data: { is_superuser: false } }
    ));
  });
  afterEach(() => jest.restoreAllMocks());

  it("lists the caller's own methods and nothing that identifies a device", async () => {
    const res = await get().query({ user: '1' });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      methods: [{ type: 'passkey', detail: 'iCloud Keychain', addedAt: '2027-01-01T00:00:00Z', lastUsedAt: null }],
      isAuthentikAdministrator: false
    });
    expect(calls.mock.calls).toEqual([
      ['/authenticators/admin/all/', { params: { user: '31' } }],
      ['/core/users/31/']
    ]);
  });

  it('never asks Authentik for a list without a user, which would be everybody\'s', async () => {
    for (const id of ['', 'abc', '0']) {
      const res = await get({ 'x-authentik-id': id });
      expect(res.status).toBe(502);
    }
    expect(calls).not.toHaveBeenCalled();
  });

  it('answers 502 without the Authentik message when Authentik fails', async () => {
    calls.mockRejectedValue(new Error('secret detail'));
    const res = await get();
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: 'Could not read your sign-in methods' });
  });
});
