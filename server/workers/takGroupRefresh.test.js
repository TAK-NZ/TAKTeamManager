/** Which of the Sync_Worker's Authentik writes queue a TAK Server group refresh. */
jest.mock('pg', () => ({
  Pool: jest.fn(() => ({ on: jest.fn(), query: jest.fn(), connect: jest.fn(), end: jest.fn() }))
}));
jest.mock('../config/logger', () => ({
  createLogger: jest.fn(() => ({ info: jest.fn(), debug: jest.fn(), error: jest.fn(), warn: jest.fn() }))
}));
jest.mock('../utils/fetchWithTimeout', () => ({ DEFAULT_FETCH_TIMEOUT_MS: 10000, fetchWithTimeout: jest.fn() }));
jest.mock('../services/authentikRequest', () => ({ run: (options, fn) => fn() }));
jest.mock('../services/TakGroupRefreshQueue', () => ({ queueUsernames: jest.fn(), queueAuthentikUsers: jest.fn() }));
jest.mock('../services/OwnedGroupReconciler', () => ({ fetchGroupMemberUsernames: jest.fn() }));
const { fetchWithTimeout } = require('../utils/fetchWithTimeout');
const queue = require('../services/TakGroupRefreshQueue');
const reconciler = require('../services/OwnedGroupReconciler');
const SyncWorker = require('./syncWorker');

const ENV = { ...process.env };
let worker;
beforeEach(() => {
  jest.clearAllMocks();
  process.env.DEVICE_MGMT_ENABLED = 'true';
  process.env.TAK_GROUP_REFRESH_DELAY_SECONDS = '360';
  worker = new SyncWorker();
  worker.getUser = jest.fn(async () => ({ id: 1, username: 'alice', authentik_user_id: 101 }));
  fetchWithTimeout.mockResolvedValue({ ok: true, status: 204 });
});
afterAll(() => {
  process.env = ENV;
});

describe.each(['addUserToGroup', 'removeUserFromGroup'])('%s', (method) => {
  it('queues the person once Authentik has accepted the change', async () => {
    await worker[method]({ target_user_id: 1, target_group_id: 'g' });
    expect(queue.queueUsernames).toHaveBeenCalledWith(['alice'], expect.anything());
  });

  it('queues nothing when Authentik refuses it', async () => {
    fetchWithTimeout.mockResolvedValue({ ok: false, status: 500, statusText: 'Error' });
    await expect(worker[method]({ target_user_id: 1, target_group_id: 'g' })).rejects.toThrow();
    expect(queue.queueUsernames).not.toHaveBeenCalled();
  });
});

describe('removeTeamChannelGroup', () => {
  const payload = { channel_id: 1, authentik_group_id: 'g' };

  it('reads the members before deleting the group, then queues them', async () => {
    const order = [];
    reconciler.fetchGroupMemberUsernames.mockImplementation(async () => {
      order.push('read');
      return [{ pk: '101', username: 'alice' }];
    });
    fetchWithTimeout.mockImplementation(async () => {
      order.push('delete');
      return { ok: true, status: 204 };
    });
    await worker.removeTeamChannelGroup(payload);
    expect(order).toEqual(['read', 'delete']);
    expect(queue.queueUsernames).toHaveBeenCalledWith(['alice'], expect.anything());
  });

  it('still deletes the group when the members cannot be read', async () => {
    reconciler.fetchGroupMemberUsernames.mockRejectedValue(new Error('unreachable'));
    await worker.removeTeamChannelGroup(payload);
    const [url, options] = fetchWithTimeout.mock.calls[0];
    expect({ url: url.endsWith('/core/groups/g/'), method: options.method }).toEqual({ url: true, method: 'DELETE' });
  });

  it('makes no extra read while the refresh is off', async () => {
    process.env.TAK_GROUP_REFRESH_DELAY_SECONDS = '0';
    await worker.removeTeamChannelGroup(payload);
    expect(reconciler.fetchGroupMemberUsernames).not.toHaveBeenCalled();
  });
});
