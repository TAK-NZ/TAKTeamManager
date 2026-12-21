'use strict';
/**
 * Rules for the Authentik group names TAK Server reads, kept pure so a property test can reach them.
 *
 * A team channel's group name is `tak_` plus the ASCII-folded channel name (`deriveTeamChannelName`), a custom channel's
 * adds a suffix, and the read-only and write-only groups add `_READ` / `_WRITE`. Three things go wrong with that:
 *
 *   1. Two different names fold to the same group name ("Māori" and "Maori"), or differ only by case. Group creation is
 *      create-or-reuse by name, so the second team would be handed the first team's group and its members.
 *   2. A name that contains `_READ` or `_WRITE`. TAK Server cuts a group name at the FIRST `_READ` or `_WRITE` to find the
 *      channel and the access mode (`LdapAuthenticator.java`), so such a name is read as another channel, with an access
 *      mode nobody chose.
 *   3. A group that exists already is reused and its CloudTAK attributes (`agencyId`, `channelId`) are overwritten, which
 *      takes the group from the team that owns it. A group that carries another team's `agencyId` must be refused.
 *
 * `groupNameKey` is what two names are compared by, `containsReservedGroupToken` is the name rule, and
 * `classifyGroupReuse` is the ownership rule. All total and never throwing.
 */
const { toAsciiIdentifier } = require('./asciiNormalize');
// The tokens TAK Server splits a group name on. Case-insensitive on purpose: only the upper-case spelling is read as an
// access suffix today, but a name that merely looks like one is confusing in every tool that lists groups.
const RESERVED_GROUP_TOKEN = /_(?:READ|WRITE)/i;
/**
 * True when a name contains `_READ` or `_WRITE` (any case) anywhere.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function containsReservedGroupToken(value) {
  return typeof value === 'string' && RESERVED_GROUP_TOKEN.test(value);
}
/**
 * What two names are compared by: the name as the group name will carry it (ASCII-folded, whitespace collapsed) in lower
 * case. Two names with the same key would be given the same group, or groups no tool tells apart.
 *
 * @param {unknown} value
 * @returns {string}
 */
function groupNameKey(value) {
  if (typeof value !== 'string') return '';
  return toAsciiIdentifier(value).toLowerCase();
}
/**
 * May an Authentik group that already has this name be used for the team (and channel) described by `expected`?
 *
 * A group is OWNED when its attributes carry an `agencyId` (the owning team) or a `channelId` (the owning channel). It may be
 * reused only by that owner. A group with neither (made by hand, or by a version before the attributes existed) is
 * `unowned` and may be reused, as before: the attributes are then written onto it.
 *
 * @param {unknown} existingAttributes  the attributes of the group found by name
 * @param {{ agencyId?: number|string|null, channelId?: number|string|null }} expected  who is asking
 * @returns {{ reuse: boolean, reason: 'unowned'|'same-owner'|'different-team'|'different-channel' }}
 */
function classifyGroupReuse(existingAttributes, expected) {
  const attributes = existingAttributes && typeof existingAttributes === 'object' ? existingAttributes : {};
  const asked = expected && typeof expected === 'object' ? expected : {};
  const number = (value) => (value === null || value === undefined || value === '' ? null : Number(value));
  const holdsAgency = number(attributes.agencyId);
  const holdsChannel = number(attributes.channelId);
  if (holdsAgency === null && holdsChannel === null) return { reuse: true, reason: 'unowned' };
  const wantsAgency = number(asked.agencyId);
  const wantsChannel = number(asked.channelId);
  if (holdsAgency !== null && holdsAgency !== wantsAgency) return { reuse: false, reason: 'different-team' };
  // The channel id is only known once the channel row exists; when the caller does not know it yet, the team decides
  if (holdsChannel !== null && wantsChannel !== null && holdsChannel !== wantsChannel) {
    return { reuse: false, reason: 'different-channel' };
  }
  return { reuse: true, reason: 'same-owner' };
}
module.exports = { RESERVED_GROUP_TOKEN, containsReservedGroupToken, groupNameKey, classifyGroupReuse };
