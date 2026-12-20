import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { ClientNowCard, ClientDailyCard } from './ClientMixCards'
// recharts' ResponsiveContainer measures its parent, which is 0 in jsdom. Inert stand-ins: these tests read the TABLES, which
// are the accessible form of the same numbers, and which patterns/fills the charts were given.
vi.mock('recharts', () => {
  const h = (...args) => globalThis.React.createElement(...args)
  const Passthrough = ({ children }) => h('div', null, children)
  return {
    ResponsiveContainer: Passthrough,
    PieChart: Passthrough,
    BarChart: ({ children, stackOffset }) => h('div', { 'data-stack-offset': stackOffset }, children),
    Pie: ({ children, data }) => h('div', { 'data-slices': data.length }, children),
    Cell: ({ fill }) => h('i', { 'data-cell-fill': fill }),
    Bar: ({ dataKey, fill }) => h('b', { 'data-bar': dataKey, 'data-fill': fill }),
    XAxis: () => null,
    YAxis: ({ domain }) => h('u', { 'data-domain': JSON.stringify(domain) }),
    CartesianGrid: () => null,
    Tooltip: () => null
  }
})
globalThis.React = React
describe('client mix cards', () => {
  let container
  let root
  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
  })
  afterEach(async () => {
    if (root) await act(async () => { root.unmount() })
    root = null
    container.remove()
    globalThis.IS_REACT_ACT_ENVIRONMENT = false
  })
  const mount = async (element) => {
    root = createRoot(container)
    await act(async () => { root.render(element) })
  }
  const cells = (row) => Array.from(row.querySelectorAll('th, td')).map((c) => c.textContent.replace(/\s+/g, ' ').trim())
  const rowsOf = () => Array.from(container.querySelectorAll('tbody tr')).map(cells)
  describe('ClientNowCard', () => {
    it('lists the families with people, in order, with people and share, and the distinct total', async () => {
      await mount(<ClientNowCard now={{ total: 5, families: { cloudtak: 3, atak: 2, takx: 0 } }} />)
      expect(rowsOf()).toEqual([
        ['ATAK', '2', '40%'],
        ['CloudTAK', '3', '60%'],
        ['Total', '5', '100%']
      ])
      expect(container.textContent).toContain('connected')
    })
    it('says that rows can add up to more than the total only when they do', async () => {
      await mount(<ClientNowCard now={{ total: 3, families: { atak: 2, cloudtak: 2 } }} />)
      expect(container.textContent).toContain('counted in each')
      await act(async () => { root.render(<ClientNowCard now={{ total: 4, families: { atak: 2, cloudtak: 2 } }} />) })
      expect(container.textContent).not.toContain('counted in each')
    })
    it('names a family identified only from the client UID as such, and draws it hatched', async () => {
      await mount(<ClientNowCard now={{ total: 1, families: { uid_android: 1 } }} />)
      expect(rowsOf()[0][0]).toBe('Android (client not identified)')
      expect(container.querySelector('[data-cell-fill]').getAttribute('data-cell-fill')).toBe('url(#client-mix-hatch-uid_android)')
      expect(container.querySelector('pattern#client-mix-hatch-uid_android')).not.toBeNull()
    })
    it('says so when nobody is connected, with no table', async () => {
      await mount(<ClientNowCard now={{ total: 0, families: {} }} />)
      expect(container.textContent).toContain('Nobody is connected right now.')
      expect(container.querySelector('table')).toBeNull()
    })
    it('hides the drawn donut from assistive technology (the table is the accessible form)', async () => {
      await mount(<ClientNowCard now={{ total: 1, families: { atak: 1 } }} />)
      expect(container.querySelector('[aria-hidden="true"] [data-slices]')).not.toBeNull()
      expect(container.querySelector('table caption').textContent).toMatch(/connected now/i)
    })
  })
  describe('ClientDailyCard', () => {
    const DAYS = Array.from({ length: 9 }, (_, i) => ({
      day: `2026-12-${String(10 + i).padStart(2, '0')}`,
      families: { atak: 2, cloudtak: 6 }
    }))
    const click = async (label) => {
      const button = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === label)
      await act(async () => { button.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    }
    it('draws one bar per family present in the window, stacked, and no others', async () => {
      await mount(<ClientDailyCard days={DAYS} windowDays={30} />)
      expect(Array.from(container.querySelectorAll('[data-bar]')).map((b) => b.getAttribute('data-bar'))).toEqual(['atak', 'cloudtak'])
    })
    it('tabulates the last 7 days and each family\'s share of the window', async () => {
      await mount(<ClientDailyCard days={DAYS} windowDays={30} />)
      const rows = rowsOf()
      expect(rows[0]).toEqual(['ATAK', '2', '2', '2', '2', '2', '2', '2', '25%'])
      expect(rows[1]).toEqual(['CloudTAK', '6', '6', '6', '6', '6', '6', '6', '75%'])
      const headers = Array.from(container.querySelectorAll('thead th')).map((th) => th.textContent)
      expect(headers).toEqual(['Client', '12-12', '12-13', '12-14', '12-15', '12-16', '12-17', '12-18', 'Share of window'])
    })
    it('switches to percent: a 0 to 100% axis, expanded stacking, and percent cells; the share column stays', async () => {
      await mount(<ClientDailyCard days={DAYS} windowDays={30} />)
      expect(container.querySelector('[data-stack-offset]').getAttribute('data-stack-offset')).toBe('none')
      await click('Percent')
      expect(container.querySelector('[data-stack-offset]').getAttribute('data-stack-offset')).toBe('expand')
      expect(container.querySelector('[data-domain]').getAttribute('data-domain')).toBe('[0,1]')
      const rows = rowsOf()
      expect(rows[0].slice(1, 3)).toEqual(['25%', '25%'])
      expect(rows[1].slice(1, 3)).toEqual(['75%', '75%'])
      expect(Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Percent').getAttribute('aria-pressed')).toBe('true')
      await click('Count')
      expect(container.querySelector('[data-stack-offset]').getAttribute('data-stack-offset')).toBe('none')
    })
    it('names a coarse family in its legend and table, and gives it a hatch pattern', async () => {
      const days = [{ day: '2026-12-10', families: { uid_ios: 2, other: 1 } }]
      await mount(<ClientDailyCard days={days} windowDays={8} />)
      const legend = Array.from(container.querySelectorAll('ul[aria-label="Legend"] li')).map((li) => li.textContent)
      expect(legend).toEqual(['iOS (client not identified)', 'Other / unknown'])
      expect(container.querySelector('[data-bar="uid_ios"]').getAttribute('data-fill')).toBe('url(#client-mix-hatch-uid_ios)')
      expect(container.querySelector('[data-bar="other"]').getAttribute('data-fill')).toBe('#9CA3AF')
    })
    it('says so when nothing was recorded in the window, with no switch and no table', async () => {
      await mount(<ClientDailyCard days={[{ day: '2026-12-10', families: {} }]} windowDays={8} />)
      expect(container.textContent).toContain('No client data has been recorded in this window yet.')
      expect(container.querySelector('button')).toBeNull()
      expect(container.querySelector('table')).toBeNull()
    })
    it('hides the days columns on a phone (small-screen class) and keeps the client and the share', async () => {
      await mount(<ClientDailyCard days={DAYS} windowDays={30} />)
      const dayHeaders = Array.from(container.querySelectorAll('thead th')).slice(1, -1)
      expect(dayHeaders.every((th) => th.className.includes('hidden') && th.className.includes('sm:table-cell'))).toBe(true)
      const first = container.querySelector('thead th')
      const last = container.querySelector('thead th:last-child')
      expect(first.className).not.toContain('hidden')
      expect(last.className).not.toContain('hidden')
    })
  })
})
