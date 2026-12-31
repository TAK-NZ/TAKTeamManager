/** The scheduled poll records that connection data is current only when the poll got it. */
jest.mock('../../utils/jobLock', () => ({
  withJobLock: async (_pool, _key, fn) => { await fn(); return { ran: true }; },
  JOB_LOCK_KEYS: {}
}));
jest.mock('../jobHeartbeat', () => ({
  HEARTBEATS: { SUBSCRIPTION_POLL: 'subscription_poll' },
  recordHeartbeat: jest.fn()
}));

const SubscriptionPoller = require('../SubscriptionPoller');
const { recordHeartbeat } = require('../jobHeartbeat');

const poller = (counts) => {
  const instance = new SubscriptionPoller({ takServerService: {}, pool: {} });
  instance.run = jest.fn().mockResolvedValue(counts);
  return instance;
};

beforeEach(() => recordHeartbeat.mockClear());

it.each([
  ['a clean poll, even one with nothing to report', { failed: 0, updated: 0 }],
  ['a poll with one bad row among good ones', { failed: 1, updated: 5 }]
])('records %s', async (_name, counts) => {
  await poller(counts).runGuarded();
  expect(recordHeartbeat).toHaveBeenCalledWith('subscription_poll', {});
});

it.each([
  ['a poll that could not reach TAK Server', undefined],
  ['a poll whose writes all failed', { failed: 3, updated: 0 }]
])('does not record %s', async (_name, counts) => {
  await poller(counts).runGuarded();
  expect(recordHeartbeat).not.toHaveBeenCalled();
});
