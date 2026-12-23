/**
 * `getUserByUsername` must URL-encode the username: a "+" in a query string
 * is read as a space, so an unencoded plus-tagged address never matched.
 */
jest.mock('axios');
jest.mock('../config/logger', () => ({
  createLogger: jest.fn(() => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn() }))
}));

describe('AuthentikService.getUserByUsername', () => {
  let mockClient;
  let authentikService;

  beforeEach(() => {
    jest.resetModules();
    mockClient = { post: jest.fn(), get: jest.fn(), delete: jest.fn() };
    const axios = require('axios');
    axios.create = jest.fn(() => mockClient);
    authentikService = require('./authentik');
  });

  it('encodes a "+" so it is not read as a space', async () => {
    mockClient.get.mockResolvedValue({ data: { results: [{ pk: 7, username: 'name+tag@example.com' }] } });

    const user = await authentikService.getUserByUsername('name+tag@example.com');

    expect(mockClient.get).toHaveBeenCalledWith('/core/users/?username=name%2Btag%40example.com');
    expect(user).toEqual({ pk: 7, username: 'name+tag@example.com' });
  });

  it('returns null when no user matches', async () => {
    mockClient.get.mockResolvedValue({ data: { results: [] } });
    await expect(authentikService.getUserByUsername('nobody')).resolves.toBeNull();
  });
});
