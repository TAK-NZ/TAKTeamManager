import { useState, useEffect, useCallback, useMemo } from 'react'
import { XMarkIcon, ExclamationTriangleIcon } from '@heroicons/react/24/outline'
import toast from 'react-hot-toast'
import { authAPI, deviceManagementAPI } from '../services/api'
import DeviceTypeIcon from './DeviceTypeIcon'
import { STEP_ORDER, StepOutcome, StepBox, revocableDevices } from './LostDeviceDialog'

/**
 * "I lost my phone": the signed-in person signs THEMSELVES out everywhere, so whoever has the phone cannot use their
 * account. The person's own counterpart of an administrator's Lost device (`LostDeviceDialog`); the server runs the same
 * steps (see `LostDeviceService.runOwn`): every Authentik session, every TAK Team Manager session, every CloudTAK login
 * session, and optionally the certificate of one of their own non-CloudTAK devices.
 *
 * Differences from the administrator's dialog, all because the person is acting on THEMSELVES:
 *   - No person is named and no CloudTAK session is chosen: it is always everything of the caller's own.
 *   - It ends THIS page's login too. Once the Team Manager step has worked, the next request from this page is refused,
 *     so the result offers only "Go to sign-in" (which calls the logout route to clear the cookie, then opens the login
 *     page); there is no "Run again" from a page that is no longer signed in. A step that failed can be run again after
 *     signing in. When the Team Manager step ITSELF failed the person is still signed in, and "Run again" retries only
 *     the failed steps.
 *   - The warning says what the person most needs to know: if their only passkey is on the lost phone they cannot sign
 *     back in, and an administrator has to reset their MFA.
 *
 * Why this is on the type-to-confirm tier: it signs the person out of everything including this page, a revoked
 * certificate cannot be restored, and a person locked out of their own account needs an administrator. They type their
 * own username exactly, as for Suspend.
 *
 * @param {object} props
 * @param {string} props.targetUsername  the signed-in person's own username (what they type to confirm)
 * @param {Array<object>} [props.devices]  their devices, for the certificate choice
 * @param {() => void} props.onClose
 * @param {() => void} [props.onFinished]  called after a run that did not sign this page out, to refresh the lists
 */

/** Sign this page out: clear the cookie through the logout route, then open the login page. */
export async function goToSignIn() {
  try {
    await authAPI.logout()
  } catch {
    // The cookie no longer works either way; the login page is where the person has to go
  }
  window.location.href = '/login'
}

export default function LostMyPhoneDialog({ targetUsername, devices, onClose, onFinished }) {
  const certificates = useMemo(() => revocableDevices(devices), [devices])
  const [clientUid, setClientUid] = useState('')
  const [confirmInput, setConfirmInput] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [serverError, setServerError] = useState(null)
  // Result so far, merged across runs, so a retry of one step does not forget the steps that already worked
  const [steps, setSteps] = useState(null)

  const failedSteps = steps ? STEP_ORDER.filter((name) => steps[name] && steps[name].status === 'failed') : []
  const finished = steps !== null && failedSteps.length === 0
  // The Team Manager step worked, so this page's own login is already gone
  const signedOutHere = steps !== null && steps.ttm?.status === 'ok'
  const confirmed = confirmInput === targetUsername

  const handleClose = useCallback(() => {
    if (submitting) return
    if (signedOutHere) {
      goToSignIn()
      return
    }
    onClose()
  }, [submitting, signedOutHere, onClose])

  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') handleClose()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [handleClose])

  const run = async (only) => {
    if (submitting) return
    setSubmitting(true)
    setServerError(null)
    const body = { confirmation: confirmInput }
    if (clientUid) body.clientUid = clientUid
    if (only) body.steps = only
    let result
    try {
      const response = await deviceManagementAPI.lostMyDevice(body)
      result = response.data
    } catch (error) {
      // A run that did not finish answers 502 with the same per-step body: show it, do not hide it behind an error
      if (error?.response?.data?.steps) {
        result = error.response.data
      } else {
        const data = error?.response?.data
        setServerError(data?.error || data?.errors?.[0]?.msg || 'Could not sign you out. Nothing was changed that you can see here.')
        setSubmitting(false)
        return
      }
    }
    setSteps((previous) => ({ ...(previous || {}), ...result.steps }))
    if (result.status === 'completed') {
      toast.success('You are signed out everywhere.')
    } else {
      toast.error('Signing you out did not finish. See which step failed.')
    }
    // This page is signed out when the Team Manager step worked: nothing more to refresh from it
    if (result.steps?.ttm?.status !== 'ok') onFinished?.()
    setSubmitting(false)
  }

  const inputsLocked = submitting || steps !== null

  let title = 'I lost my phone'
  if (steps !== null) {
    if (finished) title = 'You are signed out everywhere'
    else if (signedOutHere) title = 'You are signed out, but one step did not finish'
    else title = 'Not finished: you are still signed in here'
  }

  return (
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center sm:p-4 z-50">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="lost-my-phone-title"
        className="bg-white dark:bg-gray-800 shadow-xl w-full h-full sm:rounded-lg sm:max-w-xl sm:h-auto sm:max-h-[90vh] overflow-y-auto"
      >
        <div className="flex items-center justify-between p-6 border-b border-gray-200 dark:border-gray-700">
          <h3 id="lost-my-phone-title" className="text-xl font-semibold text-gray-900 dark:text-gray-100">
            {title}
          </h3>
          <button
            type="button"
            onClick={handleClose}
            disabled={submitting}
            aria-label="Close I lost my phone dialog"
            className="p-2 rounded-lg text-gray-400 hover:text-gray-500 hover:bg-gray-100 dark:hover:text-gray-300 dark:hover:bg-gray-700"
          >
            <XMarkIcon className="h-6 w-6" />
          </button>
        </div>

        <div className="p-6 space-y-4">
          {steps === null ? (
            <>
              <p className="text-sm text-gray-600 dark:text-gray-400">
                Sign yourself out everywhere, so whoever has your phone cannot use your account.
              </p>
              <div className="rounded-md border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/30 p-3 flex items-start space-x-2">
                <ExclamationTriangleIcon className="h-5 w-5 text-amber-600 dark:text-amber-400 flex-shrink-0 mt-0.5" aria-hidden="true" />
                <div className="text-sm text-amber-800 dark:text-amber-300 space-y-2">
                  <p>
                    This signs you out of TAK.NZ, TAK Team Manager and CloudTAK on <span className="font-medium">all</span> your
                    devices, including the one you are using now. You will need your passkey to sign in again.
                  </p>
                  <p className="font-medium">
                    If your only passkey is on the lost phone, you will not be able to sign back in. Ask an administrator to
                    reset your MFA first or after.
                  </p>
                </div>
              </div>

              <ol className="space-y-3">
                <StepBox number="1" title="Sign out of everything" note="Includes this page">
                  <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                    You are signed in here now, so this ends that too: every TAK.NZ sign-in, every TAK Team Manager
                    session and your CloudTAK login sessions, on all your devices.
                  </p>
                </StepBox>

                <StepBox number="2" title="Revoke a certificate (optional)">
                  <fieldset className="mt-2 space-y-1">
                    <legend className="sr-only">Certificate to revoke</legend>
                    <label className="flex items-start gap-2 text-gray-700 dark:text-gray-300">
                      <input
                        type="radio"
                        name="lost-my-phone-certificate"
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
                          name="lost-my-phone-certificate"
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
                    CloudTAK is not listed: signing out ends its sessions. A certificate that is revoked cannot be restored;
                    that device has to enrol again.
                  </p>
                </StepBox>
              </ol>

              <div>
                <label htmlFor="lost-my-phone-confirm" className="block text-sm text-gray-700 dark:text-gray-300 mb-1">
                  Type your username{' '}
                  <span className="font-mono font-semibold text-gray-900 dark:text-gray-100">{targetUsername}</span> to confirm
                </label>
                <input
                  id="lost-my-phone-confirm"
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
            </>
          ) : (
            <>
              {!finished && (
                <div className="rounded-md border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/30 p-3 flex items-start space-x-2">
                  <ExclamationTriangleIcon className="h-5 w-5 text-amber-600 dark:text-amber-400 flex-shrink-0 mt-0.5" aria-hidden="true" />
                  <div className="text-sm text-amber-800 dark:text-amber-300 space-y-2">
                    {signedOutHere ? (
                      <>
                        <p>
                          Your TAK.NZ and TAK Team Manager sign-ins are ended, but a step marked as failed below did not finish,
                          so a session on the lost phone may still work. This page can no longer retry it, because you are
                          signed out here too. Sign in again with your passkey, then use I lost my phone again.
                        </p>
                        <p>Cannot sign in? Ask an administrator to end your sessions with Lost device.</p>
                      </>
                    ) : (
                      <p>
                        You are still signed in here, so the steps that failed can be run again. Run it again to retry only{' '}
                        {failedSteps.length === 1 ? 'the step' : 'the steps'} that failed.
                      </p>
                    )}
                  </div>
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
            {steps === null && (
              <>
                <button type="button" onClick={handleClose} disabled={submitting} className="btn-secondary px-4 py-2">
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => run(null)}
                  disabled={submitting || !confirmed}
                  className="btn-danger disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {submitting ? 'Signing you out...' : 'Sign me out everywhere'}
                </button>
              </>
            )}
            {steps !== null && signedOutHere && (
              <button type="button" onClick={goToSignIn} className="btn-primary px-4 py-2">
                Go to sign-in
              </button>
            )}
            {steps !== null && !signedOutHere && (
              <>
                <button type="button" onClick={handleClose} disabled={submitting} className="btn-secondary px-4 py-2">
                  Close
                </button>
                {!finished && (
                  <button
                    type="button"
                    onClick={() => run(failedSteps)}
                    disabled={submitting}
                    className="btn-danger disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {submitting ? 'Running...' : 'Run again'}
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
