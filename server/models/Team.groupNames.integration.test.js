/**
 * Real-Postgres guard for the group-name rules (server/utils/groupNameRules.js) as Team and Channel apply them:
 * near-duplicate names (accents, capitals), a custom channel whose name equals a Sub_Team's, a reserved `_READ`/`_WRITE`
 * token, and that the lookup only looks at the Organisation's own channels. The mocked unit tests cannot see the SQL.
 *
 * Excluded from `npm test` (`*.integration.test.js`). Run explicitly:
 *
 *   npx jest server/models/Team.groupNames.integration.test.js --testPathIgnorePatterns=/node_modules/ /client/
 */
const path = require('path');
const {
  createThrowawayDatabase,
  dropThrowawayDatabase,
  runMigrationChain
} = require('../../database/testHelpers/throwawayDatabase');
const ORIGINAL_ENV = {
  DB_HOST: process.env.DB_HOST,
  DB_PORT: process.env.DB_PORT,
  DB_NAME: process.env.DB_NAME,
  DB_USER: process.env.DB_USER,
  DB_PASSWORD: process.env.DB_PASSWORD,
  AUTHENTIK_URL: process.env.AUTHENTIK_URL,
  CHANNEL_FOLDER_SEPARATOR: process.env.CHANNEL_FOLDER_SEPARATOR
};
process.env.DB_HOST = process.env.DB_HOST || 'localhost';
process.env.DB_PORT = process.env.DB_PORT || '15433';
process.env.DB_USER = process.env.DB_USER || 'postgres';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'postgres123';
process.env.CHANNEL_FOLDER_SEPARATOR = ' - ';
// No Authentik here: group creation fails and falls back to the queued reconcile, which is what the bulk import path does
delete process.env.AUTHENTIK_URL;
const MIGRATIONS_DIR = path.join(__dirname, '..', '..', 'database', 'migrations');
const DB_NAME = `team_group_names_test_${Date.now()}`;
describe('group names against a real database', () => {
  let adminPool;
  let pool;
  let Team;
  let GroupNameCollisionService;
  let fenz;
  let other;
  const sub = (name, parent) => Team.create({ name, parent_team_id: parent.id, deferGroupCreation: true });
  const rowsFor = (teamId) => pool.query(`SELECT display_name FROM channels WHERE team_id = $1 ORDER BY id`, [teamId]).then((r) => r.rows.map((x) => x.display_name));
  beforeAll(async () => {
    adminPool = await createThrowawayDatabase(DB_NAME, 'The group-name rules guard');
    runMigrationChain(DB_NAME, MIGRATIONS_DIR);
    process.env.DB_NAME = DB_NAME;
    pool = require('../config/database');
    Team = require('./Team');
    GroupNameCollisionService = require('../services/GroupNameCollisionService');
    fenz = await Team.create({ name: 'Fire and Emergency', callsign_prefix: 'FENZ', deferGroupCreation: true });
    other = await Team.create({ name: 'Other Org', callsign_prefix: 'OTHR', deferGroupCreation: true });
  }, 180000);
  afterAll(async () => {
    if (pool) await pool.end();
    if (adminPool) await adminPool.end();
    await dropThrowawayDatabase(DB_NAME);
    for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  it('creates a Sub_Team with its primary channel, named from the Organisation prefix', async () => {
    const maori = await sub('Māori Wardens', fenz);
    expect(await rowsFor(maori.id)).toEqual(['Teams - FENZ - Māori Wardens']);
  });
  it.each(['Maori Wardens', 'MAORI WARDENS', 'māori  wardens'])('refuses %p: it would be given the same Authentik group', async (name) => {
    const error = await sub(name, fenz).catch((e) => e);
    expect(error).toBeInstanceOf(Team.TeamNameConflictError);
    expect(error.existingName).toContain('Māori Wardens');
  });
  it('lets the same name in another Organisation (a different prefix, a different group)', async () => {
    const team = await sub('Māori Wardens', other);
    expect(await rowsFor(team.id)).toEqual(['Teams - OTHR - Māori Wardens']);
  });
  it('refuses a Sub_Team whose group name a CUSTOM channel of the Organisation already has', async () => {
    const station = await sub('Station 1', fenz);
    await pool.query(
      `INSERT INTO channels (name, display_name, description, team_id, is_primary, channel_type, custom_suffix)
       VALUES ('c', 'Teams - FENZ - Station 1 - Ops', 'x', $1, false, 'custom', 'Ops')`,
      [station.id]
    );
    const error = await sub('Station 1 - Ops', fenz).catch((e) => e);
    expect(error).toBeInstanceOf(Team.TeamNameConflictError);
    expect(error.existingName).toBe('Teams - FENZ - Station 1 - Ops');
  });
  it('refuses a rename into an existing name, and lets a team keep or re-case its own name', async () => {
    const cave = await sub('Cave', fenz);
    const rope = await sub('Rope', fenz);
    await expect(Team.update(rope.id, { name: 'cave' })).rejects.toThrow(Team.TeamNameConflictError);
    // its own name, in another case: its own channels are not counted
    await expect(Team.update(cave.id, { name: 'CAVE' })).resolves.toBeTruthy();
  });
  it.each(['Ops_READ', 'x_write'])('refuses %p before anything is written', async (name) => {
    const before = (await pool.query('SELECT count(*)::int AS n FROM teams')).rows[0].n;
    await expect(sub(name, fenz)).rejects.toThrow(Team.TeamNameReservedTokenError);
    await expect(Team.create({ name, callsign_prefix: 'ZZZ' })).rejects.toThrow(Team.TeamNameReservedTokenError);
    expect((await pool.query('SELECT count(*)::int AS n FROM teams')).rows[0].n).toBe(before);
  });
  it('looks only at channels that start with the Organisation prefix', async () => {
    const rows = await pool.query(`SELECT id FROM channels WHERE display_name ILIKE 'Teams - FENZ%'`);
    const all = await pool.query('SELECT id FROM channels');
    expect(rows.rowCount).toBeLessThan(all.rowCount);
    // OTHR's "Māori Wardens" is not a collision for FENZ's, and the other way round
    const found = await GroupNameCollisionService.findCollision({ candidateName: 'Teams - OTHR - Maori Wardens', namePrefix: 'Teams - OTHR' });
    expect(found.display_name).toBe('Teams - OTHR - Māori Wardens');
  });
});
