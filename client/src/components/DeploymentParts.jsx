/** Pieces shared by the Deployments and Joint Channels pages. */
import { useState } from 'react'
import { XMarkIcon } from '@heroicons/react/24/outline'
import FormattedDate, { DATE_PRECISION } from './FormattedDate'
import { zonedDayNumber } from '../utils/dateFormat'

const BADGE_TONES = {
  gray: 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-200',
  blue: 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200',
  green: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
  amber: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200'
}

export function Badge({ tone = 'gray', children }) {
  return <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${BADGE_TONES[tone]}`}>{children}</span>
}

export const TypeBadge = ({ deployment }) =>
  deployment.standing ? <Badge tone="green">Standing</Badge> : <Badge tone="blue">Temporary</Badge>

export const ownerName = (deployment) => deployment.owner?.name || 'TAK.NZ'

/** "in 12 days" once an end date is two weeks away or less. */
export function endingSoon(endsAt, now = Date.now()) {
  if (!endsAt) return null
  const days = zonedDayNumber(endsAt) - zonedDayNumber(now)
  if (!Number.isFinite(days) || days < 0 || days > 14) return null
  if (days === 0) return 'today'
  return days === 1 ? 'tomorrow' : `in ${days} days`
}

export function EndDate({ deployment }) {
  if (deployment.endedAt) {
    return <Badge>Ended <FormattedDate value={deployment.endedAt} precision={DATE_PRECISION.DATE} /></Badge>
  }
  if (!deployment.endsAt) return 'No end date'
  const soon = endingSoon(deployment.endsAt)
  return (
    <span className="inline-flex items-center gap-2">
      <FormattedDate value={deployment.endsAt} precision={DATE_PRECISION.DATE} />
      {soon && <Badge tone="amber">{soon}</Badge>}
    </span>
  )
}

export function Section({ title, note, action, children }) {
  return (
    <section className="card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">{title}</h2>
        {action}
      </div>
      {note && <p className="text-sm text-gray-600 dark:text-gray-400">{note}</p>}
      <div className="mt-3">{children}</div>
    </section>
  )
}

/**
 * A table from `sm:` up and a card per row below it. `columns` is `[{ header, cell, right }]`; the first column is the
 * card's title, and a column with no header is the row's actions.
 */
export function DataList({ columns, rows, empty, roomForTooltips = false }) {
  if (rows.length === 0) {
    return <p className="text-sm text-gray-500 dark:text-gray-400">{empty}</p>
  }
  const [first, ...rest] = columns
  return (
    <>
      <ul className="sm:hidden divide-y divide-gray-200 dark:divide-gray-700">
        {rows.map((row) => (
          <li key={row.id} className="py-3 space-y-1 text-sm text-gray-900 dark:text-gray-100">
            <div className="font-medium">{first.cell(row)}</div>
            {rest.map((column, index) =>
              column.header ? (
                <div key={column.header}>
                  <span className="text-gray-500 dark:text-gray-400">{column.header}: </span>
                  {column.cell(row)}
                </div>
              ) : (
                <div key={index} className="flex flex-wrap gap-2 pt-1">{column.cell(row)}</div>
              )
            )}
          </li>
        ))}
      </ul>
      {/* A scrolling box clips on both axes, so a tooltip in the last row needs room inside it; the margin gives the
          space back to the layout. */}
      <div className={`hidden sm:block overflow-x-auto ${roomForTooltips ? 'pb-10 -mb-10' : ''}`}>
        <table className="w-full">
          <thead className="border-b border-gray-200 dark:border-gray-700">
            <tr>
              {columns.map((column, index) => (
                <th
                  key={column.header || index}
                  className={`px-3 py-2 text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400 ${column.right ? 'text-right' : 'text-left'}`}
                >
                  {column.header || <span className="sr-only">Actions</span>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
            {rows.map((row) => (
              <tr key={row.id}>
                {columns.map((column, index) => (
                  <td
                    key={column.header || index}
                    className={`px-3 py-3 text-sm text-gray-900 dark:text-gray-100 ${column.right ? 'text-right' : ''}`}
                  >
                    {column.cell(row)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  )
}

export const LinkButton = ({ danger, children, ...props }) => (
  <button
    type="button"
    className={`-m-2 p-2 rounded-lg text-sm font-medium hover:bg-gray-100 dark:hover:bg-gray-700 ${danger ? 'text-red-600 dark:text-red-400' : 'text-blue-600 dark:text-blue-400'}`}
    {...props}
  >
    {children}
  </button>
)

export function Modal({ title, onClose, children, footer }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 sm:p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="w-full h-full sm:h-auto sm:max-h-[90vh] sm:max-w-lg sm:rounded-lg overflow-y-auto bg-white dark:bg-gray-800 shadow-xl"
      >
        <div className="flex items-center justify-between p-5 border-b border-gray-200 dark:border-gray-700">
          <h3 className="text-lg font-semibold text-gray-900 dark:text-gray-100">{title}</h3>
          <button type="button" onClick={onClose} aria-label="Close" className="p-2 rounded-lg text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700">
            <XMarkIcon className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
        <div className="p-5 space-y-4">{children}</div>
        <div className="flex justify-end gap-3 p-5 border-t border-gray-200 dark:border-gray-700">{footer}</div>
      </div>
    </div>
  )
}

export function Field({ id, label, hint, children }) {
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{label}</label>
      {children}
      {hint && <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{hint}</p>}
    </div>
  )
}

/** Pick one entry of a long list: type to filter, then press the entry. */
export function Picker({ title, items, onPick, onClose }) {
  const [filter, setFilter] = useState('')
  const needle = filter.trim().toLowerCase()
  const matches = items.filter((item) => `${item.name} ${item.username || ''}`.toLowerCase().includes(needle))
  return (
    <Modal title={title} onClose={onClose} footer={<button type="button" className="btn-secondary" onClick={onClose}>Cancel</button>}>
      <Field id="picker-filter" label="Search">
        <input id="picker-filter" className="input" value={filter} onChange={(event) => setFilter(event.target.value)} />
      </Field>
      <ul className="max-h-72 overflow-y-auto divide-y divide-gray-200 dark:divide-gray-700">
        {matches.slice(0, 50).map((item) => (
          <li key={item.id}>
            <button type="button" className="w-full text-left px-2 py-3 text-sm text-gray-900 dark:text-gray-100 hover:bg-gray-100 dark:hover:bg-gray-700" onClick={() => onPick(item)}>
              {item.name}
              {item.username && <span className="block text-xs text-gray-500 dark:text-gray-400">{item.username}</span>}
            </button>
          </li>
        ))}
      </ul>
      {matches.length === 0 && <p className="text-sm text-gray-500 dark:text-gray-400">Nothing matches.</p>}
      {matches.length > 50 && <p className="text-xs text-gray-500 dark:text-gray-400">Showing 50 of {matches.length}. Type to narrow the list.</p>}
    </Modal>
  )
}

export function Confirm({ title, children, confirmLabel, onConfirm, onClose }) {
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>Cancel</button>
          <button type="button" className="btn-danger" onClick={onConfirm}>{confirmLabel}</button>
        </>
      }
    >
      <p className="text-sm text-gray-700 dark:text-gray-300">{children}</p>
    </Modal>
  )
}

export const errorText = (error, fallback) => error?.response?.data?.error || fallback

/** `YYYY-MM-DD` for a date input's `min`. */
export const todayIso = () => new Date().toLocaleDateString('en-CA')
