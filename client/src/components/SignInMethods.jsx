import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ShieldCheckIcon, FingerPrintIcon, DevicePhoneMobileIcon, DocumentTextIcon, KeyIcon, ArrowTopRightOnSquareIcon
} from '@heroicons/react/24/outline'
import { usersAPI } from '../services/api'
import { signInMethodLinks } from '../utils/signInMethodLinks'
import FormattedDate, { DATE_PRECISION } from './FormattedDate'

const TYPES = {
  passkey: { label: 'Passkey', icon: FingerPrintIcon },
  totp: { label: 'Authenticator app', icon: DevicePhoneMobileIcon },
  recovery: { label: 'Recovery codes', icon: DocumentTextIcon },
  other: { label: 'Other method', icon: KeyIcon }
}

const date = (value) => (value ? <FormattedDate value={value} precision={DATE_PRECISION.DATE} /> : 'Never')

function Method({ method }) {
  const { label, icon: Icon } = TYPES[method.type] || TYPES.other
  return (
    <span className="flex items-center gap-2">
      <Icon className="h-5 w-5 flex-shrink-0 text-gray-500 dark:text-gray-400" aria-hidden="true" />
      <span className="min-w-0">
        <span className="block text-sm font-medium text-gray-900 dark:text-gray-100">{label}</span>
        {method.detail && <span className="block text-xs text-gray-500 dark:text-gray-400 break-words">{method.detail}</span>}
      </span>
    </span>
  )
}

/**
 * The signed-in person's passkeys, authenticator apps and recovery codes. It only lists them: adding, renaming and
 * removing happen in Authentik, which re-checks the person before a change.
 */
export default function SignInMethods({ authentikOrigin }) {
  const [data, setData] = useState(null)
  const [failed, setFailed] = useState(false)
  // Set once "Rename or remove" has opened Authentik in another tab, so that coming back reads the list again.
  const managing = useRef(false)

  const load = useCallback(async () => {
    try {
      const response = await usersAPI.getMyAuthenticators()
      setData(response.data)
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }, [])

  useEffect(() => {
    load()
    const onFocus = () => { if (managing.current) load() }
    // The browser's Back button can restore this page as it was before a method was added.
    const onPageShow = (event) => { if (event.persisted) load() }
    window.addEventListener('focus', onFocus)
    window.addEventListener('pageshow', onPageShow)
    return () => {
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('pageshow', onPageShow)
    }
  }, [load])

  const links = signInMethodLinks(authentikOrigin)

  return (
    <div className="card">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <h2 className="text-lg font-medium text-gray-900 dark:text-gray-100 flex items-center">
          <ShieldCheckIcon className="h-5 w-5 mr-2" aria-hidden="true" />Sign-in methods
        </h2>
        {links && (
          <div className="flex flex-wrap items-center gap-3">
            <a href={links.passkey} className="btn-secondary text-sm">Add passkey</a>
            <a href={links.totp} className="btn-secondary text-sm">Add authenticator app</a>
            <a href={links.recovery} className="btn-secondary text-sm">Get recovery codes</a>
          </div>
        )}
      </div>
      <p className="text-sm text-gray-600 dark:text-gray-400 mb-4">
        {data?.isAuthentikAdministrator
          ? 'What you use besides your password. As an administrator you need a passkey and at least one other method, such as recovery codes.'
          : 'What you use besides your password. You need at least two, one of them a passkey or an authenticator app.'}
      </p>

      {failed && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400 mb-4">
          Could not load your sign-in methods.{' '}
          <button type="button" onClick={load} className="underline">Try again</button>
        </p>
      )}
      {!data && !failed && <p className="text-sm text-gray-500 dark:text-gray-400">Loading…</p>}
      {data && data.methods.length === 0 && (
        <p className="text-sm text-gray-500 dark:text-gray-400">You have no sign-in methods yet.</p>
      )}
      {data && data.methods.length > 0 && (
        <>
          <table className="hidden sm:table min-w-full divide-y divide-gray-200 dark:divide-gray-700">
            <thead>
              <tr>
                {['Method', 'Added', 'Last used'].map((heading) => (
                  <th key={heading} className="px-4 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                    {heading}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
              {data.methods.map((method, index) => (
                <tr key={index}>
                  <td className="px-4 py-3"><Method method={method} /></td>
                  <td className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">{date(method.addedAt)}</td>
                  <td className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">{date(method.lastUsedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <ul className="sm:hidden divide-y divide-gray-200 dark:divide-gray-700">
            {data.methods.map((method, index) => (
              <li key={index} className="py-3">
                <Method method={method} />
                <p className="mt-1 ml-7 text-xs text-gray-500 dark:text-gray-400">
                  Added {date(method.addedAt)} · Last used {date(method.lastUsedAt)}
                </p>
              </li>
            ))}
          </ul>
        </>
      )}

      {links && (
        <>
          <div className="mt-4 space-y-1 text-xs text-gray-500 dark:text-gray-400">
            <p>Adding a second passkey? Use a different device or password manager: one that already holds yours will refuse.</p>
            <p>New recovery codes are an extra set. Your old codes keep working until you remove them.</p>
          </div>
          <a
            href={links.manage}
            target="_blank"
            rel="noopener"
            onClick={() => { managing.current = true }}
            className="mt-3 inline-flex items-center gap-1 text-sm text-primary-600 dark:text-primary-500 underline"
          >
            Rename or remove a method<ArrowTopRightOnSquareIcon className="h-4 w-4" aria-hidden="true" />
            <span className="sr-only">(opens in a new tab)</span>
          </a>
        </>
      )}
    </div>
  )
}
