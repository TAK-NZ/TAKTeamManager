/**
 * LostDeviceService: refusals, the order of the steps (Authentik first), a failed step not skipping the later ones,
 * running only some steps, the certificate checks that happen BEFORE the first step, and the single audit row.
 */
jest.mock('../../config/database', () => ({ query: jest.fn() }));
const mockLogger = { info: jest.fn(), error: jest.fn(), debug: jest.fn(), warn: jest.fn() };
jest.mock('../../config/logger', () => ({ createLogger: jest.fn(() => mockLogger) }));
jest.mock('../EventPublisher', () => ({ publishOperation: jest.fn() }));
jest.mock('../DeviceManagementService', () => ({ assertCanRevokeManaged: jest.fn(), assertCanRevokeOwn: jest.fn() }));
jest.mock('../UserSessionService', () => {
  const actual = jest.requireActual('../UserSessionService');
  return {
    getTarget: jest.fn(),
    endAuthentikSessions: jest.fn(),
    endTtmSessions: jest.fn(),
    endCloudTakSessions: jest.fn(),
    hasFailure: actual.hasFailure,
    FAILURE_TEXT: actual.FAILURE_TEXT
  };
});

const pool = require('../../config/database');
const EventPublisher = require('../EventPublisher');
const DeviceManagementService = require('../DeviceManagementService');
const UserSessionService = require('../UserSessionService');
const LostDeviceService = require('../LostDeviceService');
const { LostDeviceError } = LostDeviceService;

const TARGET = {
  id: 42, username: 'pat', email: 'p@example.test', authentikUserId: '900',
  isTeamDevice: false, accountStatus: 'active', isAuthentikAdmin: false
};
const ACTOR = { userId: 7, is_global_manager: false };
const GLOBAL = { userId: 7, is_global_manager: true };
const SESSION = '0b2c4a8e-1f6d-4c52-9a7e-3d5b8c1e2f40';
const OK_AUTHENTIK = { status: 'ok', ended: 2 };
const OK_TTM = { status: 'ok' };
const OK_CLOUDTAK = { status: 'ok', ended: 3, sessionIds: [SESSION] };

let calls;

function auditRow() {
  const call = pool.query.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO audit_logs'));
  return call ? { params: call[1], details: JSON.parse(call[1][4]) } : null;
}
function auditRows() {
  return pool.query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO audit_logs'));
}

describe('LostDeviceService.run', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    calls = [];
    pool.query.mockResolvedValue({ rows: [] });
    UserSessionService.getTarget.mockResolvedValue({ ...TARGET });
    UserSessionService.endAuthentikSessions.mockImplementation(async () => { calls.push('authentik'); return OK_AUTHENTIK; });
    UserSessionService.endTtmSessions.mockImplementation(async () => { calls.push('ttm'); return OK_TTM; });
    UserSessionService.endCloudTakSessions.mockImplementation(async () => { calls.push('cloudtak'); return OK_CLOUDTAK; });
    DeviceManagementService.assertCanRevokeManaged.mockImplementation(async () => { calls.push('assert-certificate'); });
    EventPublisher.publishOperation.mockImplementation(async () => { calls.push('certificate'); return 'op'; });
  });

  it('ends the Authentik sessions, then the Team Manager sessions, then the CloudTAK sessions, and audits one row', async () => {
    const result = await LostDeviceService.run(42, ACTOR, { confirmation: 'pat' });
    expect(calls).toEqual(['authentik', 'ttm', 'cloudtak']);
    expect(result).toEqual({ status: 'completed', userId: 42, steps: { authentik: OK_AUTHENTIK, ttm: OK_TTM, cloudtak: OK_CLOUDTAK } });
    expect(UserSessionService.endTtmSessions).toHaveBeenCalledWith(42);
    expect(UserSessionService.endAuthentikSessions).toHaveBeenCalledWith('900');
    expect(UserSessionService.endCloudTakSessions).toHaveBeenCalledWith('pat', { sessionId: undefined, deps: undefined });
    expect(auditRows()).toHaveLength(1);
    expect(auditRow().params.slice(0, 4)).toEqual([7, 'user.lost_device', 'user', 42]);
    expect(auditRow().details).toMatchObject({ status: 'completed', steps: { authentik: { status: 'ok', ended: 2 }, ttm: { status: 'ok' }, cloudtak: { status: 'ok', ended: 3 } } });
  });

  it('revokes the chosen certificate last, with the device-scoped payload', async () => {
    const result = await LostDeviceService.run(42, ACTOR, { confirmation: 'pat', clientUid: 'ANDROID-abc' });
    expect(calls).toEqual(['assert-certificate', 'authentik', 'ttm', 'cloudtak', 'certificate']);
    expect(EventPublisher.publishOperation).toHaveBeenCalledWith(
      'revoke_tak_certificates', { client_uid: 'ANDROID-abc', target_user_id: 42 }, 7
    );
    expect(result.steps.certificate).toEqual({ status: 'ok', clientUid: 'ANDROID-abc' });
    expect(auditRow().details.steps.certificate).toEqual({ status: 'ok', clientUid: 'ANDROID-abc' });
  });

  it('passes the session id on so only that CloudTAK session is ended', async () => {
    await LostDeviceService.run(42, ACTOR, { confirmation: 'pat', sessionId: SESSION });
    expect(UserSessionService.endCloudTakSessions).toHaveBeenCalledWith('pat', { sessionId: SESSION, deps: undefined });
  });

  it('runs no certificate step without a clientUid, and never asks about a certificate', async () => {
    await LostDeviceService.run(42, ACTOR, { confirmation: 'pat' });
    expect(DeviceManagementService.assertCanRevokeManaged).not.toHaveBeenCalled();
    expect(EventPublisher.publishOperation).not.toHaveBeenCalled();
  });

  describe('a failed step', () => {
    it('does not skip the later steps, and the run is incomplete', async () => {
      UserSessionService.endAuthentikSessions.mockImplementation(async () => { calls.push('authentik'); return { status: 'failed', error: 'Authentik did not end the sessions' }; });
      const result = await LostDeviceService.run(42, ACTOR, { confirmation: 'pat', clientUid: 'ANDROID-abc' });
      expect(calls).toEqual(['assert-certificate', 'authentik', 'ttm', 'cloudtak', 'certificate']);
      expect(result.status).toBe('incomplete');
      expect(result.steps.authentik.status).toBe('failed');
      expect(result.steps.ttm.status).toBe('ok');
      expect(result.steps.cloudtak.status).toBe('ok');
      expect(result.steps.certificate.status).toBe('ok');
      expect(auditRow().details.status).toBe('incomplete');
    });

    it('a failed Team Manager step does not skip CloudTAK or the certificate, and is reported', async () => {
      UserSessionService.endTtmSessions.mockImplementation(async () => { calls.push('ttm'); return { status: 'failed', error: 'TAK Team Manager did not end the sessions' }; });
      const result = await LostDeviceService.run(42, ACTOR, { confirmation: 'pat', clientUid: 'ANDROID-abc' });
      expect(calls).toEqual(['assert-certificate', 'authentik', 'ttm', 'cloudtak', 'certificate']);
      expect(result.status).toBe('incomplete');
      expect(result.steps.ttm).toEqual({ status: 'failed', error: 'TAK Team Manager did not end the sessions' });
      expect(auditRow().details.steps.ttm).toEqual({ status: 'failed' });
    });

    it('reports a CloudTAK failure and a failed certificate queue without throwing', async () => {
      UserSessionService.endCloudTakSessions.mockResolvedValue({ status: 'failed', error: 'CloudTAK did not end the sessions', ended: 1, failed: 2, sessionIds: [SESSION] });
      EventPublisher.publishOperation.mockRejectedValue(new Error('queue down 10.0.0.9'));
      const result = await LostDeviceService.run(42, ACTOR, { confirmation: 'pat', clientUid: 'ANDROID-abc' });
      expect(result.status).toBe('incomplete');
      expect(result.steps.cloudtak).toMatchObject({ status: 'failed', ended: 1, failed: 2 });
      expect(result.steps.certificate).toMatchObject({ status: 'failed', clientUid: 'ANDROID-abc' });
      expect(JSON.stringify(result)).not.toContain('10.0.0.9');
      expect(auditRow().details.steps.cloudtak).toMatchObject({ status: 'failed', ended: 1, failed: 2 });
    });

    it('is still audited when the audit write itself fails, and the run result is unchanged', async () => {
      pool.query.mockRejectedValue(new Error('audit down'));
      await expect(LostDeviceService.run(42, ACTOR, { confirmation: 'pat' })).resolves.toMatchObject({ status: 'completed' });
    });
  });

  describe('running only some steps (a retry)', () => {
    it('runs only the steps asked for, in the fixed order', async () => {
      const result = await LostDeviceService.run(42, ACTOR, { confirmation: 'pat', clientUid: 'ANDROID-abc', steps: ['certificate', 'authentik'] });
      expect(calls).toEqual(['assert-certificate', 'authentik', 'certificate']);
      expect(Object.keys(result.steps)).toEqual(['authentik', 'certificate']);
    });

    it('can retry only the Team Manager step', async () => {
      const result = await LostDeviceService.run(42, ACTOR, { confirmation: 'pat', steps: ['ttm'] });
      expect(calls).toEqual(['ttm']);
      expect(Object.keys(result.steps)).toEqual(['ttm']);
    });

    it('ignores a step name it does not know, and falls back to all steps for an empty list', async () => {
      await LostDeviceService.run(42, ACTOR, { confirmation: 'pat', steps: ['cloudtak', 'format-disk'] });
      expect(calls).toEqual(['cloudtak']);
      calls.length = 0;
      await LostDeviceService.run(42, ACTOR, { confirmation: 'pat', steps: [] });
      expect(calls).toEqual(['authentik', 'ttm', 'cloudtak']);
    });
  });

  describe('certificate checks happen BEFORE the first step', () => {
    it('refuses without ending any session when the certificate is not the target\'s or not revocable', async () => {
      const refusal = Object.assign(new Error('A CloudTAK certificate cannot be revoked'), { name: 'DeviceNotRevocableError' });
      DeviceManagementService.assertCanRevokeManaged.mockRejectedValue(refusal);
      await expect(LostDeviceService.run(42, ACTOR, { confirmation: 'pat', clientUid: 'jsmith (Web)' })).rejects.toBe(refusal);
      expect(UserSessionService.endAuthentikSessions).not.toHaveBeenCalled();
      expect(UserSessionService.endCloudTakSessions).not.toHaveBeenCalled();
      expect(EventPublisher.publishOperation).not.toHaveBeenCalled();
      expect(auditRow()).toBeNull();
    });

    it('asks as the acting administrator about the target user', async () => {
      await LostDeviceService.run(42, ACTOR, { confirmation: 'pat', clientUid: 'ANDROID-abc' });
      expect(DeviceManagementService.assertCanRevokeManaged).toHaveBeenCalledWith(ACTOR, 42, 'ANDROID-abc');
    });
  });

  describe('refusals (no step runs, nothing is audited)', () => {
    async function expectRefused(request, actor, status, target = {}) {
      UserSessionService.getTarget.mockResolvedValue(target === null ? null : { ...TARGET, ...target });
      await expect(LostDeviceService.run(42, actor, request)).rejects.toMatchObject({ name: 'LostDeviceError', status });
      expect(UserSessionService.endAuthentikSessions).not.toHaveBeenCalled();
      expect(UserSessionService.endCloudTakSessions).not.toHaveBeenCalled();
      expect(EventPublisher.publishOperation).not.toHaveBeenCalled();
      expect(auditRow()).toBeNull();
    }

    it('an unknown user is a 404', async () => {
      await expectRefused({ confirmation: 'pat' }, ACTOR, 404, null);
    });

    it('the administrator\'s own account is refused: a second administrator is needed', async () => {
      await expectRefused({ confirmation: 'pat' }, { userId: 42, is_global_manager: true }, 400);
    });

    it('a team device, and an account with no Authentik identity, are refused', async () => {
      await expectRefused({ confirmation: 'pat' }, ACTOR, 400, { isTeamDevice: true });
      await expectRefused({ confirmation: 'pat' }, ACTOR, 400, { authentikUserId: null });
    });

    it('an Authentik administrator is reserved for a Global Manager', async () => {
      await expectRefused({ confirmation: 'pat' }, ACTOR, 403, { isAuthentikAdmin: true });
      await expect(LostDeviceService.run(42, GLOBAL, { confirmation: 'pat' }))
        .resolves.toMatchObject({ status: 'completed' });
    });

    it('a wrong, missing, differently cased or padded confirmation is refused (exact, untrimmed)', async () => {
      for (const confirmation of [undefined, null, '', 'Pat', 'PAT', ' pat', 'pat ', 'pa', 42, ['pat'], { toString: () => 'pat' }]) {
        await expectRefused({ confirmation }, ACTOR, 400);
      }
    });

    it('a suspended account is allowed, so a failed suspend can be retried with Lost device', async () => {
      UserSessionService.getTarget.mockResolvedValue({ ...TARGET, accountStatus: 'suspended' });
      await expect(LostDeviceService.run(42, ACTOR, { confirmation: 'pat' })).resolves.toMatchObject({ status: 'completed' });
    });

    it('refuses with a LostDeviceError class the route can recognise', () => {
      expect(new LostDeviceError('x', 403)).toMatchObject({ name: 'LostDeviceError', status: 403 });
    });
  });

  it('writes only ids, counts and the device uid to the audit row: no address, user agent or error text', async () => {
    UserSessionService.endAuthentikSessions.mockResolvedValue({ status: 'failed', error: 'Authentik did not end the sessions' });
    await LostDeviceService.run(42, ACTOR, { confirmation: 'pat', clientUid: 'ANDROID-abc' });
    const raw = auditRow().params[4];
    expect(raw).not.toContain('Authentik did not end the sessions');
    expect(auditRow().details.steps.authentik).toEqual({ status: 'failed' });
  });
});

describe('LostDeviceService.runOwn (the person signs themselves out)', () => {
  const SELF = { userId: 42, is_global_manager: false };

  beforeEach(() => {
    jest.clearAllMocks();
    calls = [];
    pool.query.mockResolvedValue({ rows: [] });
    UserSessionService.getTarget.mockResolvedValue({ ...TARGET });
    UserSessionService.endAuthentikSessions.mockImplementation(async () => { calls.push('authentik'); return OK_AUTHENTIK; });
    UserSessionService.endTtmSessions.mockImplementation(async () => { calls.push('ttm'); return OK_TTM; });
    UserSessionService.endCloudTakSessions.mockImplementation(async () => { calls.push('cloudtak'); return OK_CLOUDTAK; });
    DeviceManagementService.assertCanRevokeOwn.mockImplementation(async () => { calls.push('assert-own-certificate'); });
    EventPublisher.publishOperation.mockImplementation(async () => { calls.push('certificate'); return 'op'; });
  });

  it('signs the caller out: Authentik, then Team Manager, then CloudTAK, for the caller and nobody else', async () => {
    const result = await LostDeviceService.runOwn(SELF, { confirmation: 'pat' });
    expect(calls).toEqual(['authentik', 'ttm', 'cloudtak']);
    expect(UserSessionService.getTarget).toHaveBeenCalledWith(42);
    expect(UserSessionService.endTtmSessions).toHaveBeenCalledWith(42);
    expect(result).toEqual({ status: 'completed', userId: 42, steps: { authentik: OK_AUTHENTIK, ttm: OK_TTM, cloudtak: OK_CLOUDTAK } });
  });

  it('is allowed on your own account (the administrator rule that refuses it does not apply)', async () => {
    await expect(LostDeviceService.runOwn(SELF, { confirmation: 'pat' })).resolves.toMatchObject({ status: 'completed' });
  });

  it('is allowed for an Authentik administrator acting on themselves, who is not a Global Manager', async () => {
    UserSessionService.getTarget.mockResolvedValue({ ...TARGET, isAuthentikAdmin: true });
    await expect(LostDeviceService.runOwn(SELF, { confirmation: 'pat' })).resolves.toMatchObject({ status: 'completed' });
  });

  it('can name nobody else: the target is the caller whatever the request carries', async () => {
    await LostDeviceService.runOwn(SELF, { confirmation: 'pat', userId: 99, targetUserId: 99, username: 'someone-else' });
    expect(UserSessionService.getTarget).toHaveBeenCalledTimes(1);
    expect(UserSessionService.getTarget).toHaveBeenCalledWith(42);
  });

  it('never takes a session id from the request: it is always every CloudTAK session', async () => {
    await LostDeviceService.runOwn(SELF, { confirmation: 'pat', sessionId: SESSION });
    expect(UserSessionService.endCloudTakSessions).toHaveBeenCalledWith('pat', { sessionId: undefined, deps: undefined });
  });

  it('checks a chosen certificate with the OWN ownership rule, before any step, then queues it last', async () => {
    const result = await LostDeviceService.runOwn(SELF, { confirmation: 'pat', clientUid: 'ANDROID-abc' });
    expect(calls).toEqual(['assert-own-certificate', 'authentik', 'ttm', 'cloudtak', 'certificate']);
    expect(DeviceManagementService.assertCanRevokeOwn).toHaveBeenCalledWith(42, 'ANDROID-abc');
    expect(DeviceManagementService.assertCanRevokeManaged).not.toHaveBeenCalled();
    expect(EventPublisher.publishOperation).toHaveBeenCalledWith(
      'revoke_tak_certificates', { client_uid: 'ANDROID-abc', target_user_id: 42 }, 42
    );
    expect(result.steps.certificate).toEqual({ status: 'ok', clientUid: 'ANDROID-abc' });
  });

  it('refuses a certificate that is not the caller\'s, or is CloudTAK, with no step run and nothing audited', async () => {
    const refusal = Object.assign(new Error('A CloudTAK certificate cannot be revoked'), { name: 'DeviceNotRevocableError' });
    DeviceManagementService.assertCanRevokeOwn.mockRejectedValue(refusal);
    await expect(LostDeviceService.runOwn(SELF, { confirmation: 'pat', clientUid: 'pat (Web)' })).rejects.toBe(refusal);
    expect(UserSessionService.endAuthentikSessions).not.toHaveBeenCalled();
    expect(UserSessionService.endTtmSessions).not.toHaveBeenCalled();
    expect(auditRow()).toBeNull();
  });

  it('wants the caller\'s OWN username, with a message that says so', async () => {
    for (const confirmation of [undefined, '', 'Pat', 'PAT', ' pat', 'pat ', 'someone-else', 42]) {
      await expect(LostDeviceService.runOwn(SELF, { confirmation })).rejects.toMatchObject({
        name: 'LostDeviceError', status: 400, message: 'Type your username exactly to confirm'
      });
    }
    expect(UserSessionService.endAuthentikSessions).not.toHaveBeenCalled();
  });

  it('refuses a team device and an account with no Authentik identity, and an unknown caller', async () => {
    UserSessionService.getTarget.mockResolvedValue({ ...TARGET, isTeamDevice: true });
    await expect(LostDeviceService.runOwn(SELF, { confirmation: 'pat' })).rejects.toMatchObject({ status: 400 });
    UserSessionService.getTarget.mockResolvedValue({ ...TARGET, authentikUserId: null });
    await expect(LostDeviceService.runOwn(SELF, { confirmation: 'pat' })).rejects.toMatchObject({ status: 400 });
    UserSessionService.getTarget.mockResolvedValue(null);
    await expect(LostDeviceService.runOwn(SELF, { confirmation: 'pat' })).rejects.toMatchObject({ status: 404 });
    await expect(LostDeviceService.runOwn({}, { confirmation: 'pat' })).rejects.toMatchObject({ status: 404 });
    await expect(LostDeviceService.runOwn(undefined, { confirmation: 'pat' })).rejects.toMatchObject({ status: 404 });
  });

  it('audits one row with the person as actor and subject, marked as self-service', async () => {
    await LostDeviceService.runOwn(SELF, { confirmation: 'pat' });
    expect(auditRows()).toHaveLength(1);
    expect(auditRow().params.slice(0, 4)).toEqual([42, 'user.lost_device', 'user', 42]);
    expect(auditRow().details).toMatchObject({ status: 'completed', self: true });
  });

  it('the administrator path is NOT marked self-service', async () => {
    await LostDeviceService.run(42, ACTOR, { confirmation: 'pat' });
    expect(auditRow().details.self).toBeUndefined();
  });

  it('reports a failed step and lets the later ones run, like the administrator path', async () => {
    UserSessionService.endTtmSessions.mockResolvedValue({ status: 'failed', error: 'TAK Team Manager did not end the sessions' });
    const result = await LostDeviceService.runOwn(SELF, { confirmation: 'pat' });
    expect(result.status).toBe('incomplete');
    expect(result.steps.ttm.status).toBe('failed');
    expect(result.steps.cloudtak.status).toBe('ok');
  });

  it('can retry only the failed step', async () => {
    const result = await LostDeviceService.runOwn(SELF, { confirmation: 'pat', steps: ['ttm'] });
    expect(calls).toEqual(['ttm']);
    expect(Object.keys(result.steps)).toEqual(['ttm']);
  });
});
