import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import toast from 'react-hot-toast'
import {
  ChevronDownIcon,
  ChevronRightIcon,
  GlobeAltIcon,
  CommandLineIcon,
  BellAlertIcon,
  ExclamationTriangleIcon,
  TrashIcon,
  XMarkIcon
} from '@heroicons/react/24/outline'
import { cloudTakSessionsAPI } from '../services/api'
import { AndroidPlatformLogo, ApplePlatformLogo } from './PlatformLogos'
import FormattedDate, { DATE_PRECISION, TOOLTIP_SIDES } from './FormattedDate'
import { sessionClient, sessionAddress, SESSION_CLIENT_KINDS } from '../utils/sessionClient'

/**
 * The CloudTAK login sessions of the signed-in user, shown as a collapsed folder under the
 * CloudTAK row of My Devices (`DeviceListRow`/`DeviceListCard`, handed the `sessions` state by the Dashboard).
 *
 * Why this exists: a CloudTAK certificate cannot be revoked (CloudTAK enrols a new one at the
 * next login), so what signs an app or browser out of CloudTAK is ending its LOGIN SESSION.
 * Each session says what it was made with (Android app, iOS app, web browser, script), when,
 * and from where, and can be ended.
 *
 * Data comes from `GET /api/device-management/me/cloudtak-sessions`, which asks CloudTAK. A
 * 404 means the feature is off, so the folder is never drawn. Any other failure shows beside
 * the folder and never touches the device list around it (client conventions: a failed
 * refresh never clears a rendered list). The list is read on mount, on "Show more", on Retry, and
 * after a session is ended. The Dashboard also calls `refresh` once a minute while the tab is
 * visible, so "Connected now" follows the session; that refresh is quiet (see `refresh`).
 */

/** @typedef {'idle'|'loading'|'off'|'error'|'ready'} SessionsStatus */

const PAGE_SIZE = 10

/**
 * Where a hook reads and ends sessions. The signed-in user's own sessions and a managed user's (seen by an
 * administrator) are the same list, so one hook serves both; only the calls and the wording of a toast differ.
 * `whose` completes "Could not refresh ___ CloudTAK login sessions."
 */
const OWN_SESSIONS_API = Object.freeze({
  list: (paging) => cloudTakSessionsAPI.list(paging),
  end: (sessionId) => cloudTakSessionsAPI.end(sessionId),
  whose: 'your'
})

/**
 * The sessions of ONE person, read through `api` (see `OWN_SESSIONS_API`; defaults to the signed-in user's own).
 *
 * @param {boolean} enabled  only a CloudTAK row wants this
 * @param {{ list: Function, end: Function, whose: string }} [api]  must be referentially stable
 */
export function useCloudTakSessions(enabled, api = OWN_SESSIONS_API) {
  /** @type {[SessionsStatus, Function]} */
  const [status, setStatus] = useState('idle')
  const [sessions, setSessions] = useState([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(0)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreFailed, setMoreFailed] = useState(false)
  // A response that arrives after unmount, or after a newer request, must not be applied
  const generation = useRef(0)
  // Whether a list has been shown: a later failure then keeps it and says so, instead of replacing it
  const hadList = useRef(false)
  // Bumped whenever the list is changed by something other than `refresh` (a load, "Show more", an ended
  // session), so a background refresh that was already in flight never overwrites the newer state
  const version = useRef(0)
  const refreshing = useRef(false)
  // What `refresh` needs to read without being re-created on every change (it sits in a timer's closure)
  const latest = useRef({ status, page })
  latest.current = { status, page }

  const load = useCallback(async () => {
    const mine = ++generation.current
    version.current += 1
    setStatus((current) => (current === 'ready' ? current : 'loading'))
    try {
      const response = await api.list({ page: 0, limit: PAGE_SIZE })
      if (generation.current !== mine) return
      setSessions(response.data?.sessions ?? [])
      setTotal(response.data?.total ?? 0)
      setPage(0)
      setMoreFailed(false)
      hadList.current = true
      setStatus('ready')
    } catch (error) {
      if (generation.current !== mine) return
      if (error?.response?.status === 404) {
        // Feature off (or this deployment has no CloudTAK sessions): no folder at all
        hadList.current = false
        setStatus('off')
        return
      }
      if (hadList.current) {
        // A failed reload never clears a rendered list
        toast.error(`Could not refresh ${api.whose} CloudTAK login sessions.`)
      } else {
        setStatus('error')
      }
    }
  }, [api])

  useEffect(() => {
    if (!enabled) return undefined
    load()
    return () => {
      generation.current += 1
    }
  }, [enabled, load])

  const loadMore = useCallback(async () => {
    const mine = generation.current
    version.current += 1
    setLoadingMore(true)
    setMoreFailed(false)
    try {
      const response = await api.list({ page: page + 1, limit: PAGE_SIZE })
      if (generation.current !== mine) return
      const next = response.data?.sessions ?? []
      setSessions((current) => {
        const known = new Set(current.map((s) => s.id))
        return [...current, ...next.filter((s) => !known.has(s.id))]
      })
      setTotal(response.data?.total ?? total)
      setPage(page + 1)
    } catch {
      if (generation.current === mine) setMoreFailed(true)
    } finally {
      version.current += 1
      if (generation.current === mine) setLoadingMore(false)
    }
  }, [api, page, total])
  /**
   * A quiet reload for a timer: re-reads every page shown so far and replaces the list, so a session that
   * connected, disconnected or ended elsewhere is reflected without a page reload.
   *
   * Unlike `load` it never shows a toast, never changes `status` and never collapses "Show more" (it asks for
   * pages 0 to the last one shown). A failure keeps the list as it is and the next tick tries again. It does
   * nothing before the first successful load, while another refresh runs, or when the list was changed
   * meanwhile (a load, "Show more" or an ended session wins).
   */
  const refresh = useCallback(async () => {
    const { status: current, page: shown } = latest.current
    if (current !== 'ready' || refreshing.current) return
    refreshing.current = true
    const mine = generation.current
    const stamp = version.current
    try {
      const collected = []
      let freshTotal = 0
      for (let index = 0; index <= shown; index += 1) {
        const response = await api.list({ page: index, limit: PAGE_SIZE })
        collected.push(...(response.data?.sessions ?? []))
        freshTotal = response.data?.total ?? 0
      }
      if (generation.current !== mine || version.current !== stamp) return
      const seen = new Set()
      setSessions(collected.filter((s) => (seen.has(s.id) ? false : seen.add(s.id))))
      setTotal(freshTotal)
    } catch {
      // Quiet by design: the list on screen stays, and the next tick tries again
    } finally {
      refreshing.current = false
    }
  }, [api])

  /** Ends one session. Resolves true when it is gone (including when it had ended already). */
  const end = useCallback(async (id) => {
    version.current += 1
    try {
      await api.end(id)
    } catch (error) {
      if (error?.response?.status !== 404) {
        toast.error(error?.response?.status === 502
          ? 'CloudTAK did not answer. The session was not ended.'
          : 'Could not end that login session. Please try again.')
        return false
      }
    }
    version.current += 1
    setSessions((current) => current.filter((s) => s.id !== id))
    setTotal((current) => Math.max(current - 1, 0))
    toast.success('Login session ended.')
    return true
  }, [api])

  return { status, sessions, total, loadingMore, moreFailed, load, refresh, loadMore, end }
}

/**
 * The sessions of a MANAGED user, for an administrator looking at that person's devices.
 *
 * @param {boolean} enabled  true once the person has a CloudTAK certificate to hang the folder under
 * @param {number|string} userId  local `users.id` of the person
 */
export function useManagedUserCloudTakSessions(enabled, userId) {
  const api = useMemo(() => ({
    list: (paging) => cloudTakSessionsAPI.listForUser(userId, paging),
    end: (sessionId) => cloudTakSessionsAPI.endForUser(userId, sessionId),
    whose: 'their'
  }), [userId])
  return useCloudTakSessions(enabled, api)
}

/**
 * Which device row carries the folder. The sessions belong to the person, not to a certificate,
 * so they hang under ONE CloudTAK row: the newest certificate that is not revoked, which is the
 * one CloudTAK holds (it enrols a new certificate only when the stored one is missing,
 * expiring or rejected, and stores the new one).
 *
 * @param {Array<{clientUid: string, clientType?: string, revoked?: boolean, issuedAt?: string|null}>} devices
 * @returns {object|null} the device, or null when there is no CloudTAK certificate
 */
export function pickCloudTakSessionsHost(devices) {
  const candidates = (Array.isArray(devices) ? devices : []).filter(
    (device) => device && device.clientType === 'cloudtak' && !device.revoked
  )
  if (candidates.length === 0) return null
  const issued = (device) => {
    const time = Date.parse(device.issuedAt)
    return Number.isNaN(time) ? -Infinity : time
  }
  return candidates.reduce((best, device) => (issued(device) > issued(best) ? device : best))
}

/** Does this CloudTAK row get a folder? Only once the first answer says there is one to show. */
export function hasSessionsFolder(state) {
  return state.status === 'ready' || state.status === 'error'
}

/**
 * The control under the CloudTAK certificate: "Login sessions (N)" with a chevron. A real
 * button, so it is reachable and announced by keyboard and screen reader; the row around it
 * also toggles on click (client conventions: no tiny dedicated target).
 */
export function CloudTakSessionsToggle({ state, expanded, onToggle, panelId }) {
  if (!hasSessionsFolder(state)) return null
  const Chevron = expanded ? ChevronDownIcon : ChevronRightIcon
  const label = state.status === 'ready' ? `Login sessions (${state.total})` : 'Login sessions'
  return (
    <button
      type="button"
      aria-expanded={expanded}
      aria-controls={panelId}
      onClick={(event) => {
        // The row toggles too; one click must not toggle twice
        event.stopPropagation()
        onToggle()
      }}
      className="mt-1 -ml-1 flex items-center gap-1 rounded px-1 py-1 text-xs font-medium text-primary-700 dark:text-primary-500 hover:underline focus:outline-none focus:ring-2 focus:ring-primary-500"
    >
      <Chevron className="h-4 w-4" aria-hidden="true" />
      {label}
    </button>
  )
}

const KIND_ICON_CLASS = 'h-5 w-5 flex-shrink-0 text-gray-600 dark:text-gray-300'

/** The icon of a client kind. Decorative: the headline beside it names the client. */
function KindIcon({ kind }) {
  if (kind === SESSION_CLIENT_KINDS.ANDROID_APP) return <AndroidPlatformLogo className={KIND_ICON_CLASS} />
  if (kind === SESSION_CLIENT_KINDS.IOS_APP) return <ApplePlatformLogo className={KIND_ICON_CLASS} />
  if (kind === SESSION_CLIENT_KINDS.SCRIPT) return <CommandLineIcon className={KIND_ICON_CLASS} aria-hidden="true" />
  return <GlobeAltIcon className={KIND_ICON_CLASS} aria-hidden="true" />
}

/** "Connected now" in text, with a decorative dot: the state is never carried by colour alone. */
function ConnectedNow() {
  return (
    <span className="inline-flex items-center text-xs font-medium text-green-700 dark:text-green-400">
      <span aria-hidden="true" className="mr-1.5 h-2 w-2 rounded-full bg-green-500" />
      Connected now
    </span>
  )
}

function PushOn() {
  return (
    <span className="inline-flex items-center gap-1 text-xs text-gray-500 dark:text-gray-400">
      <BellAlertIcon className="h-4 w-4" aria-hidden="true" />
      Push on
    </span>
  )
}

/**
 * The date first, then only the client's address: a long IPv6 address truncates, the date never does.
 * A second line says when the session was last used, when CloudTAK says so and it differs from when
 * the session was made (an older CloudTAK sends no such time, and a session never refreshed was last
 * used when it was made).
 */
function WhenAndWhere({ session, stacked }) {
  const address = sessionAddress(session.ip)
  const showLastUsed = Boolean(session.last_used) && session.last_used !== session.created
  return (
    <>
      <p className={`text-xs text-gray-500 dark:text-gray-400 ${stacked ? '' : 'flex items-baseline gap-1.5'}`}>
        <span className={`whitespace-nowrap ${stacked ? 'block' : ''}`}>
          <FormattedDate
            value={session.created}
            fallback="Unknown"
            precision={DATE_PRECISION.DATE_TIME}
            side={TOOLTIP_SIDES.RIGHT}
          />
        </span>
        {address && !stacked && <span aria-hidden="true">·</span>}
        {address && <span className={stacked ? 'block break-all' : 'truncate'}>{address}</span>}
      </p>
      {showLastUsed && (
        <p className="text-xs text-gray-500 dark:text-gray-400">
          <span>Last used </span>
          <FormattedDate
            value={session.last_used}
            fallback="Unknown"
            precision={DATE_PRECISION.DATE_TIME}
            side={TOOLTIP_SIDES.RIGHT}
          />
        </p>
      )}
    </>
  )
}

function endLabel(client) {
  return `End login session: ${[client.label, client.detail].filter(Boolean).join(', ')}`
}

function SessionRow({ session, onEnd, stacked }) {
  const client = sessionClient(session)
  return (
    <li className={stacked ? 'rounded-lg border border-gray-200 dark:border-gray-700 p-3' : 'flex items-center gap-4 px-4 py-3'}>
      <div className={`flex gap-3 ${stacked ? 'items-start' : 'items-center min-w-0 flex-1'}`}>
        <KindIcon kind={client.kind} />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{client.label}</p>
          {client.detail && <p className="text-xs text-gray-500 dark:text-gray-400">{client.detail}</p>}
          {stacked && (
            <>
              <div className="mt-1"><WhenAndWhere session={session} stacked /></div>
              {(session.active || session.push) && (
                <div className="mt-1 flex flex-wrap gap-x-3">
                  {session.active && <ConnectedNow />}
                  {session.push && <PushOn />}
                </div>
              )}
            </>
          )}
        </div>
        {stacked && <EndButton label={endLabel(client)} onClick={() => onEnd(session)} />}
      </div>
      {!stacked && (
        <>
          <div className="hidden md:flex items-center gap-4">
            {session.push && <PushOn />}
            {session.active && <ConnectedNow />}
          </div>
          <div className="w-72 min-w-0"><WhenAndWhere session={session} /></div>
          <EndButton label={endLabel(client)} onClick={() => onEnd(session)} />
        </>
      )}
    </li>
  )
}

function EndButton({ label, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      className="p-2 rounded-lg text-red-600 hover:text-red-800 hover:bg-red-50 dark:text-red-400 dark:hover:text-red-300 dark:hover:bg-red-950/40 focus:outline-none focus:ring-2 focus:ring-red-500"
    >
      <TrashIcon className="h-5 w-5" aria-hidden="true" />
    </button>
  )
}

/**
 * The plain Cancel / Confirm tier: ending a session is reversible (the person signs in
 * again), unlike revoking a certificate. A session that is connected right now says so.
 */
export function EndSessionDialog({ session, onCancel, onConfirm, ending, personName }) {
  const client = sessionClient(session)
  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key === 'Escape' && !ending) onCancel()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [onCancel, ending])

  return (
    <div
      className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center sm:p-4 z-50"
      onClick={() => { if (!ending) onCancel() }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="end-session-title"
        onClick={(event) => event.stopPropagation()}
        className="bg-white dark:bg-gray-800 shadow-xl w-full h-full sm:rounded-lg sm:max-w-md sm:h-auto sm:max-h-[90vh] overflow-y-auto"
      >
        <div className="flex items-center justify-between p-4 border-b border-gray-200 dark:border-gray-700">
          <h3 id="end-session-title" className="text-lg font-semibold text-gray-900 dark:text-gray-100">
            End this login session?
          </h3>
          <button
            type="button"
            onClick={onCancel}
            disabled={ending}
            aria-label="Close"
            className="p-2 rounded-lg text-gray-400 hover:text-gray-500 hover:bg-gray-100 dark:hover:text-gray-300 dark:hover:bg-gray-700"
          >
            <XMarkIcon className="h-6 w-6" aria-hidden="true" />
          </button>
        </div>
        <div className="p-4 space-y-3 text-sm text-gray-700 dark:text-gray-300">
          <div className="flex items-start gap-3 rounded-lg bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 px-3 py-2">
            <KindIcon kind={client.kind} />
            <div>
              <p className="font-medium text-gray-900 dark:text-gray-100">{client.label}</p>
              {client.detail && <p className="text-xs text-gray-500 dark:text-gray-400">{client.detail}</p>}
              <WhenAndWhere session={session} />
            </div>
          </div>
          {session.active && (
            <p className="flex items-start gap-2 rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/30 px-3 py-2 text-amber-800 dark:text-amber-300">
              <ExclamationTriangleIcon className="h-5 w-5 flex-shrink-0 mt-0.5" aria-hidden="true" />
              <span>This session is connected now. It is signed out straight away.</span>
            </p>
          )}
          <p>
            Whoever uses that app or browser will have to sign in to CloudTAK again.{' '}
            {personName
              ? `${personName}'s TAK.NZ account and their other sessions are not affected.`
              : 'Your TAK.NZ account and your other sessions are not affected.'}
          </p>
        </div>
        <div className="flex justify-end gap-3 p-4 border-t border-gray-200 dark:border-gray-700">
          <button type="button" onClick={onCancel} disabled={ending} className="btn-secondary text-sm">
            Cancel
          </button>
          <button type="button" onClick={onConfirm} disabled={ending} className="btn-danger text-sm disabled:opacity-50">
            {ending ? 'Ending…' : 'End session'}
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * The opened folder: the explanation, the sessions, "Show more", and the states in between.
 * `stacked` is the phone layout (cards under the CloudTAK card).
 */
export function CloudTakSessionsPanel({ state, id, stacked = false, personName }) {
  const [target, setTarget] = useState(null)
  const [ending, setEnding] = useState(false)

  const confirm = async () => {
    setEnding(true)
    const gone = await state.end(target.id)
    setEnding(false)
    if (gone) setTarget(null)
  }

  return (
    <div id={id} className={stacked ? 'ml-2 border-l-2 border-gray-200 dark:border-gray-700 pl-3' : 'ml-8 border-l-2 border-gray-200 dark:border-gray-700 pl-4'}>
      <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800">
        <p className="px-4 py-2 border-b border-gray-200 dark:border-gray-700 text-xs text-gray-500 dark:text-gray-400">
          {personName
            ? `Where ${personName} is signed in to CloudTAK. Ending a session signs that app or browser out of CloudTAK.`
            : 'Where your TAK.NZ account is signed in to CloudTAK. Ending a session signs that app or browser out.'}
        </p>

        {state.status === 'error' && (
          <div className="px-4 py-4 text-sm">
            <p role="alert" className="text-red-600 dark:text-red-400">
              Could not load login sessions. The rest of this list is not affected.
            </p>
            <button type="button" onClick={state.load} className="btn-secondary text-sm mt-3">Retry</button>
          </div>
        )}

        {state.status === 'ready' && state.sessions.length === 0 && (
          <p className="px-4 py-6 text-sm text-gray-500 dark:text-gray-400">
            {personName
              ? `No login sessions. CloudTAK signs ${personName} in again the next time they open it.`
              : 'No login sessions. CloudTAK signs you in again the next time you open it.'}
          </p>
        )}

        {state.status === 'ready' && state.sessions.length > 0 && (
          <ul className={stacked ? 'space-y-2 p-3' : 'divide-y divide-gray-200 dark:divide-gray-700'}>
            {state.sessions.map((session) => (
              <SessionRow key={session.id} session={session} onEnd={setTarget} stacked={stacked} />
            ))}
          </ul>
        )}

        {state.status === 'ready' && state.total > state.sessions.length && (
          <div className="flex items-center justify-between gap-3 px-4 py-2 border-t border-gray-200 dark:border-gray-700 text-xs text-gray-500 dark:text-gray-400">
            <span>Showing {state.sessions.length} of {state.total}</span>
            <span className="flex items-center gap-3">
              {state.moreFailed && <span role="alert" className="text-red-600 dark:text-red-400">Could not load more.</span>}
              <button
                type="button"
                onClick={state.loadMore}
                disabled={state.loadingMore}
                className="font-medium text-primary-700 dark:text-primary-500 hover:underline disabled:opacity-50"
              >
                {state.loadingMore ? 'Loading…' : 'Show more'}
              </button>
            </span>
          </div>
        )}
      </div>

      {target && (
        <EndSessionDialog
          session={target}
          ending={ending}
          personName={personName}
          onCancel={() => setTarget(null)}
          onConfirm={confirm}
        />
      )}
    </div>
  )
}
