import { describe, it, expect } from 'vitest'
import fc from 'fast-check'
import { CLIENT_FAMILIES, percentOf, nowRows, familiesInWindow, dailyRows, windowShares } from './clientMix'
describe('percentOf', () => {
  it('rounds to a whole percent and is 0 when there is nothing to divide by', () => {
    expect(percentOf(1, 3)).toBe(33)
    expect(percentOf(2, 3)).toBe(67)
    expect(percentOf(5, 0)).toBe(0)
    expect(percentOf(0, 0)).toBe(0)
  })
})
describe('CLIENT_FAMILIES', () => {
  it('has unique keys, and every coarse family says so in its label (never colour alone)', () => {
    const keys = CLIENT_FAMILIES.map((f) => f.key)
    expect(new Set(keys).size).toBe(keys.length)
    for (const family of CLIENT_FAMILIES.filter((f) => f.key.startsWith('uid_'))) {
      expect(family.hatched).toBe(true)
      expect(family.label).toMatch(/not identified/)
    }
  })
  it('matches the families the server can send', () => {
    expect(CLIENT_FAMILIES.map((f) => f.key).sort()).toEqual(
      [
        'atak', 'cloudtak', 'cloudtak_android', 'cloudtak_desktop_web', 'cloudtak_etl', 'cloudtak_ios', 'itak', 'other',
        'takx',
        'tak_aware', 'uid_android', 'uid_ios', 'uid_windows', 'wintak'
      ].sort()
    )
  })
})
describe('CloudTAK ETL family', () => {
  it('is labelled in text, distinct from the lumped "not split" family, and not hatched', () => {
    const etl = CLIENT_FAMILIES.find((f) => f.key === 'cloudtak_etl')
    expect(etl, 'cloudtak_etl is not in CLIENT_FAMILIES').toBeDefined()
    expect(etl.label).toBe('CloudTAK (ETL)')
    expect(etl.hatched).toBe(false)
    const colours = CLIENT_FAMILIES.filter((f) => !f.hatched).map((f) => f.color)
    expect(colours.filter((c) => c === etl.color)).toHaveLength(1)
  })
  it('shows as its own row in the daily table beside the CloudTAK families', () => {
    const rows = nowRows({ total: 3, families: { cloudtak_etl: 1, cloudtak_desktop_web: 2 } }).rows
    expect(rows.map((r) => r.key)).toEqual(['cloudtak_desktop_web', 'cloudtak_etl'])
  })
})
describe('nowRows', () => {
  it('keeps only families with instances, in display order, with shares of the total', () => {
    const { total, rows } = nowRows({ total: 4, families: { cloudtak: 1, atak: 2, takx: 0, itak: 1 } })
    expect(rows.map((r) => [r.key, r.people, r.share])).toEqual([['atak', 2, 50], ['itak', 1, 25], ['cloudtak', 1, 25]])
    expect(total).toBe(4)
  })
  it('is empty and safe for nothing, null, or junk', () => {
    for (const input of [undefined, null, {}, { families: null }, { total: 'x', families: { atak: 'many', itak: -2 } }]) {
      expect(nowRows(input)).toEqual({ total: 0, rows: [] })
    }
  })
  it('keeps a family key it does not know, as itself, after the known ones', () => {
    const { rows } = nowRows({ total: 2, families: { brand_new: 1, atak: 1 } })
    expect(rows.map((r) => r.key)).toEqual(['atak', 'brand_new'])
    expect(rows[1].label).toBe('brand_new')
  })
  it('renders the lumped cloudtak bucket and all three CloudTAK sub-families as distinct, never-merged, non-hatched rows', () => {
    const { rows } = nowRows({
      total: 4,
      families: { atak: 1, cloudtak: 1, cloudtak_ios: 1, cloudtak_desktop_web: 1 }
    })
    expect(rows.map((r) => r.key)).toEqual(['atak', 'cloudtak', 'cloudtak_ios', 'cloudtak_desktop_web'])
    const labels = rows.map((r) => r.label)
    expect(new Set(labels).size).toBe(labels.length)
    expect(rows.find((r) => r.key === 'cloudtak').label).toBe('CloudTAK (not split)')
    expect(rows.find((r) => r.key === 'cloudtak_ios').label).toBe('CloudTAK (iOS app)')
    expect(rows.find((r) => r.key === 'cloudtak_desktop_web').label).toBe('CloudTAK (Web / desktop)')
    expect(rows.every((r) => r.hatched === false)).toBe(true)
  })
})
describe('familiesInWindow and dailyRows', () => {
  const days = [
    { day: '2026-12-19', families: { atak: 2 } },
    { day: '2026-12-20', families: { atak: 3, cloudtak: 5, takx: 0 } }
  ]
  it('lists only families that appear in the window, in display order', () => {
    expect(familiesInWindow(days).map((f) => f.key)).toEqual(['atak', 'cloudtak'])
    expect(familiesInWindow([])).toEqual([])
    expect(familiesInWindow(null)).toEqual([])
  })
  it('gives one row per day, every family filled in, with a short day label', () => {
    const rows = dailyRows(days, familiesInWindow(days))
    expect(rows).toEqual([
      { date: '2026-12-19', day: '12-19', atak: 2, cloudtak: 0 },
      { date: '2026-12-20', day: '12-20', atak: 3, cloudtak: 5 }
    ])
  })
})
describe('windowShares', () => {
  it('is each family\'s person-days over all person-days', () => {
    const days = [{ day: 'd1', families: { atak: 1, cloudtak: 3 } }, { day: 'd2', families: { atak: 3, cloudtak: 1 } }]
    const shares = windowShares(days, familiesInWindow(days))
    expect(shares.atak).toEqual({ personDays: 4, share: 50 })
    expect(shares.cloudtak).toEqual({ personDays: 4, share: 50 })
  })
  it('property: shares are whole numbers that add up to about 100 (rounding), and 0 for an empty window', () => {
    fc.assert(fc.property(
      fc.array(fc.record({ atak: fc.nat(50), cloudtak: fc.nat(50), takx: fc.nat(50) }), { minLength: 1, maxLength: 10 }),
      (rows) => {
        const days = rows.map((families, i) => ({ day: `d${i}`, families }))
        const fams = familiesInWindow(days)
        const shares = windowShares(days, fams)
        const sum = Object.values(shares).reduce((a, s) => a + s.share, 0)
        if (fams.length === 0) expect(sum).toBe(0)
        else expect(Math.abs(sum - 100)).toBeLessThanOrEqual(fams.length)
      }
    ))
  })
})
