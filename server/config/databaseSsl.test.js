const { resolveSslOption } = require('./databaseSsl');
describe('resolveSslOption', () => {
  it('is false outside production, whatever DB_CA_PATH says', () => {
    for (const NODE_ENV of ['test', 'development', undefined]) {
      expect(resolveSslOption({ NODE_ENV, DB_CA_PATH: '/certs/ca.pem' }, () => { throw new Error('must not read') })).toBe(false);
    }
  });
  it('verifies in production without a CA path or with a blank one', () => {
    expect(resolveSslOption({ NODE_ENV: 'production' })).toEqual({ rejectUnauthorized: true });
    expect(resolveSslOption({ NODE_ENV: 'production', DB_CA_PATH: '   ' })).toEqual({ rejectUnauthorized: true });
  });
  it('verifies against the CA bundle DB_CA_PATH names', () => {
    const read = jest.fn(() => Buffer.from('PEM'));
    expect(resolveSslOption({ NODE_ENV: 'production', DB_CA_PATH: '/app/rds.pem' }, read)).toEqual({ rejectUnauthorized: true, ca: Buffer.from('PEM') });
    expect(read).toHaveBeenCalledWith('/app/rds.pem');
  });
});
