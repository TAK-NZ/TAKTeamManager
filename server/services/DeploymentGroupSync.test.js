/** The Authentik side of a deployment group. Which people are covered is proven against Postgres elsewhere. */
jest.mock('../config/database', () => ({ query: jest.fn() }));
jest.mock('../utils/fetchWithTimeout', () => ({ fetchWithTimeout: jest.fn() }));
jest.mock('./OwnedGroupReconciler', () => ({ replaceGroupMembers: jest.fn() }));
jest.mock('./deploymentCoverage', () => ({ membersOfDeployment: jest.fn() }));

const { fetchWithTimeout } = require('../utils/fetchWithTimeout');
const { replaceGroupMembers } = require('./OwnedGroupReconciler');
const { membersOfDeployment } = require('./deploymentCoverage');
const { syncDeploymentGroup } = require('./DeploymentGroupSync');

const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const row = (groupId = null) => ({ id: 7, country_code: 'TON', description: null, group_id: groupId });
const dbWith = (deployment) => ({ query: jest.fn().mockResolvedValue({ rows: [deployment] }) });

beforeEach(() => {
  jest.clearAllMocks();
  membersOfDeployment.mockResolvedValue(['11', '12']);
});

it('creates the group, then writes its members even while bulk reconcile is in dry-run', async () => {
  fetchWithTimeout.mockResolvedValueOnce(ok({ results: [] })).mockResolvedValueOnce(ok({ pk: 'uuid-1' }));
  const db = dbWith(row());

  await syncDeploymentGroup(7, { db });

  expect(JSON.parse(fetchWithTimeout.mock.calls[1][1].body)).toEqual({
    name: 'tak_Overseas - Tonga',
    attributes: { channel_type: 'deployment', description: 'Overseas deployment (Bi-directional location sharing)' }
  });
  expect(db.query).toHaveBeenCalledWith('UPDATE deployments SET group_id = $1 WHERE id = $2', ['uuid-1', 7]);
  expect(replaceGroupMembers).toHaveBeenCalledWith('uuid-1', ['11', '12'], { deploymentId: 7 }, { dryRun: false });
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining('array_append'), ['tak_Overseas - Tonga', ['11', '12']]);
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining('array_remove'), ['tak_Overseas - Tonga', ['11', '12']]);
});

it('adopts a group that already has the name', async () => {
  fetchWithTimeout.mockResolvedValueOnce(ok({ results: [{ name: 'tak_Overseas - Tonga', pk: 'uuid-2' }] }));

  await syncDeploymentGroup(7, { db: dbWith(row()) });

  expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  expect(replaceGroupMembers.mock.calls[0][0]).toBe('uuid-2');
});

it('writes nothing when the covered people cannot be read', async () => {
  membersOfDeployment.mockRejectedValue(new Error('database down'));

  await expect(syncDeploymentGroup(7, { db: dbWith(row('uuid-1')) })).rejects.toThrow('database down');
  expect(replaceGroupMembers).not.toHaveBeenCalled();
});

it('reports an Authentik failure as a classified error', async () => {
  fetchWithTimeout.mockResolvedValueOnce({ ok: false, status: 503, statusText: 'Unavailable' });

  await expect(syncDeploymentGroup(7, { db: dbWith(row()) })).rejects.toMatchObject({ name: 'AuthentikApiError' });
});

it('leaves the cached groups alone when Authentik refuses the members', async () => {
  replaceGroupMembers.mockRejectedValueOnce(new Error('refused'));
  const db = dbWith(row('uuid-1'));

  await expect(syncDeploymentGroup(7, { db })).rejects.toThrow('refused');
  expect(db.query).toHaveBeenCalledTimes(1);
});
