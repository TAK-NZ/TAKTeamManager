'use strict';
/**
 * Finds a channel whose Authentik group name would be the same as the one about to be created.
 *
 * Group creation is create-or-reuse by name, so two channels that derive the same group name end up sharing ONE group and
 * its members. The name is the channel's display name folded to ASCII (`deriveTeamChannelName`), so "Ngā Tai" and "Nga Tai"
 * (or a differing case) are the same group, and a custom channel's name (`<team channel> - <suffix>`) can equal the primary
 * channel of a team that is named like that suffix. The rules live in `server/utils/groupNameRules.js`; this is the lookup.
 *
 * Every team channel name starts with `Teams<separator><the organisation's prefix>`, and an organisation's prefix is ASCII
 * and unique, so only channels that start the same way can collide. The query narrows to those (one organisation's channels,
 * not the whole table) and the comparison is made here, because the folding cannot be done in SQL.
 */
const pool = require('../config/database');
const { groupNameKey } = require('../utils/groupNameRules');
const { escapeLikePattern } = require('../utils/directoryScope');
class GroupNameCollisionService {
  /**
   * @param {object} params
   * @param {string} params.candidateName  the channel display name about to be used
   * @param {string} params.namePrefix  what every channel of this organisation starts with (`Teams<sep><prefix>`)
   * @param {number|null} [params.excludeTeamId]  a team whose channels are not counted (the team being renamed)
   * @param {number|null} [params.excludeChannelId]  a channel that is not counted
   * @param {{ query: Function }} [params.db]
   * @returns {Promise<{ id: number, team_id: number, display_name: string }|null>} the channel with the same group name, if any
   */
  static async findCollision({ candidateName, namePrefix, excludeTeamId = null, excludeChannelId = null, db = pool }) {
    const wanted = groupNameKey(candidateName);
    if (wanted === '') return null;
    const result = await db.query(
      `SELECT id, team_id, display_name
         FROM channels
        WHERE display_name ILIKE $1
          AND ($2::int IS NULL OR team_id IS DISTINCT FROM $2)
          AND ($3::int IS NULL OR id <> $3)`,
      [`${escapeLikePattern(namePrefix)}%`, excludeTeamId, excludeChannelId]
    );
    return result.rows.find((row) => groupNameKey(row.display_name) === wanted) || null;
  }
}
module.exports = GroupNameCollisionService;
