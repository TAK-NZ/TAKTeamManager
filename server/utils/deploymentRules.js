/**
 * Pure rules for overseas deployment channels: naming, country choice and who may do what.
 *
 * An `actor` is `{ userId, isGlobalManager, organisationId, isOrgAdmin, isNzOrganisation }`. "Org admin" means a direct
 * admin of the Organisation itself; an admin of a Sub_Team has no deployment rights.
 */
const COUNTRIES = require('../config/iso3166Countries.json');
const {
  STANDING_COUNTRY_CODES,
  EXCLUDED_COUNTRY_CODES,
  DEPLOYMENT_CHANNEL_PREFIX
} = require('../config/deployments');
const { toAsciiIdentifier } = require('./asciiNormalize');

const BY_CODE = new Map(COUNTRIES.map((country) => [country.alpha3, country.name]));

const isStandingCountry = (code) => STANDING_COUNTRY_CODES.includes(code);

/** @returns {boolean} whether a deployment channel can exist for this ISO alpha-3 code. */
const isSelectableCountry = (code) => BY_CODE.has(code) && !EXCLUDED_COUNTRY_CODES.includes(code);

const countryName = (code) => BY_CODE.get(code) || code;

const selectableCountries = () =>
  COUNTRIES.filter((country) => isSelectableCountry(country.alpha3)).map((country) => ({
    code: country.alpha3,
    name: country.name,
    standing: isStandingCountry(country.alpha3)
  }));

/** `Overseas - Tonga`: what a person sees. */
const channelName = (code, separator) => `${DEPLOYMENT_CHANNEL_PREFIX}${separator}${countryName(code)}`;

/** The Authentik group name. ASCII only, and no comma, which would split an LDAP distinguished name. */
const groupName = (code, separator) =>
  `tak_${DEPLOYMENT_CHANNEL_PREFIX}${separator}${toAsciiIdentifier(countryName(code).replace(/,/g, ''))}`;

const isOrgAdminOf = (actor, teamId) => Boolean(actor.isOrgAdmin) && teamId != null && actor.organisationId === teamId;

/** Temporary channels: Global Managers, or an org admin of a New Zealand organisation. */
const canCreate = (actor) =>
  Boolean(actor.isGlobalManager || (actor.isOrgAdmin && actor.isNzOrganisation));

/** Invite and remove organisations, edit the description: Global Managers or the owner organisation's admins. */
const canManage = (actor, deployment) =>
  Boolean(actor.isGlobalManager) || isOrgAdminOf(actor, deployment.owner_team_id);

/** Add or remove an organisation's people: Global Managers, or that organisation's admins. */
const canManagePeople = (actor, organisationId) =>
  Boolean(actor.isGlobalManager) || isOrgAdminOf(actor, organisationId);

/** An organisation leaves (its own admins), or whoever manages the deployment removes it. */
const canRemoveOrganisation = (actor, deployment, organisationId) =>
  canManage(actor, deployment) || canManagePeople(actor, organisationId);

/**
 * Who owns a deployment once its owner has left: the New Zealand organisation staying longest. A standing channel, or
 * one with only foreign partners left, goes back to the Global Managers. `remaining` is ordered latest end date first.
 */
const nextOwner = (remaining, standing) =>
  (standing ? null : remaining.find((organisation) => !organisation.country_code)?.team_id) ?? null;

/**
 * Whether a person may leave a deployment themselves: only when their own decision is the sole thing covering them,
 * an approved request to join or adding themselves by name. Otherwise someone else put them on it, and `stayReason`
 * says how: 'team', 'organisation' or 'added'. `covering` is the person's rows from `coverageOfUser` for one deployment.
 */
function leaveState(covering) {
  const team = covering.find((c) => c.via_team_id !== null && c.via_team_id !== c.organisation_id);
  if (team) return { canLeave: false, stayReason: 'team', stayTeam: team.via_team_name };
  if (covering.some((c) => c.via_team_id !== null)) return { canLeave: false, stayReason: 'organisation' };
  if (covering.length > 0 && covering.every((c) => c.requested || c.self_added)) return { canLeave: true };
  return { canLeave: false, stayReason: 'added' };
}

/** The page of one deployment: Global Managers, or an org admin of a participating organisation. */
const canViewDetail = (actor, participantIds) =>
  Boolean(actor.isGlobalManager) || (Boolean(actor.isOrgAdmin) && participantIds.includes(actor.organisationId));

/** `YYYY-MM-DD` that is a real calendar date. */
function isIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Whole days from one `YYYY-MM-DD` to another. */
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);

/**
 * The reminder to send now, as its day threshold, or null. Only the closest one: a deployment created inside a
 * threshold gets one email, not every earlier one too.
 */
function dueReminder(daysLeft, reminderDays, remindedDays) {
  const reached = reminderDays.filter((days) => daysLeft <= days);
  if (daysLeft < 0 || reached.length === 0) return null;
  const threshold = Math.min(...reached);
  return remindedDays === null || remindedDays === undefined || remindedDays > threshold ? threshold : null;
}

module.exports = {
  daysBetween,
  dueReminder,
  isStandingCountry,
  isSelectableCountry,
  selectableCountries,
  countryName,
  channelName,
  groupName,
  canCreate,
  canManage,
  canManagePeople,
  canRemoveOrganisation,
  nextOwner,
  canViewDetail,
  leaveState,
  isIsoDate
};
