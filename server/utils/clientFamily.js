'use strict';
/**
 * Client_Family: which TAK client a person connected with, for the Statistics page's client mix.
 *
 * Two sources, the first more exact:
 *
 *   1. `takClient`, the `takv` platform string the client reports to TAK Server and TAK Server returns in
 *      `GET /Marti/api/subscriptions/all` (`SubscriptionInfo.takClient`, which is `takv@platform` of the connection's
 *      latest self-position message, or the literal "unknown" when there was none). Read in TAK Server's own source
 *      (`SubscriptionApi.java`, `Subscription.java`).
 *   2. The Client_Uid shape (`classifyClientType`), which works for every connection and for every past day, but
 *      cannot tell ATAK from TAK Aware, and shows TAKX as unknown.
 *
 * Platform strings, and how sure each rule is:
 *   - CloudTAK    sends `ATAK-CloudTAK` (CloudTAK `atlas-profile.ts`). Checked FIRST, because it also starts with ATAK.
 *   - ATAK        `ATAKConstants.getBrand()`, for example `ATAK-CIV` (read in the ATAK-CIV source).
 *   - TAKX        `TAKX-<product flavor>` (read in the TAKX source, `SituationalAwarenessMessageSender`).
 *   - WinTAK      `WinTAK-...`  NOT read in source (closed). Taken from the product name.
 *   - iTAK        `iTAK`        NOT read in source (closed). Taken from the product name.
 *   - TAK Aware   contains "aware"  NOT read in source (closed). Taken from the product name.
 * A value that matches none of these is NOT guessed: the Client_Uid shape decides instead, which is why the unrecognised
 * strings are logged once each (see `rememberUnrecognisedPlatform`), so a real deployment shows what to add.
 *
 * Total and never throwing: any input gives one of the CLIENT_FAMILIES values.
 */
const { CLIENT_TYPES, classifyClientType } = require('./clientType');
/**
 * The Client_Family value set. `uid_*` and `other` are the coarse families: the client could not be identified from
 * its platform string, only from the shape of its Client_Uid.
 */
const CLIENT_FAMILIES = Object.freeze({
  ATAK: 'atak',
  TAK_AWARE: 'tak_aware',
  ITAK: 'itak',
  WINTAK: 'wintak',
  TAKX: 'takx',
  CLOUDTAK: 'cloudtak',
  CLOUDTAK_ETL: 'cloudtak_etl',
  UID_ANDROID: 'uid_android',
  UID_IOS: 'uid_ios',
  UID_WINDOWS: 'uid_windows',
  OTHER: 'other'
});
const COARSE_FAMILIES = Object.freeze([
  CLIENT_FAMILIES.UID_ANDROID,
  CLIENT_FAMILIES.UID_IOS,
  CLIENT_FAMILIES.UID_WINDOWS,
  CLIENT_FAMILIES.OTHER
]);
const ALL_FAMILIES = Object.freeze(Object.values(CLIENT_FAMILIES));
const COARSE_SET = new Set(COARSE_FAMILIES);
/** True for a family that came from the Client_Uid shape alone (a more exact family may replace it). */
function isCoarseFamily(family) {
  return COARSE_SET.has(family);
}
/** The family a Client_Uid alone gives. CloudTAK is exact either way, the rest are coarse. */
function familyFromClientUid(clientUid) {
  switch (classifyClientType(clientUid)) {
    case CLIENT_TYPES.CLOUDTAK: return CLIENT_FAMILIES.CLOUDTAK;
    case CLIENT_TYPES.ANDROID: return CLIENT_FAMILIES.UID_ANDROID;
    case CLIENT_TYPES.IOS: return CLIENT_FAMILIES.UID_IOS;
    case CLIENT_TYPES.WINDOWS: return CLIENT_FAMILIES.UID_WINDOWS;
    default: return CLIENT_FAMILIES.OTHER;
  }
}
/**
 * The family a platform string gives, or null when it is empty, "unknown" or not recognised.
 *
 * @param {unknown} takClient
 * @returns {string|null}
 */
function familyFromPlatform(takClient) {
  if (typeof takClient !== 'string') return null;
  const platform = takClient.trim().toLowerCase();
  if (platform === '' || platform === 'unknown') return null;
  // Order matters: CloudTAK reports `ATAK-CloudTAK`, which also starts with `atak`
  if (platform.includes('cloudtak')) return CLIENT_FAMILIES.CLOUDTAK;
  if (platform.startsWith('takx')) return CLIENT_FAMILIES.TAKX;
  if (platform.startsWith('wintak')) return CLIENT_FAMILIES.WINTAK;
  if (platform.startsWith('atak')) return CLIENT_FAMILIES.ATAK;
  if (platform.includes('aware')) return CLIENT_FAMILIES.TAK_AWARE;
  if (platform.startsWith('itak')) return CLIENT_FAMILIES.ITAK;
  return null;
}
/**
 * Is this the Client_Uid of a CloudTAK ETL connection (`<layer name> (ETL)`)? An ETL is a data feed CloudTAK keeps
 * connected to TAK Server for a layer: no person signs in to it, so it has no CloudTAK login session to classify.
 * The same `(ETL)` marker `classifyClientType` uses.
 *
 * @param {unknown} clientUid
 * @returns {boolean}
 */
function isEtlClientUid(clientUid) {
  return typeof clientUid === 'string' && clientUid.toLowerCase().includes('(etl)');
}
/**
 * CloudTAK is one family by its platform string and its Client_Uid, but an ETL connection is not a person on a device
 * and can never be split into iOS / Android / web, so it is its own family instead of "CloudTAK (not split)".
 * Applies on top of both sources, so `familyFromClientUid` (which the history backfill SQL mirrors) is unchanged.
 *
 * @param {{ takClient?: unknown, clientUid?: unknown }} [input]
 * @returns {string} one of CLIENT_FAMILIES
 */
function classifyClientFamily(input) {
  const source = input && typeof input === 'object' ? input : {};
  const family = familyFromPlatform(source.takClient) || familyFromClientUid(source.clientUid);
  return family === CLIENT_FAMILIES.CLOUDTAK && isEtlClientUid(source.clientUid) ? CLIENT_FAMILIES.CLOUDTAK_ETL : family;
}
const MAX_REMEMBERED_PLATFORMS = 50;
const MAX_PLATFORM_LENGTH = 64;
const seenUnrecognised = new Set();
/**
 * True the first time a non-empty platform string that no rule recognises is seen (up to a cap), so the caller can log
 * it once. Bounded, so a client sending a different string on every connection cannot grow it.
 *
 * @param {unknown} takClient
 * @returns {string|null} the value to log (trimmed, shortened), or null when nothing should be logged
 */
function rememberUnrecognisedPlatform(takClient) {
  if (typeof takClient !== 'string') return null;
  const value = takClient.trim().slice(0, MAX_PLATFORM_LENGTH);
  if (value === '' || value.toLowerCase() === 'unknown') return null;
  if (familyFromPlatform(value) !== null) return null;
  if (seenUnrecognised.has(value) || seenUnrecognised.size >= MAX_REMEMBERED_PLATFORMS) return null;
  seenUnrecognised.add(value);
  return value;
}
/** Test hook: forget what was logged. */
function resetUnrecognisedPlatforms() {
  seenUnrecognised.clear();
}
module.exports = {
  CLIENT_FAMILIES,
  COARSE_FAMILIES,
  ALL_FAMILIES,
  isCoarseFamily,
  familyFromClientUid,
  familyFromPlatform,
  isEtlClientUid,
  classifyClientFamily,
  rememberUnrecognisedPlatform,
  resetUnrecognisedPlatforms
};
