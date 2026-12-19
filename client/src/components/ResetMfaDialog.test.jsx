import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import ResetMfaDialog from './ResetMfaDialog.jsx'
import toast from 'react-hot-toast'
import { usersAPI } from '../services/api'
vi.mock('../services/api', () => ({ usersAPI: { resetMfa: vi.fn() } }))
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }))
globalThis.React = React
describe('ResetMfaDialog (mounted)', () => {
  let container
  let root
  let onClose
  let onCompleted
  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    container = document.createElement('div')
    document.body.appendChild(container)
    onClose = vi.fn()
    onCompleted = vi.fn()
    usersAPI.resetMfa.mockResolvedValue({ data: {} })
  })
  afterEach(async () => {
    if (root) {
      await act(async () => root.unmount())
      root = null
    }
    container.remove()
    globalThis.IS_REACT_ACT_ENVIRONMENT = false
  })
  const mount = async () => {
    root = createRoot(container)
    await act(async () => {
      root.render(<ResetMfaDialog targetUserId={42} targetName="Pat Lee" targetEmail="pat@example.com" onClose={onClose} onCompleted={onCompleted} />)
    })
  }
  const confirmButton = () => Array.from(container.querySelectorAll('button')).find((b) => /^(Reset MFA|Resetting\.\.\.)$/.test(b.textContent))
  const click = async (el) => {
    await act(async () => {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
  }
  it('names the person and the address the link goes to', async () => {
    await mount()
    expect(container.textContent).toContain('Pat Lee')
    expect(container.textContent).toContain('pat@example.com')
  })
  it('keeps the button disabled, and sends nothing, until the identity check is ticked', async () => {
    await mount()
    expect(confirmButton().disabled).toBe(true)
    await click(confirmButton())
    expect(usersAPI.resetMfa).not.toHaveBeenCalled()
  })
  it('sends the reset with the confirmation, then refreshes and closes', async () => {
    await mount()
    await click(container.querySelector('#reset-mfa-identity'))
    expect(confirmButton().disabled).toBe(false)
    await click(confirmButton())
    expect(usersAPI.resetMfa).toHaveBeenCalledWith(42, true)
    expect(onCompleted).toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
  })
  it('also ends CloudTAK sessions: warns, and still completes, when CloudTAK could not end them', async () => {
    usersAPI.resetMfa.mockResolvedValue({ data: { cloudtakSessions: { status: 'failed' } } })
    await mount()
    await click(container.querySelector('#reset-mfa-identity'))
    await click(confirmButton())
    expect(toast.success).toHaveBeenCalledWith('MFA reset. A new sign-in link was emailed.')
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error.mock.calls[0][0]).toBe(
      "MFA reset, but Pat Lee's CloudTAK sessions could not be ended. Open their Devices and use Lost device to try again."
    )
    expect(onCompleted).toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
  })
  it('warns about the TAK Team Manager sessions too, naming both sides when both failed', async () => {
    usersAPI.resetMfa.mockResolvedValue({ data: { ttmSessions: { status: 'failed' }, cloudtakSessions: { status: 'failed' } } })
    await mount()
    await click(container.querySelector('#reset-mfa-identity'))
    await click(confirmButton())
    expect(toast.error.mock.calls[0][0]).toBe(
      "MFA reset, but Pat Lee's TAK Team Manager sessions and CloudTAK sessions could not be ended. Open their Devices and use Lost device to try again."
    )
  })
  it('shows no warning when the CloudTAK sessions were ended or the feature is off', async () => {
    for (const cloudtakSessions of [{ status: 'ok', ended: 2 }, { status: 'skipped', reason: 'disabled' }, undefined]) {
      usersAPI.resetMfa.mockResolvedValue({ data: { cloudtakSessions } })
      await mount()
      await click(container.querySelector('#reset-mfa-identity'))
      await click(confirmButton())
      await act(async () => root.unmount())
      root = null
    }
    expect(toast.error).not.toHaveBeenCalled()
  })
  it('shows the server message and stays open when the reset is refused', async () => {
    usersAPI.resetMfa.mockRejectedValue({ response: { data: { error: 'Only a Global Manager can reset the MFA of an administrator' } } })
    await mount()
    await click(container.querySelector('#reset-mfa-identity'))
    await click(confirmButton())
    expect(container.querySelector('[role="alert"]').textContent).toMatch(/Global Manager/)
    expect(onClose).not.toHaveBeenCalled()
    expect(onCompleted).not.toHaveBeenCalled()
  })
})
