import { useCallback, useEffect, useState } from 'react'
import { ArrowDownTrayIcon } from '@heroicons/react/24/outline'
import { usersAPI } from '../services/api'
import FormattedDate, { DATE_PRECISION, TOOLTIP_SIDES } from './FormattedDate'
import { zonedDayNumber } from '../utils/dateFormat'
import { formatNumber } from '../utils/formatNumber'

const PAGE_SIZE = 50
const AMBER = 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200'
const PAGER_BUTTON = 'px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-md hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50 disabled:cursor-not-allowed'

const fullName = (account) => [account.firstName, account.lastName].filter(Boolean).join(' ') || account.username

/** "in 7 days" by calendar day in the display zone; a date already reached is today's. */
function daysAway(value, now) {
  const days = zonedDayNumber(value) - zonedDayNumber(now)
  if (days <= 0) return 'today'
  return days === 1 ? 'in 1 day' : `in ${formatNumber(days)} days`
}

function reminderText(account) {
  if (account.lastGlobalManager) return '—'
  return account.reminderSentDaysBefore ? `Sent ${account.reminderSentDaysBefore} days before` : 'None sent'
}

function Day({ value, side = TOOLTIP_SIDES.RIGHT }) {
  return <FormattedDate value={value} fallback="Never" precision={DATE_PRECISION.DATE} side={side} />
}

/**
 * Admin page tab: the accounts due a reminder or suspension because they have not been used. Read-only; the same
 * accounts as the CSV download.
 */
export default function InactiveAccountsTab() {
  const [page, setPage] = useState(1)
  const [data, setData] = useState(null)
  const [problem, setProblem] = useState(null)
  const [error, setError] = useState(false)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    setError(false)
    setProblem(null)
    try {
      const response = await usersAPI.getInactive({ page, pageSize: PAGE_SIZE })
      setData(response.data)
    } catch (err) {
      setData(null)
      if (err.response?.status === 503 && err.response.data?.error) {
        setProblem(err.response.data.error)
      } else {
        setError(true)
      }
    } finally {
      setLoading(false)
    }
  }, [page])

  useEffect(() => { load() }, [load])

  if (problem) {
    return (
      <div role="alert" className={`rounded-md border p-4 text-sm ${AMBER}`}>
        <p className="font-medium">The list can&apos;t be shown right now</p>
        <p>{problem}. Nobody is reminded or suspended until this is fixed.</p>
      </div>
    )
  }
  if (error) {
    return (
      <div role="alert" className="text-sm text-red-700 dark:text-red-400">
        <p className="mb-2">Could not load the inactive accounts.</p>
        <button type="button" className="btn-secondary" onClick={load}>Try again</button>
      </div>
    )
  }
  if (!data) {
    return <p className="text-sm text-gray-500 dark:text-gray-400">{loading ? 'Loading…' : ''}</p>
  }

  const { accounts, settings, suspensionEnabled, pagination } = data
  const totalPages = Math.max(1, Math.ceil(pagination.total / pagination.pageSize))
  const dateHeading = suspensionEnabled ? 'Suspends on' : 'Would suspend on'
  const reminderList = settings.reminderDays.join(', ').replace(/, (\d+)$/, ' and $1')
  const now = new Date()

  return (
    <div>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between mb-4">
        <p className="text-sm text-gray-600 dark:text-gray-400">
          Accounts due a reminder or suspension because they have not been used. Users are suspended
          after {settings.userDays} days without a sign-in or device connection, team admins and Global Managers
          after {settings.adminDays}.
        </p>
        <button
          type="button"
          className="btn-secondary flex items-center justify-center flex-shrink-0"
          onClick={() => window.open(usersAPI.buildInactivityReportUrl(), '_blank')}
        >
          <ArrowDownTrayIcon className="h-4 w-4 mr-2" aria-hidden="true" />Download CSV
        </button>
      </div>

      <div className={`rounded-md border p-3 text-sm mb-4 ${suspensionEnabled
        ? 'border-gray-200 bg-gray-50 text-gray-700 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300'
        : AMBER}`}
      >
        {suspensionEnabled ? (
          <><span className="font-medium">Suspension is on.</span> Reminders are sent {reminderList} days before the date.</>
        ) : (
          <><span className="font-medium">Suspension is off.</span> No emails are sent. The dates show what would happen if it were switched on today.</>
        )}
      </div>

      {pagination.total === 0 ? (
        <p className="text-sm text-gray-500 dark:text-gray-400">No account is due a reminder or suspension.</p>
      ) : (
        <>
          <p className="text-sm text-gray-500 dark:text-gray-400 mb-2">
            {formatNumber(pagination.total)} {pagination.total === 1 ? 'account' : 'accounts'}, soonest first
          </p>

          <ul className="sm:hidden divide-y divide-gray-200 dark:divide-gray-700">
            {accounts.map((account) => (
              <li key={account.userId} className="py-3 text-sm">
                <p className="font-medium text-gray-900 dark:text-gray-100">{fullName(account)}</p>
                <p className="text-gray-500 dark:text-gray-400 break-all">{account.username}</p>
                <p className="text-gray-700 dark:text-gray-300">{[account.team, account.role].filter(Boolean).join(' · ')}</p>
                <p className="text-gray-900 dark:text-gray-100 mt-1">
                  {dateHeading}: <span className="font-medium">{account.lastGlobalManager ? 'Never' : <Day value={account.suspendOn} />}</span>{' '}
                  <span className="text-gray-500 dark:text-gray-400">
                    ({account.lastGlobalManager ? 'Last Global Manager' : daysAway(account.suspendOn, now)})
                  </span>
                </p>
                <p className="text-gray-500 dark:text-gray-400">
                  Sign-in: <Day value={account.lastSignIn} /> · Device: <Day value={account.lastDeviceConnection} />
                </p>
                <p className="text-gray-500 dark:text-gray-400">Reminder: {reminderText(account)}</p>
              </li>
            ))}
          </ul>

          <div className="hidden sm:block overflow-x-auto">
            <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-700 text-sm">
              <thead className="bg-gray-50 dark:bg-gray-800">
                <tr>
                  {['Person', 'Team', 'Last sign-in', 'Last device connection', dateHeading, 'Reminder'].map((heading) => (
                    <th key={heading} scope="col" className="px-3 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                      {heading}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                {accounts.map((account) => (
                  <tr key={account.userId}>
                    <td className="px-3 py-3">
                      <div className="font-medium text-gray-900 dark:text-gray-100">{fullName(account)}</div>
                      <div className="text-gray-500 dark:text-gray-400">{account.username}</div>
                    </td>
                    <td className="px-3 py-3">
                      <div className="text-gray-900 dark:text-gray-100">{account.team}</div>
                      <div className="text-gray-500 dark:text-gray-400">{account.role}</div>
                    </td>
                    <td className="px-3 py-3 whitespace-nowrap text-gray-700 dark:text-gray-300"><Day value={account.lastSignIn} /></td>
                    <td className="px-3 py-3 whitespace-nowrap text-gray-700 dark:text-gray-300"><Day value={account.lastDeviceConnection} /></td>
                    <td className="px-3 py-3 whitespace-nowrap">
                      <div className="font-medium text-gray-900 dark:text-gray-100">
                        {account.lastGlobalManager ? 'Never' : <Day value={account.suspendOn} side={TOOLTIP_SIDES.LEFT} />}
                      </div>
                      <div className="text-gray-500 dark:text-gray-400">
                        {account.lastGlobalManager ? 'Last Global Manager' : daysAway(account.suspendOn, now)}
                      </div>
                    </td>
                    <td className="px-3 py-3 whitespace-nowrap text-gray-700 dark:text-gray-300">{reminderText(account)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {totalPages > 1 && (
            <div className="mt-4 flex items-center justify-end gap-2">
              <button type="button" className={PAGER_BUTTON} disabled={loading || page <= 1} onClick={() => setPage(page - 1)}>
                Previous
              </button>
              <span className="text-sm text-gray-500 dark:text-gray-400">Page {pagination.page} of {totalPages}</span>
              <button type="button" className={PAGER_BUTTON} disabled={loading || page >= totalPages} onClick={() => setPage(page + 1)}>
                Next
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
