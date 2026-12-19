import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import toast from 'react-hot-toast'
import DeviceListRow, { DeviceListCard, DeviceListHeader } from './DeviceListRow.jsx'
import { useCloudTakSessions, pickCloudTakSessionsHost } from './CloudTakSessions.jsx'
import { cloudTakSessionsAPI } from '../services/api'

// The CloudTAK row of My Devices: no revoke, and a collapsed folder of the person's CloudTAK login
// sessions (what each was made with, when, from where) that can each be ended. The sessions come
// from the server's `/me/cloudtak-sessions`, which asks CloudTAK; a 404 means the feature is off.

vi.mock('../services/api', () => ({
  cloudTakSessionsAPI: { list: vi.fn(), end: vi.fn() }
}))
vi.mock('react-hot-toast', () => ({
  __esModule: true,
  default: { success: vi.fn(), error: vi.fn() }
}))

globalThis.React = React

const CLOUDTAK = {
  clientUid: 'chris@example.test (Web)',
  clientType: 'cloudtak',
  certId: 1,
  issuedAt: '2026-12-01T05:54:13.000Z',
  expiresAt: '2027-12-01T05:54:13.000Z',
  lastSeenAt: null,
  revoked: false,
  connected: true
}
const ATAK = { ...CLOUDTAK, clientUid: 'ANDROID-63040a40563b5fab', clientType: 'android', connected: false }

const ID = (n) => `0b2c4a8e-1f6d-4c52-9a7e-3d5b8c1e2f4${n}`
// Documentation addresses (RFC 5737 / RFC 3849) only
const SESSIONS = [
  {
    id: ID(1), created: '2026-12-19T09:03:00.000Z', ip: '2001:db8:85a3:8d3:1319:8a2e:370:7348, 10.0.1.32',
    device_type: '', browser: 'Chrome 158.0.0.0', os: 'Windows 10', active: true, push: false,
    user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36'
  },
  {
    id: ID(2), created: '2026-12-18T07:42:00.000Z', ip: '203.0.113.16, 10.0.1.32',
    device_type: 'tablet', browser: 'Chrome WebView 157.0.8103.38', os: 'Android 16', active: true, push: true,
    user_agent: 'Mozilla/5.0 (Linux; Android 16; SM-X115 Build/X; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/157.0.8103.38 Safari/537.36'
  },
  {
    id: ID(3), created: '2026-12-12T20:15:00.000Z', ip: '198.51.100.24',
    device_type: 'mobile', browser: 'WebKit 605.1.15', os: 'iOS 18.7', active: false, push: true,
    user_agent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
  },
  {
    id: ID(4), created: '2026-11-21T14:20:00.000Z', ip: '192.0.2.50',
    device_type: '', browser: 'curl 8.5.0', os: 'Unknown', active: false, push: false,
    user_agent: 'curl/8.5.0'
  }
]

function listAnswer(sessions, total = sessions.length) {
  return { data: { total, page: 0, limit: 10, sessions } }
}

describe('CloudTAK row of My Devices', () => {
  let container
  let root

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    cloudTakSessionsAPI.list.mockResolvedValue(listAnswer(SESSIONS))
    cloudTakSessionsAPI.end.mockResolvedValue({ data: { ended: true } })
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root.unmount()
      })
      root = null
    }
    container.remove()
    globalThis.IS_REACT_ACT_ENVIRONMENT = false
  })

  const flush = async () => {
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  /**
   * Stands in for the Dashboard: it holds the sessions state ONCE and hands it to the row (or the
   * phone card) of the CloudTAK certificate it picks, as Dashboard.jsx does.
   */
  function Host({ devices, withSessions, card }) {
    const host = pickCloudTakSessionsHost(devices)
    const sessions = useCloudTakSessions(withSessions && Boolean(host))
    const sessionsFor = (device) => (withSessions && device === host ? sessions : undefined)
    if (card) {
      return devices.map((device) => (
        <DeviceListCard key={device.clientUid} device={device} onRevoke={vi.fn()} sessions={sessionsFor(device)} />
      ))
    }
    return (
      <table>
        <thead><DeviceListHeader /></thead>
        <tbody>
          {devices.map((device) => (
            <DeviceListRow key={device.clientUid} device={device} onRevoke={vi.fn()} sessions={sessionsFor(device)} />
          ))}
        </tbody>
      </table>
    )
  }

  const mountRows = async (devices, { withSessions = false, card = false } = {}) => {
    root = createRoot(container)
    await act(async () => {
      root.render(<Host devices={devices} withSessions={withSessions} card={card} />)
    })
    await flush()
  }

  const toggle = () => container.querySelector('button[aria-expanded]')
  const panel = () => container.querySelector('[id^="cloudtak-sessions-"]')
  const click = async (element) => {
    await act(async () => {
      element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await flush()
  }
  const sessionItems = () => Array.from(panel()?.querySelectorAll('li') ?? [])
  const text = (element) => element.textContent.replace(/\s+/g, ' ').trim()

  describe('the certificate', () => {
    it('has no revoke control, whether or not sessions are shown, and says so for assistive technology', async () => {
      await mountRows([CLOUDTAK, ATAK])
      const rows = Array.from(container.querySelectorAll('tbody tr'))
      expect(rows).toHaveLength(2)
      // Anti-vacuity: the native row beside it keeps its revoke button
      expect(rows[1].querySelector('button[aria-label^="Revoke device"]')).not.toBeNull()
      expect(rows[0].querySelector('button[aria-label^="Revoke device"]')).toBeNull()
      expect(rows[0].textContent).toContain('No actions for a CloudTAK certificate')
    })

    it('is never marked as expiring, because CloudTAK renews it itself', async () => {
      const soon = { ...CLOUDTAK, expiresAt: new Date(Date.now() + 2 * 86400000).toISOString() }
      const native = { ...ATAK, expiresAt: soon.expiresAt }
      await mountRows([soon, native])
      const [cloudRow, nativeRow] = Array.from(container.querySelectorAll('tbody tr'))
      expect(cloudRow.textContent).not.toMatch(/Expires soon|Expired/)
      expect(nativeRow.textContent).toMatch(/Expires soon/)
    })
  })

  describe('without sessions (another person\'s device list)', () => {
    it('never asks CloudTAK and draws no folder', async () => {
      await mountRows([CLOUDTAK])
      expect(cloudTakSessionsAPI.list).not.toHaveBeenCalled()
      expect(toggle()).toBeNull()
    })
  })

  describe('with sessions', () => {
    it('asks only for a CloudTAK row', async () => {
      await mountRows([ATAK], { withSessions: true })
      expect(cloudTakSessionsAPI.list).not.toHaveBeenCalled()
      await mountRows([CLOUDTAK], { withSessions: true })
    })

    it('draws no folder when the feature is off (404)', async () => {
      cloudTakSessionsAPI.list.mockRejectedValue({ response: { status: 404 } })
      await mountRows([CLOUDTAK], { withSessions: true })
      expect(cloudTakSessionsAPI.list).toHaveBeenCalledTimes(1)
      expect(toggle()).toBeNull()
    })

    it('shows a collapsed "Login sessions (N)" folder, a real button with aria-expanded', async () => {
      await mountRows([CLOUDTAK], { withSessions: true })
      expect(toggle()).not.toBeNull()
      expect(text(toggle())).toBe('Login sessions (4)')
      expect(toggle().getAttribute('aria-expanded')).toBe('false')
      expect(panel()).toBeNull()
    })

    it('opens on the toggle and on a click anywhere on the row, and a click on the toggle toggles once', async () => {
      await mountRows([CLOUDTAK], { withSessions: true })

      await click(toggle())
      expect(toggle().getAttribute('aria-expanded')).toBe('true')
      expect(panel()).not.toBeNull()
      expect(toggle().getAttribute('aria-controls')).toBe(panel().id)

      // The row itself (not the toggle) closes it again
      await click(container.querySelector('tbody tr td'))
      expect(toggle().getAttribute('aria-expanded')).toBe('false')
      expect(panel()).toBeNull()

      await click(container.querySelector('tbody tr td'))
      expect(panel()).not.toBeNull()
    })

    it('says what each session was made with, then the platform, then the date before the first address only', async () => {
      await mountRows([CLOUDTAK], { withSessions: true })
      await click(toggle())

      const items = sessionItems()
      expect(items).toHaveLength(4)

      const headlines = items.map((item) => item.querySelector('p.text-sm').textContent)
      expect(headlines).toEqual(['Web browser', 'Android app', 'iOS app', 'Script'])
      expect(items.map((item) => item.querySelectorAll('p.text-xs')[0].textContent)).toEqual([
        'Chrome 158 · Windows 10',
        'Android 16 · tablet',
        'iOS 18.7',
        'curl/8.5.0'
      ])

      // The date comes first, then the CLIENT address; the load balancer's address never shows
      items.forEach((item) => {
        const when = Array.from(item.querySelectorAll('p.text-xs')).find((p) => /20\d\d/.test(p.textContent))
        expect(when).toBeTruthy()
        const address = sessionAddressOf(item)
        expect(address).toBeTruthy()
        expect(when.textContent.indexOf('20')).toBeLessThan(when.textContent.indexOf(address))
      })
      expect(panel().textContent).not.toContain('10.0.1.32')
      expect(panel().textContent).toContain('2001:db8:85a3:8d3:1319:8a2e:370:7348')
      expect(panel().textContent).toContain('203.0.113.16')
    })

    function sessionAddressOf(item) {
      return ['2001:db8:85a3:8d3:1319:8a2e:370:7348', '203.0.113.16', '198.51.100.24', '192.0.2.50']
        .find((address) => item.textContent.includes(address))
    }

    it('draws a different icon for each kind of client, none of them with an accessible name of its own', async () => {
      await mountRows([CLOUDTAK], { withSessions: true })
      await click(toggle())

      const icons = sessionItems().map((item) => item.querySelector('svg'))
      icons.forEach((icon) => expect(icon.getAttribute('aria-hidden')).toBe('true'))
      const signatures = icons.map((icon) => icon.innerHTML)
      expect(new Set(signatures).size).toBe(4)
    })

    it('states "Connected now" and "Push on" in text', async () => {
      await mountRows([CLOUDTAK], { withSessions: true })
      await click(toggle())

      const items = sessionItems()
      expect(text(items[0])).toContain('Connected now')
      expect(text(items[0])).not.toContain('Push on')
      expect(text(items[1])).toContain('Connected now')
      expect(text(items[1])).toContain('Push on')
      expect(text(items[2])).toContain('Push on')
      expect(text(items[2])).not.toContain('Connected now')
      expect(text(items[3])).not.toMatch(/Connected now|Push on/)
    })

    it('carries no title attribute anywhere in the folder', async () => {
      await mountRows([CLOUDTAK], { withSessions: true })
      await click(toggle())
      expect(Array.from(panel().querySelectorAll('*')).some((el) => el.hasAttribute('title'))).toBe(false)
    })

    it('says so when there are no sessions', async () => {
      cloudTakSessionsAPI.list.mockResolvedValue(listAnswer([]))
      await mountRows([CLOUDTAK], { withSessions: true })
      expect(text(toggle())).toBe('Login sessions (0)')
      await click(toggle())
      expect(panel().textContent).toContain('No login sessions.')
    })

    it('shows a failure beside the folder, never over the device row, and Retry loads the list', async () => {
      cloudTakSessionsAPI.list.mockRejectedValueOnce({ response: { status: 502 } })
      await mountRows([CLOUDTAK], { withSessions: true })

      // The certificate row is untouched
      expect(container.querySelector('tbody tr').textContent).toContain('chris@example.test (Web)')
      expect(text(toggle())).toBe('Login sessions')
      await click(toggle())
      expect(panel().querySelector('[role="alert"]').textContent).toContain('Could not load login sessions')

      const retry = Array.from(panel().querySelectorAll('button')).find((b) => b.textContent === 'Retry')
      await click(retry)
      expect(sessionItems()).toHaveLength(4)
      expect(panel().querySelector('[role="alert"]')).toBeNull()
    })

    it('pages: "Showing 4 of 6", then "Show more" fetches the next page and adds only new sessions', async () => {
      cloudTakSessionsAPI.list.mockResolvedValueOnce(listAnswer(SESSIONS, 6))
      await mountRows([CLOUDTAK], { withSessions: true })
      await click(toggle())
      expect(panel().textContent).toContain('Showing 4 of 6')

      const more = [
        { ...SESSIONS[3], id: ID(5), created: '2026-11-10T00:00:00.000Z' },
        { ...SESSIONS[0], id: ID(1) } // already shown: must not appear twice
      ]
      cloudTakSessionsAPI.list.mockResolvedValueOnce(listAnswer(more, 6))
      await click(Array.from(panel().querySelectorAll('button')).find((b) => b.textContent === 'Show more'))

      expect(cloudTakSessionsAPI.list).toHaveBeenLastCalledWith({ page: 1, limit: 10 })
      expect(sessionItems()).toHaveLength(5)
    })

    it('keeps the list and says so when "Show more" fails', async () => {
      cloudTakSessionsAPI.list.mockResolvedValueOnce(listAnswer(SESSIONS, 6))
      await mountRows([CLOUDTAK], { withSessions: true })
      await click(toggle())
      cloudTakSessionsAPI.list.mockRejectedValueOnce({ response: { status: 502 } })
      await click(Array.from(panel().querySelectorAll('button')).find((b) => b.textContent === 'Show more'))
      expect(sessionItems()).toHaveLength(4)
      expect(panel().textContent).toContain('Could not load more.')
    })
  })

  describe('ending a session', () => {
    const endButtons = () => Array.from(panel().querySelectorAll('button[aria-label^="End login session"]'))
    const dialog = () => document.querySelector('[role="dialog"]')
    const dialogButton = (name) => Array.from(dialog().querySelectorAll('button')).find((b) => b.textContent === name)

    const openFolder = async () => {
      await mountRows([CLOUDTAK], { withSessions: true })
      await click(toggle())
    }

    it('gives every end button a name that says which session it ends', async () => {
      await openFolder()
      expect(endButtons().map((b) => b.getAttribute('aria-label'))).toEqual([
        'End login session: Web browser, Chrome 158 · Windows 10',
        'End login session: Android app, Android 16 · tablet',
        'End login session: iOS app, iOS 18.7',
        'End login session: Script, curl/8.5.0'
      ])
    })

    it('asks first, and Cancel ends nothing', async () => {
      await openFolder()
      await click(endButtons()[2])
      expect(dialog()).not.toBeNull()
      expect(dialog().textContent).toContain('End this login session?')
      expect(dialog().textContent).toContain('iOS app')
      // Not connected now, so no warning
      expect(dialog().textContent).not.toContain('connected now')

      await click(dialogButton('Cancel'))
      expect(dialog()).toBeNull()
      expect(cloudTakSessionsAPI.end).not.toHaveBeenCalled()
      expect(sessionItems()).toHaveLength(4)
    })

    it('closes on Escape without ending anything', async () => {
      await openFolder()
      await click(endButtons()[2])
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      expect(dialog()).toBeNull()
      expect(cloudTakSessionsAPI.end).not.toHaveBeenCalled()
    })

    it('warns when the session is connected now', async () => {
      await openFolder()
      await click(endButtons()[1])
      expect(dialog().textContent).toContain('This session is connected now.')
    })

    it('ends the session, drops it from the list, lowers the count and says so', async () => {
      await openFolder()
      await click(endButtons()[2])
      await click(dialogButton('End session'))

      expect(cloudTakSessionsAPI.end).toHaveBeenCalledWith(ID(3))
      expect(dialog()).toBeNull()
      expect(sessionItems()).toHaveLength(3)
      expect(panel().textContent).not.toContain('iOS app')
      expect(text(toggle())).toBe('Login sessions (3)')
      expect(toast.success).toHaveBeenCalledWith('Login session ended.')
    })

    it('treats a session that ended already (404) as gone', async () => {
      cloudTakSessionsAPI.end.mockRejectedValue({ response: { status: 404 } })
      await openFolder()
      await click(endButtons()[3])
      await click(dialogButton('End session'))
      expect(sessionItems()).toHaveLength(3)
      expect(toast.error).not.toHaveBeenCalled()
    })

    it.each([
      [502, 'CloudTAK did not answer. The session was not ended.'],
      [500, 'Could not end that login session. Please try again.']
    ])('keeps the session and the dialog, and says why, when the server answers %i', async (status, message) => {
      cloudTakSessionsAPI.end.mockRejectedValue({ response: { status } })
      await openFolder()
      await click(endButtons()[0])
      await click(dialogButton('End session'))

      expect(toast.error).toHaveBeenCalledWith(message)
      expect(dialog()).not.toBeNull()
      expect(sessionItems()).toHaveLength(4)
    })
  })

  describe('the phone card', () => {
    it('stacks the sessions under the CloudTAK card, with no revoke, and ends them the same way', async () => {
      await mountRows([CLOUDTAK], { withSessions: true, card: true })

      expect(container.querySelector('button[aria-label^="Revoke device"]')).toBeNull()
      expect(text(toggle())).toBe('Login sessions (4)')
      await click(toggle())
      expect(sessionItems()).toHaveLength(4)

      await click(container.querySelector('button[aria-label^="End login session"]'))
      expect(document.querySelector('[role="dialog"]')).not.toBeNull()
    })

    it('keeps the revoke button on a native card', async () => {
      await mountRows([ATAK], { withSessions: true, card: true })
      expect(container.querySelector('button[aria-label^="Revoke device"]')).not.toBeNull()
      expect(cloudTakSessionsAPI.list).not.toHaveBeenCalled()
    })
  })

  describe('which certificate carries the folder', () => {
    it('is the newest CloudTAK certificate that is not revoked', () => {
      const older = { ...CLOUDTAK, clientUid: 'chris@example.test (ETL)', issuedAt: '2026-11-24T00:00:00.000Z' }
      const newest = { ...CLOUDTAK, clientUid: 'chris@example.test (Web)', issuedAt: '2026-12-01T00:00:00.000Z' }
      const revokedNewer = { ...CLOUDTAK, clientUid: 'x (Web)', issuedAt: '2026-12-05T00:00:00.000Z', revoked: true }
      expect(pickCloudTakSessionsHost([older, newest, revokedNewer, ATAK])).toBe(newest)
    })

    it.each([[[]], [[ATAK]], [null], [undefined], [[{ ...CLOUDTAK, revoked: true }]]])('is none for %j', (devices) => {
      expect(pickCloudTakSessionsHost(devices)).toBeNull()
    })

    it('puts the folder under ONE row even when a person holds two CloudTAK certificates', async () => {
      const older = { ...CLOUDTAK, clientUid: 'chris@example.test (ETL)', issuedAt: '2026-11-24T00:00:00.000Z' }
      const newest = { ...CLOUDTAK, clientUid: 'chris@example.test (Web)', issuedAt: '2026-12-01T00:00:00.000Z' }
      await mountRows([older, newest], { withSessions: true })
      expect(cloudTakSessionsAPI.list).toHaveBeenCalledTimes(1)
      const rows = Array.from(container.querySelectorAll('tbody tr'))
      expect(rows[0].querySelector('button[aria-expanded]')).toBeNull()
      expect(rows[1].querySelector('button[aria-expanded]')).not.toBeNull()
    })
  })
})
