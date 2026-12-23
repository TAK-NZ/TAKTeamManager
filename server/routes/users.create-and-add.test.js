/**
 * Integration tests for `POST /api/users/create-and-add` (Requirement
 * 17.1: transactional refactor into `UserProvisioningService`).
 *
 * These exercise the actual mounted route via `supertest`, mocking
 * `global.fetch` (Authentik HTTP calls), `pool.connect`/`pool.query`, and
 * `UserAttributesService`, to verify:
 *
 *  - The Authentik user-creation call happens before any `pool.connect()`
 *    call (i.e. before any transaction is opened).
 *  - On success, exactly one client is acquired and `BEGIN`/`COMMIT` are
 *    issued on that same client, which is released afterward.
 *  - On a failure in the local database write sequence (after the
 *    Authentik user was already created), the transaction is rolled back
 *    (`ROLLBACK` issued on the same client, which is still released) and
 *    the route responds with an error, without committing any partial
 *    local write.
 */

jest.mock('../config/database', () => ({
  connect: jest.fn(),
  query: jest.fn()
}));

// Bugfix (silent welcome-email failures): the `welcomeEmailSent: true`
// case below needs `EmailService.sendEmail` to reach its
// `transporter.sendMail` call successfully -- mocked here the same way
// `EmailService.test.js` mocks it, so no real SMTP connection is
// attempted. Every OTHER test in this file (which never sets up an
// `email_templates` row) never reaches this call at all, since
// `sendEmail` throws at the template lookup first.
const mockSendMail = jest.fn().mockResolvedValue({ messageId: 'msg-123' });
jest.mock('nodemailer', () => ({
  createTransport: jest.fn().mockImplementation(() => ({ sendMail: mockSendMail }))
}));

jest.mock('../services/authentik', () => ({
  getUsers: jest.fn(),
  createActivationLink: jest.fn()
}));

jest.mock('../services/userAttributes', () => ({
  generateCallsign: jest.fn().mockResolvedValue(null),
  updateUserAttributes: jest.fn().mockResolvedValue(true)
}));

jest.mock('../middleware/auth', () => ({
  authenticateToken: (req, res, next) => {
    req.user = { id: 1, userId: 1, is_global_manager: true };
    next();
  },
  requireTeamAdmin: (req, res, next) => next()
}));

jest.mock('../middleware/authorize', () => (req, res, next) => next());

// Requirement 17.2 (task 36.2): the compensating-action tests below need
// to assert on the exact `{authentikUserId, failedStep,
// compensationOutcome}` object passed to `getLogger().error(...)`, so
// (unlike the plain `jest.fn()` stub used by the pre-existing tests
// above) this mock exposes a single shared `mockLoggerError` spy that
// every call to `getLogger()` returns, regardless of how many times
// `getLogger()` itself is called within a request.
const mockLoggerError = jest.fn();
jest.mock('../middleware/requestContext', () => ({
  getLogger: () => ({ error: mockLoggerError, info: jest.fn(), warn: jest.fn() })
}));

jest.mock('../services/EventPublisher', () => ({
  publishOperation: jest.fn()
}));

// takserver-enrollment Requirements 6.3, 6.6, 6.8 (task 5.3):
// `createAndAddUser` is left as the REAL implementation (the
// pre-existing tests above rely on it issuing specific `client.query`
// calls), but `resolveNewUserIdentity` (which REPLACES the removed
// `resolveCallsignSuffixForNewUser`) is mocked so the pre-existing tests
// (which don't care about identity resolution) resolve to a benign
// default matching the existing `const username = email` derivation
// this route uses under a policy-disabled Organisation, while the
// dedicated tests below override this mock per-case. Note: `actual` is
// a CLASS, whose static methods are non-enumerable, so `{...actual}`
// would silently drop `createAndAddUser` -- assigning the mocked method
// directly onto `actual` instead preserves every other static method
// unchanged.
jest.mock('../services/UserProvisioningService', () => {
  const actual = jest.requireActual('../services/UserProvisioningService');
  actual.resolveNewUserIdentity = jest.fn().mockResolvedValue({
    username: 'newuser@example.com',
    callsignSuffix: null,
    pseudonymous: false,
    organisationId: 1,
    organisationPrefix: 'ORG',
    claimId: null
  });
  return actual;
});

jest.mock('../services/ManagedIdentifierService', () => {
  class OrganisationPrefixMissingError extends Error {
    constructor(organisationId) {
      super(`Organisation ${organisationId} has no Organisation_Prefix. A Managed_Identifier cannot be minted for it, and none was.`);
      this.name = 'OrganisationPrefixMissingError';
      this.organisationId = organisationId;
    }
  }
  class ManagedIdentifierExhaustionError extends Error {
    constructor(organisationId, typeMarker, attempts) {
      super(`Exhausted ${attempts} Managed_Identifier mint attempt(s) for organisation ${organisationId} (type marker ${typeMarker}). No identifier could be claimed.`);
      this.name = 'ManagedIdentifierExhaustionError';
    }
  }
  return { OrganisationPrefixMissingError, ManagedIdentifierExhaustionError };
});

const express = require('express');
const request = require('supertest');
const pool = require('../config/database');
const authentikService = require('../services/authentik');
const EventPublisher = require('../services/EventPublisher');
const UserProvisioningService = require('../services/UserProvisioningService');
const ManagedIdentifierService = require('../services/ManagedIdentifierService');
const usersRouter = require('./users');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/users', usersRouter);
  return app;
}

const VALID_BODY = {
  email: 'newuser@example.com',
  firstName: 'New',
  lastName: 'User',
  teamId: 7
};

function mockAuthentikSuccess() {
  global.fetch = jest.fn()
    // 1. existing-user-by-email lookup -> no results
    .mockResolvedValueOnce({ ok: true, json: async () => ({ results: [] }) })
    // 2. create user
    .mockResolvedValueOnce({ ok: true, json: async () => ({ pk: 4242 }) });
}

describe('POST /api/users/create-and-add (Requirement 17.1)', () => {
  let app;
  let originalFetch;

  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('creates the Authentik user before acquiring any database client', async () => {
    mockAuthentikSuccess();

    const mockClient = {
      query: jest.fn().mockImplementation((sql) => {
        if (sql.includes('SELECT id FROM users WHERE authentik_user_id')) {
          return Promise.resolve({ rows: [{ id: 55 }] });
        }
        if (sql.includes('WITH RECURSIVE parent_teams')) {
          return Promise.resolve({ rows: [] });
        }
        if (sql.includes('SELECT id, authentik_group_id FROM channels')) {
          return Promise.resolve({ rows: [] });
        }
        return Promise.resolve({ rows: [] });
      }),
      release: jest.fn()
    };
    pool.connect.mockImplementation(() => {
      // At the moment pool.connect() is invoked, both Authentik fetch
      // calls (lookup + create) must have already resolved.
      expect(global.fetch).toHaveBeenCalledTimes(2);
      return Promise.resolve(mockClient);
    });
    pool.query.mockResolvedValue({ rows: [] });

    const res = await request(app).post('/api/users/create-and-add').send(VALID_BODY);

    expect(res.status).toBe(201);
    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(mockClient.query).toHaveBeenCalledWith('BEGIN');
    expect(mockClient.query).toHaveBeenCalledWith('COMMIT');
    expect(mockClient.release).toHaveBeenCalledTimes(1);
  });

  it('rolls back the transaction and releases the client when a local write fails after Authentik user creation', async () => {
    mockAuthentikSuccess();

    const mockClient = {
      query: jest.fn().mockImplementation((sql) => {
        if (sql === 'BEGIN' || sql === 'ROLLBACK') {
          return Promise.resolve();
        }
        if (sql.includes('INSERT INTO users')) {
          return Promise.reject(new Error('duplicate key value violates unique constraint'));
        }
        return Promise.resolve({ rows: [] });
      }),
      release: jest.fn()
    };
    pool.connect.mockResolvedValue(mockClient);

    const res = await request(app).post('/api/users/create-and-add').send(VALID_BODY);

    expect(res.status).toBe(500);
    expect(mockClient.query).toHaveBeenCalledWith('BEGIN');
    expect(mockClient.query).toHaveBeenCalledWith('ROLLBACK');
    expect(mockClient.query).not.toHaveBeenCalledWith('COMMIT');
    expect(mockClient.release).toHaveBeenCalledTimes(1);

    // No user_cache write should occur after a rolled-back local
    // transaction (pool.query IS legitimately called earlier, during the
    // Phase 0 callsign_suffix resolution step -- task 22.2 -- via
    // Team.getAncestorChain/getFullMemberList, which run on the shared
    // pool rather than the transactional client).
    expect(pool.query).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO user_cache'),
      expect.anything()
    );
  });

  it('does not acquire a database client at all when the Authentik user-creation call fails', async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ results: [] }) })
      .mockResolvedValueOnce({ ok: false, json: async () => ({ detail: 'bad request' }) });

    const res = await request(app).post('/api/users/create-and-add').send(VALID_BODY);

    expect(res.status).toBe(400);
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('rejects with 400 without calling Authentik when the requesting email already exists', async () => {
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ results: [{ pk: 1 }] })
    });

    const res = await request(app).post('/api/users/create-and-add').send(VALID_BODY);

    expect(res.status).toBe(400);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(pool.connect).not.toHaveBeenCalled();
  });
});

/**
 * Requirement 17.2 (task 36.2): compensating-action logic in Phase 2's
 * catch block. Both scenarios below start from the same rolled-back local
 * transaction as the pre-existing "rolls back the transaction..." test
 * above, but additionally exercise the DELETE call made against the
 * Authentik user created in Phase 1 (newUser.pk = 4242, per
 * `mockAuthentikSuccess()`).
 */
describe('POST /api/users/create-and-add compensating action (Requirement 17.2)', () => {
  let app;
  let originalFetch;
  let mockClient;

  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
    originalFetch = global.fetch;

    mockClient = {
      query: jest.fn().mockImplementation((sql) => {
        if (sql === 'BEGIN' || sql === 'ROLLBACK') {
          return Promise.resolve();
        }
        if (sql.includes('INSERT INTO users')) {
          return Promise.reject(new Error('duplicate key value violates unique constraint'));
        }
        return Promise.resolve({ rows: [] });
      }),
      release: jest.fn()
    };
    pool.connect.mockResolvedValue(mockClient);
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('deletes the orphaned Authentik user synchronously and logs compensationOutcome: deleted_synchronously', async () => {
    global.fetch = jest.fn()
      // 1. existing-user-by-email lookup -> no results
      .mockResolvedValueOnce({ ok: true, json: async () => ({ results: [] }) })
      // 2. create user
      .mockResolvedValueOnce({ ok: true, json: async () => ({ pk: 4242 }) })
      // 3. compensating DELETE of the just-created Authentik user
      .mockResolvedValueOnce({ ok: true, status: 204 });

    const res = await request(app).post('/api/users/create-and-add').send(VALID_BODY);

    expect(res.status).toBe(500);

    // The third fetch call must be the compensating DELETE against the
    // exact Authentik user id created in Phase 1.
    expect(global.fetch).toHaveBeenCalledTimes(3);
    const [deleteUrl, deleteOptions] = global.fetch.mock.calls[2];
    expect(deleteUrl).toContain('/core/users/4242/');
    expect(deleteOptions.method).toBe('DELETE');

    // No fallback enqueue should have happened, since the synchronous
    // delete succeeded.
    expect(EventPublisher.publishOperation).not.toHaveBeenCalled();

    expect(mockLoggerError).toHaveBeenCalledWith(
      {
        authentikUserId: 4242,
        failedStep: 'local_transaction',
        compensationOutcome: 'deleted_synchronously'
      },
      expect.any(String)
    );
  });

  it('falls back to enqueueing a cleanup_orphaned_authentik_user Sync_Operation when the synchronous delete fails, and logs compensationOutcome: cleanup_operation_queued', async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ results: [] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ pk: 4242 }) })
      // 3. compensating DELETE fails (e.g. Authentik 5xx)
      .mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Internal Server Error' });

    EventPublisher.publishOperation.mockResolvedValue(99);

    const res = await request(app).post('/api/users/create-and-add').send(VALID_BODY);

    expect(res.status).toBe(500);
    expect(global.fetch).toHaveBeenCalledTimes(3);

    expect(EventPublisher.publishOperation).toHaveBeenCalledWith(
      'cleanup_orphaned_authentik_user',
      { authentik_user_id: 4242 },
      1
    );

    expect(mockLoggerError).toHaveBeenCalledWith(
      {
        authentikUserId: 4242,
        failedStep: 'local_transaction',
        compensationOutcome: 'cleanup_operation_queued'
      },
      expect.any(String)
    );
  });

  it('logs compensationOutcome: compensation_failed when both the synchronous delete and the fallback enqueue fail', async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ results: [] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ pk: 4242 }) })
      .mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Internal Server Error' });

    EventPublisher.publishOperation.mockRejectedValue(new Error('database unreachable'));

    const res = await request(app).post('/api/users/create-and-add').send(VALID_BODY);

    expect(res.status).toBe(500);

    expect(mockLoggerError).toHaveBeenCalledWith(
      {
        authentikUserId: 4242,
        failedStep: 'local_transaction',
        compensationOutcome: 'compensation_failed'
      },
      expect.any(String)
    );
  });
});

/**
 * Requirements 11.6, 11.7, 11.14, 11.15 (task 22.2): callsign_suffix
 * resolution runs EARLY, before Phase 1's Authentik user-creation call,
 * so a `CallsignSuffixRequiredError`/`CallsignSuffixConflictError` is
 * returned as a 400 WITHOUT ever calling Authentik (avoiding the
 * orphaned-Authentik-user compensating-action path for what is
 * fundamentally a request-validation failure).
 */
describe('POST /api/users/create-and-add callsign_suffix resolution (task 22.2)', () => {
  let app;
  let originalFetch;

  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('resolves callsign_suffix and the verbatim (email-derived) username under a policy-disabled Organisation, passing both through to createAndAddUser', async () => {
    UserProvisioningService.resolveNewUserIdentity.mockResolvedValue({
      username: 'newuser@example.com',
      callsignSuffix: 'J.Doe',
      pseudonymous: false,
      organisationId: 1,
      organisationPrefix: 'ORG',
      claimId: null
    });
    mockAuthentikSuccess();

    const mockClient = {
      query: jest.fn().mockImplementation((sql) => {
        if (sql.includes('SELECT id FROM users WHERE authentik_user_id')) {
          return Promise.resolve({ rows: [{ id: 55 }] });
        }
        return Promise.resolve({ rows: [] });
      }),
      release: jest.fn()
    };
    pool.connect.mockResolvedValue(mockClient);
    pool.query.mockResolvedValue({ rows: [] });
    // createAndAddUser now unconditionally enqueues an
    // assign_user_to_global_channels op via EventPublisher.publishOperation
    // (the global-channels bugfix). Give the shared mock a benign resolve
    // so it does not inherit a rejected implementation left by an earlier
    // suite under jest.clearAllMocks() (which clears calls, not impl).
    EventPublisher.publishOperation.mockResolvedValue('op-id');

    const res = await request(app).post('/api/users/create-and-add').send(VALID_BODY);

    expect(res.status).toBe(201);
    // `requestedUsername: email` is passed IN -- matching the existing
    // `const username = email` derivation, which becomes the value
    // passed to the resolver rather than the value used directly.
    expect(UserProvisioningService.resolveNewUserIdentity).toHaveBeenCalledWith(null, {
      firstName: 'New',
      lastName: 'User',
      email: 'newuser@example.com',
      teamId: 7,
      requestedUsername: 'newuser@example.com',
      requestedCallsignSuffix: undefined
    });
    // The Authentik create-user call uses the RESOLVED username.
    const createBodyCall = global.fetch.mock.calls[1];
    const createBody = JSON.parse(createBodyCall[1].body);
    expect(createBody.username).toBe('newuser@example.com');
    // callsign_suffix INSERT param made it into the users upsert call.
    expect(mockClient.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO users'),
      expect.arrayContaining(['J.Doe'])
    );
    // ...and the user_cache upsert too.
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO user_cache'),
      expect.arrayContaining(['J.Doe'])
    );
    // The account creation is audited as 'user.create' (resource 'user',
    // details naming the email/team) -- the gap this whole change closes.
    const auditCall = pool.query.mock.calls.find(
      ([sql]) => typeof sql === 'string' && sql.includes('INSERT INTO audit_logs')
    );
    expect(auditCall).toBeDefined();
    expect(auditCall[1][1]).toBe('user.create');
    expect(auditCall[1][2]).toBe('user');
    expect(JSON.parse(auditCall[1][4])).toMatchObject({ email: 'newuser@example.com', teamId: 7 });
  });

  it("uses the resolved (minted) username for the Authentik create-user call, and passes claimId through to createAndAddUser, for a pseudonymous Organisation", async () => {
    UserProvisioningService.resolveNewUserIdentity.mockResolvedValue({
      username: 'ORG-U7K3QMX',
      callsignSuffix: 'Ghost1',
      pseudonymous: true,
      organisationId: 1,
      organisationPrefix: 'ORG',
      claimId: 999
    });
    mockAuthentikSuccess();

    const mockClient = {
      query: jest.fn().mockImplementation((sql) => {
        if (sql.includes('UPDATE users SET')) {
          return Promise.resolve({ rows: [{ id: 999 }] });
        }
        return Promise.resolve({ rows: [] });
      }),
      release: jest.fn()
    };
    pool.connect.mockResolvedValue(mockClient);
    pool.query.mockResolvedValue({ rows: [] });
    // See the sibling test above: give the shared publishOperation mock a
    // benign resolve so the new unconditional assign_user_to_global_channels
    // enqueue does not inherit an earlier suite's rejected implementation.
    EventPublisher.publishOperation.mockResolvedValue('op-id');

    const createAndAddUserSpy = jest.spyOn(UserProvisioningService, 'createAndAddUser');

    const res = await request(app).post('/api/users/create-and-add').send(VALID_BODY);

    expect(res.status).toBe(201);
    // The Authentik create-user call uses the RESOLVED (minted)
    // username, never `email` directly.
    const createBodyCall = global.fetch.mock.calls[1];
    const createBody = JSON.parse(createBodyCall[1].body);
    expect(createBody.username).toBe('ORG-U7K3QMX');
    // `claimId` reaches `createAndAddUser`, which already supports
    // Claim_Row adoption (task 5.2) via `UPDATE ... WHERE id = $claimId`
    // instead of the generic upsert.
    expect(createAndAddUserSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ username: 'ORG-U7K3QMX', claimId: 999 })
    );
    expect(res.body.user.username).toBe('ORG-U7K3QMX');
    createAndAddUserSpy.mockRestore();
  });

  it('returns 400 naming the missing value for a user_defined Organisation with no callsignSuffix supplied, never calling Authentik', async () => {
    UserProvisioningService.resolveNewUserIdentity.mockRejectedValue(
      new UserProvisioningService.CallsignSuffixRequiredError()
    );
    global.fetch = jest.fn();

    const res = await request(app).post('/api/users/create-and-add').send(VALID_BODY);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/callsign suffix is required/i);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('returns 400 naming the character for an email TAK Server cannot carry as a username, never calling Authentik', async () => {
    UserProvisioningService.resolveNewUserIdentity.mockRejectedValue(
      new UserProvisioningService.UnsafeUsernameError(['+'])
    );
    global.fetch = jest.fn();
    const res = await request(app).post('/api/users/create-and-add').send({ ...VALID_BODY, email: 'name+tag@example.com' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/"\+"/);
    expect(res.body.error).toMatch(/TAK Server/);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
  });
  it('returns 400 naming the conflicting value on a uniqueness collision, never calling Authentik', async () => {
    const { CallsignSuffixConflictError } = jest.requireActual('../services/CallsignSuffixUniquenessService');
    UserProvisioningService.resolveNewUserIdentity.mockRejectedValue(
      new CallsignSuffixConflictError('J.Doe')
    );
    global.fetch = jest.fn();

    const res = await request(app).post('/api/users/create-and-add').send(VALID_BODY);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/J\.Doe/);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('returns 400 naming the Organisation when it has no Organisation_Prefix, never calling Authentik', async () => {
    UserProvisioningService.resolveNewUserIdentity.mockRejectedValue(
      new ManagedIdentifierService.OrganisationPrefixMissingError(1)
    );
    global.fetch = jest.fn();

    const res = await request(app).post('/api/users/create-and-add').send(VALID_BODY);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Organisation_Prefix/);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('returns 500 (a system defect) when the Managed_Identifier mint is exhausted, never calling Authentik', async () => {
    UserProvisioningService.resolveNewUserIdentity.mockRejectedValue(
      new ManagedIdentifierService.ManagedIdentifierExhaustionError(1, 'U', 5)
    );
    global.fetch = jest.fn();

    const res = await request(app).post('/api/users/create-and-add').send(VALID_BODY);

    expect(res.status).toBe(500);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
    expect(mockLoggerError).toHaveBeenCalled();
  });
});

/**
 * `POST /api/users/callsign-suffix-preview`: the read-only companion to
 * `POST /api/users/create-and-add`, reporting what the submit path WOULD
 * assign (or why it would reject) before the Client submits.
 *
 * Under a policy-disabled Organisation (the `Team.getAncestorChain`
 * result the route reads directly resolves via the mocked, real `Team`
 * module against `pool.query`, which is stubbed here to return an empty
 * `ancestorChain` -- i.e. no Organisation row, `pseudonymous_usernames`
 * therefore not `true`) the route delegates to the exact same
 * `UserProvisioningService.resolveNewUserIdentity` the submit path
 * uses (Requirements 6.6, 9.1, 9.2; task 5.3, replacing the removed
 * `resolveCallsignSuffixForNewUser`), so these tests drive the route
 * through that (already-mocked) service call and assert on the
 * translation of its result / typed errors into the response report --
 * plus that the route performs no write and never touches Authentik.
 */
describe('POST /api/users/callsign-suffix-preview', () => {
  let app;
  let originalFetch;

  const PREVIEW_BODY = { teamId: 7, firstName: 'New', lastName: 'User' };

  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
    originalFetch = global.fetch;
    global.fetch = jest.fn();
    // Empty ancestorChain -> organisation undefined -> pseudonymous_usernames
    // not `true` -> the route's own Pseudonymous_Username_Policy branch is
    // never taken, and it falls through to `resolveNewUserIdentity`.
    pool.query.mockResolvedValue({ rows: [] });
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('reports the computed default suffix for a team whose Organisation derives it', async () => {
    UserProvisioningService.resolveNewUserIdentity.mockResolvedValue({
      username: undefined,
      callsignSuffix: 'N.User',
      pseudonymous: false,
      organisationId: undefined,
      organisationPrefix: undefined,
      claimId: null
    });

    const res = await request(app).post('/api/users/callsign-suffix-preview').send(PREVIEW_BODY);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ suffix: 'N.User', required: false, conflict: null });
    expect(UserProvisioningService.resolveNewUserIdentity).toHaveBeenCalledWith(null, {
      firstName: 'New',
      lastName: 'User',
      email: undefined,
      teamId: 7,
      requestedUsername: undefined,
      requestedCallsignSuffix: undefined
    });
  });

  it('passes a supplied callsignSuffix through to the resolver and reports it back', async () => {
    UserProvisioningService.resolveNewUserIdentity.mockResolvedValue({
      username: undefined,
      callsignSuffix: 'Bravo1',
      pseudonymous: false,
      claimId: null
    });

    const res = await request(app)
      .post('/api/users/callsign-suffix-preview')
      .send({ ...PREVIEW_BODY, callsignSuffix: 'Bravo1' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ suffix: 'Bravo1', required: false, conflict: null });
    expect(UserProvisioningService.resolveNewUserIdentity).toHaveBeenCalledWith(null, {
      firstName: 'New',
      lastName: 'User',
      email: undefined,
      teamId: 7,
      requestedUsername: undefined,
      requestedCallsignSuffix: 'Bravo1'
    });
  });

  it('reports required: true (and no suffix) for a user_defined Organisation with no suffix supplied', async () => {
    UserProvisioningService.resolveNewUserIdentity.mockRejectedValue(
      new UserProvisioningService.CallsignSuffixRequiredError()
    );

    const res = await request(app).post('/api/users/callsign-suffix-preview').send(PREVIEW_BODY);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ suffix: null, required: true, conflict: null });
  });

  it('reports the conflicting value and message on a per-Team uniqueness collision', async () => {
    const { CallsignSuffixConflictError } = jest.requireActual('../services/CallsignSuffixUniquenessService');
    const conflictError = new CallsignSuffixConflictError('J.Doe');
    UserProvisioningService.resolveNewUserIdentity.mockRejectedValue(conflictError);

    const res = await request(app)
      .post('/api/users/callsign-suffix-preview')
      .send({ ...PREVIEW_BODY, callsignSuffix: 'J.Doe' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      suffix: 'J.Doe',
      required: false,
      conflict: { value: 'J.Doe', message: conflictError.message }
    });
  });

  it('returns 400 with an errors array when teamId is missing or not an integer', async () => {
    const missing = await request(app)
      .post('/api/users/callsign-suffix-preview')
      .send({ firstName: 'New', lastName: 'User' });

    expect(missing.status).toBe(400);
    expect(Array.isArray(missing.body.errors)).toBe(true);
    expect(missing.body.errors.length).toBeGreaterThan(0);

    const nonInteger = await request(app)
      .post('/api/users/callsign-suffix-preview')
      .send({ ...PREVIEW_BODY, teamId: 'not-a-number' });

    expect(nonInteger.status).toBe(400);
    expect(Array.isArray(nonInteger.body.errors)).toBe(true);

    // Validation failure short-circuits before any resolution work.
    expect(UserProvisioningService.resolveNewUserIdentity).not.toHaveBeenCalled();
  });

  it('issues no write and no Authentik call -- the preview is strictly read-only', async () => {
    UserProvisioningService.resolveNewUserIdentity.mockResolvedValue({
      username: undefined,
      callsignSuffix: 'N.User',
      pseudonymous: false,
      claimId: null
    });

    const res = await request(app).post('/api/users/callsign-suffix-preview').send(PREVIEW_BODY);

    expect(res.status).toBe(200);

    // No transaction was opened...
    expect(pool.connect).not.toHaveBeenCalled();
    // ...no Authentik HTTP call was made...
    expect(global.fetch).not.toHaveBeenCalled();
    // ...and no mutating statement reached the pool (the one read
    // that DID reach the pool is Team.getAncestorChain's own SELECT).
    for (const [sql] of pool.query.mock.calls) {
      expect(String(sql)).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/i);
    }
  });

  it('responds 500 and logs when the resolver fails for an unexpected reason', async () => {
    UserProvisioningService.resolveNewUserIdentity.mockRejectedValue(
      new Error('database unreachable')
    );

    const res = await request(app).post('/api/users/callsign-suffix-preview').send(PREVIEW_BODY);

    expect(res.status).toBe(500);
    expect(res.body.error).toBeDefined();
    expect(mockLoggerError).toHaveBeenCalled();
  });

  // Bugfix (AddTeamDeviceDialog live preview/collision-check, bug #6): a
  // Team_Owned_Device has no first/last name, so this preview route
  // degrades to the same "no default, just check what was typed" shape
  // the Pseudonymous_Username_Policy branch already implements, WHEN BOTH
  // names are omitted -- regardless of the Organisation's own policy.
  describe('device-shaped preview: both firstName/lastName omitted (bug #6)', () => {
    beforeEach(() => {
      // A non-pseudonymous Organisation -- this branch must trigger on
      // name-absence alone, independent of the policy flag.
      pool.query.mockResolvedValue({
        rows: [{ id: 3, parent_team_id: null, pseudonymous_usernames: false }]
      });
    });

    it('reports required: true and never calls resolveNewUserIdentity for a blank callsignSuffix', async () => {
      const res = await request(app).post('/api/users/callsign-suffix-preview').send({ teamId: 7 });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ suffix: null, required: true, conflict: null });
      expect(UserProvisioningService.resolveNewUserIdentity).not.toHaveBeenCalled();
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('reports the trimmed supplied suffix as clean with no mint attempt when it is unique', async () => {
      const res = await request(app)
        .post('/api/users/callsign-suffix-preview')
        .send({ teamId: 7, callsignSuffix: '  Tanker1  ' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ suffix: 'Tanker1', required: false, conflict: null });
      expect(UserProvisioningService.resolveNewUserIdentity).not.toHaveBeenCalled();
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('reports a conflict when the supplied suffix collides with an existing team member/device', async () => {
      // checkCallsignSuffixUniqueness (called by this branch) delegates to
      // the REAL Team.getFullMemberList, which delegates to Team.getMembers
      // -- an unmocked pool.query SELECT keyed by a WHERE clause distinct
      // from the getAncestorChain SELECT above, so both are dispatched
      // through one implementation reading the SQL text.
      pool.query.mockImplementation((sql) => {
        if (typeof sql === 'string' && sql.includes('team_memberships')) {
          return Promise.resolve({ rows: [{ id: 99, callsign_suffix: 'Tanker1', role: 'member' }] });
        }
        return Promise.resolve({ rows: [{ id: 3, parent_team_id: null, pseudonymous_usernames: false }] });
      });

      const res = await request(app)
        .post('/api/users/callsign-suffix-preview')
        .send({ teamId: 7, callsignSuffix: 'Tanker1' });

      expect(res.status).toBe(200);
      expect(res.body.suffix).toBe('Tanker1');
      expect(res.body.conflict).toEqual({
        value: 'Tanker1',
        message: expect.stringContaining('Tanker1')
      });
      expect(UserProvisioningService.resolveNewUserIdentity).not.toHaveBeenCalled();
    });

    it('does not take this branch when only one of firstName/lastName is supplied', async () => {
      UserProvisioningService.resolveNewUserIdentity.mockResolvedValue({
        username: undefined,
        callsignSuffix: 'N.User',
        pseudonymous: false,
        claimId: null
      });

      const res = await request(app)
        .post('/api/users/callsign-suffix-preview')
        .send({ teamId: 7, firstName: 'New' });

      expect(res.status).toBe(200);
      expect(UserProvisioningService.resolveNewUserIdentity).toHaveBeenCalled();
    });
  });

  describe('Pseudonymous_Username_Policy branch (task 5.3)', () => {
    beforeEach(() => {
      // A single Organisation row with the policy enabled, matching what
      // `Team.getAncestorChain` would return at index 0.
      pool.query.mockResolvedValue({
        rows: [{ id: 3, parent_team_id: null, pseudonymous_usernames: true }]
      });
    });

    it('reports required: true and never mints/writes anything for a blank callsignSuffix', async () => {
      const res = await request(app).post('/api/users/callsign-suffix-preview').send(PREVIEW_BODY);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ suffix: null, required: true, conflict: null });
      // No mint, no write: resolveNewUserIdentity (which is what would
      // mint a Pseudonymous_Username and insert a Claim_Row) was never
      // called, and no Authentik call was made.
      expect(UserProvisioningService.resolveNewUserIdentity).not.toHaveBeenCalled();
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('reports the trimmed supplied suffix as clean with no mint attempt when it is unique', async () => {
      const res = await request(app)
        .post('/api/users/callsign-suffix-preview')
        .send({ ...PREVIEW_BODY, callsignSuffix: '  Ghost1  ' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ suffix: 'Ghost1', required: false, conflict: null });
      expect(UserProvisioningService.resolveNewUserIdentity).not.toHaveBeenCalled();
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });
});

/**
 * CloudTAK Agency group enqueue at the create-and-add admin promotion
 * (Requirement 5.2 / 9.1 / 9.2 / 1.4, task 8.2/8.4).
 *
 * When the caller creates-and-adds a user as `role: 'admin'`, the route
 * promotes the just-created membership row to `'admin'` on the
 * transactional client and -- ONLY when CloudTAK is enabled -- enqueues
 * one `update_cloudtak_group` with `{ team_id }` on that SAME client so
 * the enqueue commits/rolls back atomically with the promotion. Nothing
 * enqueues when the flag is off, and nothing enqueues for a non-admin
 * (`role: 'member'`) creation.
 *
 * `isCloudTakEnabled()` reads `process.env` at call time, so toggling
 * `process.env.CLOUDTAK_ENABLED` here is sufficient; it is saved and
 * restored around each test.
 */
describe('POST /api/users/create-and-add CloudTAK admin-promotion enqueue (Requirement 5.2 / 9.2 / 1.4)', () => {
  let app;
  let originalFetch;
  let savedFlag;

  function buildAdminMockClient() {
    return {
      query: jest.fn().mockImplementation((sql) => {
        if (sql.includes('SELECT id FROM users WHERE authentik_user_id')) {
          return Promise.resolve({ rows: [{ id: 55 }] });
        }
        return Promise.resolve({ rows: [] });
      }),
      release: jest.fn()
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
    originalFetch = global.fetch;
    savedFlag = process.env.CLOUDTAK_ENABLED;
    pool.query.mockResolvedValue({ rows: [] });
    // `jest.clearAllMocks()` clears recorded calls but NOT implementations,
    // so restore the benign Phase-0 default here in case an earlier test in
    // this file left `resolveNewUserIdentity` rejecting.
    UserProvisioningService.resolveNewUserIdentity.mockResolvedValue({
      username: 'newuser@example.com',
      callsignSuffix: null,
      pseudonymous: false,
      organisationId: 1,
      organisationPrefix: 'ORG',
      claimId: null
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (savedFlag === undefined) {
      delete process.env.CLOUDTAK_ENABLED;
    } else {
      process.env.CLOUDTAK_ENABLED = savedFlag;
    }
  });

  it("enqueues one update_cloudtak_group with { team_id } on the transactional client for a role='admin' creation when the flag is on", async () => {
    process.env.CLOUDTAK_ENABLED = 'true';
    mockAuthentikSuccess();
    const mockClient = buildAdminMockClient();
    pool.connect.mockResolvedValue(mockClient);
    EventPublisher.publishOperation.mockResolvedValue('op-id');

    const res = await request(app)
      .post('/api/users/create-and-add')
      .send({ ...VALID_BODY, role: 'admin' });

    expect(res.status).toBe(201);
    // The membership row was promoted to 'admin' on the transactional client.
    expect(mockClient.query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE team_memberships SET role = $3'),
      [7, 55, 'admin']
    );
    // ...and the CloudTAK enqueue rides the SAME transactional client.
    expect(EventPublisher.publishOperation).toHaveBeenCalledWith(
      'update_cloudtak_group',
      { team_id: 7 },
      1,
      mockClient
    );
  });

  it("enqueues NOTHING when the flag is off, even for a role='admin' creation (Requirement 1.4)", async () => {
    process.env.CLOUDTAK_ENABLED = 'false';
    mockAuthentikSuccess();
    const mockClient = buildAdminMockClient();
    pool.connect.mockResolvedValue(mockClient);
    EventPublisher.publishOperation.mockResolvedValue('op-id');

    const res = await request(app)
      .post('/api/users/create-and-add')
      .send({ ...VALID_BODY, role: 'admin' });

    expect(res.status).toBe(201);
    expect(EventPublisher.publishOperation).not.toHaveBeenCalledWith(
      'update_cloudtak_group',
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
  });

  it("enqueues no update_cloudtak_group for a non-admin (role='member') creation, even with the flag on", async () => {
    process.env.CLOUDTAK_ENABLED = 'true';
    mockAuthentikSuccess();
    const mockClient = buildAdminMockClient();
    pool.connect.mockResolvedValue(mockClient);
    EventPublisher.publishOperation.mockResolvedValue('op-id');

    const res = await request(app)
      .post('/api/users/create-and-add')
      .send({ ...VALID_BODY, role: 'member' });

    expect(res.status).toBe(201);
    expect(EventPublisher.publishOperation).not.toHaveBeenCalledWith(
      'update_cloudtak_group',
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
  });
});

/**
 * Bugfix (silent welcome-email failures): `sendApprovalEmail` is called
 * post-COMMIT (Phase 3), wrapped in its own try/catch. Previously that
 * catch only logged; the account was created either way and the caller
 * had no way to know the invite never went out. `welcomeEmailSent` now
 * rides along on the same 201 response so the admin gets a chance to
 * notice and follow up (see `client/src/pages/TeamDetail.jsx`'s and
 * `Users.jsx`'s own toast handling).
 *
 * These tests use the REAL `EmailService` (not mocked) the same way the
 * rest of this file already does -- `sendApprovalEmail` -> `sendEmail`
 * looks up an `email_templates` row via the mocked `pool.query`, which
 * every other describe block in this file leaves returning `{ rows: [] }`
 * by default; a template lookup returning no rows is exactly what makes
 * `sendEmail` throw (`Email template not found: ...`), which is why the
 * existing "success" tests above already log (and swallow, pre-fix) an
 * email failure without asserting on it one way or the other. That
 * default behavior is now the FALSE case below; the TRUE case stubs a
 * matching `email_templates` row instead of mocking `EmailService`
 * itself, so the assertion exercises the real send path rather than a
 * mock that could drift from it.
 */
describe('POST /api/users/create-and-add welcomeEmailSent (bugfix: silent welcome-email failures)', () => {
  let app;
  let originalFetch;

  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  function buildMockClient() {
    return {
      query: jest.fn().mockImplementation((sql) => {
        if (sql.includes('SELECT id FROM users WHERE authentik_user_id')) {
          return Promise.resolve({ rows: [{ id: 55 }] });
        }
        return Promise.resolve({ rows: [] });
      }),
      release: jest.fn()
    };
  }

  it('reports welcomeEmailSent: false, without failing the request or affecting the created user, when the email template lookup fails', async () => {
    mockAuthentikSuccess();
    pool.connect.mockResolvedValue(buildMockClient());
    // No `email_templates` row for `access_request_approved` -- the
    // default `{ rows: [] }` every other describe block in this file
    // already relies on, making `EmailService.sendEmail` throw
    // `Email template not found: access_request_approved`.
    pool.query.mockResolvedValue({ rows: [] });

    const res = await request(app).post('/api/users/create-and-add').send(VALID_BODY);

    expect(res.status).toBe(201);
    expect(res.body.welcomeEmailSent).toBe(false);
    // The account was still created -- a failed send is never grounds
    // to roll back the already-committed local/Authentik writes.
    expect(res.body.user.email).toBe(VALID_BODY.email);
  });

  it('reports welcomeEmailSent: true when the email template lookup and send both succeed', async () => {
    mockAuthentikSuccess();
    pool.connect.mockResolvedValue(buildMockClient());
    authentikService.createActivationLink.mockResolvedValue({ link: 'https://account.example.test/if/flow/tak-recovery-flow/?flow_token=abc', windowExpiresAt: new Date('2030-01-08T00:00:00Z') });
    pool.query.mockImplementation((sql) => {
      if (typeof sql === 'string' && sql.includes('FROM email_templates')) {
        return Promise.resolve({
          rows: [{ subject_template: 'Welcome', body_template: 'Hello {{first_name}} {{password_reset_url}}' }]
        });
      }
      return Promise.resolve({ rows: [] });
    });
    const res = await request(app).post('/api/users/create-and-add').send(VALID_BODY);
    expect(res.status).toBe(201);
    expect(res.body.welcomeEmailSent).toBe(true);
    // the welcome email carries a one-time activation link made for the NEW Authentik user, not the generic page
    expect(authentikService.createActivationLink).toHaveBeenCalledTimes(1);
    expect(mockSendMail.mock.calls[0][0].html).toContain('flow_token=abc');
  });
  it('reports welcomeEmailSent: false and sends nothing when the activation link cannot be made', async () => {
    mockAuthentikSuccess();
    pool.connect.mockResolvedValue(buildMockClient());
    authentikService.createActivationLink.mockRejectedValue(new Error('Authentik is down'));
    pool.query.mockImplementation((sql) => {
      if (typeof sql === 'string' && sql.includes('FROM email_templates')) {
        return Promise.resolve({ rows: [{ subject_template: 'Welcome', body_template: 'Hello {{password_reset_url}}' }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const res = await request(app).post('/api/users/create-and-add').send(VALID_BODY);
    expect(res.status).toBe(201);
    expect(res.body.welcomeEmailSent).toBe(false);
    expect(mockSendMail).not.toHaveBeenCalled();
  });
});
