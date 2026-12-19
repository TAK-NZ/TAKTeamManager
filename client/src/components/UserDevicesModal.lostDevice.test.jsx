import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import UserDevicesModal from './UserDevicesModal.jsx'
import { deviceManagementAPI, cloudTakSessionsAPI } from '../services/api'

// An administrator's view of a managed user's devices: the CloudTAK login sessions folder under the
// person's CloudTAK certificate (read through `listForUser`, never the self route), the "Lost device"
// button and dialog, and the hand-over to the existing Reset MFA dialog. The nested dialogs are the
// real components; only the network boundary and the toast sink are mocked.
vi.mock('../services/api', () => ({
  deviceManagementAPI: {
    getUserDevices: vi.fn(),
    lostDevice: vi.fn(),
    revokeUserDevice: vi.fn(),
    probeEnabled: vi.fn()
  },
  cloudTakSessionsAPI: {
    list: vi.fn(),
    end: vi.fn(),
    listForUser: vi.fn(),
    endForUser: vi.fn()
  },
  usersAPI: { resetMfa: vi.fn() }
}))
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }))
globalThis.React = React

const DAY_MS = 24 * 60 * 60 * 1000
const FAR = new Date(Date.now() + 700 * DAY_MS).toISOString()
const ID = (n) => `0b2c4a8e-1f6d-4c52-9a7e-3d5b8c1e2f4${n}`
const ATAK = { clientUid: 'ANDROID-63040a40563b5fab', clientType: 'android', certId: 1, issuedAt: '2026-12-03T08:09:00+13:00', expiresAt: FAR, lastSeenAt: '2026-12-14T11:24:00+13:00', revoked: false, connected: false }
const CLOUDTAK = { clientUid: 'jsmith (Web)', clientType: 'cloudtak', certId: 2, issuedAt: '2026-12-01T18:54:00+13:00', expiresAt: FAR, lastSeenAt: null, revoked: false, connected: true }
const SESSIONS = [
  {
    id: ID(1), created: '2026-12-19T09:03:00.000Z', last_used: '2026-12-19T09:03:00.000Z', ip: '203.0.113.16, 10.0.1.32',
    device_type: '', browser: 'Chrome 158.0.0.0', os: 'Windows 10', active: true, push: false,
    user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36'
  },
  {
    id: ID(2), created: '2026-12-02T07:42:00.000Z', last_used: '2026-12-18T07:42:00.000Z', ip: '198.51.100.24',
    device_type: 'mobile', browser: 'WebKit 605.1.15', os: 'iOS 18.7', active: false, push: true,
    user_agent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
  }
]

describe('UserDevicesModal: sessions, Lost device and Reset MFA (mounted)', () => {
  let container
  let root
  let onClose

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    container = document.createElement('div')
    document.body.appendChild(container)
    onClose = vi.fn()
    deviceManagementAPI.getUserDevices.mockResolvedValue({ data: { devices: [ATAK, CLOUDTAK] } })
    cloudTakSessionsAPI.listForUser.mockResolvedValue({ data: { total: 2, page: 0, limit: 10, sessions: SESSIONS } })
    cloudTakSessionsAPI.endForUser.mockResolvedValue({ data: { ended: true } })
  })
  afterEach(async () => {
    if (root) {
      await act(async () => root.unmount())
      root = null
    }
    container.remove()
    globalThis.IS_REACT_ACT_ENVIRONMENT = false
  })

  const flush = async () => {
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
  }
  const mount = async (props = {}) => {
    root = createRoot(container)
    await act(async () => {
      root.render(
        <UserDevicesModal
          userId={42}
          userName="Jordan Smith"
          userUsername="jsmith"
          userEmail="jordan@example.test"
          onClose={onClose}
          {...props}
        />
      )
    })
    await flush()
  }
  const click = async (el) => {
    await act(async () => {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await flush()
  }
  const buttonByText = (re) => Array.from(document.body.querySelectorAll('button')).find((b) => re.test(b.textContent))
  const toggles = () => Array.from(container.querySelectorAll('button[aria-expanded]'))

  describe("the person's CloudTAK login sessions", () => {
    it("reads them for THIS person through the administrator's route, not the self route", async () => {
      await mount()
      expect(cloudTakSessionsAPI.listForUser).toHaveBeenCalledWith(42, { page: 0, limit: 10 })
      expect(cloudTakSessionsAPI.list).not.toHaveBeenCalled()
    })

    it('draws a collapsed "Login sessions (N)" folder under the CloudTAK row only', async () => {
      await mount()
      const found = toggles()
      // One in the table and one in the phone cards (both are in the DOM, one is hidden by CSS)
      expect(found.length).toBe(2)
      found.forEach((b) => {
        expect(b.textContent).toBe('Login sessions (2)')
        expect(b.getAttribute('aria-expanded')).toBe('false')
      })
      const atakRow = Array.from(container.querySelectorAll('tbody tr')).find((tr) => tr.textContent.includes(ATAK.clientUid))
      expect(atakRow.querySelector('button[aria-expanded]')).toBeNull()
    })

    it('names the person, not "you", in the explanation, and shows when each session was last used', async () => {
      await mount()
      await click(toggles()[0])
      const text = container.textContent
      expect(text).toContain('Where Jordan Smith is signed in to CloudTAK. Ending a session signs that app or browser out of CloudTAK.')
      expect(text).not.toMatch(/your TAK\.NZ account/i)
      expect(text).toContain('Web browser')
      expect(text).toContain('iOS app')
      // Only the session that was refreshed after it was made says when it was last used
      expect(text.match(/Last used/g)).toHaveLength(1)
    })

    it('ends a session of that person through the administrator route and says whose account is unaffected', async () => {
      await mount()
      await click(toggles()[0])
      await click(container.querySelector(`button[aria-label^="End login session: iOS app"]`))
      expect(document.body.textContent).toContain("Jordan Smith's TAK.NZ account and their other sessions are not affected.")
      await click(buttonByText(/^End session$/))
      expect(cloudTakSessionsAPI.endForUser).toHaveBeenCalledWith(42, ID(2))
      expect(cloudTakSessionsAPI.end).not.toHaveBeenCalled()
    })

    it('has no revoke on the CloudTAK row, which carries no actions', async () => {
      await mount()
      const row = Array.from(container.querySelectorAll('tbody tr')).find((tr) => tr.textContent.includes(CLOUDTAK.clientUid))
      expect(row.querySelector('button[aria-label^="Revoke device"]')).toBeNull()
      expect(row.textContent).toMatch(/No actions for a CloudTAK certificate/)
    })

    it('draws no folder, and asks for no more, when the feature is off (404)', async () => {
      cloudTakSessionsAPI.listForUser.mockRejectedValue({ response: { status: 404 } })
      await mount()
      expect(cloudTakSessionsAPI.listForUser).toHaveBeenCalledTimes(1)
      expect(toggles()).toHaveLength(0)
    })

    it('does not ask at all for a person with no CloudTAK certificate', async () => {
      deviceManagementAPI.getUserDevices.mockResolvedValue({ data: { devices: [ATAK] } })
      await mount()
      expect(cloudTakSessionsAPI.listForUser).not.toHaveBeenCalled()
      expect(toggles()).toHaveLength(0)
    })

    it('shows a CloudTAK failure beside the folder and leaves the device list alone', async () => {
      cloudTakSessionsAPI.listForUser.mockRejectedValue({ response: { status: 502 } })
      await mount()
      await click(toggles()[0])
      expect(container.querySelector('[role="alert"]').textContent).toMatch(/Could not load login sessions/)
      expect(container.textContent).toContain(ATAK.clientUid)
    })
  })

  describe('the Lost device button', () => {
    it('is offered once the devices have loaded, and opens the dialog for this person', async () => {
      await mount()
      expect(document.body.querySelector('[role="dialog"][aria-labelledby="lost-device-title"]')).toBeNull()
      await click(buttonByText(/^Lost device$/))
      const dialog = document.body.querySelector('[role="dialog"][aria-labelledby="lost-device-title"]')
      expect(dialog).not.toBeNull()
      expect(dialog.textContent).toContain('Jordan Smith')
      expect(dialog.textContent).toContain('jsmith')
    })

    it('is not offered without the username to confirm with', async () => {
      await mount({ userUsername: undefined })
      expect(buttonByText(/^Lost device$/)).toBeUndefined()
    })

    it('is not offered while loading, or when the list could not be read', async () => {
      deviceManagementAPI.getUserDevices.mockRejectedValue({ response: { status: 403 } })
      await mount()
      expect(buttonByText(/^Lost device$/)).toBeUndefined()
    })

    it('is offered for a person with no devices at all: signing them out is still wanted', async () => {
      deviceManagementAPI.getUserDevices.mockResolvedValue({ data: { devices: [] } })
      await mount()
      expect(buttonByText(/^Lost device$/)).toBeDefined()
    })

    it('offers the person\'s non-CloudTAK devices for revoke, never the CloudTAK one', async () => {
      await mount()
      await click(buttonByText(/^Lost device$/))
      const dialog = document.body.querySelector('[role="dialog"][aria-labelledby="lost-device-title"]')
      expect(dialog.textContent).toContain(ATAK.clientUid)
      expect(dialog.textContent).not.toContain(CLOUDTAK.clientUid)
    })

    it('refreshes the devices and the sessions after a run', async () => {
      deviceManagementAPI.lostDevice.mockResolvedValue({
        data: { status: 'completed', userId: 42, steps: { authentik: { status: 'ok', ended: 1 }, cloudtak: { status: 'ok', ended: 2, sessionIds: [] } } }
      })
      await mount()
      await click(buttonByText(/^Lost device$/))
      const input = document.body.querySelector('#lost-device-confirm')
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
        setter.call(input, 'jsmith')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      const devicesBefore = deviceManagementAPI.getUserDevices.mock.calls.length
      const sessionsBefore = cloudTakSessionsAPI.listForUser.mock.calls.length
      const dialog = document.body.querySelector('[role="dialog"][aria-labelledby="lost-device-title"]')
      await click(Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === 'Lost device'))
      expect(deviceManagementAPI.lostDevice).toHaveBeenCalledWith(42, { confirmation: 'jsmith' })
      expect(deviceManagementAPI.getUserDevices.mock.calls.length).toBeGreaterThan(devicesBefore)
      expect(cloudTakSessionsAPI.listForUser.mock.calls.length).toBeGreaterThan(sessionsBefore)
    })
  })

  describe('Also reset MFA', () => {
    it('hands over to the existing Reset MFA dialog for the same person, closing Lost device', async () => {
      await mount()
      await click(buttonByText(/^Lost device$/))
      await click(buttonByText(/Reset MFA instead/))
      expect(document.body.querySelector('[aria-labelledby="lost-device-title"]')).toBeNull()
      const reset = document.body.querySelector('[role="dialog"][aria-labelledby="reset-mfa-title"]')
      expect(reset).not.toBeNull()
      expect(reset.textContent).toContain('Jordan Smith')
      expect(reset.textContent).toContain('jordan@example.test')
    })
  })

  describe('Escape', () => {
    const escape = async () => {
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
    }

    it('closes the modal when no dialog is open', async () => {
      await mount()
      await escape()
      expect(onClose).toHaveBeenCalledTimes(1)
    })

    it('closes only the Lost device dialog, not the modal under it', async () => {
      await mount()
      await click(buttonByText(/^Lost device$/))
      await escape()
      expect(document.body.querySelector('[aria-labelledby="lost-device-title"]')).toBeNull()
      expect(onClose).not.toHaveBeenCalled()
    })
  })
})
