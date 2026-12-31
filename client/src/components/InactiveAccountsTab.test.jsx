import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import InactiveAccountsTab from './InactiveAccountsTab'
import { usersAPI } from '../services/api'

vi.mock('../services/api', () => ({
  usersAPI: {
    getInactive: vi.fn(),
    buildInactivityReportUrl: vi.fn(() => '/api/users/inactivity-report')
  }
}))

const NOW = new Date('2027-03-01T00:00:00Z')
const account = (overrides) => ({
  userId: 1,
  username: 'alex@example.org',
  firstName: 'Alex',
  lastName: 'Rangi',
  team: 'Wellington SAR',
  role: 'User',
  lastSignIn: '2026-01-10T00:00:00Z',
  lastDeviceConnection: null,
  suspendOn: '2027-03-08T00:00:00Z',
  reminderSentDaysBefore: 7,
  lastGlobalManager: false,
  ...overrides
})
const respond = (overrides = {}) => usersAPI.getInactive.mockResolvedValue({
  data: {
    suspensionEnabled: true,
    settings: { userDays: 365, adminDays: 183, reminderDays: [60, 30, 7] },
    accounts: [account()],
    pagination: { page: 1, pageSize: 50, total: 1 },
    ...overrides
  }
})
let container
let root

async function mount() {
  await act(async () => root.render(<InactiveAccountsTab />))
}
const table = () => container.querySelector('table')
const headings = () => [...container.querySelectorAll('th')].map((th) => th.textContent)
const button = (name) => [...container.querySelectorAll('button')].find((b) => b.textContent === name)
const click = (name) => act(async () => { button(name).click() })

beforeEach(() => {
  globalThis.React = React
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  usersAPI.getInactive.mockReset()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('InactiveAccountsTab', () => {
  it('lists each account with its suspension date and the reminder sent', async () => {
    respond()
    await mount()
    for (const text of ['Alex Rangi', 'Wellington SAR', '2027-03-08', 'in 7 days', 'Sent 7 days before', 'Never']) {
      expect(table().textContent).toContain(text)
    }
    expect(headings()).toContain('Suspends on')
    expect(container.textContent).toContain('Suspension is on. Reminders are sent 60, 30 and 7 days before the date.')
    expect(container.textContent).toContain('1 account, soonest first')
  })

  it('says the dates are only what would happen while suspension is off', async () => {
    respond({ suspensionEnabled: false, accounts: [account({ reminderSentDaysBefore: null })] })
    await mount()
    expect(headings()).toContain('Would suspend on')
    expect(table().textContent).toContain('None sent')
    expect(container.textContent).toContain('Suspension is off. No emails are sent.')
  })

  it('shows that the last Global Manager is never suspended', async () => {
    respond({ accounts: [account({ lastGlobalManager: true, suspendOn: null, reminderSentDaysBefore: null })] })
    await mount()
    expect(table().textContent).toContain('Last Global Manager')
    expect(table().textContent).not.toContain('None sent')
  })

  it('gives the reason when the server cannot vouch for the data', async () => {
    usersAPI.getInactive.mockRejectedValue({ response: { status: 503, data: { error: 'Device management is off' } } })
    await mount()
    expect(container.querySelector('[role="alert"]').textContent)
      .toContain('Device management is off. Nobody is reminded or suspended until this is fixed.')
    expect(table()).toBeNull()
  })

  it('offers another try after any other failure', async () => {
    usersAPI.getInactive.mockRejectedValueOnce(new Error('network'))
    respond()
    await mount()
    await click('Try again')
    expect(table().textContent).toContain('Alex Rangi')
  })

  it('says when nobody is due', async () => {
    respond({ accounts: [], pagination: { page: 1, pageSize: 50, total: 0 } })
    await mount()
    expect(container.textContent).toContain('No account is due a reminder or suspension.')
    expect(table()).toBeNull()
  })

  it('pages through more than one page of accounts', async () => {
    respond({ pagination: { page: 1, pageSize: 50, total: 51 } })
    await mount()
    await click('Next')
    expect(usersAPI.getInactive).toHaveBeenLastCalledWith({ page: 2, pageSize: 50 })
  })

  it('downloads the CSV', async () => {
    respond()
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    await mount()
    await click('Download CSV')
    expect(open).toHaveBeenCalledWith('/api/users/inactivity-report', '_blank')
  })
})
