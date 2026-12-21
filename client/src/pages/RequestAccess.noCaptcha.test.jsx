import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
globalThis.React = React
const mockInitiate = vi.fn()
vi.mock('../services/api', () => ({
  signupAPI: {
    getAvailableTeams: vi.fn(),
    initiate: (...args) => mockInitiate(...args),
    submitTeamAccess: vi.fn(),
    submitOrgInterest: vi.fn()
  },
  // Even a config that still carried the old reCAPTCHA keys must not make the page load Google's script
  configAPI: {
    getPublic: () => Promise.resolve({ data: { recaptcha_site_key: '6Lold-key', recaptcha_disabled: false } })
  }
}))
import RequestAccess from './RequestAccess.jsx'
describe('RequestAccess: no CAPTCHA', () => {
  let container
  let root
  let originalMatchMedia
  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    mockInitiate.mockReset()
    mockInitiate.mockResolvedValue({ data: {} })
    originalMatchMedia = window.matchMedia
    window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
    container = document.createElement('div')
    document.body.appendChild(container)
  })
  afterEach(async () => {
    if (root) await act(async () => { root.unmount() })
    root = null
    container.remove()
    window.matchMedia = originalMatchMedia
    globalThis.IS_REACT_ACT_ENVIRONMENT = false
  })
  it('submits the email step with just the email and code, and loads no third-party script', async () => {
    root = createRoot(container)
    await act(async () => {
      root.render(<MemoryRouter initialEntries={['/request-access']}><RequestAccess /></MemoryRouter>)
    })
    await act(async () => {})
    const input = container.querySelector('input[type="email"]')
    expect(input).not.toBeNull()
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'person@example.test')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      container.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(mockInitiate).toHaveBeenCalledTimes(1)
    expect(mockInitiate).toHaveBeenCalledWith('person@example.test', undefined)
    expect(document.querySelector('script[src*="google"], script[src*="recaptcha"]')).toBeNull()
    expect(window.grecaptcha).toBeUndefined()
  })
})
