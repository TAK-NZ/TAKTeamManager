import { describe, it, expect } from 'vitest'
import {
  isAtakDevice,
  hasAtakDevice,
  dataSyncHintStorageKey,
  isDataSyncHintDismissed,
  dismissDataSyncHint
} from './dataSyncHint.js'

const memoryStorage = (initial = {}) => {
  const data = { ...initial }
  return {
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = String(v)
    },
    data
  }
}
const throwingStorage = {
  getItem: () => {
    throw new Error('blocked')
  },
  setItem: () => {
    throw new Error('blocked')
  }
}

describe('isAtakDevice / hasAtakDevice', () => {
  it('is true only for a live android client', () => {
    expect(isAtakDevice({ clientType: 'android', revoked: false })).toBe(true)
    expect(isAtakDevice({ clientType: 'android' })).toBe(true)
    expect(isAtakDevice({ clientType: 'android', revoked: true })).toBe(false)
    for (const clientType of ['cloudtak', 'ios', 'windows', 'unknown', undefined, null, 42]) {
      expect(isAtakDevice({ clientType }), String(clientType)).toBe(false)
    }
  })
  it('is total over anything that is not a device', () => {
    for (const v of [null, undefined, NaN, Infinity, 'android', 7, Symbol('x'), 10n, [], () => {}]) {
      expect(isAtakDevice(v)).toBe(false)
    }
    for (const v of [null, undefined, 'android', {}, 7]) {
      expect(hasAtakDevice(v)).toBe(false)
    }
    expect(hasAtakDevice([])).toBe(false)
  })
  it('finds one ATAK device among others', () => {
    expect(hasAtakDevice([{ clientType: 'ios' }, { clientType: 'cloudtak' }, { clientType: 'android' }])).toBe(true)
    expect(hasAtakDevice([{ clientType: 'ios' }, { clientType: 'android', revoked: true }])).toBe(false)
  })
})

describe('dataSyncHintStorageKey', () => {
  it('is per user, preferring the id', () => {
    expect(dataSyncHintStorageKey({ id: 7, username: 'ada' })).toBe('ttm.dataSyncHint.dismissed.7')
    expect(dataSyncHintStorageKey({ username: 'ada' })).toBe('ttm.dataSyncHint.dismissed.ada')
    expect(dataSyncHintStorageKey({ id: 0 })).toBe('ttm.dataSyncHint.dismissed.0')
  })
  it('is null when there is nobody to key on', () => {
    for (const u of [null, undefined, {}, { id: null }, { username: '' }]) {
      expect(dataSyncHintStorageKey(u)).toBeNull()
    }
  })
})

describe('dismissal storage', () => {
  it('round-trips', () => {
    const s = memoryStorage()
    expect(isDataSyncHintDismissed('k', s)).toBe(false)
    dismissDataSyncHint('k', s)
    expect(isDataSyncHintDismissed('k', s)).toBe(true)
    expect(isDataSyncHintDismissed('other', s)).toBe(false)
  })
  it('only the exact stored value 1 counts as dismissed', () => {
    for (const v of ['true', '0', '', ' 1', 'yes']) {
      expect(isDataSyncHintDismissed('k', memoryStorage({ k: v })), v).toBe(false)
    }
  })
  it('a missing key or storage that throws never hides the hint and never throws', () => {
    expect(isDataSyncHintDismissed(null, memoryStorage({ k: '1' }))).toBe(false)
    expect(isDataSyncHintDismissed('k', throwingStorage)).toBe(false)
    expect(isDataSyncHintDismissed('k', undefined)).toBe(false)
    expect(() => dismissDataSyncHint('k', throwingStorage)).not.toThrow()
    expect(() => dismissDataSyncHint(null, memoryStorage())).not.toThrow()
    expect(() => dismissDataSyncHint('k', undefined)).not.toThrow()
  })
})
