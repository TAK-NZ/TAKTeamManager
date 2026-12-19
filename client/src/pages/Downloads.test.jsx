import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'

import Downloads from './Downloads.jsx'
import Layout from '../components/Layout.jsx'
import { ThemeProvider } from '../contexts/ThemeContext.jsx'
import { configAPI, offlineMapsAPI, deviceManagementAPI } from '../services/api'
import { contrastRatio, resolveColorToken } from '../utils/contrast.js'

// Client tests for the Downloads_Page and its reachability. The page has two
// tiers: recommended clients that need no enrollment (the TAK.NZ app and
// CloudTAK, each driven by a public-config URL) and advanced clients that do
// (ATAK, TAK Aware, TAKX), one route per client in three OS sections.
//
// `client/src/components/storeBadgeFidelity.test.jsx` covers the badges' exact
// geometry/text-free label. This file deliberately does not repeat that.
//
// This project has no `@testing-library/react` (absent from
// `client/package.json` and from `client/node_modules`), so every subject
// below is mounted with `react-dom/client`'s `createRoot` plus React 18's
// own `act`, following the pattern `src/pages/Requests.test.jsx` already
// uses for mounting `Layout.jsx` directly.

vi.mock('../services/api', () => ({
  // Layout.jsx imports both. `authAPI.logout` is exercised only by a click
  // this file never performs; `requestsAPI.getPending` is called from
  // Layout's mount effect ONLY for an admin/team-admin/global-manager user
  // (see `getNavigation`'s role gates) -- the plain user below is none of
  // those, so this mock is never actually invoked, but a named import of a
  // missing export from a mocked ES module is a load-time failure, so both
  // are present regardless.
  authAPI: { logout: vi.fn() },
  requestsAPI: { getPending: vi.fn().mockResolvedValue({ data: { requests: [] } }) },
  adminAPI: { getOrgInterest: vi.fn().mockResolvedValue({ data: { requests: [] } }) },
  // Layout.jsx's outstanding-task-count effect now calls this for EVERY user
  // (a member's own certificate renewals feed the nav badge / mobile bell),
  // so a resolvable default is required even for the plain user below, or the
  // effect's promise rejects unhandled. No devices -> zero renewals.
  // probeEnabled is the DEVICE_MGMT_ENABLED reachability probe Layout now runs
  // to gate the Enrollment/Devices nav items; a resolvable default is required
  // or Layout's mount effect rejects unhandled. Feature-off is fine -- this
  // file asserts the ungated Downloads nav item, not Enrollment/Devices.
  deviceManagementAPI: {
    getMyDevices: vi.fn().mockResolvedValue({ data: { devices: [] } }),
    // Layout's badge also calls getMyCallsignStatus for every user
    // (callsign-mismatch detection); stub it so the named import resolves.
    getMyCallsignStatus: vi.fn().mockResolvedValue({ data: { mismatches: [] } }),
    probeEnabled: vi.fn().mockResolvedValue({ enabled: false })
  },
  // Layout.jsx's own version-display mount effect calls this too.
  versionAPI: { get: vi.fn().mockResolvedValue({ data: { version: '2026.9.0' } }) },
  // Downloads.jsx's mount effect calls this directly. Defaulted to
  // "feature off" (`cloudtak_url: null`) so every test that does not care
  // about the CloudTAK_Row does not need its own mock setup, and so the
  // mount effect's `.then()` never rejects/throws for a missing
  // implementation. Tests that DO care override with
  // `mockResolvedValueOnce`/`mockRejectedValueOnce` before mounting --
  // consumed once, so they never leak into a later test.
  configAPI: { getPublic: vi.fn().mockResolvedValue({ data: { cloudtak_url: null, tak_app_url: null } }) },
  // Downloads.jsx's Offline Maps card probes this on mount. Defaulted to
  // "feature off" (a rejected list, i.e. the 404 the server gives when the
  // router isn't mounted) so tests that don't care about offline maps get a
  // hidden card and need no setup. Tests that DO care override with
  // `mockResolvedValueOnce` before mounting.
  offlineMapsAPI: {
    list: vi.fn().mockRejectedValue(new Error('feature off')),
    getUrl: vi.fn(),
    getQr: vi.fn().mockResolvedValue({ data: { url: 'https://team.tak.nz/downloads', qrCodeDataUrl: 'data:image/png;base64,MOCKQR' } }),
  },
}))

// Downloads.jsx's Offline Maps download handler surfaces failures via toast.
vi.mock('react-hot-toast', () => ({
  __esModule: true,
  default: { success: vi.fn(), error: vi.fn() },
}))

// Vitest compiles this JSX with esbuild's classic transform, and the
// component sources under test carry no `React` import of their own, so the
// classic transform needs one in scope.
globalThis.React = React

/**
 * A signed-in user with NO team membership and NO admin role of any kind --
 * none of `isAdmin`, `isTeamAdmin`, or `is_global_manager` are present at
 * all, rather than merely `false`, so this also guards against an
 * implementation that gates on the KEY being present instead of its value
 * being truthy.
 */
const PLAIN_USER = { userId: 99, first_name: 'Jamie', last_name: 'Doe' }

/**
 * Locates one of the three OsSection roots by its visible header label
 * ('Android', 'iOS', 'Windows & Linux'), scoped to the Advanced clients grid
 * (the only grid with a vertical divider) rather than the whole page, so a
 * query cannot match the recommended tiles.
 */
function getOsSection(container, osLabel) {
  const grid = container.querySelector('div.grid.md\\:divide-x')
  const sections = Array.from(grid?.children ?? [])
  return sections.find((section) => section.querySelector('h3')?.textContent.trim() === osLabel)
}

/**
 * Each OsSection's routes list is the section's second child; each route's
 * own cell is one child of that list, containing the label and the badge
 * anchor. Returned in render order.
 */
function getRouteCells(section) {
  return Array.from(section.children[1]?.children ?? [])
}

function cellHref(cell) {
  return cell.querySelector('a')?.getAttribute('href')
}

/**
 * Await one extra microtask turn inside `act` so `configAPI.getPublic()`'s
 * `.then()`/`.catch()` resolves and its state update (and the resulting
 * re-render) lands before assertions run -- `root.render()` itself does not
 * await the mount effect's own fetch promise. Mirrors the two-`Promise
 * .resolve()` flush `EnrollmentView.test.jsx` already uses for its own
 * mount-effect fetches.
 */
async function flushEffects() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('Downloads reachability for a user with no team membership and no admin role (Criterion 12.9)', () => {
  let container
  let root
  let matchMediaStubbed = false

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    configAPI.getPublic.mockResolvedValue({ data: { cloudtak_url: null, tak_app_url: null } })
    // Offline maps default OFF (probe rejects) for these blocks; the tests
    // here concern the client-download grid + CloudTAK row, not offline maps.
    // Re-set here because vi.clearAllMocks() wipes the factory implementation.
    offlineMapsAPI.list.mockRejectedValue(new Error('feature off'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    container = document.createElement('div')
    document.body.appendChild(container)
    // jsdom implements no `window.matchMedia`; `ThemeProvider` reads it to
    // pick the initial theme when mounting the real `Layout`.
    if (typeof window.matchMedia !== 'function') {
      window.matchMedia = () => ({
        matches: false,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
      })
      matchMediaStubbed = true
    }
  })

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root.unmount()
      })
      root = null
    }
    container.remove()
    if (matchMediaStubbed) {
      delete window.matchMedia
      matchMediaStubbed = false
    }
    localStorage.removeItem('theme')
    vi.restoreAllMocks()
    globalThis.IS_REACT_ACT_ENVIRONMENT = false
  })

  const mount = async (element) => {
    root = createRoot(container)
    await act(async () => {
      root.render(element)
    })
  }

  it("renders the 'Downloads' nav item pointing at /downloads for a plain, non-admin, team-less user", async () => {
    await mount(
      <MemoryRouter initialEntries={['/dashboard']}>
        <ThemeProvider>
          <Layout user={PLAIN_USER}>
            <div />
          </Layout>
        </ThemeProvider>
      </MemoryRouter>
    )

    // Layout renders the sidebar navigation twice (mobile + desktop), so at
    // least one -- not necessarily exactly one -- copy is expected.
    const downloadsLinks = Array.from(container.querySelectorAll('a')).filter(
      (a) => a.textContent.trim() === 'Downloads'
    )
    expect(downloadsLinks.length).toBeGreaterThan(0)
    for (const link of downloadsLinks) {
      expect(link.getAttribute('href')).toBe('/downloads')
    }

    // Confirms this user is genuinely the "plain" case the criterion
    // describes, not one that happens to qualify for a role-gated item too:
    // none of the admin-only nav items should be present.
    expect(container.textContent).not.toContain('Users')
    expect(container.textContent).not.toContain('Admin')
    expect(container.textContent).not.toContain('Global Channels')
  })

  it('mounts the /downloads route element (Downloads.jsx) directly and renders its content', async () => {
    // The Downloads_Page itself takes no user prop and performs no
    // authorization check of its own -- its reachability is a client
    // routing fact, not an authorization one (design.md, "The
    // Downloads_Page"). Mounting it standalone, with no user context at
    // all, is therefore a faithful check of what the `/downloads` route
    // renders for the plain user above.
    // Offline maps ON for this test: the probe resolves with a maps list, so
    // the Offline Maps card renders. (Default mock has it rejecting = hidden.)
    offlineMapsAPI.list.mockResolvedValueOnce({
      data: {
        maps: [
          { id: 'regional-otago', group: 'south-island', category: 'regional', label: 'Otago', apps: ['atak', 'takaware'], sizeBytes: 694591488, lastModified: '2026-06-15T03:04:05.000Z', available: true },
        ],
      },
    })

    await mount(<Downloads />)
    await flushEffects()

    // H1 is now the broader "Downloads" (the page covers both client
    // downloads and offline maps since the offline-maps section was added),
    // not the old client-only "Download a TAK Client" heading.
    expect(container.textContent).toContain('Downloads')
    // The Offline Maps section renders when the probe returns a list.
    expect(container.textContent).toContain('Offline Maps')
    expect(container.textContent).toContain('Otago')
    // The S3 last-modified date is surfaced (rendered via FormattedDate). A
    // mid-year UTC instant renders in the same calendar year in the resolved
    // display timezone regardless of a small offset, so the year is a stable
    // anchor; the "Updated" label appears alongside it.
    expect(container.textContent).toContain('Updated')
    expect(container.textContent).toContain('2026')
    // Anti-vacuity: the page actually rendered download links, not an empty
    // shell.
    expect(container.querySelectorAll('a').length).toBeGreaterThan(0)
  })

  it('hides the Offline Maps card entirely when the feature probe fails (feature off / not permitted)', async () => {
    // Default mock: offlineMapsAPI.list rejects. The card must not render —
    // no heading, no empty state, no spinner (fail-closed like the CloudTAK row).
    offlineMapsAPI.list.mockRejectedValueOnce(new Error('feature off'))

    await mount(<Downloads />)
    await flushEffects()

    // Client-download content still renders...
    expect(container.textContent).toContain('Downloads')
    // ...but the Offline Maps card is absent.
    expect(container.textContent).not.toContain('Offline Maps')
  })

  it('shows a not-yet-uploaded map as unavailable with no update date', async () => {
    // A catalog entry whose object is not in S3 yet: available:false, and the
    // server sends lastModified:null. The row must render as unavailable and
    // must NOT show an "Updated" date for that entry.
    offlineMapsAPI.list.mockResolvedValueOnce({
      data: {
        maps: [
          { id: 'marine-charts', group: 'marine', category: 'marine', label: 'NZ Marine Charts', apps: ['atak', 'takaware'], sizeBytes: null, lastModified: null, available: false },
        ],
      },
    })

    await mount(<Downloads />)
    await flushEffects()

    expect(container.textContent).toContain('Offline Maps')
    expect(container.textContent).toContain('NZ Marine Charts')
    // Unavailable treatment is present; the only map has no date, so no
    // "Updated " label is rendered anywhere in the card.
    expect(container.textContent).toContain('Currently unavailable')
    // The desktop table always renders an "Updated" column HEADER, but no ROW
    // should carry the mobile inline "· Updated " date label for an entry
    // with no lastModified.
    expect(container.textContent).not.toContain('· Updated')
  })
})

const TAK_APP_URL = 'https://app.tak.nz/'
const CLOUDTAK_URL = 'https://map.example.nz'

describe('Downloads_Page tiers', () => {
  let container
  let root

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    vi.spyOn(console, 'error').mockImplementation(() => {})
    // Offline maps default OFF: an earlier block's vi.clearAllMocks() wiped the
    // factory implementation, so restore a rejecting default.
    offlineMapsAPI.list.mockRejectedValue(new Error('feature off'))
    deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: false })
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
    vi.restoreAllMocks()
    globalThis.IS_REACT_ACT_ENVIRONMENT = false
  })

  const mountDownloads = async (publicConfig = { cloudtak_url: null, tak_app_url: null }) => {
    configAPI.getPublic.mockResolvedValueOnce({ data: publicConfig })
    root = createRoot(container)
    await act(async () => {
      root.render(
        <MemoryRouter>
          <Downloads />
        </MemoryRouter>
      )
    })
    await flushEffects()
  }

  const getTile = (title) =>
    Array.from(container.querySelectorAll('h3'))
      .find((h) => h.textContent.trim() === title)
      ?.closest('div.border-2')

  describe('recommended clients (no enrollment needed)', () => {
    it('renders a TAK.NZ app tile and a CloudTAK tile with their configured URLs, each labelled Recommended in text', async () => {
      await mountDownloads({ cloudtak_url: CLOUDTAK_URL, tak_app_url: TAK_APP_URL })

      const appTile = getTile('TAK.NZ app')
      const cloudTile = getTile('CloudTAK')
      // Anti-vacuity: both tiles were found before asserting on them.
      expect(appTile).toBeTruthy()
      expect(cloudTile).toBeTruthy()

      const appAnchor = appTile.querySelector('a')
      const cloudAnchor = cloudTile.querySelector('a')
      expect(appAnchor.getAttribute('href')).toBe(TAK_APP_URL)
      expect(appAnchor.textContent).toContain('Get the TAK.NZ app')
      expect(cloudAnchor.getAttribute('href')).toBe(CLOUDTAK_URL)
      expect(cloudAnchor.textContent).toContain('Open CloudTAK')
      expect(appAnchor.getAttribute('target')).toBe('_blank')
      expect(appAnchor.getAttribute('rel')).toBe('noopener')
      expect(cloudAnchor.getAttribute('rel')).toBe('noopener')

      // The state is real text, not only a star glyph or a colour.
      for (const tile of [appTile, cloudTile]) {
        expect(tile.textContent).toContain('Recommended')
      }
      // The host is shown beside the button.
      expect(appTile.textContent).toContain('app.tak.nz')
      expect(cloudTile.textContent).toContain('map.example.nz')
    })

    it('says no enrollment is needed, and names iPhone and iPad without an App Store note', async () => {
      await mountDownloads({ cloudtak_url: CLOUDTAK_URL, tak_app_url: TAK_APP_URL })

      expect(container.textContent).toContain('No enrollment is needed')
      expect(getTile('TAK.NZ app').textContent).toContain('iPhone and iPad')
      expect(getTile('TAK.NZ app').textContent).not.toContain('coming soon')
    })

    it('renders only the CloudTAK tile when tak_app_url is null, and only the TAK.NZ app tile when cloudtak_url is null', async () => {
      await mountDownloads({ cloudtak_url: CLOUDTAK_URL, tak_app_url: null })
      expect(getTile('CloudTAK')).toBeTruthy()
      expect(getTile('TAK.NZ app')).toBeUndefined()

      await act(async () => {
        root.unmount()
      })
      root = null
      container.innerHTML = ''

      await mountDownloads({ cloudtak_url: null, tak_app_url: TAK_APP_URL })
      expect(getTile('TAK.NZ app')).toBeTruthy()
      expect(getTile('CloudTAK')).toBeUndefined()
    })

    it.each([
      ['both URLs resolve null', { cloudtak_url: null, tak_app_url: null }],
    ])('renders no recommended tile and no "no enrollment" sentence when %s', async (_label, data) => {
      await mountDownloads(data)

      expect(getTile('TAK.NZ app')).toBeUndefined()
      expect(getTile('CloudTAK')).toBeUndefined()
      expect(container.textContent).not.toContain('No enrollment is needed')
      // The advanced clients are still offered.
      expect(getOsSection(container, 'Android')).toBeTruthy()
    })

    it('renders no recommended tile when configAPI.getPublic rejects (fail-closed on network failure)', async () => {
      configAPI.getPublic.mockRejectedValueOnce(new Error('network down'))
      root = createRoot(container)
      await act(async () => {
        root.render(
          <MemoryRouter>
            <Downloads />
          </MemoryRouter>
        )
      })
      await flushEffects()

      expect(getTile('TAK.NZ app')).toBeUndefined()
      expect(getTile('CloudTAK')).toBeUndefined()
      expect(getOsSection(container, 'iOS')).toBeTruthy()
    })
  })

  describe('advanced clients (enrollment required)', () => {
    it('renders exactly three OS sections: Android, iOS, Windows & Linux', async () => {
      await mountDownloads()

      const grid = container.querySelector('div.grid.md\\:divide-x')
      expect(grid).not.toBeNull()
      const labels = Array.from(grid.children).map((section) => section.querySelector('h3')?.textContent.trim())
      expect(labels).toEqual(['Android', 'iOS', 'Windows & Linux'])
    })

    it.each([
      ['Android', ['https://tak.gov/products/atak-civ'], ['ATAK']],
      ['iOS', ['https://apps.apple.com/in/app/tak-aware/id6738631659'], ['TAK Aware']],
      ['Windows & Linux', ['https://tak.gov/products/takx-civ'], ['TAKX']],
    ])('the %s section offers exactly its one route', async (osLabel, hrefs, labels) => {
      await mountDownloads()

      const section = getOsSection(container, osLabel)
      expect(section).toBeTruthy()
      const cells = getRouteCells(section)
      expect(cells.map(cellHref)).toEqual(hrefs)
      expect(cells.map((c) => c.querySelector('span.text-sm.font-medium')?.textContent.trim())).toEqual(labels)
    })

    it('offers no Google Play, iTAK or WinTAK route and never names iTAK or WinTAK', async () => {
      await mountDownloads({ cloudtak_url: CLOUDTAK_URL, tak_app_url: TAK_APP_URL })

      const hrefs = Array.from(container.querySelectorAll('a')).map((a) => a.getAttribute('href'))
      // Anti-vacuity: the page rendered its real links.
      expect(hrefs).toContain('https://tak.gov/products/atak-civ')
      expect(hrefs.some((h) => h.includes('play.google.com'))).toBe(false)
      expect(hrefs.some((h) => h.includes('/itak/'))).toBe(false)
      expect(hrefs.some((h) => h.includes('wintak'))).toBe(false)
      expect(container.textContent).not.toMatch(/iTAK|WinTAK|Google Play/)
    })

    it('ATAK and TAKX anchors carry distinct aria-labels, since both reuse the TAK.gov badge', async () => {
      await mountDownloads()

      const anchorFor = (href) =>
        Array.from(container.querySelectorAll('a')).find((a) => a.getAttribute('href') === href)
      const atak = anchorFor('https://tak.gov/products/atak-civ')
      const takx = anchorFor('https://tak.gov/products/takx-civ')
      expect(atak).toBeTruthy()
      expect(takx).toBeTruthy()
      expect(atak.getAttribute('aria-label')).toBe('Get it from TAK.gov — ATAK')
      expect(takx.getAttribute('aria-label')).toBe('Get it from TAK.gov — TAKX')
    })

    it('says each advanced client must be enrolled', async () => {
      await mountDownloads()

      expect(container.textContent).toContain('Advanced clients')
      expect(container.textContent).toContain('must be enrolled with a certificate')
    })

    it('links to the Enrollment page only while device management is on', async () => {
      await mountDownloads()
      expect(container.querySelector('a[href="/enrollment"]')).toBeNull()

      await act(async () => {
        root.unmount()
      })
      root = null
      container.innerHTML = ''

      deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true })
      await mountDownloads()
      await flushEffects()
      const link = container.querySelector('a[href="/enrollment"]')
      expect(link).not.toBeNull()
      expect(link.textContent.trim()).toBe('Enrollment page')
    })

    it('carries no Recommended star marker or footnote legend in the advanced tier', async () => {
      await mountDownloads()

      expect(container.querySelector('.recommended-marker')).toBeNull()
      expect(container.textContent).not.toContain('Recommended option')
    })
  })

  describe('cross-cutting behaviour', () => {
    it('sets rel="noopener" on every external anchor', async () => {
      await mountDownloads({ cloudtak_url: CLOUDTAK_URL, tak_app_url: TAK_APP_URL })

      const anchors = Array.from(container.querySelectorAll('a'))
      // Two tile buttons plus ATAK, TAK Aware and TAKX.
      expect(anchors).toHaveLength(5)
      for (const anchor of anchors) {
        expect(anchor.getAttribute('rel')).toBe('noopener')
      }
    })

    it('renders every badge SVG at the same visible size and includes the TAK.gov badge geometry', async () => {
      await mountDownloads()

      const badgeSvgs = Array.from(container.querySelectorAll('a svg'))
      expect(badgeSvgs).toHaveLength(3)
      // "Same visible size" is enforced through one shared className (jsdom
      // performs no real layout).
      const classLists = badgeSvgs.map((svg) => svg.getAttribute('class'))
      expect(new Set(classLists).size).toBe(1)
      expect(classLists[0]).toBeTruthy()
      expect(container.innerHTML).toContain('0 0 135 40')
    })

    it('renders no "via <store>" sublabel text anywhere on the page', async () => {
      await mountDownloads()

      expect(container.textContent).not.toContain('via TAK.gov')
      expect(container.textContent).not.toContain('via Apple App Store')
      expect(container.textContent).not.toContain('ATAK Civ')
    })

    it('carries no `title` attribute anywhere on the page', async () => {
      await mountDownloads({ cloudtak_url: CLOUDTAK_URL, tak_app_url: TAK_APP_URL })

      expect(Array.from(container.querySelectorAll('*')).some((el) => el.hasAttribute('title'))).toBe(false)
    })
  })

  describe('recommended tile contrast, computed from the rendered classes', () => {
    // Reads each text element's light (`text-*`) and dark (`dark:text-*`) token
    // and the tile's own background tokens off the rendered DOM, so a changed
    // class is measured rather than a remembered number being asserted.
    const tokenOf = (el, prefix, dark) => {
      const wanted = (dark ? 'dark:' : '') + prefix
      const names = el.className.split(/\s+/).filter((c) => (dark ? c.startsWith('dark:') : !c.startsWith('dark:')))
      // `text-base`/`text-sm` are sizes, not colours: resolveColorToken returns
      // null for them and a colour-shaped class it cannot resolve throws.
      for (const name of names.filter((c) => c.startsWith(wanted + '-'))) {
        const hex = resolveColorToken(name)
        if (hex) return hex
      }
      return null
    }

    const nearestToken = (el, prefix, dark) => {
      for (let node = el; node; node = node.parentElement) {
        const hex = tokenOf(node, prefix, dark)
        if (hex) return hex
      }
      return null
    }

    it('keeps every text element in the tile at >= 4.5:1 in light and dark', async () => {
      await mountDownloads({ cloudtak_url: CLOUDTAK_URL, tak_app_url: TAK_APP_URL })
      const tile = getTile('TAK.NZ app')
      expect(tile).toBeTruthy()

      const lightBg = tokenOf(tile, 'bg', false)
      const darkBg = tokenOf(tile, 'bg', true)
      expect(lightBg).toBeTruthy()
      expect(darkBg).toBeTruthy()

      const textElements = [
        tile.querySelector('h3'),
        Array.from(tile.querySelectorAll('span')).find((s) => s.textContent.trim() === 'Recommended'),
        tile.querySelector('ul'),
        tile.querySelector('p'),
        Array.from(tile.querySelectorAll('span')).find((s) => s.textContent.trim() === 'app.tak.nz'),
      ]
      // Anti-vacuity: every text element was found.
      textElements.forEach((el) => expect(el).toBeTruthy())

      for (const el of textElements) {
        const lightFg = nearestToken(el, 'text', false)
        const darkFg = nearestToken(el, 'text', true)
        expect(lightFg, `no light text token on <${el.tagName.toLowerCase()}> "${el.textContent.trim().slice(0, 30)}"`).toBeTruthy()
        expect(darkFg, `no dark text token on <${el.tagName.toLowerCase()}> "${el.textContent.trim().slice(0, 30)}"`).toBeTruthy()
        const light = contrastRatio(lightFg, lightBg)
        const dark = contrastRatio(darkFg, darkBg)
        expect(light, `light ${lightFg} on ${lightBg} = ${light.toFixed(2)}`).toBeGreaterThanOrEqual(4.5)
        expect(dark, `dark ${darkFg} on ${darkBg} = ${dark.toFixed(2)}`).toBeGreaterThanOrEqual(4.5)
      }
    })
  })

  describe('offline maps compatibility', () => {
    const MAPS = [
      { id: 'topo-north', group: 'north-island', category: 'topographic', label: 'Auckland', sizeBytes: 1000000, lastModified: null, available: true },
      { id: 'vector-nz', group: 'vector', category: 'vector', label: 'NZ Vector', sizeBytes: 1000000, lastModified: null, available: true },
    ]

    it('lists TAKX for topographic maps, keeps vector maps ATAK-only, and gives TAKX install steps', async () => {
      offlineMapsAPI.list.mockResolvedValueOnce({ data: { maps: MAPS } })
      await mountDownloads()

      const text = container.textContent
      expect(text).toContain('Topographic · ATAK + TAK Aware + TAKX')
      expect(text).toContain('Basemap · ATAK only')
      expect(text).toContain('TAKX (Windows, Linux):')
      expect(text).toContain('Load Imagery Files')
    })
  })
})
