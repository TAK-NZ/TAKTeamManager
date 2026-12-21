import { useState } from 'react'
import {
  PieChart,
  Pie,
  Cell,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from 'recharts'
import { nowRows, familiesInWindow, dailyRows, windowShares, percentOf } from '../utils/clientMix'
/**
 * The client mix cards of the Statistics page: which TAK client people connect with (ATAK, CloudTAK, TAKX, ...).
 *
 *  - `ClientNowCard`   a donut and a table of the people connected right now.
 *  - `ClientDailyCard` stacked bars of the people who connected each day of the window, as counts or as percent, with a
 *                      table of the last days and each family's share of the window.
 *
 * Meaning is never carried by colour alone: every family has a text label in the table and the legend, the donut says its
 * total in the middle, and a family identified only from the client UID is drawn HATCHED and says so in its label.
 * The drawn charts are `aria-hidden`; the tables are the accessible form of the same numbers.
 */
const PATTERN_PREFIX = 'client-mix-hatch-'
function hatchId(key) {
  return `${PATTERN_PREFIX}${key}`
}
function Swatch({ family }) {
  const style = family.hatched
    ? { background: `repeating-linear-gradient(45deg, ${family.color}, ${family.color} 2px, #fff 2px, #fff 4px)` }
    : { background: family.color }
  return (
    <span
      aria-hidden="true"
      className="inline-block h-3 w-3 flex-shrink-0 rounded-sm border border-black/20"
      style={style}
    />
  )
}
/** SVG patterns for the hatched families, shared by a chart's `<defs>`. */
function HatchDefs({ families }) {
  return (
    <defs>
      {families.filter((family) => family.hatched).map((family) => (
        <pattern
          key={family.key}
          id={hatchId(family.key)}
          width="6"
          height="6"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(45)"
        >
          <rect width="6" height="6" fill={family.color} />
          <line x1="0" y1="0" x2="0" y2="6" stroke="#ffffff" strokeWidth="2.2" />
        </pattern>
      ))}
    </defs>
  )
}
function fillFor(family) {
  return family.hatched ? `url(#${hatchId(family.key)})` : family.color
}
/**
 * Recharts' default tooltip content is unthemed (a fixed white box) and colours each entry's text with
 * the series' own `fill` -- for a hatched family that `fill` is a pattern reference (`url(#...)`), not a
 * valid CSS colour, so the browser silently falls back to whatever colour it inherits instead. Combined
 * with Recharts' own opacity-dimming of every entry except the one under the pointer, several entries
 * could render almost invisibly, worse still against a dark background the tooltip itself never adopted.
 * This replacement follows the same colour-plus-label convention as the legend and the table below the
 * chart: a `Swatch` square carries the colour, the text stays a single legible shade in both themes, and
 * nothing is ever dimmed.
 */
export function ClientTooltip({ active, payload, label, families }) {
  if (!active || !payload || payload.length === 0) return null
  return (
    <div className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm shadow-lg dark:border-gray-700 dark:bg-gray-800">
      <p className="mb-1 font-medium text-gray-900 dark:text-gray-100">{label}</p>
      <ul>
        {payload.map((entry) => {
          const family = families.find((candidate) => candidate.key === entry.dataKey)
          return (
            <li key={entry.dataKey} className="flex items-center gap-2 py-0.5 text-gray-700 dark:text-gray-300">
              {family ? <Swatch family={family} /> : null}
              <span>
                {entry.name}: <span className="font-medium tabular-nums">{entry.value}</span>
              </span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
export function ClientNowCard({ now }) {
  const { total, rowsTotal, rows } = nowRows(now)
  return (
    <figure className="card" aria-label="Connected now, by client">
      <figcaption>
        <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Connected now, by client</h2>
        <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
          People connected to the TAK Server at this moment, per kind of client. Not affected by the time window.
        </p>
      </figcaption>
      {rows.length === 0 ? (
        <p className="mt-4 text-gray-500 dark:text-gray-400">Nobody is connected right now.</p>
      ) : (
        <div className="mt-4 flex flex-col gap-6 md:flex-row md:items-center">
          <div
            className="relative mx-auto flex-shrink-0"
            style={{ width: 240, height: 240 }}
            aria-hidden="true"
          >
            <PieChart width={240} height={240}>
              <HatchDefs families={rows} />
              <Pie
                data={rows}
                dataKey="people"
                nameKey="label"
                innerRadius={72}
                outerRadius={112}
                paddingAngle={1.5}
                isAnimationActive={false}
                stroke="#ffffff"
              >
                {rows.map((row) => <Cell key={row.key} fill={fillFor(row)} />)}
              </Pie>
            </PieChart>
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
              <span className="text-3xl font-bold text-gray-900 dark:text-gray-100">{total}</span>
              <span className="text-xs text-gray-600 dark:text-gray-400">connected</span>
            </div>
          </div>
          <table className="w-full text-sm">
            <caption className="sr-only">People connected now, by client</caption>
            <thead>
              <tr className="border-b border-gray-200 text-left text-gray-600 dark:border-gray-700 dark:text-gray-400">
                <th scope="col" className="py-1.5 font-medium">Client</th>
                <th scope="col" className="py-1.5 text-right font-medium">People</th>
                <th scope="col" className="py-1.5 text-right font-medium">Share</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key} className="border-b border-gray-100 dark:border-gray-800">
                  <th scope="row" className="py-1.5 text-left font-normal">
                    <span className="inline-flex items-center gap-2"><Swatch family={row} />{row.label}</span>
                  </th>
                  <td className="py-1.5 text-right tabular-nums">{row.people}</td>
                  <td className="py-1.5 text-right tabular-nums">{row.share}%</td>
                </tr>
              ))}
              <tr className="font-medium">
                <th scope="row" className="py-1.5 text-left font-medium">Total</th>
                <td className="py-1.5 text-right tabular-nums">{total}</td>
                <td className="py-1.5 text-right">100%</td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
      {rowsTotal > total ? (
        <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">
          A person on more than one kind of client is counted in each, so the rows add up to more than the total.
        </p>
      ) : null}
    </figure>
  )
}
const SHOW_OPTIONS = ['Count', 'Percent']
const TABLE_DAYS = 7
export function ClientDailyCard({ days, windowDays }) {
  const [mode, setMode] = useState('Count')
  const families = familiesInWindow(days)
  const rows = dailyRows(days, families)
  const shares = windowShares(days, families)
  const percent = mode === 'Percent'
  const lastDays = rows.slice(-TABLE_DAYS)
  const dayTotals = Object.fromEntries(rows.map((row) => [row.date, families.reduce((sum, f) => sum + row[f.key], 0)]))
  return (
    <figure className="card" aria-label="Daily active, by client">
      <figcaption>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Daily active, by client</h2>
            <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
              People who connected each day, per kind of client.
            </p>
          </div>
          {families.length > 0 ? (
            <div
              className="inline-flex overflow-hidden rounded-lg border border-gray-300 dark:border-gray-600"
              role="group"
              aria-label="Show counts or percent"
            >
              {SHOW_OPTIONS.map((option) => (
                <button
                  key={option}
                  type="button"
                  aria-pressed={mode === option}
                  onClick={() => setMode(option)}
                  className={`px-3 py-2 text-sm font-medium focus:outline-none focus:ring-2 focus:ring-blue-500 ${
                    mode === option
                      ? 'bg-blue-600 text-white'
                      : 'bg-white text-gray-700 hover:bg-gray-100 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700'
                  }`}
                >
                  {option}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </figcaption>
      {families.length === 0 ? (
        <p className="mt-4 text-gray-500 dark:text-gray-400">No client data has been recorded in this window yet.</p>
      ) : (
        <>
          <div className="mt-4" style={{ width: '100%', height: 320 }} aria-hidden="true">
            <ResponsiveContainer>
              <BarChart data={rows} margin={{ top: 8, right: 8, bottom: 8, left: 0 }} stackOffset={percent ? 'expand' : 'none'}>
                <HatchDefs families={families} />
                <CartesianGrid strokeDasharray="3 3" stroke="#9ca3af" strokeOpacity={0.3} vertical={false} />
                <XAxis dataKey="day" tick={{ fontSize: 12 }} minTickGap={windowDays > 30 ? 28 : 12} />
                <YAxis
                  tick={{ fontSize: 12 }}
                  width={44}
                  allowDecimals={percent}
                  domain={percent ? [0, 1] : [0, 'auto']}
                  ticks={percent ? [0, 0.25, 0.5, 0.75, 1] : undefined}
                  tickFormatter={percent ? (value) => `${Math.round(value * 100)}%` : undefined}
                />
                <Tooltip content={<ClientTooltip families={families} />} />
                {families.map((family) => (
                  <Bar
                    key={family.key}
                    dataKey={family.key}
                    name={family.label}
                    stackId="clients"
                    fill={fillFor(family)}
                    isAnimationActive={false}
                  />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </div>
          <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-700 dark:text-gray-300" aria-label="Legend">
            {families.map((family) => (
              <li key={family.key} className="inline-flex items-center gap-2"><Swatch family={family} />{family.label}</li>
            ))}
          </ul>
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-xs">
              <caption className="mb-1 text-left text-sm font-medium text-gray-700 dark:text-gray-300">
                {percent ? 'Percent of people each day' : 'People each day'}, last {lastDays.length} {lastDays.length === 1 ? 'day' : 'days'}, and each client's share of the {windowDays}-day window
              </caption>
              <thead>
                <tr className="border-b border-gray-200 text-left text-gray-600 dark:border-gray-700 dark:text-gray-400">
                  <th scope="col" className="py-1 pr-2 font-medium">Client</th>
                  {lastDays.map((row) => (
                    <th key={row.date} scope="col" className="hidden px-1 py-1 text-right font-medium sm:table-cell">{row.day}</th>
                  ))}
                  <th scope="col" className="py-1 pl-2 text-right font-medium">Share of window</th>
                </tr>
              </thead>
              <tbody>
                {families.map((family) => (
                  <tr key={family.key} className="border-b border-gray-100 dark:border-gray-800">
                    <th scope="row" className="py-1 pr-2 text-left font-normal">
                      <span className="inline-flex items-center gap-2"><Swatch family={family} />{family.label}</span>
                    </th>
                    {lastDays.map((row) => (
                      <td key={row.date} className="hidden px-1 py-1 text-right tabular-nums sm:table-cell">
                        {percent ? `${percentOf(row[family.key], dayTotals[row.date])}%` : row[family.key]}
                      </td>
                    ))}
                    <td className="py-1 pl-2 text-right font-medium tabular-nums">{shares[family.key].share}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
            A person on more than one kind of client is counted in each that day. Hatched entries could only be read from the client's UID, so the client is not identified.
          </p>
        </>
      )}
    </figure>
  )
}
