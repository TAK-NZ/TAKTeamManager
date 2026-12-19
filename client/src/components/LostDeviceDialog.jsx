import { useState, useEffect, useCallback, useMemo } from 'react'
import {
  XMarkIcon,
  ExclamationTriangleIcon,
  CheckCircleIcon,
  XCircleIcon,
  MinusCircleIcon
} from '@heroicons/react/24/outline'
import toast from 'react-hot-toast'
import { deviceManagementAPI } from '../services/api'
import DeviceTypeIcon from './DeviceTypeIcon'
import { sessionClient, sessionAddress } from '../utils/sessionClient'

/** The steps, in the order the server runs them. */
export const STEP_ORDER = ['authentik', 'ttm', 'cloudtak', 'certificate']

const STEP_TITLES = {
  authentik: 'Signed out of TAK.NZ everywhere',
  ttm: 'Signed out of TAK Team Manager',
  cloudtak: 'CloudTAK login sessions',
  certificate: 'Certificate'
}

/** The devices a certificate can be revoked for here: not revoked, and not a CloudTAK certificate. */
export function revocableDevices(devices) {
  return (Array.isArray(devices) ? devices : []).filter(
    (device) => device && !device.revoked && device.clientType !== 'cloudtak'
  )
}

/** What one step did, in words: the title is the step, this is the detail under it. */
export function describeStep(name, step) {
  if (!step) return ''
  const sessions = (count) => `${count} session${count === 1 ? '' : 's'}`
  if (step.status === 'skipped') {
    if (name === 'cloudtak') return 'Not done: CloudTAK sessions are not enabled here.'
    return 'Not done.'
  }
  if (name === 'authentik') {
    return step.status === 'ok'
      ? `${Number.isInteger(step.ended) ? sessions(step.ended) : 'All sessions'} ended.`
      : (step.error || 'Authentik did not end the sessions.')
  }
  if (name === 'ttm') {
    return step.status === 'ok'
      ? 'All its sessions ended: an open copy of it on a lost device stops working at the next request.'
      : (step.error || 'TAK Team Manager did not end the sessions.')
  }
  if (name === 'cloudtak') {
    if (step.status === 'ok') return `${sessions(step.ended ?? 0)} ended.`
    const counts = Number.isInteger(step.ended) && Number.isInteger(step.failed) && (step.ended > 0 || step.failed > 0)
      ? ` ${step.ended} ended, ${step.failed} not.`
      : ''
    return `${step.error || 'CloudTAK did not end the sessions.'}${counts}`
  }
  if (name === 'certificate') {
    return step.status === 'ok'
      ? `Revoke of ${step.clientUid} queued. It shows as revoked once TAK Server confirms.`
      : (step.error || 'The certificate revoke could not be queued.')
  }
  return ''
}

export function StepOutcome({ name, step }) {
  const failed = step.status === 'failed'
  const skipped = step.status === 'skipped'
  let icon = <CheckCircleIcon className="h-6 w-6 flex-shrink-0 text-green-600 dark:text-green-400" role="img" aria-label="Done" />
  if (failed) icon = <XCircleIcon className="h-6 w-6 flex-shrink-0 text-red-600 dark:text-red-400" role="img" aria-label="Failed" />
  if (skipped) icon = <MinusCircleIcon className="h-6 w-6 flex-shrink-0 text-gray-400" role="img" aria-label="Not done" />
  return (
    <li className="flex items-start gap-3 rounded-lg border border-gray-200 dark:border-gray-700 p-3">
      {icon}
      <div className="min-w-0 text-sm">
        <p className="font-medium text-gray-900 dark:text-gray-100">{STEP_TITLES[name]}</p>
        <p className={failed ? 'text-red-700 dark:text-red-400' : 'text-gray-500 dark:text-gray-400'}>
          {describeStep(name, step)}
        </p>
      </div>
    </li>
  )
}

export function StepBox({ number, title, note, children }) {
  return (
    <li className="rounded-lg border border-gray-200 dark:border-gray-700 p-3">
      <div className="flex items-start gap-3">
        <span
          aria-hidden="true"
          className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full bg-gray-100 dark:bg-gray-700 text-xs font-semibold text-gray-700 dark:text-gray-200"
        >
          {number}
        </span>
        <div className="min-w-0 flex-1 text-sm">
          <p className="font-medium text-gray-900 dark:text-gray-100">
            {title}
            {note && <span className="ml-2 text-xs font-normal text-gray-500 dark:text-gray-400">{note}</span>}
          </p>
          {children}
        </div>
      </div>
    </li>
  )
}

/**
 * "Lost device": an administrator signs a managed person out so a lost or stolen device cannot get back in.
 *
 * The steps the server runs, in this order (see `LostDeviceService`):
 *   1. every Authentik session of the person is ended. Always, and first: while an Authentik session lasts (up to 16
 *      hours) a device whose CloudTAK session was ended signs straight back in through SSO.
 *      Every TAK Team Manager session is ended with it (a per-person cut-off, so every device's cookie stops working); the
 *      result shows the two as separate rows so a failure of either is plain.
 *   2. the person's CloudTAK login sessions are ended: all of them, or one chosen.
 *   3. optionally, the certificate of one non-CloudTAK device (ATAK, iTAK) is revoked. A CloudTAK certificate is never
 *      offered: ending its login sessions is what signs someone out of CloudTAK.
 *
 * Why this is on the type-to-confirm tier: it signs the person out of ALL their devices and applications, not only the
 * lost one, and they need their passkey to sign in again. Done to the wrong person that is a real outage for them, and
 * a certificate revoke chosen here cannot be undone. So the administrator types the person's username exactly, as for
 * Suspend, which also makes them read who they are about to sign out.
 *
 * Each step is repeatable and a failed step does not stop the later ones, so a run that did not finish shows what each
 * step did and offers "Run again", which sends only the steps that failed.
 *
 * @param {object} props
 * @param {number|string} props.targetUserId  local `users.id`
 * @param {string} props.targetName  display name shown in the prompt
 * @param {string} props.targetUsername  what the administrator types to confirm
 * @param {Array<object>} [props.devices]  the person's devices, for the certificate choice
 * @param {object} [props.sessions]  the `useCloudTakSessions` state of this person, for the session choice
 * @param {() => void} props.onClose
 * @param {() => void} [props.onFinished]  called after a run, so the parent can refresh its lists
 * @param {() => void} [props.onResetMfa]  opens the existing Reset MFA action for this person
 */

export default function LostDeviceDialog({
  targetUserId,
  targetName,
  targetUsername,
  devices,
  sessions,
  onClose,
  onFinished,
  onResetMfa
}) {
  const displayName = targetName || 'this person'
  const certificates = useMemo(() => revocableDevices(devices), [devices])
  const sessionList = sessions && sessions.status === 'ready' ? sessions.sessions : []
  // Only offered once the first answer says the feature is on and there is something to choose from
  const offersSessions = Boolean(sessions) && (sessions.status === 'ready' || sessions.status === 'error')

  const [scope, setScope] = useState('all')
  const [sessionId, setSessionId] = useState('')
  const [clientUid, setClientUid] = useState('')
  const [confirmInput, setConfirmInput] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [serverError, setServerError] = useState(null)
  // Result so far, merged across runs: a retry of one step must not forget the steps that already worked
  const [steps, setSteps] = useState(null)

  const handleClose = useCallback(() => {
    if (!submitting) onClose()
  }, [submitting, onClose])

  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') handleClose()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [handleClose])

  const failedSteps = steps ? STEP_ORDER.filter((name) => steps[name] && steps[name].status === 'failed') : []
  const finished = steps !== null && failedSteps.length === 0
  const confirmed = confirmInput === targetUsername
  const chosenSession = scope === 'one' ? sessionId : ''
  const sessionChoiceMissing = scope === 'one' && !sessionId

  const run = async (only) => {
    if (submitting) return
    setSubmitting(true)
    setServerError(null)
    const body = { confirmation: confirmInput }
    if (clientUid) body.clientUid = clientUid
    if (chosenSession) body.sessionId = chosenSession
    if (only) body.steps = only
    let result
    try {
      const response = await deviceManagementAPI.lostDevice(targetUserId, body)
      result = response.data
    } catch (error) {
      // A run that did not finish answers 502 with the same per-step body: show it, do not hide it behind an error
      if (error?.response?.data?.steps) {
        result = error.response.data
      } else {
        const data = error?.response?.data
        setServerError(data?.error || data?.errors?.[0]?.msg || 'Lost device failed. Nothing was changed that you can see here.')
        setSubmitting(false)
        return
      }
    }
    setSteps((previous) => ({ ...(previous || {}), ...result.steps }))
    if (result.status === 'completed') toast.success('Signed out.')
    else toast.error('Lost device did not finish. See which step failed.')
    onFinished?.()
    setSubmitting(false)
  }

  const handleConfirm = () => {
    if (!confirmed || sessionChoiceMissing) return
    run(null)
  }
  const handleRunAgain = () => run(failedSteps)

  const inputsLocked = submitting || steps !== null

  return (
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center sm:p-4 z-50">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="lost-device-title"
        className="bg-white dark:bg-gray-800 shadow-xl w-full h-full sm:rounded-lg sm:max-w-xl sm:h-auto sm:max-h-[90vh] overflow-y-auto"
      >
        <div className="flex items-center justify-between p-6 border-b border-gray-200 dark:border-gray-700">
          <h3 id="lost-device-title" className="text-xl font-semibold text-gray-900 dark:text-gray-100">
            {steps === null ? 'Lost device' : finished ? 'Lost device: done' : 'Lost device: not finished'}
          </h3>
          <button
            type="button"
            onClick={handleClose}
            disabled={submitting}
            aria-label="Close lost device dialog"
            className="p-2 rounded-lg text-gray-400 hover:text-gray-500 hover:bg-gray-100 dark:hover:text-gray-300 dark:hover:bg-gray-700"
          >
            <XMarkIcon className="h-6 w-6" />
          </button>
        </div>

        <div className="p-6 space-y-4">
          {steps === null ? (
            <>
              <p className="text-sm text-gray-600 dark:text-gray-400">
                Sign <span className="font-medium text-gray-900 dark:text-gray-100">{displayName}</span> out so a lost or
                stolen device cannot get back in.
              </p>
              <div className="rounded-md border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/30 p-3 flex items-start space-x-2">
                <ExclamationTriangleIcon className="h-5 w-5 text-amber-600 dark:text-amber-400 flex-shrink-0 mt-0.5" aria-hidden="true" />
                <p className="text-sm text-amber-800 dark:text-amber-300">
                  This ends every TAK.NZ sign-in {displayName} has, so they are signed out of{' '}
                  <span className="font-medium">all</span> their devices and applications, not only the lost one. They
                  will need their passkey to sign in again.
                </p>
              </div>

              <ol className="space-y-3">
                <StepBox number="1" title="Sign out of TAK.NZ everywhere" note="Always done, first">
                  <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                    Ends every Authentik session, then every TAK Team Manager session. Done first, so the lost device
                    cannot sign straight back in or keep using an open copy of this app.
                  </p>
                </StepBox>

                {offersSessions && (
                  <StepBox number="2" title="End CloudTAK login sessions">
                    <fieldset className="mt-2 space-y-1">
                      <legend className="sr-only">Which CloudTAK login sessions to end</legend>
                      <label className="flex items-start gap-2 text-gray-700 dark:text-gray-300">
                        <input
                          type="radio"
                          name="lost-device-scope"
                          className="mt-1"
                          checked={scope === 'all'}
                          onChange={() => setScope('all')}
                        />
                        <span>
                          {sessions.status === 'ready' ? `All login sessions (${sessions.total})` : 'All login sessions'}
                        </span>
                      </label>
                      {sessions.status === 'ready' && sessionList.length > 0 && (
                        <>
                          <label className="flex items-start gap-2 text-gray-700 dark:text-gray-300">
                            <input
                              type="radio"
                              name="lost-device-scope"
                              className="mt-1"
                              checked={scope === 'one'}
                              onChange={() => setScope('one')}
                            />
                            <span>Only one session</span>
                          </label>
                          {scope === 'one' && (
                            <div className="ml-6">
                              <label htmlFor="lost-device-session" className="sr-only">Session to end</label>
                              <select
                                id="lost-device-session"
                                value={sessionId}
                                onChange={(event) => setSessionId(event.target.value)}
                                className="input w-full text-sm"
                              >
                                <option value="">Choose a session</option>
                                {sessionList.map((session) => {
                                  const client = sessionClient(session)
                                  const label = [client.label, client.detail, sessionAddress(session.ip)].filter(Boolean).join(' · ')
                                  return <option key={session.id} value={session.id}>{label}</option>
                                })}
                              </select>
                            </div>
                          )}
                        </>
                      )}
                      {sessions.status === 'error' && (
                        <p className="text-xs text-gray-500 dark:text-gray-400">
                          The list could not be loaded. All sessions will still be tried.
                        </p>
                      )}
                    </fieldset>
                  </StepBox>
                )}

                <StepBox number={offersSessions ? '3' : '2'} title="Revoke a certificate (optional)">
                  <fieldset className="mt-2 space-y-1">
                    <legend className="sr-only">Certificate to revoke</legend>
                    <label className="flex items-start gap-2 text-gray-700 dark:text-gray-300">
                      <input
                        type="radio"
                        name="lost-device-certificate"
                        className="mt-1"
                        checked={clientUid === ''}
                        onChange={() => setClientUid('')}
                      />
                      <span>Do not revoke a certificate</span>
                    </label>
                    {certificates.map((device) => (
                      <label key={device.clientUid} className="flex items-start gap-2 text-gray-700 dark:text-gray-300">
                        <input
                          type="radio"
                          name="lost-device-certificate"
                          className="mt-1"
                          checked={clientUid === device.clientUid}
                          onChange={() => setClientUid(device.clientUid)}
                        />
                        <span className="inline-flex items-center gap-2 min-w-0">
                          <DeviceTypeIcon clientType={device.clientType} />
                          <span className="break-all">{device.clientUid}</span>
                        </span>
                      </label>
                    ))}
                  </fieldset>
                  <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">
                    CloudTAK certificates are not listed. Ending its login sessions is what signs someone out of CloudTAK.
                    A certificate that is revoked cannot be restored; the device has to enrol again.
                  </p>
                </StepBox>
              </ol>

              <div>
                <label htmlFor="lost-device-confirm" className="block text-sm text-gray-700 dark:text-gray-300 mb-1">
                  Type <span className="font-mono font-semibold text-gray-900 dark:text-gray-100">{targetUsername}</span> to confirm
                </label>
                <input
                  id="lost-device-confirm"
                  type="text"
                  value={confirmInput}
                  onChange={(event) => setConfirmInput(event.target.value)}
                  disabled={inputsLocked}
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  placeholder={targetUsername}
                  className="input w-full"
                />
              </div>

              {onResetMfa && (
                <p className="text-sm text-gray-600 dark:text-gray-400">
                  Has {displayName} lost their passkey too?{' '}
                  <button
                    type="button"
                    onClick={onResetMfa}
                    disabled={submitting}
                    className="font-medium text-primary-700 dark:text-primary-500 underline hover:no-underline"
                  >
                    Reset MFA instead
                  </button>
                </p>
              )}
            </>
          ) : (
            <>
              {!finished && (
                <div className="rounded-md border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/30 p-3 flex items-start space-x-2">
                  <ExclamationTriangleIcon className="h-5 w-5 text-amber-600 dark:text-amber-400 flex-shrink-0 mt-0.5" aria-hidden="true" />
                  <p className="text-sm text-amber-800 dark:text-amber-300">
                    {failedSteps.length === 1 ? 'One step' : 'Some steps'} did not finish.
                    {steps.authentik?.status === 'ok'
                      ? ` ${displayName} is signed out of TAK.NZ, but anything marked as failed may still work.`
                      : ` ${displayName} may still be signed in.`}
                    {' '}Run it again to retry only {failedSteps.length === 1 ? 'the step' : 'the steps'} that failed.
                  </p>
                </div>
              )}
              <ul className="space-y-3">
                {STEP_ORDER.filter((name) => steps[name]).map((name) => (
                  <StepOutcome key={name} name={name} step={steps[name]} />
                ))}
              </ul>
            </>
          )}

          {serverError && (
            <p role="alert" className="text-sm text-red-600 dark:text-red-400">
              {serverError}
            </p>
          )}

          <div className="flex justify-end space-x-3 pt-2 border-t border-gray-200 dark:border-gray-700">
            <button type="button" onClick={handleClose} disabled={submitting} className="btn-secondary px-4 py-2">
              {steps === null ? 'Cancel' : 'Close'}
            </button>
            {steps === null && (
              <button
                type="button"
                onClick={handleConfirm}
                disabled={submitting || !confirmed || sessionChoiceMissing}
                className="btn-danger disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {submitting ? 'Signing out...' : 'Lost device'}
              </button>
            )}
            {steps !== null && !finished && (
              <button
                type="button"
                onClick={handleRunAgain}
                disabled={submitting}
                className="btn-danger disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {submitting ? 'Running...' : 'Run again'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
