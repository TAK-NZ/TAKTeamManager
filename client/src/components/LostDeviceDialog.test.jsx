import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import toast from 'react-hot-toast'
import LostDeviceDialog, { revocableDevices, describeStep } from './LostDeviceDialog.jsx'
import { deviceManagementAPI } from '../services/api'

vi.mock('../services/api', () => ({ deviceManagementAPI: { lostDevice: vi.fn() } }))
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }))
globalThis.React = React

const ID = (n) => `0b2c4a8e-1f6d-4c52-9a7e-3d5b8c1e2f4${n}`
const ATAK = { clientUid: 'ANDROID-63040a40563b5fab', clientType: 'android', revoked: false }
const WINDOWS = { clientUid: 'S-1-5-21-1407069837-2091007605-538272213-25045379', clientType: 'windows', revoked: false }
const REVOKED = { clientUid: 'ANDROID-revoked0000000000', clientType: 'android', revoked: true }
const CLOUDTAK = { clientUid: 'jsmith (Web)', clientType: 'cloudtak', revoked: false }
const DEVICES = [ATAK, CLOUDTAK, REVOKED, WINDOWS]
const SESSIONS = {
  status: 'ready',
  total: 2,
  sessions: [
    { id: ID(1), created: '2026-12-19T09:03:00.000Z', ip: '203.0.113.16', device_type: '', browser: 'Chrome 158.0.0.0', os: 'Windows 10', user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36' },
    { id: ID(2), created: '2026-12-18T07:42:00.000Z', ip: '198.51.100.24', device_type: 'mobile', browser: 'WebKit 605.1.15', os: 'iOS 18.7', user_agent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148' }
  ]
}
const OK = { status: 'completed', userId: 42, steps: { authentik: { status: 'ok', ended: 2 }, ttm: { status: 'ok' }, cloudtak: { status: 'ok', ended: 2, sessionIds: [ID(1), ID(2)] } } }
const PARTIAL = {
  error: 'Lost device did not finish; run it again',
  status: 'incomplete',
  userId: 42,
  steps: { authentik: { status: 'ok', ended: 2 }, cloudtak: { status: 'failed', error: 'CloudTAK did not end the sessions', ended: 0, failed: 0 } }
}

describe('revocableDevices', () => {
  it('leaves out a CloudTAK certificate and one already revoked', () => {
    expect(revocableDevices(DEVICES).map((d) => d.clientUid)).toEqual([ATAK.clientUid, WINDOWS.clientUid])
  })
  it.each([undefined, null, 'x', 5, {}])('is total for %p', (value) => {
    expect(revocableDevices(value)).toEqual([])
  })
})

describe('describeStep', () => {
  it('says what each step did, in words', () => {
    expect(describeStep('authentik', { status: 'ok', ended: 1 })).toBe('1 session ended.')
    expect(describeStep('authentik', { status: 'ok', ended: 3 })).toBe('3 sessions ended.')
    expect(describeStep('cloudtak', { status: 'ok', ended: 0 })).toBe('0 sessions ended.')
    expect(describeStep('ttm', { status: 'ok' })).toMatch(/stops working at the next request/)
    expect(describeStep('ttm', { status: 'failed', error: 'TAK Team Manager did not end the sessions' })).toBe('TAK Team Manager did not end the sessions')
    expect(describeStep('certificate', { status: 'ok', clientUid: 'ANDROID-x' })).toMatch(/Revoke of ANDROID-x queued/)
    expect(describeStep('cloudtak', { status: 'skipped', reason: 'disabled' })).toMatch(/not enabled/)
    expect(describeStep('cloudtak', { status: 'failed', error: 'CloudTAK did not end the sessions', ended: 1, failed: 2 }))
      .toBe('CloudTAK did not end the sessions 1 ended, 2 not.')
  })
  it('is empty for a step it does not know', () => {
    expect(describeStep('authentik', undefined)).toBe('')
    expect(describeStep('mystery', { status: 'ok' })).toBe('')
  })
})

describe('LostDeviceDialog (mounted)', () => {
  let container
  let root
  let onClose
  let onFinished
  let onResetMfa

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    container = document.createElement('div')
    document.body.appendChild(container)
    onClose = vi.fn()
    onFinished = vi.fn()
    onResetMfa = vi.fn()
    deviceManagementAPI.lostDevice.mockResolvedValue({ data: OK })
  })
  afterEach(async () => {
    if (root) {
      await act(async () => root.unmount())
      root = null
    }
    container.remove()
    globalThis.IS_REACT_ACT_ENVIRONMENT = false
  })

  const mount = async (props = {}) => {
    root = createRoot(container)
    await act(async () => {
      root.render(
        <LostDeviceDialog
          targetUserId={42}
          targetName="Jordan Smith"
          targetUsername="jsmith"
          devices={DEVICES}
          sessions={SESSIONS}
          onClose={onClose}
          onFinished={onFinished}
          onResetMfa={onResetMfa}
          {...props}
        />
      )
    })
  }
  const buttonByText = (re) => Array.from(container.querySelectorAll('button')).find((b) => re.test(b.textContent))
  const confirmButton = () => buttonByText(/^(Lost device|Signing out\.\.\.)$/)
  const click = async (el) => {
    await act(async () => {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
  }
  const type = async (value) => {
    const input = container.querySelector('#lost-device-confirm')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const radioFor = (text) => Array.from(container.querySelectorAll('label')).find((l) => l.textContent.includes(text))?.querySelector('input')

  describe('what it says before anything is done', () => {
    it('warns that the person is signed out of ALL their devices and needs their passkey again', async () => {
      await mount()
      const text = container.textContent
      expect(text).toMatch(/signed out of\s*all\s*their devices and applications/)
      expect(text).toMatch(/not only the lost one/)
      expect(text).toMatch(/need their passkey to sign in again/)
      expect(text).toContain('Jordan Smith')
    })

    it('lists the three steps with the Authentik sign-out first and always', async () => {
      await mount()
      const items = Array.from(container.querySelectorAll('ol > li')).map((li) => li.textContent)
      expect(items).toHaveLength(3)
      expect(items[0]).toMatch(/Sign out of TAK\.NZ everywhere.*Always done, first/)
      expect(items[0]).toMatch(/every TAK Team Manager session/)
      expect(items[1]).toMatch(/End CloudTAK login sessions/)
      expect(items[2]).toMatch(/Revoke a certificate \(optional\)/)
    })

    it('offers to revoke a certificate only for devices that are not CloudTAK and not already revoked', async () => {
      await mount()
      const offered = Array.from(container.querySelectorAll('input[name="lost-device-certificate"]'))
      expect(offered).toHaveLength(3) // none + the two
      expect(container.textContent).toContain(ATAK.clientUid)
      expect(container.textContent).toContain(WINDOWS.clientUid)
      expect(container.textContent).not.toContain(CLOUDTAK.clientUid)
      expect(container.textContent).not.toContain(REVOKED.clientUid)
      expect(container.textContent).toMatch(/CloudTAK certificates are not listed/)
    })

    it('offers the CloudTAK step only once the sessions say the feature is on', async () => {
      await mount({ sessions: { status: 'off' } })
      expect(container.textContent).not.toMatch(/End CloudTAK login sessions/)
      expect(container.querySelectorAll('ol > li')).toHaveLength(2)
      await act(async () => root.unmount())
      root = null
      await mount({ sessions: undefined })
      expect(container.textContent).not.toMatch(/End CloudTAK login sessions/)
    })

    it('gives the Reset MFA link, which hands over to the existing action', async () => {
      await mount()
      await click(buttonByText(/Reset MFA instead/))
      expect(onResetMfa).toHaveBeenCalledTimes(1)
      expect(deviceManagementAPI.lostDevice).not.toHaveBeenCalled()
    })

    it('has no Reset MFA link when no handler is given', async () => {
      await mount({ onResetMfa: undefined })
      expect(container.textContent).not.toMatch(/Reset MFA instead/)
    })
  })

  describe('the confirmation', () => {
    it('keeps the button disabled, and sends nothing, until the username is typed exactly', async () => {
      await mount()
      expect(confirmButton().disabled).toBe(true)
      for (const wrong of ['js', 'JSMITH', 'Jsmith', ' jsmith', 'jsmith ', 'Jordan Smith']) {
        await type(wrong)
        expect(confirmButton().disabled).toBe(true)
      }
      await click(confirmButton())
      expect(deviceManagementAPI.lostDevice).not.toHaveBeenCalled()
      await type('jsmith')
      expect(confirmButton().disabled).toBe(false)
    })

    it('shows the username to type, and nothing is pre-filled', async () => {
      await mount()
      expect(container.querySelector('label[for="lost-device-confirm"]').textContent).toContain('jsmith')
      expect(container.querySelector('#lost-device-confirm').value).toBe('')
    })
  })

  describe('running it', () => {
    it('sends the username, refreshes the parent, and shows each step done', async () => {
      await mount()
      await type('jsmith')
      await click(confirmButton())
      expect(deviceManagementAPI.lostDevice).toHaveBeenCalledWith(42, { confirmation: 'jsmith' })
      expect(onFinished).toHaveBeenCalledTimes(1)
      expect(toast.success).toHaveBeenCalled()
      expect(container.querySelector('#lost-device-title').textContent).toBe('Lost device: done')
      expect(container.textContent).toContain('Signed out of TAK.NZ everywhere')
      expect(container.textContent).toContain('2 sessions ended.')
      expect(container.textContent).toContain('Signed out of TAK Team Manager')
      expect(container.querySelectorAll('[aria-label="Done"]').length).toBe(3)
      expect(buttonByText(/Run again/)).toBeUndefined()
    })

    it('can end one chosen session instead of all, and revoke the chosen certificate', async () => {
      await mount()
      await click(radioFor('Only one session'))
      expect(confirmButton().disabled).toBe(true)
      await type('jsmith')
      // Chosen scope, but no session picked yet: still blocked
      expect(confirmButton().disabled).toBe(true)
      const select = container.querySelector('#lost-device-session')
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set
        setter.call(select, ID(2))
        select.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await click(radioFor(ATAK.clientUid))
      expect(confirmButton().disabled).toBe(false)
      await click(confirmButton())
      expect(deviceManagementAPI.lostDevice).toHaveBeenCalledWith(42, { confirmation: 'jsmith', clientUid: ATAK.clientUid, sessionId: ID(2) })
    })

    it('describes each session in the choice by what it was made with, never by a raw user agent', async () => {
      await mount()
      await click(radioFor('Only one session'))
      const options = Array.from(container.querySelectorAll('#lost-device-session option')).map((o) => o.textContent)
      expect(options[0]).toBe('Choose a session')
      expect(options[1]).toMatch(/Web browser.*Chrome 158.*Windows 10.*203\.0\.113\.16/)
      expect(options[2]).toMatch(/iOS app/)
      expect(options.join(' ')).not.toContain('Mozilla')
    })

    it('shows a run that did not finish step by step, and Run again sends only the failed step', async () => {
      deviceManagementAPI.lostDevice.mockRejectedValueOnce({ response: { status: 502, data: PARTIAL } })
      await mount()
      await type('jsmith')
      await click(confirmButton())
      expect(container.querySelector('#lost-device-title').textContent).toBe('Lost device: not finished')
      expect(toast.error).toHaveBeenCalled()
      expect(container.querySelector('[aria-label="Failed"]')).not.toBeNull()
      expect(container.textContent).toContain('CloudTAK did not end the sessions')
      expect(container.textContent).toMatch(/is signed out of TAK\.NZ/)
      expect(onFinished).toHaveBeenCalledTimes(1)

      deviceManagementAPI.lostDevice.mockResolvedValueOnce({
        data: { status: 'completed', userId: 42, steps: { cloudtak: { status: 'ok', ended: 2, sessionIds: [] } } }
      })
      await click(buttonByText(/Run again/))
      expect(deviceManagementAPI.lostDevice).toHaveBeenLastCalledWith(42, { confirmation: 'jsmith', steps: ['cloudtak'] })
      // The step that worked the first time is still shown, and the retried one now worked
      expect(container.querySelector('#lost-device-title').textContent).toBe('Lost device: done')
      expect(container.querySelectorAll('[aria-label="Done"]').length).toBe(2)
      expect(container.querySelector('[aria-label="Failed"]')).toBeNull()
      expect(buttonByText(/Run again/)).toBeUndefined()
    })

    it('shows a failed Team Manager step as its own row, and Run again sends only that step', async () => {
      deviceManagementAPI.lostDevice.mockRejectedValueOnce({
        response: {
          status: 502,
          data: {
            error: 'Lost device did not finish; run it again',
            status: 'incomplete',
            userId: 42,
            steps: {
              authentik: { status: 'ok', ended: 1 },
              ttm: { status: 'failed', error: 'TAK Team Manager did not end the sessions' },
              cloudtak: { status: 'ok', ended: 2, sessionIds: [] }
            }
          }
        }
      })
      await mount()
      await type('jsmith')
      await click(confirmButton())
      const failedRow = container.querySelector('[aria-label="Failed"]').closest('li')
      expect(failedRow.textContent).toContain('Signed out of TAK Team Manager')
      expect(failedRow.textContent).toContain('TAK Team Manager did not end the sessions')
      deviceManagementAPI.lostDevice.mockResolvedValueOnce({ data: { status: 'completed', userId: 42, steps: { ttm: { status: 'ok' } } } })
      await click(buttonByText(/Run again/))
      expect(deviceManagementAPI.lostDevice).toHaveBeenLastCalledWith(42, { confirmation: 'jsmith', steps: ['ttm'] })
      expect(container.querySelector('[aria-label="Failed"]')).toBeNull()
    })

    it('says a step was not done when the server skipped it', async () => {
      deviceManagementAPI.lostDevice.mockResolvedValueOnce({
        data: { status: 'completed', userId: 42, steps: { authentik: { status: 'ok', ended: 1 }, cloudtak: { status: 'skipped', reason: 'disabled' } } }
      })
      await mount()
      await type('jsmith')
      await click(confirmButton())
      expect(container.querySelector('[aria-label="Not done"]')).not.toBeNull()
      expect(container.textContent).toMatch(/CloudTAK sessions are not enabled/)
    })

    it('shows the server message and stays on the form when the request is refused', async () => {
      deviceManagementAPI.lostDevice.mockRejectedValue({ response: { status: 403, data: { error: 'Only a Global Manager can use Lost device on an administrator' } } })
      await mount()
      await type('jsmith')
      await click(confirmButton())
      expect(container.querySelector('[role="alert"]').textContent).toMatch(/Global Manager/)
      expect(container.querySelector('#lost-device-title').textContent).toBe('Lost device')
      expect(onFinished).not.toHaveBeenCalled()
      expect(confirmButton().disabled).toBe(false)
    })

    it('shows the first validation message when the server answers with a list of errors', async () => {
      deviceManagementAPI.lostDevice.mockRejectedValue({ response: { status: 400, data: { errors: [{ msg: 'sessionId must be a session id' }] } } })
      await mount()
      await type('jsmith')
      await click(confirmButton())
      expect(container.querySelector('[role="alert"]').textContent).toBe('sessionId must be a session id')
    })

    it('locks the inputs while it runs and after it has run', async () => {
      let resolve
      deviceManagementAPI.lostDevice.mockReturnValue(new Promise((r) => { resolve = r }))
      await mount()
      await type('jsmith')
      await click(confirmButton())
      expect(container.querySelector('#lost-device-confirm').disabled).toBe(true)
      expect(buttonByText(/^Cancel$/).disabled).toBe(true)
      await act(async () => resolve({ data: OK }))
    })
  })

  describe('closing', () => {
    it('Cancel and Escape close it', async () => {
      await mount()
      await click(buttonByText(/^Cancel$/))
      expect(onClose).toHaveBeenCalledTimes(1)
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      expect(onClose).toHaveBeenCalledTimes(2)
    })
  })

  it('is a labelled modal dialog, and the close button has an accessible name', async () => {
    await mount()
    const dialog = container.querySelector('[role="dialog"]')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.getAttribute('aria-labelledby')).toBe('lost-device-title')
    expect(container.querySelector('[aria-label="Close lost device dialog"]')).not.toBeNull()
  })

  it('is full-bleed on a phone and a floating card from sm: up, with every rounding and width class sm:-gated', async () => {
    await mount()
    const cls = container.querySelector('[role="dialog"]').className
    expect(cls).toContain('w-full h-full')
    expect(cls).toContain('sm:rounded-lg')
    expect(cls).toContain('sm:max-w-xl')
    expect(cls).not.toMatch(/(?<!sm:)rounded-lg/)
  })
})
