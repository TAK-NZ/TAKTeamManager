/**
 * Pure rules for joint channels: naming, end dates, who may do what and whose approval a new organisation needs.
 *
 * An `actor` is the one DeploymentService.getActor builds:
 * `{ userId, isGlobalManager, organisationId, isOrgAdmin, isNzOrganisation }`.
 */
const { JOINT_CHANNEL_PREFIX, JOINT_CHANNEL_MAX_MONTHS } = require('../config/jointChannels');
const { toAsciiIdentifier } = require('./asciiNormalize');
const { canCreate, canManagePeople, isIsoDate } = require('./deploymentRules');

const NAME_RULE = 'Use 2 to 40 letters, numbers, spaces or hyphens for the channel name';
const NAME_PATTERN = /^[\p{Script=Latin}0-9][\p{Script=Latin}0-9 -]{1,39}$/u;

/** The name as stored: composed, trimmed, single-spaced. */
const cleanName = (value) => String(value ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();

/**
 * Whether a cleaned name can be a channel name. Every character must survive ASCII folding (a macron does, `Æ` does
 * not), so the group name TAK Server shows is the name that was typed.
 */
const isValidName = (name) => NAME_PATTERN.test(name) && toAsciiIdentifier(name).length === name.length;

/** What names are compared by: two that would give the same group are the same name. */
const nameKey = (name) => toAsciiIdentifier(name).toLowerCase();

/** `Joint - Kauri`: what a person sees. */
const channelName = (name, separator) => `${JOINT_CHANNEL_PREFIX}${separator}${name}`;

/** The Authentik group name. */
const groupName = (name, separator) => `tak_${JOINT_CHANNEL_PREFIX}${separator}${toAsciiIdentifier(name)}`;

/** The latest end date allowed, counted from `today` (`YYYY-MM-DD`). */
function maxEndDate(today) {
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + JOINT_CHANNEL_MAX_MONTHS);
  return date.toISOString().slice(0, 10);
}

/** Null when the date is allowed, otherwise why not. */
function endDateProblem(endsAt, today) {
  if (!isIsoDate(endsAt) || endsAt < today) return 'The end date must be today or later';
  if (endsAt > maxEndDate(today)) return `The end date can be at most ${JOINT_CHANNEL_MAX_MONTHS} months away`;
  return null;
}

const isOrgAdminOf = (actor, teamId) => Boolean(actor.isOrgAdmin) && teamId != null && actor.organisationId === teamId;

/** Invite, edit, remove organisations and end the channel: Global Managers or the owning organisation's admins. */
const canManage = (actor, channel) => Boolean(actor.isGlobalManager) || isOrgAdminOf(actor, channel.owner_team_id);

/**
 * Whether the channel exists as far as this actor is concerned: Global Managers and the admins of participating
 * organisations. An invited organisation that is not approved yet is not participating.
 */
const canSee = (actor, participantIds) =>
  Boolean(actor.isGlobalManager) || (Boolean(actor.isOrgAdmin) && participantIds.includes(actor.organisationId));

/**
 * The organisations that still have to approve an invitation: every one with people on the channel, except the one
 * inviting, less those that have approved. Worked out when asked, so an organisation that adds its first people while
 * an invitation waits is asked too.
 *
 * @param {number[]} organisationsWithPeople
 * @param {number|null} invitingTeamId - null when a Global Manager invites: then every one of them is asked.
 * @param {number[]} approvedBy
 * @returns {number[]}
 */
const waitingFor = (organisationsWithPeople, invitingTeamId, approvedBy) =>
  organisationsWithPeople.filter((teamId) => teamId !== invitingTeamId && !approvedBy.includes(teamId));

module.exports = {
  NAME_RULE,
  cleanName,
  isValidName,
  nameKey,
  channelName,
  groupName,
  maxEndDate,
  endDateProblem,
  canCreate,
  canManage,
  canManagePeople,
  canSee,
  waitingFor
};
