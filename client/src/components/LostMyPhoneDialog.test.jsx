import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import toast from 'react-hot-toast'
import LostMyPhoneDialog from './LostMyPhoneDialog.jsx'
import { authAPI, deviceManagementAPI } from '../services/api'

vi.mock('../services/api', () => ({
  authAPI: { logout: vi.fn() },
  deviceManagementAPI: { lostMyDevice: vi.fn() }
}))
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }))
globalThis.React = React

const ATAK = { clientUid: 'ANDROID-63040a40563b5fab', clientType: 'android', revoked: false }
const WINDOWS = { clientUid: 'S-1-5-21-1407069837-2091007605-538272213-25045379', clientType: 'windows', revoked: false }
const REVOKED = { clientUid: 'ANDROID-revoked0000000000', clientType: 'android', revoked: true }
const CLOUDTAK = { clientUid: 'jsmith (Web)', clientType: 'cloudtak', revoked: false }
const DEVICES = [ATAK, CLOUDTAK, REVOKED, WINDOWS]

const OK = {
  status: 'completed', userId: 42,
  steps: { authentik: { status: 'ok', ended: 3 }, ttm: { status: 'ok' }, cloudtak: { status: 'ok', ended: 2, sessionIds: [] } }
}
const CLOUDTAK_FAILED = {
  error: 'Signing you out did not finish', status: 'incomplete', userId: 42,
  steps: {
    authentik: { status: 'ok', ended: 3 }, ttm: { status: 'ok' },
    cloudtak: { status: 'failed', error: 'CloudTAK did not end the sessions', ended: 0, failed: 0 }
  }
}
const TTM_FAILED = {
  error: 'Signing you out did not finish', status: 'incomplete', userId: 42,
  steps: {
    authentik: { status: 'ok', ended: 3 }, ttm: { status: 'failed', error: 'TAK Team Manager did not end the sessions' },
    cloudtak: { status: 'ok', ended: 2, sessionIds: [] }
  }
}

describe('LostMyPhoneDialog (mounted)', () => {
  let container
  let root
  let onClose
  let onFinished
  let hrefSetter
  const realLocation = window.location

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    container = document.createElement('div')
    document.body.appendChild(container)
    onClose = vi.fn()
    onFinished = vi.fn()
    deviceManagementAPI.lostMyDevice.mockResolvedValue({ data: OK })
    authAPI.logout.mockResolvedValue({ data: {} })
    hrefSetter = vi.fn()
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...realLocation, set href(value) { hrefSetter(value) }, get href() { return 'http://localhost/dashboard' } }
    })
  })
  afterEach(async () => {
    if (root) {
      await act(async () => root.unmount())
      root = null
    }
    container.remove()
    Object.defineProperty(window, 'location', { configurable: true, value: realLocation })
    globalThis.IS_REACT_ACT_ENVIRONMENT = false
  })

  const mount = async (props = {}) => {
    root = createRoot(container)
    await act(async () => {
      root.render(<LostMyPhoneDialog targetUsername="jsmith" devices={DEVICES} onClose={onClose} onFinished={onFinished} {...props} />)
    })
  }
  const buttonByText = (re) => Array.from(container.querySelectorAll('button')).find((b) => re.test(b.textContent))
  const confirmButton = () => buttonByText(/^(Sign me out everywhere|Signing you out\.\.\.)$/)
  const click = async (el) => {
    await act(async () => {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
  }
  const type = async (value) => {
    const input = container.querySelector('#lost-my-phone-confirm')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const radioFor = (text) => Array.from(container.querySelectorAll('label')).find((l) => l.textContent.includes(text))?.querySelector('input')
  const run = async () => {
    await type('jsmith')
    await click(confirmButton())
  }
  const title = () => container.querySelector('#lost-my-phone-title').textContent

  describe('what it says before anything is done', () => {
    it('says it signs you out everywhere including this page, and that you need your passkey again', async () => {
      await mount()
      const text = container.textContent
      expect(text).toMatch(/signs you out of TAK\.NZ, TAK Team Manager and CloudTAK on\s*all\s*your devices/)
      expect(text).toMatch(/including the one you are using now/)
      expect(text).toMatch(/need your passkey to sign in again/)
    })

    it('warns that a person whose only passkey is on the lost phone cannot sign back in, and who to ask', async () => {
      await mount()
      expect(container.textContent).toMatch(/If your only passkey is on the lost phone, you will not be able to sign back in/)
      expect(container.textContent).toMatch(/Ask an administrator to reset your MFA/)
    })

    it('has no person to choose and no CloudTAK session to choose: it is always your own, all of them', async () => {
      await mount()
      expect(container.querySelector('select')).toBeNull()
      expect(container.querySelector('input[name="lost-device-scope"]')).toBeNull()
      expect(container.querySelectorAll('ol > li')).toHaveLength(2)
      const step = container.querySelector('ol > li').textContent
      expect(step).toMatch(/Sign out of everything\s*Includes this page/)
      expect(step).toMatch(/You are signed in here now, so this ends that too/)
      expect(step).toMatch(/every TAK\.NZ sign-in, every TAK Team Manager\s*session and your CloudTAK login sessions, on all your devices/)
      // the vague wording it replaces
      expect(container.textContent).not.toMatch(/Always done, first/)
    })

    it('offers to revoke only your non-CloudTAK, not-yet-revoked devices, and says why CloudTAK is missing', async () => {
      await mount()
      expect(container.querySelectorAll('input[name="lost-my-phone-certificate"]')).toHaveLength(3)
      expect(container.textContent).toContain(ATAK.clientUid)
      expect(container.textContent).toContain(WINDOWS.clientUid)
      expect(container.textContent).not.toContain(CLOUDTAK.clientUid)
      expect(container.textContent).not.toContain(REVOKED.clientUid)
      expect(container.textContent).toMatch(/CloudTAK is not listed: signing out ends its sessions/)
    })
  })

  describe('the confirmation', () => {
    it('keeps the button disabled, and sends nothing, until your own username is typed exactly', async () => {
      await mount()
      expect(confirmButton().disabled).toBe(true)
      for (const wrong of ['js', 'JSMITH', 'Jsmith', ' jsmith', 'jsmith ', 'Jordan Smith']) {
        await type(wrong)
        expect(confirmButton().disabled).toBe(true)
      }
      await click(confirmButton())
      expect(deviceManagementAPI.lostMyDevice).not.toHaveBeenCalled()
      await type('jsmith')
      expect(confirmButton().disabled).toBe(false)
    })

    it('shows the username to type, and nothing is pre-filled', async () => {
      await mount()
      expect(container.querySelector('label[for="lost-my-phone-confirm"]').textContent).toContain('jsmith')
      expect(container.querySelector('#lost-my-phone-confirm').value).toBe('')
    })
  })

  describe('running it', () => {
    it('sends only the confirmation (and no person), then shows each step and offers Go to sign-in', async () => {
      await mount()
      await run()
      expect(deviceManagementAPI.lostMyDevice).toHaveBeenCalledWith({ confirmation: 'jsmith' })
      expect(title()).toBe('You are signed out everywhere')
      expect(toast.success).toHaveBeenCalled()
      expect(container.textContent).toContain('Signed out of TAK Team Manager')
      expect(container.querySelectorAll('[aria-label="Done"]').length).toBe(3)
      expect(buttonByText(/Go to sign-in/)).toBeDefined()
      expect(buttonByText(/Run again/)).toBeUndefined()
    })

    it('sends the chosen certificate', async () => {
      await mount()
      await click(radioFor(ATAK.clientUid))
      await run()
      expect(deviceManagementAPI.lostMyDevice).toHaveBeenCalledWith({ confirmation: 'jsmith', clientUid: ATAK.clientUid })
    })

    it('does not refresh the page behind it when this page has been signed out', async () => {
      await mount()
      await run()
      expect(onFinished).not.toHaveBeenCalled()
    })

    it('Go to sign-in clears the cookie through the logout route, then opens the login page', async () => {
      await mount()
      await run()
      await click(buttonByText(/Go to sign-in/))
      expect(authAPI.logout).toHaveBeenCalledTimes(1)
      expect(hrefSetter).toHaveBeenCalledWith('/login')
    })

    it('still opens the login page when the logout call fails: the cookie no longer works anyway', async () => {
      authAPI.logout.mockRejectedValue({ response: { status: 401 } })
      await mount()
      await run()
      await click(buttonByText(/Go to sign-in/))
      expect(hrefSetter).toHaveBeenCalledWith('/login')
    })

    it('Escape and the close button do the same as Go to sign-in once this page is signed out', async () => {
      await mount()
      await run()
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      expect(hrefSetter).toHaveBeenCalledWith('/login')
      expect(onClose).not.toHaveBeenCalled()
    })
  })

  describe('a step that failed AFTER this page was signed out', () => {
    it('says so, shows the failed step, and offers no Run again from a page that is signed out', async () => {
      deviceManagementAPI.lostMyDevice.mockRejectedValueOnce({ response: { status: 502, data: CLOUDTAK_FAILED } })
      await mount()
      await run()
      expect(title()).toBe('You are signed out, but one step did not finish')
      expect(toast.error).toHaveBeenCalled()
      expect(container.querySelector('[aria-label="Failed"]').closest('li').textContent).toContain('CloudTAK login sessions')
      expect(container.textContent).toMatch(/can no longer retry it, because you are\s*signed out here too/)
      expect(container.textContent).toMatch(/Ask an administrator to end your sessions with Lost device/)
      expect(buttonByText(/Run again/)).toBeUndefined()
      expect(buttonByText(/Go to sign-in/)).toBeDefined()
    })
  })

  describe('when the Team Manager step ITSELF failed, so this page is still signed in', () => {
    it('says you are still signed in, and Run again sends only the failed step, then signs out', async () => {
      deviceManagementAPI.lostMyDevice.mockRejectedValueOnce({ response: { status: 502, data: TTM_FAILED } })
      await mount()
      await run()
      expect(title()).toBe('Not finished: you are still signed in here')
      expect(container.textContent).toMatch(/You are still signed in here, so the steps that failed can be run again/)
      expect(buttonByText(/Go to sign-in/)).toBeUndefined()
      expect(onFinished).toHaveBeenCalledTimes(1)

      deviceManagementAPI.lostMyDevice.mockResolvedValueOnce({ data: { status: 'completed', userId: 42, steps: { ttm: { status: 'ok' } } } })
      await click(buttonByText(/Run again/))
      expect(deviceManagementAPI.lostMyDevice).toHaveBeenLastCalledWith({ confirmation: 'jsmith', steps: ['ttm'] })
      // The steps that worked the first time are still shown, and now this page is signed out too
      expect(title()).toBe('You are signed out everywhere')
      expect(container.querySelectorAll('[aria-label="Done"]').length).toBe(3)
      expect(buttonByText(/Go to sign-in/)).toBeDefined()
    })

    it('Close just closes it, since this page still works', async () => {
      deviceManagementAPI.lostMyDevice.mockRejectedValueOnce({ response: { status: 502, data: TTM_FAILED } })
      await mount()
      await run()
      await click(buttonByText(/^Close$/))
      expect(onClose).toHaveBeenCalledTimes(1)
      expect(hrefSetter).not.toHaveBeenCalled()
    })
  })

  describe('a request that was refused', () => {
    it('shows the server message and stays on the form', async () => {
      deviceManagementAPI.lostMyDevice.mockRejectedValue({ response: { status: 403, data: { error: 'Device revocation is disabled', capability: 'DEVICE_MGMT_REVOKE_ENABLED' } } })
      await mount()
      await click(radioFor(ATAK.clientUid))
      await run()
      expect(container.querySelector('[role="alert"]').textContent).toBe('Device revocation is disabled')
      expect(title()).toBe('I lost my phone')
      expect(confirmButton().disabled).toBe(false)
      expect(onFinished).not.toHaveBeenCalled()
    })

    it('shows the first validation message when the server answers with a list of errors', async () => {
      deviceManagementAPI.lostMyDevice.mockRejectedValue({ response: { status: 400, data: { errors: [{ msg: 'confirmation is required' }] } } })
      await mount()
      await run()
      expect(container.querySelector('[role="alert"]').textContent).toBe('confirmation is required')
    })

    it('says nothing was changed when the server cannot be reached at all', async () => {
      deviceManagementAPI.lostMyDevice.mockRejectedValue(new Error('Network Error'))
      await mount()
      await run()
      expect(container.querySelector('[role="alert"]').textContent).toMatch(/Could not sign you out/)
    })

    it('locks the inputs while it runs', async () => {
      let resolve
      deviceManagementAPI.lostMyDevice.mockReturnValue(new Promise((r) => { resolve = r }))
      await mount()
      await run()
      expect(container.querySelector('#lost-my-phone-confirm').disabled).toBe(true)
      expect(buttonByText(/^Cancel$/).disabled).toBe(true)
      await act(async () => resolve({ data: OK }))
    })
  })

  describe('closing before it runs', () => {
    it('Cancel and Escape close it, and nothing is sent', async () => {
      await mount()
      await click(buttonByText(/^Cancel$/))
      expect(onClose).toHaveBeenCalledTimes(1)
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      expect(onClose).toHaveBeenCalledTimes(2)
      expect(deviceManagementAPI.lostMyDevice).not.toHaveBeenCalled()
      expect(authAPI.logout).not.toHaveBeenCalled()
    })
  })

  it('is a labelled modal dialog, full-bleed on a phone and a floating card from sm: up', async () => {
    await mount()
    const dialog = container.querySelector('[role="dialog"]')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.getAttribute('aria-labelledby')).toBe('lost-my-phone-title')
    expect(container.querySelector('[aria-label="Close I lost my phone dialog"]')).not.toBeNull()
    expect(dialog.className).toContain('w-full h-full')
    expect(dialog.className).toContain('sm:rounded-lg')
    expect(dialog.className).not.toMatch(/(?<!sm:)rounded-lg/)
  })
})
