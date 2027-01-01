/**
 * The delayed TAK Server group refresh: when it is on, what it queues and what the job does when TAK Server refuses.
 * The SQL itself is checked in TakGroupRefresh.integration.test.js.
 */
jest.mock('../config/database', () => ({ query: jest.fn(), connect: jest.fn() }));
jest.mock('../utils/jobLock', () => ({
  JOB_LOCK_KEYS: { TAK_GROUP_REFRESH: 1 },
  withJobLock: (pool, key, fn) => fn()
}));

const pool = require('../config/database');
const { getTakGroupRefreshDelaySeconds } = require('../config/takGroupRefresh');
const queue = require('./TakGroupRefreshQueue');
const TakGroupRefreshJob = require('./TakGroupRefreshJob');

const ENV = { ...process.env };
beforeEach(() => {
  jest.clearAllMocks();
  process.env.DEVICE_MGMT_ENABLED = 'true';
  process.env.TAK_GROUP_REFRESH_DELAY_SECONDS = '360';
});
afterAll(() => {
  process.env = ENV;
});

describe('getTakGroupRefreshDelaySeconds', () => {
  it('reads a positive whole number of seconds', () => {
    expect(getTakGroupRefreshDelaySeconds()).toBe(360);
  });

  it.each(['', '0', '-1', '1.5', '6m'])('is off for %p', (value) => {
    process.env.TAK_GROUP_REFRESH_DELAY_SECONDS = value;
    expect(getTakGroupRefreshDelaySeconds()).toBeNull();
  });

  it('is off without device management, which holds the TAK Server credential', () => {
    process.env.DEVICE_MGMT_ENABLED = 'false';
    expect(getTakGroupRefreshDelaySeconds()).toBeNull();
  });
});

describe('TakGroupRefreshQueue', () => {
  it('queues each username once', async () => {
    await queue.queueUsernames(['Alice', 'alice', 'Alice', '', null]);
    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(pool.query.mock.calls[0][1]).toEqual([['Alice', 'alice'], 360]);
  });

  it('writes nothing while the refresh is off', async () => {
    process.env.TAK_GROUP_REFRESH_DELAY_SECONDS = '0';
    await queue.queueUsernames(['alice']);
    await queue.queueAuthentikUsers([5]);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('never fails the change that asked for it', async () => {
    pool.query.mockRejectedValueOnce(new Error('database is down'));
    await expect(queue.queueUsernames(['alice'])).resolves.toBeUndefined();
  });
});

describe('TakGroupRefreshJob', () => {
  const due = (n) => Array.from({ length: n }, (_, i) => ({ username: `user${i}`, due_at: new Date(0) }));
  const jobWith = (rows, refreshUserGroups) => {
    const db = { query: jest.fn(async (sql) => (sql.startsWith('SELECT') ? { rows } : { rowCount: 0 })) };
    return { db, job: new TakGroupRefreshJob({ takServerService: { refreshUserGroups }, pool: db }) };
  };
  const deletedUsernames = (db) =>
    db.query.mock.calls.filter(([sql]) => sql.includes('unnest')).map(([, values]) => values[0].length);

  it('sends 50 usernames at a time and removes what it sent', async () => {
    const send = jest.fn();
    const { db, job } = jobWith(due(120), send);
    await job.runOnce();
    expect(send.mock.calls.map(([batch]) => batch.length)).toEqual([50, 50, 20]);
    expect(deletedUsernames(db)).toEqual([50, 50, 20]);
  });

  it('keeps the rows TAK Server did not accept', async () => {
    const send = jest.fn().mockResolvedValueOnce().mockRejectedValue(new Error('unreachable'));
    const { db, job } = jobWith(due(120), send);
    await job.runOnce();
    expect(send).toHaveBeenCalledTimes(2);
    expect(deletedUsernames(db)).toEqual([50]);
  });

  it('does not start while the refresh is off', () => {
    process.env.TAK_GROUP_REFRESH_DELAY_SECONDS = '0';
    const job = new TakGroupRefreshJob({ takServerService: {} });
    job.start();
    expect(job.timer).toBeNull();
  });
});

describe('TakServerService.refreshUserGroups', () => {
  it('posts the usernames without counting a failure against the revocation circuit breaker', async () => {
    const TakServerService = require('./TakServerService');
    const service = new TakServerService({});
    service.client = { post: jest.fn().mockRejectedValue(new Error('unreachable')) };
    service.circuitBreaker.execute = jest.fn();

    await expect(service.refreshUserGroups(['alice'])).rejects.toThrow('unreachable');
    expect(service.client.post).toHaveBeenCalledWith('/Marti/api/groups/update', ['alice'], { timeout: 60000 });
    expect(service.circuitBreaker.execute).not.toHaveBeenCalled();
  });
});
