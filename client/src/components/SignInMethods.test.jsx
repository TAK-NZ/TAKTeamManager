import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import SignInMethods from './SignInMethods.jsx'
import { usersAPI } from '../services/api'

vi.mock('../services/api', () => ({ usersAPI: { getMyAuthenticators: vi.fn() } }))

const ORIGIN = 'https://account.example.org'
const methods = [
  { type: 'passkey', detail: 'iCloud Keychain', addedAt: '2026-11-03T01:00:00Z', lastUsedAt: '2027-01-12T01:00:00Z' },
  { type: 'recovery', detail: null, addedAt: '2026-11-03T01:07:00Z', lastUsedAt: null }
]
const answer = (extra) => ({ data: { methods, isAuthentikAdministrator: false, ...extra } })

let container
let root

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  vi.clearAllMocks()
  container = document.createElement('div')
  document.body.appendChild(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  globalThis.IS_REACT_ACT_ENVIRONMENT = false
})

const render = async (origin = ORIGIN) => {
  root = createRoot(container)
  await act(async () => { root.render(<SignInMethods authentikOrigin={origin} />) })
}
const link = (text) => [...container.querySelectorAll('a')].find((a) => a.textContent.startsWith(text))
const back = '?next=%2Fapplication%2Flaunch%2Fteam-manager%2F'

describe('SignInMethods', () => {
  it('lists each method with its name in text, and "Never" for one not used yet', async () => {
    usersAPI.getMyAuthenticators.mockResolvedValue(answer())
    await render()
    const rows = [...container.querySelectorAll('tbody tr')].map((row) => row.textContent)
    expect(rows[0]).toContain('Passkey')
    expect(rows[0]).toContain('iCloud Keychain')
    expect(rows[1]).toContain('Recovery codes')
    expect(rows[1]).toContain('Never')
    expect(container.textContent).toContain('You need at least two')
  })

  it("links to Authentik's setup flows with the way back, and opens its settings in a new tab", async () => {
    usersAPI.getMyAuthenticators.mockResolvedValue(answer())
    await render()
    expect(link('Add passkey').getAttribute('href')).toBe(`${ORIGIN}/if/flow/default-authenticator-webauthn-setup/${back}`)
    expect(link('Add authenticator app').getAttribute('href')).toBe(`${ORIGIN}/if/flow/default-authenticator-totp-setup/${back}`)
    expect(link('Get recovery codes').getAttribute('href')).toBe(`${ORIGIN}/if/flow/default-authenticator-static-setup/${back}`)
    const manage = link('Rename or remove a method')
    expect(manage.getAttribute('href')).toBe(`${ORIGIN}/if/user/settings/credentials`)
    expect(manage.getAttribute('target')).toBe('_blank')
  })

  it('reads the list again on return from Authentik settings, and not on any other focus', async () => {
    usersAPI.getMyAuthenticators.mockResolvedValue(answer())
    await render()
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(usersAPI.getMyAuthenticators).toHaveBeenCalledTimes(1)
    const manage = link('Rename or remove a method')
    manage.addEventListener('click', (event) => event.preventDefault())
    await act(async () => { manage.click() })
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(usersAPI.getMyAuthenticators).toHaveBeenCalledTimes(2)
  })

  it('gives an administrator the administrator rule', async () => {
    usersAPI.getMyAuthenticators.mockResolvedValue(answer({ isAuthentikAdministrator: true }))
    await render()
    expect(container.textContent).toContain('As an administrator you need a passkey')
  })

  it('says when the list could not be read, keeps the buttons, and can try again', async () => {
    usersAPI.getMyAuthenticators.mockRejectedValueOnce(new Error('502')).mockResolvedValue(answer())
    await render()
    expect(container.querySelector('[role="alert"]').textContent).toContain('Could not load your sign-in methods')
    expect(link('Add passkey')).toBeDefined()
    await act(async () => { container.querySelector('[role="alert"] button').click() })
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.querySelectorAll('tbody tr')).toHaveLength(2)
  })

  it('draws no Authentik links when its address is not configured', async () => {
    usersAPI.getMyAuthenticators.mockResolvedValue(answer())
    await render(null)
    expect(container.querySelectorAll('a')).toHaveLength(0)
    expect(container.querySelectorAll('tbody tr')).toHaveLength(2)
  })
})
