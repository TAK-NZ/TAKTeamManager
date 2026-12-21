import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { ClientNowCard, ClientDailyCard, ClientTooltip } from './ClientMixCards'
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
    it('lists the families with devices, in order, with devices and share, and the total', async () => {
      await mount(<ClientNowCard now={{ total: 5, families: { cloudtak: 3, atak: 2, takx: 0 } }} />)
      expect(rowsOf()).toEqual([
        ['ATAK', '2', '40%'],
        ['CloudTAK (not split)', '3', '60%'],
        ['Total', '5', '100%']
      ])
      expect(container.textContent).toContain('connected')
    })
    it('never says a client is "counted in each" -- that footnote no longer applies to device counting', async () => {
      await mount(<ClientNowCard now={{ total: 3, families: { atak: 2, cloudtak: 1 } }} />)
      expect(container.textContent).not.toContain('counted in each')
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
    it('renders the literal "3 entries" scenario: one person on CloudTAK iOS, web and Android at once shows as 3 distinct rows', async () => {
      await mount(<ClientNowCard now={{ total: 3, families: { atak: 1, cloudtak_ios: 1, cloudtak_desktop_web: 1 } }} />)
      const rows = rowsOf()
      expect(rows).toHaveLength(4) // 3 families + the Total row
      const labels = rows.slice(0, 3).map((row) => row[0])
      expect(new Set(labels).size).toBe(3)
      expect(rows.slice(0, 3)).toEqual([
        ['ATAK', '1', '33%'],
        ['CloudTAK (iOS app)', '1', '33%'],
        ['CloudTAK (Web / desktop)', '1', '33%']
      ])
      expect(rows[3]).toEqual(['Total', '3', '100%'])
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
      expect(rows[1]).toEqual(['CloudTAK (not split)', '6', '6', '6', '6', '6', '6', '6', '75%'])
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
    it('never says a client is "counted in each that day" -- that footnote no longer applies to device counting, and still names the hatched entries', async () => {
      await mount(<ClientDailyCard days={DAYS} windowDays={30} />)
      expect(container.textContent).not.toContain('counted in each that day')
      expect(container.textContent).toContain("Hatched entries could only be read from the client's UID, so the client is not identified.")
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
  // Regression: Recharts' own default tooltip content colours each entry's text with the series' `fill`,
  // which for a hatched family is an invalid CSS colour (a pattern URL), and dims every entry except the
  // one under the pointer -- against a theme-unaware white box this made several entries unreadable,
  // worse in dark mode. ClientTooltip replaces it with a themed box and a fixed, legible text colour.
  describe('ClientTooltip', () => {
    const FAMILIES = [
      { key: 'atak', label: 'ATAK', color: '#0072B2', hatched: false },
      { key: 'uid_android', label: 'Android (client not identified)', color: '#0072B2', hatched: true }
    ]
    const PAYLOAD = [
      { dataKey: 'atak', name: 'ATAK', value: 2 },
      { dataKey: 'uid_android', name: 'Android (client not identified)', value: 0 }
    ]
    it('renders nothing while inactive, so no empty box flashes between points', async () => {
      await mount(<ClientTooltip active={false} payload={PAYLOAD} label="10-31" families={FAMILIES} />)
      expect(container.firstChild).toBeNull()
    })
    it('renders nothing for an empty payload', async () => {
      await mount(<ClientTooltip active payload={[]} label="10-31" families={FAMILIES} />)
      expect(container.firstChild).toBeNull()
    })
    it('shows the label, every entry\'s name and value, and a swatch per family -- none of it dimmed or colour-only', async () => {
      await mount(<ClientTooltip active payload={PAYLOAD} label="10-31" families={FAMILIES} />)
      expect(container.textContent).toContain('10-31')
      expect(container.textContent).toContain('ATAK: 2')
      expect(container.textContent).toContain('Android (client not identified): 0')
      // one swatch per entry, including the hatched one, and no inline opacity dimming on any entry
      expect(container.querySelectorAll('li').length).toBe(2)
      expect(container.querySelectorAll('li span[aria-hidden="true"]').length).toBe(2)
      for (const li of container.querySelectorAll('li')) {
        expect(li.style.opacity).toBe('')
      }
    })
    it('carries a theme-aware background and border, not a fixed white box', async () => {
      await mount(<ClientTooltip active payload={PAYLOAD} label="10-31" families={FAMILIES} />)
      const box = container.firstChild
      expect(box.className).toContain('bg-white')
      expect(box.className).toContain('dark:bg-gray-800')
      expect(box.className).toContain('dark:border-gray-700')
    })
    it('uses one fixed, legible text colour for every entry regardless of its series colour', async () => {
      await mount(<ClientTooltip active payload={PAYLOAD} label="10-31" families={FAMILIES} />)
      const items = Array.from(container.querySelectorAll('li'))
      const classesUsed = new Set(items.map((li) => li.className))
      // both entries share exactly one class string -- the text colour does not vary per series
      expect(classesUsed.size).toBe(1)
      expect([...classesUsed][0]).toContain('dark:text-gray-300')
    })
    it('still renders an entry with no matching family, without crashing or losing its text', async () => {
      await mount(
        <ClientTooltip
          active
          payload={[{ dataKey: 'ghost', name: 'Ghost', value: 1 }]}
          label="10-31"
          families={FAMILIES}
        />
      )
      expect(container.textContent).toContain('Ghost: 1')
      expect(container.querySelector('li span[aria-hidden="true"]')).toBeNull()
    })
  })
})
