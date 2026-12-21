const GroupNameCollisionService = require('./GroupNameCollisionService');
describe('GroupNameCollisionService.findCollision', () => {
  const db = (rows) => ({ query: jest.fn().mockResolvedValue({ rows }) });
  it('narrows the query to the Organisation\'s channels with an escaped prefix, and passes the exclusions', async () => {
    const fake = db([]);
    await GroupNameCollisionService.findCollision({
      candidateName: 'Teams - A_B - Cave', namePrefix: 'Teams - A_B', excludeTeamId: 5, excludeChannelId: 8, db: fake
    });
    const [sql, params] = fake.query.mock.calls[0];
    expect(sql).toContain('FROM channels');
    expect(sql).toContain('display_name ILIKE $1');
    // an underscore in the prefix is a literal, never a wildcard
    expect(params).toEqual(['Teams - A\\_B%', 5, 8]);
  });
  it('finds the channel whose group name is the same after folding accents and case', async () => {
    const fake = db([
      { id: 1, team_id: 2, display_name: 'Teams - FENZ - Station 1' },
      { id: 2, team_id: 3, display_name: 'Teams - FENZ - Ngā Tai' }
    ]);
    const found = await GroupNameCollisionService.findCollision({ candidateName: 'Teams - FENZ - NGA TAI', namePrefix: 'Teams - FENZ', db: fake });
    expect(found).toEqual({ id: 2, team_id: 3, display_name: 'Teams - FENZ - Ngā Tai' });
  });
  it('finds nothing when the names differ, and for an empty candidate', async () => {
    const fake = db([{ id: 1, team_id: 2, display_name: 'Teams - FENZ - Station 10' }]);
    expect(await GroupNameCollisionService.findCollision({ candidateName: 'Teams - FENZ - Station 1', namePrefix: 'Teams - FENZ', db: fake })).toBeNull();
    const untouched = db([]);
    expect(await GroupNameCollisionService.findCollision({ candidateName: '', namePrefix: 'Teams', db: untouched })).toBeNull();
    expect(untouched.query).not.toHaveBeenCalled();
  });
});
