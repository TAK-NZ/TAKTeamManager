import { describe, it, expect } from 'vitest'
import { failedSessionSides, sessionFailureWarning } from './sessionOutcome.js'

describe('failedSessionSides', () => {
  it('names only the sides that failed, in server order', () => {
    expect(failedSessionSides({ authentik: { status: 'failed' }, cloudtak: { status: 'ok' } })).toEqual(['TAK.NZ sign-ins'])
    expect(failedSessionSides({ authentik: { status: 'ok' }, cloudtak: { status: 'failed' } })).toEqual(['CloudTAK sessions'])
    expect(failedSessionSides({ ttm: { status: 'failed' } })).toEqual(['TAK Team Manager sessions'])
    expect(failedSessionSides({ cloudtak: { status: 'failed' }, ttm: { status: 'failed' }, authentik: { status: 'failed' } }))
      .toEqual(['TAK.NZ sign-ins', 'TAK Team Manager sessions', 'CloudTAK sessions'])
  })

  it('does not count a skipped, ok or missing side as a failure', () => {
    expect(failedSessionSides({ authentik: { status: 'ok' }, cloudtak: { status: 'skipped', reason: 'disabled' } })).toEqual([])
    expect(failedSessionSides({ authentik: { status: 'ok' } })).toEqual([])
    expect(failedSessionSides({})).toEqual([])
  })

  it.each([undefined, null, 0, 'failed', 5, true, [], () => 1, { authentik: null, cloudtak: undefined }, { authentik: 'failed' }])(
    'is total: %p is no failure and never throws', (value) => {
      expect(failedSessionSides(value)).toEqual([])
    }
  )
})

describe('sessionFailureWarning', () => {
  const both = { authentik: { status: 'failed' }, cloudtak: { status: 'failed' } }
  const all = { authentik: { status: 'failed' }, ttm: { status: 'failed' }, cloudtak: { status: 'failed' } }

  it('is null when nothing failed, so no warning is shown', () => {
    expect(sessionFailureWarning('Account suspended', 'Pat Lee', { authentik: { status: 'ok' }, cloudtak: { status: 'skipped' } })).toBeNull()
    expect(sessionFailureWarning('Account suspended', 'Pat Lee', undefined)).toBeNull()
  })

  it('says what worked, who it is about, what failed, and where to retry', () => {
    expect(sessionFailureWarning('Account suspended', 'Pat Lee', { cloudtak: { status: 'failed' } })).toBe(
      "Account suspended, but Pat Lee's CloudTAK sessions could not be ended. Open their Devices and use Lost device to try again."
    )
  })

  it('names both sides when both failed', () => {
    expect(sessionFailureWarning('MFA reset', 'Pat Lee', both)).toContain("Pat Lee's TAK.NZ sign-ins and CloudTAK sessions could not be ended")
  })

  it('lists all three sides as "A, B and C" when all three failed', () => {
    expect(sessionFailureWarning('Account suspended', 'Pat Lee', all)).toContain("Pat Lee's TAK.NZ sign-ins, TAK Team Manager sessions and CloudTAK sessions could not be ended")
  })

  it('falls back to a neutral phrase when there is no name', () => {
    expect(sessionFailureWarning('Account suspended', '', both)).toContain("this person's")
    expect(sessionFailureWarning('Account suspended', undefined, both)).toContain("this person's")
  })
})
