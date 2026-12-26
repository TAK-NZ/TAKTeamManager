/**
 * The client mix on the Statistics page: which TAK client people connect with.
 *
 * Pure functions over what `GET /api/statistics` returns in `clients`:
 *   - `now`   { total, families: { <family>: people } }       people connected right now
 *   - `days`  [{ day: 'YYYY-MM-DD', families: { <family>: people } }]   one entry per day of the window
 *
 * The family keys are the server's (`server/utils/clientFamily.js` CLIENT_FAMILIES, plus the three CloudTAK
 * sub-families `server/utils/cloudtakSessionClient.js` adds: `cloudtak_ios`, `cloudtak_android`,
 * `cloudtak_desktop_web`, sent instead of the lumped `cloudtak` whenever `CLOUDTAK_SESSIONS_ENABLED` classified it).
 * `uid_*` and `other` are COARSE: the client was identified only from the shape of its client UID, so the page draws
 * them hatched and says so in their label. `cloudtak_etl` is a CloudTAK ETL connection: a data feed, not a person on a
 * device, so it has no login session to split. The lumped `cloudtak` key is kept, labelled "CloudTAK (not split)", for
 * the days recorded before the split existed, and for a person whose CloudTAK sessions could not be read.
 *
 * No React import and no DOM, so a test can reach it directly.
 */
/**
 * Display order is also the stacking order of the daily chart (bottom to top) and the order of the tables.
 * Colours are the Okabe-Ito colour-blind-safe palette; the meaning is also carried by the label and a table, never by
 * colour alone. A coarse family shares the colour of the family it most likely is, drawn hatched.
 */
export const CLIENT_FAMILIES = Object.freeze([
  { key: 'atak', label: 'ATAK', color: '#0072B2', hatched: false },
  { key: 'tak_aware', label: 'TAK Aware', color: '#56B4E9', hatched: false },
  { key: 'itak', label: 'iTAK', color: '#009E73', hatched: false },
  { key: 'wintak', label: 'WinTAK', color: '#F0E442', hatched: false },
  { key: 'takx', label: 'TAKX', color: '#E69F00', hatched: false },
  { key: 'cloudtak', label: 'CloudTAK (not split)', color: '#D55E00', hatched: false },
  { key: 'cloudtak_ios', label: 'CloudTAK (iOS app)', color: '#CC79A7', hatched: false },
  { key: 'cloudtak_android', label: 'CloudTAK (Android app)', color: '#44AA99', hatched: false },
  { key: 'cloudtak_desktop_web', label: 'CloudTAK (Web / desktop)', color: '#374151', hatched: false },
  { key: 'cloudtak_etl', label: 'CloudTAK (ETL)', color: '#A6761D', hatched: false },
  { key: 'uid_android', label: 'Android (client not identified)', color: '#0072B2', hatched: true },
  { key: 'uid_ios', label: 'iOS (client not identified)', color: '#009E73', hatched: true },
  { key: 'uid_windows', label: 'Windows (client not identified)', color: '#C9B800', hatched: true },
  { key: 'other', label: 'Other / unknown', color: '#9CA3AF', hatched: false }
])
const KNOWN = new Map(CLIENT_FAMILIES.map((family) => [family.key, family]))
/** A family key the server sent that this page does not know (a newer server): shown as itself, grey, never dropped. */
function metaFor(key) {
  return KNOWN.get(key) || { key, label: key, color: '#9CA3AF', hatched: false }
}
function count(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}
/** Known families first in display order, then any unknown key the server sent (so nothing is silently dropped). */
function orderedKeys(keys) {
  const present = new Set(keys)
  const known = CLIENT_FAMILIES.filter((family) => present.has(family.key)).map((family) => family.key)
  const extra = [...present].filter((key) => !KNOWN.has(key)).sort()
  return [...known, ...extra]
}
/** Whole-number percent, 0 when there is nothing to divide by. */
export function percentOf(part, whole) {
  return whole > 0 ? Math.round((part / whole) * 100) : 0
}
/**
 * Rows for "Connected now": only families with instances in them, in display order.
 * `share` is the family's part of the total, so the shares add up to about 100%.
 *
 * @param {{ total?: number, families?: Object<string, number> }|null|undefined} now
 */
export function nowRows(now) {
  const families = now && typeof now.families === 'object' && now.families ? now.families : {}
  const keys = orderedKeys(Object.keys(families).filter((key) => count(families[key]) > 0))
  const total = count(now && now.total)
  return {
    total,
    rows: keys.map((key) => ({
      ...metaFor(key),
      people: count(families[key]),
      share: percentOf(count(families[key]), total)
    }))
  }
}
/**
 * The families that appear anywhere in the window, in display order: the series of the chart and the legend.
 *
 * @param {Array<{ families?: Object<string, number> }>|null|undefined} days
 */
export function familiesInWindow(days) {
  const keys = new Set()
  for (const day of Array.isArray(days) ? days : []) {
    for (const [key, people] of Object.entries((day && day.families) || {})) {
      if (count(people) > 0) keys.add(key)
    }
  }
  return orderedKeys([...keys]).map(metaFor)
}
/**
 * One chart row per day: `{ day: 'MM-DD', date: 'YYYY-MM-DD', <family>: people }`, every present family filled in with 0.
 *
 * @param {Array<{ day: string, families?: Object<string, number> }>|null|undefined} days
 * @param {Array<{ key: string }>} families  from `familiesInWindow`
 */
export function dailyRows(days, families) {
  return (Array.isArray(days) ? days : []).map((entry) => {
    const row = { date: entry.day, day: String(entry.day).slice(5) }
    for (const family of families) row[family.key] = count(entry.families && entry.families[family.key])
    return row
  })
}
/**
 * Each family's part of the window: person-days (people counted once per day) over all person-days.
 *
 * @returns {Object<string, { personDays: number, share: number }>} by family key; shares add up to about 100
 */
export function windowShares(days, families) {
  const totals = {}
  let all = 0
  for (const family of families) {
    const personDays = (Array.isArray(days) ? days : []).reduce((sum, entry) => sum + count(entry.families && entry.families[family.key]), 0)
    totals[family.key] = personDays
    all += personDays
  }
  const shares = {}
  for (const family of families) {
    shares[family.key] = { personDays: totals[family.key], share: percentOf(totals[family.key], all) }
  }
  return shares
}
