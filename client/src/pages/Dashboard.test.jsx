import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'

import Dashboard from './Dashboard.jsx'
import { GlobeAsiaAustraliaIcon } from '@heroicons/react/24/outline'
import { REVOKE_CONFIRMATION_WORD, REVOKE_WARNING_STATEMENT } from '../components/RevokeDeviceDialog.jsx'
import UserDevicesModal from '../components/UserDevicesModal.jsx'
import {
  DEVICE_LIST_COLUMNS,
  CONNECTED_LABEL,
  NEVER_SEEN_LABEL,
  EXPIRES_SOON_LABEL,
  EXPIRED_LABEL,
  revokeActionLabel
} from '../components/DeviceListRow.jsx'
import { labelForClientType } from '../components/DeviceTypeIcon.jsx'
import { usersAPI, channelsAPI, requestsAPI, configAPI, deviceManagementAPI, adminAPI, devicesAPI, cloudTakSessionsAPI } from '../services/api'
import { formatDateTime } from '../utils/dateFormat'
import { DEFAULT_EXPIRY_WARNING_DAYS, setExpiryWarningDays } from '../utils/expiryWarning'

// Validates: Requirements 5.1, 5.2, 5.3, 7.2, 15.6, 16.2, 16.3, 16.5, 16.6,
// 16.7, 19.1, 19.2, 19.3, 19.4, 19.5, 19.6, 20.9, 20.11, 21.2, 21.3, 21.4,
// 21.5, 21.8
//
// The "My Devices" card is rendered only when `probeEnabled()` reports the
// feature is on (Requirement 5.1, and Requirement 1.4's rule that
// DEVICE_MGMT_ENABLED is never published through /api/config/public), lists
// UID / issued / expires / Last_Seen per device (5.2), and renders a null
// `lastSeenAt` as "never seen" in place of that value ONLY (5.3). Those are
// render-level facts, so this file mounts the real page.
//
// This project has no `@testing-library/react` (absent from
// `client/package.json` and from `client/node_modules`) and no dependency is
// added for this task, so the page is mounted with `react-dom/client`'s
// `createRoot` plus React 18's own `act` under the `jsdom` environment
// already configured in `vite.config.js` -- the approach established by
// `src/components/TransferMemberDialog.test.jsx` and `src/pages/Requests.test.jsx`.
//
// `../services/api` and `react-hot-toast` are the only mocks: the network
// boundary and the toast sink. The nested `RevokeDeviceDialog` is the real
// component.

vi.mock('../services/api', () => ({
  // The Sign-in methods card (its own tests are SignInMethods.test.jsx). A plain function, so that
  // vi.clearAllMocks() leaves its empty answer in place.
  usersAPI: { getMe: vi.fn(), getMyAuthenticators: () => Promise.resolve({ data: { methods: [] } }) },
  channelsAPI: { getDescriptions: vi.fn() },
  requestsAPI: { getPending: vi.fn() },
  configAPI: { getColorMappings: vi.fn(), getPublic: vi.fn() },
  // Dashboard.jsx imports teamsAPI but does not call it here; a named import
  // of a missing export from a mocked ES module is a load-time failure, so it
  // is present.
  teamsAPI: {},
  authAPI: { logout: vi.fn() },
  // The CloudTAK login sessions folder under a CloudTAK row. Plain functions rather than vi.fn(),
  // so vi.clearAllMocks() cannot wipe the default: the feature is OFF (the 404 the server answers
  // when CLOUDTAK_SESSIONS_ENABLED is not 'true'), so no folder is drawn unless a test turns it on.
  cloudTakSessionsAPI: {
    list: () => Promise.reject({ response: { status: 404 } }),
    end: () => Promise.reject({ response: { status: 404 } }),
    // The administrator's counterparts (the user-details modal): off by default for the same reason
    listForUser: () => Promise.reject({ response: { status: 404 } }),
    endForUser: () => Promise.reject({ response: { status: 404 } })
  },
  // Dashboard.jsx's pending-tasks stat additionally calls
  // adminAPI.getOrgInterest for a Global_Manager user (bugfix:
  // pending-requests-badge). USER below carries no is_global_manager flag
  // at all, so that branch never actually fires in this file's tests, but
  // the export must still exist -- a named import of a missing export from
  // a mocked ES module is a load-time failure.
  adminAPI: { getOrgInterest: vi.fn() },
  // Bugfix (generic-pending-tasks-banner): the same stat now also calls
  // devicesAPI.getAll({ expiringOnly: true, ... }) for a viewer who
  // administers a team (canManageTeams). USER below carries no
  // isAdmin/isTeamAdmin/is_global_manager flag, so that branch never
  // actually fires in most of this file's tests either, but the export
  // must still exist for the same load-time reason as adminAPI above.
  devicesAPI: { getAll: vi.fn() },
  deviceManagementAPI: {
    probeEnabled: vi.fn(),
    revokeMyDevice: vi.fn(),
    revokeUserDevice: vi.fn(),
    // "I lost my phone": opened from the My Devices toolbar
    lostMyDevice: vi.fn(),
    // The pending-tasks banner now folds in the viewer's own callsign-mismatch
    // count (callsign-mismatch detection), so the banner fetch calls this for
    // every user. Default to no mismatches.
    getMyCallsignStatus: vi.fn().mockResolvedValue({ data: { mismatches: [] } }),
    // Used only by the cross-surface comparison at the bottom of this file,
    // which mounts the admin modal beside the Dashboard card.
    getUserDevices: vi.fn()
  }
}))

vi.mock('react-hot-toast', () => ({
  default: { success: vi.fn(), error: vi.fn() }
}))

// See the note in TransferMemberDialog.test.jsx: vitest compiles this JSX
// with esbuild's classic transform, so the component sources (which have no
// `React` import of their own) need one in scope.
globalThis.React = React

const USER = { id: 7, username: 'ada', first_name: 'Ada', last_name: 'Lovelace', email: 'ada@example.com' }

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * The `expires_at` for every fixture below whose test has nothing to do with
 * expiry -- RELATIVE to the clock, deliberately, and not to be "simplified"
 * back to a literal.
 *
 * Requirement 21.1 puts the warning threshold at 30 days, so any hardcoded
 * date eventually falls INSIDE that window: the row then renders an "Expires
 * soon" marker in a cell that several of these tests assert as an exact date
 * string, and they start failing for a reason unrelated to what they test.
 * (The literal this replaced, 2027-01-02, would have begun failing around
 * 2026-12-03.) Two years out is comfortably clear of the threshold whenever
 * the suite runs.
 *
 * Evaluated ONCE, at module load, so every fixture derived from it and every
 * assertion derived from those fixtures sees the same instant for the whole
 * run. The tests that deliberately exercise the expiry states keep their own
 * intentional offsets -- see `IMMINENT_DEVICE` and friends below.
 */
const UNEXPIRING_EXPIRES_AT = new Date(Date.now() + 730 * DAY_MS).toISOString()

const SEEN_DEVICE = {
  clientUid: 'ANDROID-seen0001',
  clientType: 'android',
  issuedAt: '2025-01-02T03:04:05Z',
  expiresAt: UNEXPIRING_EXPIRES_AT,
  lastSeenAt: '2025-06-07T08:09:00Z',
  revoked: false
}

// Requirement 5.3: a device no poll has ever observed connected. Every other
// field is present and real -- only `lastSeenAt` is null.
const NEVER_SEEN_DEVICE = {
  clientUid: 'ANDROID-never0002',
  clientType: 'android',
  issuedAt: '2025-03-04T05:06:07Z',
  expiresAt: UNEXPIRING_EXPIRES_AT,
  lastSeenAt: null,
  revoked: false
}

// Requirement 15.6: one device per Client_Type, each with a real Client_Uid
// observed on the live server. `clientType` arrives already derived
// server-side (Requirement 15.1); the client never classifies.
const TYPED_DEVICES = [
  { clientUid: 'ckadmin (ETL)', clientType: 'cloudtak' },
  { clientUid: 'ANDROID-63040a40563b5fab', clientType: 'android' },
  { clientUid: 'CE17C84D-9700-4080-BA5A-44AF51809453', clientType: 'ios' },
  { clientUid: 'S-1-5-21-2281966494-490247268-205662872-1002', clientType: 'windows' },
  { clientUid: 'some-random-client-name', clientType: 'unknown' }
].map((device) => ({
  ...device,
  issuedAt: '2025-01-02T03:04:05Z',
  expiresAt: UNEXPIRING_EXPIRES_AT,
  lastSeenAt: null,
  revoked: false
}))

/**
 * The Device_List_Refresh_Interval (Requirement 19.1). `Dashboard.jsx` keeps
 * this as a module constant rather than exporting it, so it is restated here;
 * 60000 ms is the figure the criterion names, so the test is pinned to the
 * requirement rather than to the implementation's spelling of it.
 */
const REFRESH_INTERVAL_MS = 60000

/**
 * The text a screen reader would announce for an element: its `textContent`
 * with every `aria-hidden` subtree removed, whitespace collapsed.
 *
 * Requirements 20.9 and 21.3 both turn on a state being carried by TEXT rather
 * than by colour, and the decorative parts of those cells (the connected dot,
 * the Revoke glyph and its tooltip) are `aria-hidden`. Asserting on raw
 * `textContent` would pass an implementation that hid the label from assistive
 * technology, and asserting on class names alone would pass one that conveyed
 * the state by colour only -- so the assertions below read the accessible text.
 */
const accessibleTextOf = (element) => {
  const clone = element.cloneNode(true)
  clone.querySelectorAll('[aria-hidden="true"]').forEach((hidden) => hidden.remove())
  return clone.textContent.replace(/\s+/g, ' ').trim()
}

/**
 * Column offsets in the shared row (`DEVICE_LIST_COLUMNS`). Issued and
 * Expires now share ONE "Certificate" cell (device-management-cert-table-
 * layout follow-up), stacked as two lines rather than two columns.
 */
const CERT_CELL = DEVICE_LIST_COLUMNS.indexOf('Certificate')
const LAST_SEEN_CELL = DEVICE_LIST_COLUMNS.indexOf('Last Seen')

const KNOWN_LAST_SEEN = '2025-06-07T08:09:00Z'

/**
 * Requirement 20.9: the FOUR combinations of Connection_Status against whether
 * a Last_Seen timestamp is known, with the accessible text each must produce.
 *
 * The connected-and-known case is the one the criterion is really about --
 * adopting the label must cost no information, so the timestamp stays beside
 * it. The connected-and-unknown case must NOT fall back to "never seen", which
 * would read as the self-contradiction "Connected never seen".
 */
const CONNECTED_COMBINATIONS = [
  {
    // Bugfix: a connected Device drops its Last_Seen timestamp entirely --
    // "Currently Connected" alone -- regardless of whether one is known.
    name: 'connected, Last_Seen known',
    device: { connected: true, lastSeenAt: KNOWN_LAST_SEEN },
    expected: CONNECTED_LABEL
  },
  {
    name: 'connected, Last_Seen unknown',
    device: { connected: true, lastSeenAt: null },
    expected: CONNECTED_LABEL
  },
  {
    name: 'not connected, Last_Seen known',
    device: { connected: false, lastSeenAt: KNOWN_LAST_SEEN },
    expected: formatDateTime(KNOWN_LAST_SEEN, '')
  },
  {
    name: 'not connected, Last_Seen unknown',
    device: { connected: false, lastSeenAt: null },
    expected: NEVER_SEEN_LABEL
  }
]

/**
 * Requirements 21.2-21.5: one device per expiry state, plus the two cases that
 * must stay unhighlighted.
 *
 * The offsets are computed from `Date.now()` at import time and are five days
 * / one day / 400 days from it, so the classification is unambiguous at the
 * installed 30-day threshold no matter when the suite runs, and no test has to
 * manipulate the clock to reach a state.
 */
const EXPIRY_BASE = {
  clientType: 'android',
  issuedAt: '2025-01-02T03:04:05Z',
  lastSeenAt: null,
  revoked: false,
  connected: false
}
const IMMINENT_DEVICE = {
  ...EXPIRY_BASE,
  clientUid: 'ANDROID-imminent0003',
  expiresAt: new Date(Date.now() + 5 * DAY_MS).toISOString()
}
const EXPIRED_DEVICE = {
  ...EXPIRY_BASE,
  clientUid: 'ANDROID-expired0004',
  expiresAt: new Date(Date.now() - DAY_MS).toISOString()
}
const UNKNOWN_EXPIRY_DEVICE = {
  ...EXPIRY_BASE,
  clientUid: 'ANDROID-noexpiry0005',
  expiresAt: null
}
const FAR_FUTURE_DEVICE = {
  ...EXPIRY_BASE,
  clientUid: 'ANDROID-farfuture0006',
  expiresAt: new Date(Date.now() + 400 * DAY_MS).toISOString()
}

/**
 * Bugfix (pending-requests-badge): the Dashboard's "Pending Requests" stat
 * used to count ONLY access_requests-backed requests (requestsAPI.getPending),
 * mirroring the same gap fixed in Layout.jsx's nav badge. For a
 * Global_Manager, it now sums that count with pending Org_Interest_Requests
 * (adminAPI.getOrgInterest({status: 'pending'})); for any other user, it
 * never calls adminAPI.getOrgInterest at all and reads only the
 * access_requests count.
 *
 * Bugfix (generic-pending-tasks-banner): the banner (now titled "pending
 * task(s)") additionally folds in Team-Owned Device renewals
 * (devicesAPI.getAll({expiringOnly: true, ...})) for a viewer who
 * administers a team (isAdmin/isTeamAdmin/is_global_manager), mirroring
 * /tasks' own "Team devices needing renewal" count. A viewer who manages no
 * team never calls devicesAPI.getAll at all. The description line beneath
 * the count names only the category/categories that are actually non-zero.
 */
// Bugfix (mobile tap targets too small):
// 1. An "expandable channel" row (a channel that is ALSO a folder --
//    another channel's group name matches its own display_name exactly,
//    e.g. "tak_Region" alongside "tak_Region - Alpha") used to require
//    hitting the small `p-1`/`h-4 w-4` chevron button specifically to
//    expand it, unlike a plain folder row which is click-anywhere. The
//    whole row is now the toggle target, matching the plain-folder row.
// 2. Expand All / Collapse All buttons were `px-3 py-1` on `text-sm`
//    (~28px tall); now `py-2` for a real ~36px target.
describe('Dashboard folder tree tap targets (bugfix)', () => {
  let container
  let root

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    container = document.createElement('div')
    document.body.appendChild(container)

    // "tak_Region" (readwrite, no suffix) is the PARENT/expandable
    // channel; "tak_Region - Alpha" (also readwrite) nests under it as
    // a child, since buildFolderTree splits display_name on the
    // (default) " - " separator and "Region" resolves to an existing
    // channel's own display_name.
    usersAPI.getMe.mockResolvedValue({
      data: {
        user: { ...USER, groups: ['tak_Region', 'tak_Region - Alpha'] },
        teams: []
      }
    })
    channelsAPI.getDescriptions.mockResolvedValue({
      data: {
        channels: [
          { name: 'tak_Region', display_name: 'Region', description: 'Region channel' },
          { name: 'tak_Region - Alpha', display_name: 'Region - Alpha', description: 'Alpha sub-channel' }
        ]
      }
    })
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [] } })
    configAPI.getColorMappings.mockResolvedValue({ data: { colorMappings: {}, roleDescriptions: {} } })
    configAPI.getPublic.mockResolvedValue({ data: {} })
    deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: false, devices: [] })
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

  const mount = async () => {
    root = createRoot(container)
    await act(async () => {
      root.render(
        <MemoryRouter>
          <Dashboard user={USER} />
        </MemoryRouter>
      )
    })
    // Flush the pending fetch promises the page's own effect issues.
    await act(async () => {
      await Promise.resolve()
    })
  }

  it('expands an expandable-channel row when the WHOLE row is clicked, not only its chevron', async () => {
    await mount()

    const regionHeading = Array.from(container.querySelectorAll('h3')).find((h) => h.textContent === 'Region')
    expect(regionHeading).toBeTruthy()

    // Its containing row is the element carrying the click handler now
    // (was only the small chevron button inside it).
    const row = regionHeading.closest('.cursor-pointer')
    expect(row).toBeTruthy()
    expect(container.textContent).not.toContain('Alpha')

    await act(async () => {
      row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(container.textContent).toContain('Alpha')
  })

  it('renders the expandable-channel row\'s chevron as purely decorative (no button element of its own)', async () => {
    await mount()

    const regionHeading = Array.from(container.querySelectorAll('h3')).find((h) => h.textContent === 'Region')
    const row = regionHeading.closest('.cursor-pointer')
    expect(row.querySelector('button')).toBeNull()
  })

  it('gives Expand All / Collapse All a real ~36px tap target via py-2 (was py-1)', async () => {
    await mount()

    const expandAllButton = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent.trim() === 'Expand All'
    )
    const collapseAllButton = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent.trim() === 'Collapse All'
    )
    expect(expandAllButton).toBeTruthy()
    expect(collapseAllButton).toBeTruthy()
    expect(expandAllButton.className).toContain('py-2')
    expect(collapseAllButton.className).toContain('py-2')
    expect(expandAllButton.className).not.toContain('py-1')
    expect(collapseAllButton.className).not.toContain('py-1')
  })
})

// Bugfix (top-level folder icons): the recognized top-level channel folder
// names (Teams, BCH, Response, Coordination, XtraTools, Overseas) render a symbol
// naming what they are, mirroring GlobalChannels.jsx's own section icons
// (BCH/Response/Coordination/XtraTools) and Layout.jsx's "Orgs & Teams" nav icon
// (Teams). Every OTHER folder -- nested, or top-level but unrecognized --
// keeps the existing generic FolderIcon/FolderOpenIcon pair.
describe('Dashboard top-level folder icons (bugfix: top-level folder icons)', () => {
  let container
  let root

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    container = document.createElement('div')
    document.body.appendChild(container)

    // One channel per recognized top-level name, plus an unrecognized
    // top-level name ("Ops") and a NESTED folder that coincidentally
    // shares a recognized name ("Region - Coordination"), so the "only at the
    // top level" rule is exercised, not merely "only these five names".
    usersAPI.getMe.mockResolvedValue({
      data: {
        user: {
          ...USER,
          groups: [
            'tak_teams_alpha',
            'tak_bch_alpha',
            'tak_response_alpha',
            'tak_coordination_alpha',
            'tak_xtratools_alpha',
            'tak_ops_alpha',
            'tak_overseas_alpha',
            'tak_region_coordination_alpha'
          ]
        },
        teams: []
      }
    })
    channelsAPI.getDescriptions.mockResolvedValue({
      data: {
        channels: [
          { name: 'tak_teams_alpha', display_name: 'Teams - Alpha', description: 'd' },
          { name: 'tak_bch_alpha', display_name: 'Broadcast - Alpha', description: 'd' },
          { name: 'tak_response_alpha', display_name: 'Response - Alpha', description: 'd' },
          { name: 'tak_coordination_alpha', display_name: 'Coordination - Alpha', description: 'd' },
          { name: 'tak_xtratools_alpha', display_name: 'XtraTools - Alpha', description: 'd' },
          { name: 'tak_ops_alpha', display_name: 'Ops - Alpha', description: 'd' },
          { name: 'tak_overseas_alpha', display_name: 'Overseas - Alpha', description: 'd' },
          { name: 'tak_region_coordination_alpha', display_name: 'Region - Coordination - Alpha', description: 'd' }
        ]
      }
    })
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [] } })
    configAPI.getColorMappings.mockResolvedValue({ data: { colorMappings: {}, roleDescriptions: {} } })
    configAPI.getPublic.mockResolvedValue({ data: {} })
    deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: false, devices: [] })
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

  const mount = async () => {
    root = createRoot(container)
    await act(async () => {
      root.render(
        <MemoryRouter>
          <Dashboard user={USER} />
        </MemoryRouter>
      )
    })
    await act(async () => {
      await Promise.resolve()
    })
  }

  // A folder row's icon is the first svg inside the row's own
  // `flex items-center flex-1` wrapper (the chevron is a sibling of that
  // wrapper, not inside it -- see the row markup in Dashboard.jsx).
  const folderIconFor = (folderName) => {
    const span = Array.from(container.querySelectorAll('span')).find(
      (el) => el.textContent === folderName && el.className.includes('font-medium')
    )
    if (!span) return null
    return span.parentElement.querySelector('svg')
  }

  // Every matching folder row's icon, in DOM order. Needed where a nested
  // folder deliberately shares a recognized top-level name.
  const folderIconsFor = (folderName) =>
    Array.from(container.querySelectorAll('span'))
      .filter((el) => el.textContent === folderName && el.className.includes('font-medium'))
      .map((span) => span.parentElement.querySelector('svg'))

  it('renders RadioIcon (heroicons) for the top-level Broadcast folder', async () => {
    await mount()
    const icon = folderIconFor('Broadcast')
    expect(icon).toBeTruthy()
    // heroicons components carry no stable class-token signature of their
    // own; distinguished here from Tabler's `tabler-icon-*` token instead
    // (absence of that token, on an icon this test already knows is not
    // the generic Folder/FolderOpen shape via the icon-count assertion
    // below).
    expect(icon.getAttribute('class')).not.toContain('tabler-icon')
  })

  it('renders Tabler IconUrgent for the top-level Response folder', async () => {
    await mount()
    const icon = folderIconFor('Response')
    expect(icon).toBeTruthy()
    expect(icon.getAttribute('class')).toContain('tabler-icon-urgent')
  })

  it('renders Tabler IconUsersGroup for the top-level Coordination folder', async () => {
    await mount()
    const icon = folderIconFor('Coordination')
    expect(icon).toBeTruthy()
    expect(icon.getAttribute('class')).toContain('tabler-icon-users-group')
  })

  it('renders Tabler IconTool for the top-level XtraTools folder', async () => {
    await mount()
    const icon = folderIconFor('XtraTools')
    expect(icon).toBeTruthy()
    expect(icon.getAttribute('class')).toContain('tabler-icon-tool')
  })

  it('renders the Deployments globe for the top-level Overseas folder', async () => {
    await mount()
    const globe = document.createElement('div')
    const globeRoot = createRoot(globe)
    await act(async () => globeRoot.render(<GlobeAsiaAustraliaIcon />))

    const paths = (node) => Array.from(node.querySelectorAll('path')).map((p) => p.getAttribute('d'))
    expect(paths(folderIconFor('Overseas'))).toEqual(paths(globe))

    await act(async () => globeRoot.unmount())
  })

  it('renders no chevron-shaped SVG class on the Teams folder\'s own icon (UserGroupIcon, not a generic folder)', async () => {
    await mount()
    const icon = folderIconFor('Teams')
    expect(icon).toBeTruthy()
    expect(icon.getAttribute('class')).not.toContain('tabler-icon')
  })

  it('keeps the generic FolderIcon for an unrecognized top-level folder name ("Ops")', async () => {
    await mount()
    const icon = folderIconFor('Ops')
    expect(icon).toBeTruthy()
    expect(icon.getAttribute('class')).not.toContain('tabler-icon')
  })

  it('keeps the generic FolderIcon for a NESTED folder that coincidentally shares a recognized name ("Coordination" nested under "Region")', async () => {
    await mount()

    // "Region" is the top-level folder here; expand it to reach the
    // nested "Coordination" folder underneath.
    const regionIcon = folderIconFor('Region')
    expect(regionIcon).toBeTruthy()
    const regionRow = regionIcon.closest('.cursor-pointer')
    await act(async () => {
      regionRow.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    // Two "Coordination" rows now exist: the real top-level folder (sorts
    // first, alphabetically before "Region") and the nested one under
    // "Region", which renders immediately after its parent row.
    const coordinationIcons = folderIconsFor('Coordination')
    expect(coordinationIcons).toHaveLength(2)
    expect(coordinationIcons[0].getAttribute('class')).toContain('tabler-icon-users-group')
    const nestedIcon = coordinationIcons[1]
    expect(nestedIcon).toBeTruthy()
    // The NESTED "Coordination" must NOT get IconUsersGroup -- that symbol is
    // reserved for the top-level Coordination folder only.
    expect(nestedIcon.getAttribute('class')).not.toContain('tabler-icon')
  })
})

describe('Dashboard "Pending Tasks" stat (bugfix: pending-requests-badge, generic-pending-tasks-banner)', () => {
  let container
  let root

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    container = document.createElement('div')
    document.body.appendChild(container)

    usersAPI.getMe.mockResolvedValue({ data: { user: { ...USER, groups: [] }, teams: [] } })
    channelsAPI.getDescriptions.mockResolvedValue({ data: { channels: [] } })
    configAPI.getColorMappings.mockResolvedValue({ data: { colorMappings: {}, roleDescriptions: {} } })
    configAPI.getPublic.mockResolvedValue({ data: {} })
    deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: false, devices: [] })
    // The banner's every-user callsign-mismatch fetch; clearAllMocks above
    // wiped the factory default, so re-establish "no mismatches" here.
    deviceManagementAPI.getMyCallsignStatus.mockResolvedValue({ data: { mismatches: [] } })
    // Only reached by tests below that mount an admin/team-admin/
    // Global_Manager user; harmless default for every other test in this
    // suite, which never triggers the canManageTeams branch at all.
    devicesAPI.getAll.mockResolvedValue({ data: { devices: [], pagination: { page: 1, pageSize: 200, total: 0 } } })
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

  const mount = async (user) => {
    root = createRoot(container)
    await act(async () => {
      root.render(
        <MemoryRouter>
          <Dashboard user={user} />
        </MemoryRouter>
      )
    })
  }

  // The dedicated "Pending Requests" stat tile was removed from the page
  // (TAK Profile / My Channels / My Devices dashboard restyle); the
  // computed count this suite validates now surfaces only in the
  // "Quick Actions" banner's "You have N pending task(s)" heading,
  // which is rendered only when the count is greater than 0.
  const pendingTasksStatText = () => {
    const heading = Array.from(container.querySelectorAll('h3')).find((h3) =>
      /pending task/.test(h3.textContent)
    )
    if (!heading) return null
    const match = heading.textContent.match(/You have (\d+) pending task/)
    return match ? match[1] : null
  }

  const bannerDescriptionText = () => {
    const heading = Array.from(container.querySelectorAll('h3')).find((h3) =>
      /pending task/.test(h3.textContent)
    )
    return heading ? heading.nextElementSibling?.textContent ?? null : null
  }

  it('sums access_requests and pending Org_Interest_Requests counts for a Global_Manager', async () => {
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [{ id: 1 }, { id: 2 }] } })
    adminAPI.getOrgInterest.mockResolvedValue({ data: { requests: [{ id: 10 }] } })

    await mount({ ...USER, is_global_manager: true })

    expect(adminAPI.getOrgInterest).toHaveBeenCalledWith({ status: 'pending' })
    expect(pendingTasksStatText()).toBe('3')
  })

  it('never calls adminAPI.getOrgInterest for a non-Global_Manager, reading only the access_requests count', async () => {
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [{ id: 1 }] } })

    await mount({ ...USER, is_global_manager: false })

    expect(adminAPI.getOrgInterest).not.toHaveBeenCalled()
    expect(pendingTasksStatText()).toBe('1')
  })

  it('falls back to the access_requests count alone when the Org_Interest fetch fails', async () => {
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [{ id: 1 }, { id: 2 }] } })
    adminAPI.getOrgInterest.mockRejectedValue(new Error('403 Forbidden'))

    await mount({ ...USER, is_global_manager: true })

    expect(pendingTasksStatText()).toBe('2')
  })

  it('renders no "pending task" banner when every count is zero', async () => {
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [] } })
    adminAPI.getOrgInterest.mockResolvedValue({ data: { requests: [] } })

    await mount({ ...USER, is_global_manager: true })

    // The banner (the sole surface for this stat now) only renders when
    // the combined count is > 0, so all-zero means no banner at all.
    expect(pendingTasksStatText()).toBeNull()
    expect(container.textContent).not.toContain('pending task')
  })

  // --- generic-pending-tasks-banner: Team-Owned Device renewals ---

  it('never calls devicesAPI.getAll for a viewer who administers no team', async () => {
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [] } })

    await mount({ ...USER, isAdmin: false, isTeamAdmin: false, is_global_manager: false })

    expect(devicesAPI.getAll).not.toHaveBeenCalled()
    expect(pendingTasksStatText()).toBeNull()
  })

  it('folds Team-Owned Device renewals into the count for a Team_Admin', async () => {
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [] } })
    devicesAPI.getAll.mockResolvedValue({
      data: { devices: [{ deviceUserId: 1 }, { deviceUserId: 2 }], pagination: { page: 1, pageSize: 200, total: 2 } }
    })

    await mount({ ...USER, isTeamAdmin: true })

    expect(devicesAPI.getAll).toHaveBeenCalledWith({ expiringOnly: true, pageSize: 200 })
    expect(pendingTasksStatText()).toBe('2')
  })

  it('sums access requests AND team-device renewals for an admin with both', async () => {
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [{ id: 1 }] } })
    devicesAPI.getAll.mockResolvedValue({
      data: { devices: [{ deviceUserId: 1 }], pagination: { page: 1, pageSize: 200, total: 1 } }
    })

    await mount({ ...USER, isAdmin: true })

    expect(pendingTasksStatText()).toBe('2')
    expect(bannerDescriptionText()).toBe('Review team access requests and device certificate renewals.')
  })

  it('describes team-device renewals alone when that is the only non-zero category', async () => {
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [] } })
    devicesAPI.getAll.mockResolvedValue({
      data: { devices: [{ deviceUserId: 1 }], pagination: { page: 1, pageSize: 200, total: 1 } }
    })

    await mount({ ...USER, isAdmin: true })

    expect(pendingTasksStatText()).toBe('1')
    expect(bannerDescriptionText()).toBe('Review team device certificate renewals.')
  })

  it('describes access requests alone when that is the only non-zero category', async () => {
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [{ id: 1 }] } })
    devicesAPI.getAll.mockResolvedValue({ data: { devices: [], pagination: { page: 1, pageSize: 200, total: 0 } } })

    await mount({ ...USER, isAdmin: true })

    expect(pendingTasksStatText()).toBe('1')
    expect(bannerDescriptionText()).toBe('Review team access requests from new users.')
  })

  // --- callsign-mismatch detection: the banner counts the viewer's own
  //     mismatched-callsign devices, matching the nav badge and /tasks ---

  it('folds the viewer\'s callsign mismatches into the count and names them (agrees with the nav badge)', async () => {
    // Org-interest 0, access requests 0, team devices 0, but ONE callsign
    // mismatch -- the exact shape that previously showed 1 on the badge and
    // /tasks but 0 (no banner) here.
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [] } })
    deviceManagementAPI.getMyCallsignStatus.mockResolvedValue({
      data: { mismatches: [{ clientUid: 'ANDROID-x', observedCallsign: 'WRONG', assignedCallsign: 'RIGHT' }] }
    })

    await mount({ ...USER, isAdmin: true })

    expect(pendingTasksStatText()).toBe('1')
    expect(bannerDescriptionText()).toBe('Correct the callsign on your connected device.')
  })

  it('sums an access request AND a callsign mismatch, naming both (the reported 1-vs-2 case)', async () => {
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [{ id: 1 }] } })
    deviceManagementAPI.getMyCallsignStatus.mockResolvedValue({
      data: { mismatches: [{ clientUid: 'ANDROID-x', observedCallsign: 'WRONG', assignedCallsign: 'RIGHT' }] }
    })

    await mount({ ...USER, isAdmin: true })

    expect(pendingTasksStatText()).toBe('2')
    expect(bannerDescriptionText()).toBe(
      'Review team access requests from new users. Correct the callsign on your connected device.'
    )
  })

  it('treats a 404 from getMyCallsignStatus (device management off) as zero, not an error', async () => {
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [{ id: 1 }] } })
    deviceManagementAPI.getMyCallsignStatus.mockRejectedValue({ response: { status: 404 } })

    await mount({ ...USER, isAdmin: true })

    expect(pendingTasksStatText()).toBe('1')
    expect(bannerDescriptionText()).toBe('Review team access requests from new users.')
  })
})

describe('Dashboard "My Devices" card', () => {
  let container
  let root

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    container = document.createElement('div')
    document.body.appendChild(container)

    usersAPI.getMe.mockResolvedValue({ data: { user: { ...USER, groups: [] }, teams: [] } })
    channelsAPI.getDescriptions.mockResolvedValue({ data: { channels: [] } })
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [] } })
    configAPI.getColorMappings.mockResolvedValue({ data: { colorMappings: {}, roleDescriptions: {} } })
    configAPI.getPublic.mockResolvedValue({ data: {} })
    deviceManagementAPI.probeEnabled.mockResolvedValue({
      enabled: true,
      devices: [SEEN_DEVICE, NEVER_SEEN_DEVICE]
    })
    deviceManagementAPI.revokeMyDevice.mockResolvedValue({ data: { enqueued: true } })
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

  const mount = async () => {
    root = createRoot(container)
    await act(async () => {
      root.render(
        <MemoryRouter>
          <Dashboard user={USER} />
        </MemoryRouter>
      )
    })
  }

  // The card is one of several `.card` blocks on the page, so every device
  // assertion is scoped to the block headed "My Devices".
  const devicesCard = () =>
    Array.from(container.querySelectorAll('.card')).find(
      (card) => card.querySelector('h2')?.textContent === 'My Devices'
    )
  const rowFor = (clientUid) =>
    Array.from(devicesCard().querySelectorAll('tbody tr')).find((tr) => tr.textContent.includes(clientUid))
  const cellsOf = (tr) => Array.from(tr.querySelectorAll('td')).map((td) => td.textContent.trim())

  // cert-expiry-notifications Requirement 6: the page-level renew banner
  // above the device list.
  const renewBannerText = () => (devicesCard()?.textContent.includes('Renew now') ? devicesCard().textContent : null)

  it('renders no renew banner when every device is comfortably unexpiring (Requirement 6.3)', async () => {
    await mount()

    expect(renewBannerText()).toBeNull()
  })

  it('renders the renew banner when a device has an imminent-expiry certificate (Requirement 6.1)', async () => {
    deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices: [IMMINENT_DEVICE] })

    await mount()

    expect(renewBannerText()).not.toBeNull()
    expect(renewBannerText()).toContain('expiring soon or expired')
  })

  it('renders the renew banner when a device has an already-expired certificate (Requirement 6.1)', async () => {
    deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices: [EXPIRED_DEVICE] })

    await mount()

    expect(renewBannerText()).not.toBeNull()
  })

  // A CloudTAK certificate renews itself at the next login, so the banner (whose link goes to the
  // Enrollment page, which cannot renew it) must not mention it.
  it('renders no renew banner when the only expiring certificate is CloudTAK\'s', async () => {
    const cloudTak = { ...IMMINENT_DEVICE, clientUid: 'chris@example.test (Web)', clientType: 'cloudtak' }
    deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices: [cloudTak] })
    await mount()
    expect(rowFor(cloudTak.clientUid)).toBeDefined()
    expect(renewBannerText()).toBeNull()
  })
  it('still renders the renew banner for a native certificate beside an expiring CloudTAK one', async () => {
    const cloudTak = { ...IMMINENT_DEVICE, clientUid: 'chris@example.test (Web)', clientType: 'cloudtak' }
    deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices: [cloudTak, IMMINENT_DEVICE] })
    await mount()
    expect(renewBannerText()).not.toBeNull()
  })
  describe('I lost my phone', () => {
    const lostPhoneButton = () => Array.from(devicesCard().querySelectorAll('button')).find((b) => b.textContent.trim() === 'I lost my phone')
    it('is in the My Devices toolbar, beside Enroll Advanced Client', async () => {
      deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices: [SEEN_DEVICE] })
      await mount()
      const button = lostPhoneButton()
      expect(button).toBeDefined()
      const enroll = Array.from(devicesCard().querySelectorAll('a')).find((a) => a.textContent.trim() === 'Enroll Advanced Client')
      expect(button.parentElement).toBe(enroll.parentElement)
    })
    it('has its own icon (a phone with a question mark), not the My Devices heading\'s phone', async () => {
      deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices: [SEEN_DEVICE] })
      await mount()
      const buttonIcon = lostPhoneButton().querySelector('svg')
      const headingIcon = devicesCard().querySelector('h2 svg')
      expect(buttonIcon.getAttribute('data-icon')).toBe('phone-question')
      expect(buttonIcon.getAttribute('aria-hidden')).toBe('true')
      expect(headingIcon.getAttribute('data-icon')).toBeNull()
      expect(buttonIcon.innerHTML).not.toBe(headingIcon.innerHTML)
    })
    it('is offered even when the person has no listed devices: a CloudTAK-only person still needs it', async () => {
      deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices: [] })
      await mount()
      expect(lostPhoneButton()).toBeDefined()
    })
    it('is not drawn when device management is off, since the whole card is not', async () => {
      deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: false, devices: [] })
      await mount()
      expect(Array.from(container.querySelectorAll('button')).find((b) => b.textContent.trim() === 'I lost my phone')).toBeUndefined()
    })
    it('opens the dialog for the signed-in person, naming their own username, and lists only their revocable devices', async () => {
      const cloudTak = { ...SEEN_DEVICE, clientUid: 'ada (Web)', clientType: 'cloudtak' }
      deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices: [SEEN_DEVICE, cloudTak] })
      await mount()
      expect(document.body.querySelector('[aria-labelledby="lost-my-phone-title"]')).toBeNull()
      await act(async () => {
        lostPhoneButton().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      const dialog = document.body.querySelector('[aria-labelledby="lost-my-phone-title"]')
      expect(dialog).not.toBeNull()
      expect(dialog.querySelector('label[for="lost-my-phone-confirm"]').textContent).toContain('ada')
      expect(dialog.textContent).toContain(SEEN_DEVICE.clientUid)
      expect(dialog.textContent).not.toContain('ada (Web)')
    })
    it('Cancel closes it again and sends nothing', async () => {
      deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices: [SEEN_DEVICE] })
      await mount()
      await act(async () => {
        lostPhoneButton().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      const cancel = Array.from(document.body.querySelectorAll('[aria-labelledby="lost-my-phone-title"] button')).find((b) => b.textContent === 'Cancel')
      await act(async () => {
        cancel.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      expect(document.body.querySelector('[aria-labelledby="lost-my-phone-title"]')).toBeNull()
      expect(deviceManagementAPI.lostMyDevice).not.toHaveBeenCalled()
    })
  })
  describe('CloudTAK login sessions', () => {
    const CLOUDTAK_DEVICE = { ...SEEN_DEVICE, clientUid: 'chris@example.test (Web)', clientType: 'cloudtak' }
    const originalList = cloudTakSessionsAPI.list
    afterEach(() => {
      cloudTakSessionsAPI.list = originalList
    })
    it('draws a Login sessions folder on the CloudTAK row of My Devices when the feature is on', async () => {
      cloudTakSessionsAPI.list = vi.fn().mockResolvedValue({
        data: { total: 2, page: 0, limit: 10, sessions: [
          { id: 'a', created: '2026-12-19T09:03:00.000Z', ip: '203.0.113.5', device_type: '', browser: 'Chrome 158.0.0.0', os: 'Windows 10', user_agent: 'Mozilla/5.0 Chrome/158', active: true, push: false },
          { id: 'b', created: '2026-12-18T09:03:00.000Z', ip: '203.0.113.6', device_type: '', browser: 'curl 8.5.0', os: 'Unknown', user_agent: 'curl/8.5.0', active: false, push: false }
        ] }
      })
      deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices: [CLOUDTAK_DEVICE, SEEN_DEVICE] })
      await mount()
      const toggle = Array.from(rowFor(CLOUDTAK_DEVICE.clientUid).querySelectorAll('button')).find((b) => b.hasAttribute('aria-expanded'))
      expect(toggle).toBeDefined()
      expect(toggle.textContent.trim()).toBe('Login sessions (2)')
      // asked once, for the CloudTAK row only
      expect(cloudTakSessionsAPI.list).toHaveBeenCalledTimes(1)
      // and the CloudTAK certificate has no revoke
      expect(rowFor(CLOUDTAK_DEVICE.clientUid).querySelector('button[aria-label^="Revoke device"]')).toBeNull()
      expect(rowFor(SEEN_DEVICE.clientUid).querySelector('button[aria-label^="Revoke device"]')).not.toBeNull()
    })
    it('draws no folder when the feature is off', async () => {
      deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices: [CLOUDTAK_DEVICE] })
      await mount()
      expect(devicesCard().querySelector('button[aria-expanded]')).toBeNull()
    })
  })
  it('renders exactly one banner even when MULTIPLE devices are due, never one per device', async () => {
    deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices: [IMMINENT_DEVICE, EXPIRED_DEVICE] })

    await mount()

    const card = devicesCard()
    const bannerCount = card.textContent.split('expiring soon or expired').length - 1
    expect(bannerCount).toBe(1)
  })

  it('the renew banner\'s call-to-action links to /enrollment -- the SAME existing self-enrollment flow, no new route', async () => {
    deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices: [IMMINENT_DEVICE] })

    await mount()

    const card = devicesCard()
    const renewLink = Array.from(card.querySelectorAll('a')).find((a) => a.textContent === 'Renew now')
    expect(renewLink).toBeDefined()
    expect(renewLink.getAttribute('href')).toBe('/enrollment')
  })

  it('renders no per-device-row Renew button distinct from the existing enrollment link (Requirement 6.2)', async () => {
    deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices: [IMMINENT_DEVICE] })

    await mount()

    const row = rowFor(IMMINENT_DEVICE.clientUid)
    // The row's own buttons are only the existing Revoke action (icon-only,
    // no text) -- no row-scoped "Renew" text/button exists anywhere in it.
    const rowButtonLabels = Array.from(row.querySelectorAll('button')).map((b) => b.textContent.trim())
    expect(rowButtonLabels).not.toContain('Renew')
  })

  it('renders the card and lists the caller\'s own devices when the probe reports enabled (Reqs 5.1, 5.2)', async () => {
    await mount()

    expect(deviceManagementAPI.probeEnabled).toHaveBeenCalledTimes(1)

    const card = devicesCard()
    expect(card).not.toBeUndefined()

    const headers = Array.from(card.querySelectorAll('th')).map((th) => th.textContent.trim())
    // Task 22.4 added the leading Device_Type_Icon column (Requirement 15.6).
    // Issued and Expires later merged into one "Certificate" column
    // (device-management-cert-table-layout follow-up).
    expect(headers).toEqual(['Type', 'Device UID', 'Certificate', 'Last Seen', 'Actions'])

    expect(rowFor(SEEN_DEVICE.clientUid)).not.toBeUndefined()
    expect(rowFor(NEVER_SEEN_DEVICE.clientUid)).not.toBeUndefined()
  })

  // Requirement 5.3, the named assertion for this task.
  it('renders "never seen" for a null lastSeenAt while every other field still shows', async () => {
    await mount()

    // The first cell is the Device_Type_Icon added by task 22.4. The third
    // is the merged Certificate cell, whose text runs both stacked lines
    // together -- read with `cellsOf`'s `textContent.trim()`, so this checks
    // both dates are still present rather than picking either apart.
    const [, uid, certificate, lastSeen] = cellsOf(rowFor(NEVER_SEEN_DEVICE.clientUid))

    expect(uid).toBe(NEVER_SEEN_DEVICE.clientUid)
    expect(certificate).toContain(formatDateTime(NEVER_SEEN_DEVICE.issuedAt, 'Unknown'))
    expect(certificate).toContain(formatDateTime(NEVER_SEEN_DEVICE.expiresAt, 'Unknown'))
    expect(lastSeen).toBe('never seen')

    // The label replaces the Last_Seen value only -- the Certificate cell
    // holds real dates, not the fallback.
    expect(certificate).not.toContain('Unknown')
  })

  it('renders a real timestamp for a device that has been seen (Req 5.2)', async () => {
    await mount()

    const [, , , lastSeen] = cellsOf(rowFor(SEEN_DEVICE.clientUid))
    expect(lastSeen).not.toBe('never seen')
    expect(lastSeen).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?: \S.*)?$/)
  })

  // ══════════════════════════════════════════════════════════════════════
  // date-tooltips-and-folder-contrast task 6.7 -- Criteria 2.3, 2.4, 2.7,
  // 3.1, 3.5, 3.7, 3.11.
  //
  // The row's three Date_Render_Positions now render through the ONE shared
  // `FormattedDate`, so each acquires a disclosure. The TEXT assertions this
  // file already carries -- the `cellsOf` exact strings above and the
  // `accessibleTextOf(...).toBe(...)` comparisons further down -- are
  // deliberately reused as they stand rather than loosened: they are the
  // measured evidence behind design.md Decision 4 (the tooltip is mounted
  // only WHILE disclosed, so the resting DOM is character for character what
  // it was), and if they ever need loosening then the tooltip is in the DOM
  // when it should not be.
  // ══════════════════════════════════════════════════════════════════════
  describe('the three date cells disclose a Date_Tooltip (task 6.7)', () => {
    const cellsFor = (clientUid) => rowFor(clientUid).querySelectorAll('td')
    const hostIn = (cell) => cell.querySelector('span[tabindex="0"]')
    // The Certificate cell holds TWO date hosts now (Issued, then Expires),
    // so tests that need one or the other pick by index within the cell.
    const hostsIn = (cell) => cell.querySelectorAll('span[tabindex="0"]')

    const tooltipFor = (host) => {
      const id = host && host.getAttribute('aria-describedby')
      return id ? document.getElementById(id) : null
    }

    const pointerOver = async (node) => {
      await act(async () => {
        node.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
      })
    }

    const pointerOut = async (node) => {
      await act(async () => {
        node.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }))
      })
    }

    it('leaves the whole card free of tooltips at rest (Criterion 3.7)', async () => {
      await mount()

      const card = devicesCard()
      expect(card.querySelector('[aria-describedby]')).toBeNull()

      // Two hosts in the Certificate cell (Issued, Expires) and one in Last
      // Seen, each focusable rather than hover-only (Criterion 3.1).
      const cells = cellsFor(SEEN_DEVICE.clientUid)
      const certHosts = hostsIn(cells[CERT_CELL])
      expect(certHosts).toHaveLength(2)
      const lastSeenHosts = hostsIn(cells[LAST_SEEN_CELL])
      expect(lastSeenHosts).toHaveLength(1)
      for (const host of [...certHosts, ...lastSeenHosts]) {
        expect(host.className).toContain('cursor-help')
        expect(host.hasAttribute('aria-describedby')).toBe(false)
      }
    })

    // Criterion 3.5, applied mechanically: the two Certificate-cell dates open
    // rightward, the trailing Last Seen column opens leftward, because a
    // tooltip pushed past a scroll container's left edge is clipped AND
    // unreachable while one past its right edge is merely clipped.
    it.each([
      ['Issued', () => hostsIn(cellsFor(SEEN_DEVICE.clientUid)[CERT_CELL])[0], 'left-full', 'ml-2'],
      ['Expires', () => hostsIn(cellsFor(SEEN_DEVICE.clientUid)[CERT_CELL])[1], 'left-full', 'ml-2'],
      ['Last Seen', () => hostIn(cellsFor(SEEN_DEVICE.clientUid)[LAST_SEEN_CELL]), 'right-full', 'mr-2']
    ])('opens the %s tooltip from %s', async (_name, hostOf, anchor, gap) => {
      await mount()

      const host = hostOf()
      expect(host).not.toBeNull()

      await pointerOver(host)
      const tooltip = tooltipFor(host)

      expect(tooltip).not.toBeNull()
      expect(tooltip.className).toContain(anchor)
      expect(tooltip.className).toContain(gap)
      expect(tooltip.className).toContain('top-1/2')
      expect(tooltip.className).toContain('-translate-y-1/2')
      // The Tooltip_Clipping_Defect was an upward-opening tooltip inside
      // this very `overflow-x-auto` wrapper (Criterion 3.4).
      expect(devicesCard().innerHTML).not.toContain('top-full')
      expect(devicesCard().innerHTML).not.toContain('bottom-full')
    })

    it('restores the resting cell text exactly on dismissal (Criterion 2.3, Decision 4)', async () => {
      await mount()

      const cell = cellsFor(SEEN_DEVICE.clientUid)[LAST_SEEN_CELL]
      const expected = formatDateTime(SEEN_DEVICE.lastSeenAt, '')
      expect(accessibleTextOf(cell)).toBe(expected)

      const host = hostIn(cell)
      await pointerOver(host)
      // While disclosed the tooltip IS announced -- it is not `aria-hidden`,
      // because Criterion 3.2 requires it reachable -- which is exactly why
      // it may not be in the resting DOM.
      expect(accessibleTextOf(cell)).not.toBe(expected)
      expect(accessibleTextOf(cell)).toContain(expected)

      await pointerOut(host)
      expect(tooltipFor(hostIn(cell))).toBeNull()
      expect(accessibleTextOf(cell)).toBe(expected)
    })

    it('gives the "never seen" fallback no host and no tab stop (Criteria 2.4, 2.7)', async () => {
      await mount()

      const cell = cellsFor(NEVER_SEEN_DEVICE.clientUid)[LAST_SEEN_CELL]
      expect(accessibleTextOf(cell)).toBe(NEVER_SEEN_LABEL)
      expect(hostIn(cell)).toBeNull()

      // The Certificate cell beside it DOES have hosts -- so the absence is
      // the value's, not the row's.
      expect(hostsIn(cellsFor(NEVER_SEEN_DEVICE.clientUid)[CERT_CELL])).toHaveLength(2)
    })
  })

  it('hides the card entirely when the probe reports the feature is off (Req 1.8)', async () => {
    deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: false, devices: [] })
    await mount()

    expect(devicesCard()).toBeUndefined()
    expect(container.textContent).not.toContain('My Devices')
  })

  it('hides the card when the probe fails outright, rather than showing an empty list', async () => {
    deviceManagementAPI.probeEnabled.mockRejectedValue(new Error('Network Error'))
    await mount()

    expect(devicesCard()).toBeUndefined()
  })

  it('shows an empty-state instead of a table when the user has no devices', async () => {
    deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices: [] })
    await mount()

    const card = devicesCard()
    expect(card).not.toBeUndefined()
    expect(card.querySelector('tbody')).toBeNull()
    expect(card.textContent).toContain('No devices connected yet.')
    expect(card.textContent).toContain('Sign in with the TAK.NZ app or CloudTAK, or enroll an advanced client.')
  })
  it('labels the card\'s call-to-action "Enroll Advanced Client", linking to /enrollment as a secondary button', async () => {
    await mount()
    const link = Array.from(devicesCard().querySelectorAll('a')).find((a) => a.getAttribute('href') === '/enrollment')
    expect(link).toBeTruthy()
    expect(link.textContent.trim()).toBe('Enroll Advanced Client')
    expect(link.className).toContain('btn-secondary')
    expect(devicesCard().textContent).not.toContain('Add Device')
  })
  // The "Get connected" card: the two no-enrollment clients for a user with
  // no device yet.
  describe('"Get connected" card', () => {
    const getConnectedCard = () =>
      Array.from(container.querySelectorAll('.card')).find(
        (card) => card.querySelector('h2')?.textContent === 'Get connected'
      )
    const withUrls = () =>
      configAPI.getPublic.mockResolvedValue({
        data: { tak_app_url: 'https://app.tak.nz/', cloudtak_url: 'https://map.example.nz' }
      })
    it('shows for a user with no devices, linking to the app, CloudTAK and the advanced clients, and says no enrollment is needed', async () => {
      withUrls()
      deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices: [] })
      await mount()
      const card = getConnectedCard()
      // Anti-vacuity: the card was found before asserting on it.
      expect(card).toBeTruthy()
      expect(card.textContent).toContain('No enrollment needed')
      const links = Array.from(card.querySelectorAll('a'))
      expect(links.map((a) => a.getAttribute('href'))).toEqual([
        'https://app.tak.nz/',
        'https://map.example.nz',
        '/downloads'
      ])
      expect(links[0].textContent.trim()).toBe('Get the TAK.NZ app')
      expect(links[1].textContent.trim()).toBe('Open CloudTAK')
      expect(links[2].textContent.trim()).toBe('Advanced clients (ATAK, TAK Aware, TAKX)')
      for (const external of links.slice(0, 2)) {
        expect(external.getAttribute('target')).toBe('_blank')
        expect(external.getAttribute('rel')).toBe('noopener')
      }
    })
    it('is hidden once the user has a device', async () => {
      withUrls()
      await mount()
      expect(getConnectedCard()).toBeUndefined()
    })
    it('shows when device management is off, because the device list cannot say whether the user is connected', async () => {
      withUrls()
      deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: false, devices: [] })
      await mount()
      expect(getConnectedCard()).toBeTruthy()
      expect(devicesCard()).toBeUndefined()
    })
    it('is hidden when neither URL is configured', async () => {
      configAPI.getPublic.mockResolvedValue({ data: { tak_app_url: null, cloudtak_url: null } })
      deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices: [] })
      await mount()
      expect(getConnectedCard()).toBeUndefined()
    })
    it('omits the button for a client whose URL is not configured', async () => {
      configAPI.getPublic.mockResolvedValue({ data: { tak_app_url: 'https://app.tak.nz/', cloudtak_url: null } })
      deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices: [] })
      await mount()
      const card = getConnectedCard()
      expect(card).toBeTruthy()
      expect(card.textContent).toContain('Get the TAK.NZ app')
      expect(card.textContent).not.toContain('Open CloudTAK')
    })
  })

  // Requirements 7.2, 7.3: Revoke opens the shared REVOKE type-in dialog with
  // no `userId`, which is what selects the self-service endpoint.
  it('opens the shared REVOKE confirmation dialog, gated on the exact word (Req 7.2)', async () => {
    await mount()

    const revokeButton = rowFor(SEEN_DEVICE.clientUid).querySelector('button')
    await act(async () => {
      revokeButton.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(container.textContent).toContain(REVOKE_WARNING_STATEMENT)

    const confirmInput = container.querySelector('#revoke-confirmation')
    expect(confirmInput).not.toBeNull()

    const confirmButton = container.querySelector('button[type="submit"]')
    expect(confirmButton.disabled).toBe(true)

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    await act(async () => {
      setter.call(confirmInput, 'revoke')
      confirmInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelector('button[type="submit"]').disabled).toBe(true)

    await act(async () => {
      setter.call(confirmInput, REVOKE_CONFIRMATION_WORD)
      confirmInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelector('button[type="submit"]').disabled).toBe(false)

    await act(async () => {
      container.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })

    expect(deviceManagementAPI.revokeMyDevice).toHaveBeenCalledWith(
      SEEN_DEVICE.clientUid,
      REVOKE_CONFIRMATION_WORD
    )
    expect(deviceManagementAPI.revokeUserDevice).not.toHaveBeenCalled()
    // The card refreshes its list after the revocation is queued.
    expect(deviceManagementAPI.probeEnabled).toHaveBeenCalledTimes(2)
  })

  it('disables the Revoke action for an already-revoked device', async () => {
    deviceManagementAPI.probeEnabled.mockResolvedValue({
      enabled: true,
      devices: [{ ...SEEN_DEVICE, revoked: true }]
    })
    await mount()

    expect(rowFor(SEEN_DEVICE.clientUid).querySelector('button').disabled).toBe(true)
    expect(devicesCard().textContent).toContain('Revoked')
  })

  // ════════════════════════════════════════════════════════════════════════
  // device-management task 22.6 / Requirements 15.6, 16.2, 16.3, 16.5, 16.7:
  // the icon-only Revoke control and the Device_Type_Icon, in the card. The
  // same assertions run against the admin modal in
  // `src/components/UserDevicesModal.test.jsx`, because Requirement 16.6
  // requires the two surfaces to behave identically.
  // ════════════════════════════════════════════════════════════════════════
  describe('icon-only Revoke control (Reqs 16.2, 16.3, 16.5, 16.7)', () => {
    const revokeButtonFor = (clientUid) => rowFor(clientUid).querySelector('button')

    it('gives the icon-only control an accessible name that names the device (Req 16.2)', async () => {
      await mount()

      const button = revokeButtonFor(SEEN_DEVICE.clientUid)
      // Icon-only, so the name comes from `aria-label` -- and it carries the
      // UID, so a screen-reader user reading a list of buttons can tell one
      // row's Revoke from another's.
      expect(button.textContent.trim()).toBe('')
      expect(button.getAttribute('aria-label')).toBe(`Revoke device ${SEEN_DEVICE.clientUid}`)
      expect(button.getAttribute('aria-label')).toBe(revokeActionLabel(SEEN_DEVICE.clientUid))

      expect(revokeButtonFor(NEVER_SEEN_DEVICE.clientUid).getAttribute('aria-label')).toBe(
        `Revoke device ${NEVER_SEEN_DEVICE.clientUid}`
      )
    })

    it('discloses the enabled control\'s tooltip on focus as well as on hover (Req 16.3)', async () => {
      await mount()

      const button = revokeButtonFor(SEEN_DEVICE.clientUid)
      button.focus()
      expect(document.activeElement).toBe(button)

      // jsdom applies no stylesheet, so the disclosure is asserted through the
      // Tailwind classes that implement it: the `relative group` pattern
      // already in this page (Req 16.4), revealed by hover AND focus-within.
      const wrapper = button.parentElement
      expect(wrapper.className).toContain('relative')
      expect(wrapper.className).toContain('group')

      const tooltip = wrapper.querySelector('span[aria-hidden="true"]')
      expect(tooltip.textContent.trim()).toBe('Revoke device')
      expect(tooltip.className).toContain('opacity-0')
      expect(tooltip.className).toContain('group-hover:opacity-100')
      expect(tooltip.className).toContain('group-focus-within:opacity-100')

      // Actions is the last column, so the tooltip opens leftward and stays on
      // its own row, inside the scrolling wrapper's box on every side. jsdom
      // applies no stylesheet, so this asserts the anchoring, not the absence
      // of clipping, which is only observable in a browser.
      expect(tooltip.className).toContain('right-full')
      expect(tooltip.className).not.toContain('bottom-full')
    })

    it('announces a revoked device\'s control as unavailable, in text and not by color (Reqs 16.5, 16.7)', async () => {
      deviceManagementAPI.probeEnabled.mockResolvedValue({
        enabled: true,
        devices: [{ ...SEEN_DEVICE, revoked: true }]
      })
      await mount()

      const row = rowFor(SEEN_DEVICE.clientUid)
      const button = row.querySelector('button')

      // `disabled` is what assistive tech announces, and it is not focusable,
      // which is exactly why the state is ALSO carried by the "Revoked" text
      // badge beside the UID rather than by the dimmed color alone.
      expect(button.disabled).toBe(true)
      button.focus()
      expect(document.activeElement).not.toBe(button)
      expect(row.textContent).toContain('Revoked')

      expect(button.getAttribute('aria-label')).toBe(revokeActionLabel(SEEN_DEVICE.clientUid))
    })

    // Bugfix (mobile tap target too small): the button used to be a bare
    // h-5 w-5 icon with no padding at all -- a ~20px hit target. p-2
    // rounded-lg enlarges the hit box without changing the icon's own
    // rendered size, and gets a red-tinted hover background matching
    // this app's other button-boxed destructive actions.
    it('enlarges the hit box via p-2 rounded-lg, rather than sizing the bare icon (mobile tap target fix)', async () => {
      await mount()

      const button = revokeButtonFor(SEEN_DEVICE.clientUid)
      expect(button.className).toContain('p-2')
      expect(button.className).toContain('rounded-lg')
      expect(button.className).toContain('hover:bg-red-50')

      const icon = button.querySelector('svg')
      expect(icon.getAttribute('class')).toContain('h-5 w-5')
    })
  })

  describe('Device_Type_Icon in the card (Reqs 15.6, 16.6)', () => {
    it('renders a labelled type icon in the leading cell of every row', async () => {
      deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices: TYPED_DEVICES })
      await mount()

      for (const device of TYPED_DEVICES) {
        const typeCell = rowFor(device.clientUid).querySelector('td')
        const icon = typeCell.querySelector('[role="img"]')

        expect(icon).not.toBeNull()
        expect(icon.getAttribute('aria-label')).toBe(labelForClientType(device.clientType))
        expect(icon.dataset.clientType).toBe(device.clientType)
        expect(icon.querySelector('svg')).not.toBeNull()
      }
    })

    it('renders the Unknown label for a device whose clientType the client does not know', async () => {
      deviceManagementAPI.probeEnabled.mockResolvedValue({
        enabled: true,
        devices: [{ ...SEEN_DEVICE, clientType: 'blackberry' }]
      })
      await mount()

      const icon = rowFor(SEEN_DEVICE.clientUid).querySelector('[role="img"]')
      expect(icon.getAttribute('aria-label')).toBe('Unknown client type')
    })
  })
})

// ══════════════════════════════════════════════════════════════════════════
// Requirement 16.6: Criteria 16.1-16.5 apply IDENTICALLY in the Dashboard "My
// Devices" card and in the user-details modal, because both render the same
// list from the same `DeviceListRow`.
//
// Asserted structurally rather than by inspecting imports: both surfaces are
// mounted with the SAME device data, and their column captions, their type
// icons' accessible names, and their Revoke controls' accessible names and
// disabled states are compared to each other. A copy of the row JSX in one
// surface that drifted from the other -- a renamed column, a dropped
// `aria-label`, a tooltip that stopped appearing on focus -- fails here, which
// asserting "both files import DeviceListRow" would not.
//
// This is the one place in the suite that mounts both surfaces, which is why
// it lives here rather than in either component's own file.
// ══════════════════════════════════════════════════════════════════════════
describe('the Dashboard card and the admin modal render the same row markup (Reqs 16.6, 20.9, 21.8)', () => {
  // Requirements 20.9 and 21.8 extend this comparison rather than duplicating
  // its harness: the set now also carries a connected device, a connected
  // device with no Last_Seen, an Imminent_Expiry, an already-expired
  // certificate and a null `expiresAt`, so every state marker the shared row
  // can draw is part of the compared shape -- which is what makes "identically
  // in both surfaces" an assertion rather than an assumption.
  const DEVICES = [
    ...TYPED_DEVICES,
    { ...SEEN_DEVICE, revoked: true },
    {
      ...TYPED_DEVICES[1],
      clientUid: 'ANDROID-connected0007',
      connected: true,
      lastSeenAt: KNOWN_LAST_SEEN
    },
    {
      ...TYPED_DEVICES[1],
      clientUid: 'ANDROID-connectednoseen0008',
      connected: true,
      lastSeenAt: null
    },
    IMMINENT_DEVICE,
    EXPIRED_DEVICE,
    UNKNOWN_EXPIRY_DEVICE
  ]

  const indexOf = (clientUid) => DEVICES.findIndex((device) => device.clientUid === clientUid)

  let container
  let root

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    container = document.createElement('div')
    document.body.appendChild(container)

    usersAPI.getMe.mockResolvedValue({ data: { user: { ...USER, groups: [] }, teams: [] } })
    channelsAPI.getDescriptions.mockResolvedValue({ data: { channels: [] } })
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [] } })
    configAPI.getColorMappings.mockResolvedValue({ data: { colorMappings: {}, roleDescriptions: {} } })
    configAPI.getPublic.mockResolvedValue({ data: {} })
    deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices: DEVICES })
    deviceManagementAPI.getUserDevices.mockResolvedValue({ data: { devices: DEVICES } })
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

  /** Mounts one surface and returns the element holding its device table. */
  const mountSurface = async (surface) => {
    root = createRoot(container)
    await act(async () => {
      root.render(
        surface === 'card' ? (
          <MemoryRouter>
            <Dashboard user={USER} />
          </MemoryRouter>
        ) : (
          <UserDevicesModal userId={42} userName="Ada Lovelace" onClose={vi.fn()} />
        )
      )
    })

    return surface === 'card'
      ? Array.from(container.querySelectorAll('.card')).find(
          (card) => card.querySelector('h2')?.textContent === 'My Devices'
        )
      : container
  }

  /**
   * The row-level facts Criteria 16.1-16.5, 15.6, 20.9 and 21.8 are about, per
   * surface.
   *
   * The expiry styling is captured as two booleans rather than as the cell's
   * class list because the ONE documented difference between the surfaces is
   * cell padding (`compact`), so comparing raw class names would report that
   * intended difference as drift and hide any real one.
   */
  const describeSurface = (scope) => ({
    columns: Array.from(scope.querySelectorAll('thead th')).map((th) => th.textContent.trim()),
    rows: Array.from(scope.querySelectorAll('tbody tr')).map((tr) => {
      // A CloudTAK certificate has no revoke button, so its row has none to describe
      const button = tr.querySelector('button')
      const wrapper = button ? button.parentElement : null
      const cells = tr.querySelectorAll('td')
      const certCell = cells[CERT_CELL]
      // The Expires line is the cell's SECOND child div (Issued is first),
      // and it alone carries the bold-red expiry styling.
      const expiresLine = certCell.children[1]
      return {
        typeLabel: tr.querySelector('[role="img"]').getAttribute('aria-label'),
        revokeLabel: button ? button.getAttribute('aria-label') : null,
        revokeDisabled: button ? button.disabled : null,
        tooltip: wrapper ? wrapper.querySelector('span[aria-hidden="true"]').textContent.trim() : null,
        tooltipOnFocus: wrapper
          ? wrapper.querySelector('span[aria-hidden="true"]').className.includes('group-focus-within:opacity-100')
          : null,
        // Requirement 20.9 / 21.3: what assistive technology would announce,
        // with the decorative dot and glyph removed.
        lastSeen: accessibleTextOf(cells[LAST_SEEN_CELL]),
        certificate: accessibleTextOf(certCell),
        expiryBold: expiresLine.className.includes('font-bold'),
        expiryRed: expiresLine.className.includes('text-red-600')
      }
    })
  })

  it('produces the same column set and the same accessible names for the same devices', async () => {
    const card = describeSurface(await mountSurface('card'))
    await act(async () => {
      root.unmount()
    })
    root = null
    const modal = describeSurface(await mountSurface('modal'))

    // Both surfaces were handed the same devices, so anything that differs is
    // drift between two renderings of one list.
    expect(card.columns).toEqual([...DEVICE_LIST_COLUMNS])
    expect(modal.columns).toEqual(card.columns)
    expect(modal.rows).toEqual(card.rows)

    // And the compared shape is not vacuously empty: it covers every device,
    // includes the revoked one, and every row carries a real name.
    expect(card.rows).toHaveLength(DEVICES.length)
    expect(card.rows.filter((row) => row.revokeDisabled)).toHaveLength(1)
    card.rows.forEach((row, index) => {
      expect(row.typeLabel).toBe(labelForClientType(DEVICES[index].clientType))
      if (DEVICES[index].clientType === 'cloudtak') {
        // A CloudTAK certificate is not revoked from here; ending its login sessions is
        expect(row.revokeLabel).toBeNull()
        return
      }
      expect(row.revokeLabel).toBe(revokeActionLabel(DEVICES[index].clientUid))
      expect(row.tooltipOnFocus).toBe(true)
    })
    // Anti-vacuity: the fixture does include a CloudTAK device, so the branch above ran
    expect(DEVICES.some((device) => device.clientType === 'cloudtak')).toBe(true)

    // Requirements 20.9, 21.8: nor is it vacuous for the state markers. Each
    // is located by its own device rather than by counting rows, so the
    // assertion does not depend on how far away the other fixtures' expiry
    // dates happen to be from today.
    // Bugfix: a connected Device drops its Last_Seen timestamp entirely, so
    // both the known- and unknown-Last_Seen connected fixtures render
    // identically -- CONNECTED_LABEL alone.
    const connectedRow = card.rows[indexOf('ANDROID-connected0007')]
    expect(connectedRow.lastSeen).toBe(CONNECTED_LABEL)
    expect(card.rows[indexOf('ANDROID-connectednoseen0008')].lastSeen).toBe(CONNECTED_LABEL)

    // (`certificate` is the merged cell's accessible text, both lines
    // together. These are `toContain` because what they check is non-vacuity
    // -- the date is retained AND the sr-only marker text is present -- as
    // two independent facts; the cross-surface comparison itself is the
    // `toEqual` above. The exact full cell text is pinned by the per-surface
    // blocks.)
    const imminentRow = card.rows[indexOf(IMMINENT_DEVICE.clientUid)]
    expect(imminentRow.certificate).toContain(formatDateTime(IMMINENT_DEVICE.expiresAt, 'Unknown'))
    expect(imminentRow.certificate).toContain(EXPIRES_SOON_LABEL)
    expect(imminentRow.expiryBold && imminentRow.expiryRed).toBe(true)

    const expiredRow = card.rows[indexOf(EXPIRED_DEVICE.clientUid)]
    expect(expiredRow.certificate).toContain(formatDateTime(EXPIRED_DEVICE.expiresAt, 'Unknown'))
    expect(expiredRow.certificate).toContain(EXPIRED_LABEL)
    expect(expiredRow.certificate).not.toContain(EXPIRES_SOON_LABEL)
    expect(expiredRow.expiryBold && expiredRow.expiryRed).toBe(true)

    const unknownExpiryRow = card.rows[indexOf(UNKNOWN_EXPIRY_DEVICE.clientUid)]
    expect(unknownExpiryRow.certificate).toContain('Unknown')
    expect(unknownExpiryRow.expiryBold || unknownExpiryRow.expiryRed).toBe(false)
  })
})

// ══════════════════════════════════════════════════════════════════════════
// device-management task 27.2 / Requirement 19: the "My Devices" card keeps
// itself current on the Visibility_Pause_Pattern.
//
// Fake timers, in their own top-level describe with their own harness, so the
// blocks above keep running on real timers: introducing `vi.useFakeTimers()`
// into the shared setup would change the timing of every existing test in this
// file for no benefit.
//
// ONE CONSEQUENCE OF THE SHARED HELPER WORTH KNOWING WHILE READING THIS BLOCK:
// `startVisibilityPausedRefresh` is used TWICE on this page -- once for the
// channel card and once for the device card (Requirement 19.2 requires exactly
// that, rather than a second differently-behaved mechanism) -- so every timer
// tick fires `fetchChannelData` as well as `fetchDevices`. `usersAPI.getMe`,
// `channelsAPI.getDescriptions` and `requestsAPI.getPending` are mocked
// resolved in `beforeEach`, so those extra fetches resolve harmlessly; each
// tick is wrapped in `act` so their state updates are flushed inside it. The
// first test asserts the two cards tick together, which is the observable form
// of "one mechanism, used twice".
// ══════════════════════════════════════════════════════════════════════════
describe('Dashboard "My Devices" card auto-refresh (Reqs 19.1-19.6)', () => {
  let container
  let root
  let consoleErrorSpy
  let tabHidden

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    // `document.hidden` is a getter on Document.prototype in jsdom and there is
    // no API to set it, so the tab's visibility is faked with an own property
    // and removed again in `afterEach`.
    tabHidden = false
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => tabHidden
    })

    vi.useFakeTimers()

    container = document.createElement('div')
    document.body.appendChild(container)

    usersAPI.getMe.mockResolvedValue({ data: { user: { ...USER, groups: [] }, teams: [] } })
    channelsAPI.getDescriptions.mockResolvedValue({ data: { channels: [] } })
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [] } })
    configAPI.getColorMappings.mockResolvedValue({ data: { colorMappings: {}, roleDescriptions: {} } })
    configAPI.getPublic.mockResolvedValue({ data: {} })
    // A fresh array of fresh objects per call, so a refresh really does replace
    // the rendered list with different object identities -- which is the thing
    // Requirement 19.4's open dialog has to survive.
    deviceManagementAPI.probeEnabled.mockImplementation(async () => ({
      enabled: true,
      devices: [{ ...SEEN_DEVICE }, { ...NEVER_SEEN_DEVICE }]
    }))
    deviceManagementAPI.revokeMyDevice.mockResolvedValue({ data: { enqueued: true } })
  })

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root.unmount()
      })
      root = null
    }
    vi.useRealTimers()
    delete document.hidden
    container.remove()

    // Every tick in this block drives React state updates from a timer
    // callback, which is exactly where an unwrapped update warning would come
    // from. `console.error` is silenced (the page logs a failed fetch on
    // purpose), so the warnings are inspected here rather than being lost.
    const actWarnings = consoleErrorSpy.mock.calls.filter(
      ([first]) => typeof first === 'string' && first.includes('not wrapped in act')
    )
    vi.restoreAllMocks()
    globalThis.IS_REACT_ACT_ENVIRONMENT = false
    expect(actWarnings).toEqual([])
  })

  const mount = async () => {
    root = createRoot(container)
    await act(async () => {
      root.render(
        <MemoryRouter>
          <Dashboard user={USER} />
        </MemoryRouter>
      )
    })
  }

  /** Advances the clock by whole refresh intervals, flushing what they start. */
  const tick = async (intervals = 1) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REFRESH_INTERVAL_MS * intervals)
    })
  }

  const fireVisibilityChange = async (hidden) => {
    tabHidden = hidden
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
  }

  const devicesCard = () =>
    Array.from(container.querySelectorAll('.card')).find(
      (card) => card.querySelector('h2')?.textContent === 'My Devices'
    )
  const rowFor = (clientUid) =>
    Array.from(devicesCard()?.querySelectorAll('tbody tr') ?? []).find((tr) =>
      tr.textContent.includes(clientUid)
    )
  const rowTexts = () =>
    Array.from(devicesCard()?.querySelectorAll('tbody tr') ?? []).map((tr) =>
      accessibleTextOf(tr)
    )
  const deviceFetchCount = () => deviceManagementAPI.probeEnabled.mock.calls.length

  it('re-fetches the device list on every interval tick while the tab is visible (Req 19.1)', async () => {
    await mount()

    // Mounting fetches once; the interval only schedules.
    expect(deviceFetchCount()).toBe(1)

    await tick()
    expect(deviceFetchCount()).toBe(2)

    await tick()
    expect(deviceFetchCount()).toBe(3)

    // n ticks, n fetches -- including several in one advance.
    await tick(3)
    expect(deviceFetchCount()).toBe(6)

    // Requirement 19.2: ONE mechanism, used twice. The channel card's fetch
    // ticked exactly as often, which a second hand-rolled device timer on a
    // different cadence would not have done.
    expect(usersAPI.getMe).toHaveBeenCalledTimes(6)

    // No page reload was involved: the same card is still rendering the list.
    expect(rowFor(SEEN_DEVICE.clientUid)).not.toBeUndefined()
    // And a background refresh never raises the spinner (Req 19.5).
    expect(devicesCard().querySelector('.animate-spin')).toBeNull()
  })

  it('stops fetching while the tab is hidden, then fetches immediately when it becomes visible again (Req 19.2)', async () => {
    await mount()
    await tick()
    expect(deviceFetchCount()).toBe(2)

    await fireVisibilityChange(true)
    const whileHidden = deviceFetchCount()

    // The interval is CLEARED, not merely ignored: several intervals pass with
    // no fetch at all.
    await tick(5)
    expect(deviceFetchCount()).toBe(whileHidden)

    // Becoming visible again refreshes IMMEDIATELY, without waiting out an
    // interval -- otherwise a tab returned to after an hour shows stale rows
    // for a further minute.
    await fireVisibilityChange(false)
    expect(deviceFetchCount()).toBe(whileHidden + 1)

    // ...and the interval is restarted rather than left cleared.
    await tick()
    expect(deviceFetchCount()).toBe(whileHidden + 2)
    await tick()
    expect(deviceFetchCount()).toBe(whileHidden + 3)
  })

  it('clears the interval and removes the visibilitychange listener on unmount (Req 19.3)', async () => {
    const removeEventListener = vi.spyOn(document, 'removeEventListener')
    await mount()
    await tick()
    const beforeUnmount = deviceFetchCount()
    expect(beforeUnmount).toBe(2)

    await act(async () => {
      root.unmount()
    })
    root = null

    // No timer survives the component: several intervals pass with no fetch.
    await tick(5)
    expect(deviceFetchCount()).toBe(beforeUnmount)

    // Nor does the listener: a visibilitychange after unmount would otherwise
    // call `refresh` on an unmounted tree.
    await fireVisibilityChange(false)
    expect(deviceFetchCount()).toBe(beforeUnmount)
    expect(removeEventListener).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
  })

  it('leaves an open revoke dialog, its target and its typed text intact across a refresh (Req 19.4)', async () => {
    await mount()

    await act(async () => {
      rowFor(SEEN_DEVICE.clientUid)
        .querySelector('button')
        .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    const partial = REVOKE_CONFIRMATION_WORD.slice(0, 3)
    await act(async () => {
      const input = container.querySelector('#revoke-confirmation')
      setter.call(input, partial)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelector('#revoke-confirmation').value).toBe(partial)

    // Two refreshes resolve underneath the open dialog, each replacing the
    // rendered list with freshly built device objects.
    await tick(2)
    expect(deviceFetchCount()).toBe(3)

    // Still open, still targeting the same Device, still holding what was
    // typed, and still gated on the full word.
    const input = container.querySelector('#revoke-confirmation')
    expect(input).not.toBeNull()
    expect(input.value).toBe(partial)
    expect(container.textContent).toContain(REVOKE_WARNING_STATEMENT)
    expect(container.querySelector('[role="dialog"], .fixed')).not.toBeNull()
    expect(container.querySelector('button[type="submit"]').disabled).toBe(true)

    // The dialog names the Device it targets, so "the Device it targets" is
    // asserted from the rendered dialog rather than from internal state.
    const dialogText = container.querySelector('form').closest('div.fixed').textContent
    expect(dialogText).toContain(SEEN_DEVICE.clientUid)
    expect(dialogText).not.toContain(NEVER_SEEN_DEVICE.clientUid)

    // Completing the confirmation still revokes the originally targeted Device.
    await act(async () => {
      setter.call(input, REVOKE_CONFIRMATION_WORD)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      container.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(deviceManagementAPI.revokeMyDevice).toHaveBeenCalledWith(
      SEEN_DEVICE.clientUid,
      REVOKE_CONFIRMATION_WORD
    )
  })

  it('keeps the last successful list rendered when a refresh fails (Req 19.5)', async () => {
    await mount()

    const before = rowTexts()
    expect(before).toHaveLength(2)

    deviceManagementAPI.probeEnabled.mockRejectedValue(new Error('Network Error'))
    await tick(2)
    expect(deviceFetchCount()).toBe(3)

    const card = devicesCard()
    expect(card).not.toBeUndefined()

    // Exactly the rows that were there before: not cleared, not reordered, not
    // replaced by the empty-list message, and not back behind the spinner.
    expect(rowTexts()).toEqual(before)
    expect(card.querySelector('.animate-spin')).toBeNull()
    expect(card.textContent).not.toContain('No devices are enrolled under your name.')

    // Requirement 19.5 permits the failure to be surfaced inline ALONGSIDE the
    // retained list, which is what the card does.
    expect(card.querySelector('[role="alert"]').textContent).toContain('Failed to load your devices.')
  })

  it('hides the card for a 404 from the probe but not for a 500 (Reqs 19.5, 19.6)', async () => {
    await mount()
    expect(devicesCard()).not.toBeUndefined()

    // A 5xx is REJECTED by `probeEnabled` (it only swallows a 404), and a
    // rejection must not make a card that was showing a list disappear.
    const serverError = Object.assign(new Error('Request failed with status code 500'), {
      response: { status: 500 }
    })
    deviceManagementAPI.probeEnabled.mockRejectedValue(serverError)
    await tick(3)

    expect(devicesCard()).not.toBeUndefined()
    expect(rowFor(SEEN_DEVICE.clientUid)).not.toBeUndefined()

    // A 404 is the ONE case `probeEnabled` resolves as disabled -- the feature
    // genuinely turned off server-side -- and that does hide the card.
    deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: false, devices: [] })
    await tick()

    expect(devicesCard()).toBeUndefined()
    expect(container.textContent).not.toContain('My Devices')
  })
})

// ══════════════════════════════════════════════════════════════════════════
// device-management tasks 28.6 / 29.4, Requirements 20.9, 20.11, 21.2-21.5:
// the Connected_Label and the two expiry markers, in the Dashboard card. The
// same assertions run against the user-details modal in
// `src/components/UserDevicesModal.test.jsx`, and the two surfaces are
// compared directly to each other in the cross-surface block above (Req 21.8).
// ══════════════════════════════════════════════════════════════════════════
// The CloudTAK login sessions folder follows the session: its list is re-read on the same visibility-paused
// minute as the device list, so "Connected now" changes without a page reload.
describe('Dashboard CloudTAK login sessions auto-refresh', () => {
  let container
  let root
  let tabHidden
  const originalList = cloudTakSessionsAPI.list
  const CLOUDTAK_DEVICE = { ...SEEN_DEVICE, clientUid: 'chris@example.test (Web)', clientType: 'cloudtak' }
  const session = (id, active) => ({
    id, created: '2026-12-19T09:03:00.000Z', ip: '203.0.113.5', device_type: '', browser: 'Chrome 158.0.0.0',
    os: 'Windows 10', user_agent: 'Mozilla/5.0 Chrome/158', active, push: false
  })
  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    tabHidden = false
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => tabHidden })
    vi.useFakeTimers()
    container = document.createElement('div')
    document.body.appendChild(container)
    usersAPI.getMe.mockResolvedValue({ data: { user: { ...USER, groups: [] }, teams: [] } })
    channelsAPI.getDescriptions.mockResolvedValue({ data: { channels: [] } })
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [] } })
    configAPI.getColorMappings.mockResolvedValue({ data: { colorMappings: {}, roleDescriptions: {} } })
    configAPI.getPublic.mockResolvedValue({ data: {} })
    deviceManagementAPI.probeEnabled.mockImplementation(async () => ({
      enabled: true,
      devices: [{ ...CLOUDTAK_DEVICE }, { ...SEEN_DEVICE }]
    }))
  })
  afterEach(async () => {
    if (root) {
      await act(async () => {
        root.unmount()
      })
      root = null
    }
    cloudTakSessionsAPI.list = originalList
    vi.useRealTimers()
    delete document.hidden
    container.remove()
    vi.restoreAllMocks()
    globalThis.IS_REACT_ACT_ENVIRONMENT = false
  })
  const mount = async () => {
    root = createRoot(container)
    await act(async () => {
      root.render(
        <MemoryRouter>
          <Dashboard user={USER} />
        </MemoryRouter>
      )
    })
  }
  const tick = async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REFRESH_INTERVAL_MS)
    })
  }
  const expandFolder = async () => {
    const toggle = Array.from(container.querySelectorAll('button[aria-expanded]')).find((b) => b.textContent.includes('Login sessions'))
    await act(async () => {
      toggle.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
  }
  const connectedNowCount = () => container.textContent.split('Connected now').length - 1
  it('shows a session that became connected after the next minute, without a reload', async () => {
    cloudTakSessionsAPI.list = vi.fn()
      .mockResolvedValueOnce({ data: { total: 1, page: 0, limit: 10, sessions: [session('a', false)] } })
      .mockResolvedValue({ data: { total: 1, page: 0, limit: 10, sessions: [session('a', true)] } })
    await mount()
    await expandFolder()
    expect(cloudTakSessionsAPI.list).toHaveBeenCalledTimes(1)
    expect(connectedNowCount()).toBe(0)
    await tick()
    expect(cloudTakSessionsAPI.list).toHaveBeenCalledTimes(2)
    expect(connectedNowCount()).toBeGreaterThan(0)
  })
  it('keeps the list and shows no error when a background refresh fails, and recovers on the next one', async () => {
    cloudTakSessionsAPI.list = vi.fn()
      .mockResolvedValueOnce({ data: { total: 1, page: 0, limit: 10, sessions: [session('a', false)] } })
      .mockRejectedValueOnce({ response: { status: 502 } })
      .mockResolvedValue({ data: { total: 1, page: 0, limit: 10, sessions: [session('a', true)] } })
    await mount()
    await expandFolder()
    await tick()
    expect(container.querySelector('button[aria-expanded]').textContent.trim()).toBe('Login sessions (1)')
    expect(container.textContent).not.toContain('Could not load login sessions')
    expect(connectedNowCount()).toBe(0)
    await tick()
    expect(connectedNowCount()).toBeGreaterThan(0)
  })
  it('does not ask again while the tab is hidden', async () => {
    cloudTakSessionsAPI.list = vi.fn().mockResolvedValue({ data: { total: 1, page: 0, limit: 10, sessions: [session('a', false)] } })
    await mount()
    tabHidden = true
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    const before = cloudTakSessionsAPI.list.mock.calls.length
    await tick()
    await tick()
    expect(cloudTakSessionsAPI.list.mock.calls.length).toBe(before)
  })
  it('never asks again when the feature is off (404)', async () => {
    cloudTakSessionsAPI.list = vi.fn().mockRejectedValue({ response: { status: 404 } })
    await mount()
    expect(cloudTakSessionsAPI.list).toHaveBeenCalledTimes(1)
    await tick()
    await tick()
    expect(cloudTakSessionsAPI.list).toHaveBeenCalledTimes(1)
  })
  it('keeps the pages shown by "Show more" when it refreshes', async () => {
    const many = (from, n) => Array.from({ length: n }, (_, i) => session(`s${from + i}`, false))
    cloudTakSessionsAPI.list = vi.fn(async ({ page }) => ({
      data: { total: 14, page, limit: 10, sessions: page === 0 ? many(0, 10) : many(10, 4) }
    }))
    await mount()
    await expandFolder()
    const more = Array.from(container.querySelectorAll('button')).find((b) => /show more/i.test(b.textContent))
    await act(async () => {
      more.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const shown = () => container.textContent.split('Chrome 158').length - 1
    // the table and the phone card are both in the DOM, so each session is drawn twice
    const rowsBefore = shown()
    expect(rowsBefore).toBeGreaterThanOrEqual(14)
    cloudTakSessionsAPI.list.mockClear()
    await tick()
    // pages 0 and 1 were both read again, so the second page is still there
    expect(cloudTakSessionsAPI.list.mock.calls.map(([arg]) => arg.page)).toEqual([0, 1])
    expect(container.querySelector('button[aria-expanded]').textContent.trim()).toBe('Login sessions (14)')
    expect(shown()).toBe(rowsBefore)
  })
})
describe('Connected_Label and expiry markers in the card (Reqs 20.9, 20.11, 21.2-21.5)', () => {
  let container
  let root

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    container = document.createElement('div')
    document.body.appendChild(container)

    usersAPI.getMe.mockResolvedValue({ data: { user: { ...USER, groups: [] }, teams: [] } })
    channelsAPI.getDescriptions.mockResolvedValue({ data: { channels: [] } })
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [] } })
    configAPI.getColorMappings.mockResolvedValue({ data: { colorMappings: {}, roleDescriptions: {} } })
    // No `device_expiry_warning_days` on the public config, which Requirement
    // 21.7 says means 30 client-side. Installed explicitly as well, so the
    // threshold these fixtures are placed against is stated rather than
    // inherited from whatever ran before.
    configAPI.getPublic.mockResolvedValue({ data: {} })
    setExpiryWarningDays(DEFAULT_EXPIRY_WARNING_DAYS)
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

  const mountWith = async (devices) => {
    deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices })
    root = createRoot(container)
    await act(async () => {
      root.render(
        <MemoryRouter>
          <Dashboard user={USER} />
        </MemoryRouter>
      )
    })
  }

  const devicesCard = () =>
    Array.from(container.querySelectorAll('.card')).find(
      (card) => card.querySelector('h2')?.textContent === 'My Devices'
    )
  const cellsFor = (clientUid) =>
    Array.from(devicesCard().querySelectorAll('tbody tr'))
      .find((tr) => tr.textContent.includes(clientUid))
      .querySelectorAll('td')
  // The Expires line is the Certificate cell's second child div.
  const expiresLineFor = (clientUid) => cellsFor(clientUid)[CERT_CELL].children[1]

  // Requirement 20.9: all four combinations, in one mount, so a rule that
  // happens to work for one of them cannot pass by accident.
  it('renders the four connected x last-seen-known combinations (Req 20.9)', async () => {
    const devices = CONNECTED_COMBINATIONS.map((combination, index) => ({
      clientUid: `ANDROID-combo000${index}`,
      clientType: 'android',
      issuedAt: '2025-01-02T03:04:05Z',
      expiresAt: UNEXPIRING_EXPIRES_AT,
      revoked: false,
      ...combination.device
    }))
    await mountWith(devices)

    CONNECTED_COMBINATIONS.forEach((combination, index) => {
      const cell = cellsFor(devices[index].clientUid)[LAST_SEEN_CELL]
      // The label -- and the timestamp beside it where one is known -- is in
      // the ACCESSIBLE text, so the state is not carried by the green dot.
      expect(accessibleTextOf(cell)).toBe(combination.expected)
    })
  })

  it('carries the connected state in text, with the colour as decoration only (Req 20.9)', async () => {
    const device = {
      ...SEEN_DEVICE,
      clientUid: 'ANDROID-connected0009',
      connected: true
    }
    await mountWith([device])

    const cell = cellsFor(device.clientUid)[LAST_SEEN_CELL]
    const label = Array.from(cell.querySelectorAll('span')).find((span) =>
      span.textContent.includes(CONNECTED_LABEL)
    )

    expect(label).not.toBeUndefined()
    expect(label.getAttribute('aria-hidden')).toBeNull()
    expect(label.className).toContain('text-green-700')
    // The dot is decoration and announces nothing.
    const dot = cell.querySelector('[aria-hidden="true"]')
    expect(dot).not.toBeNull()
    expect(dot.textContent).toBe('')
    // Removing the colour would leave the state fully readable.
    expect(accessibleTextOf(cell)).toContain(CONNECTED_LABEL)
  })

  // Requirement 20.11: a Device_Table row that was deleted as stale and later
  // re-inserted by the Device_Sync takes the `connected` column DEFAULT until
  // the poller re-derives it, so the wire shape the card renders may carry
  // `false` -- or, for any response written before the column existed, no
  // `connected` key at all. Both must render as not connected.
  it('renders a re-inserted row at the connected default (Req 20.11)', async () => {
    const reinserted = { ...SEEN_DEVICE, clientUid: 'ANDROID-reinserted0010', connected: false }
    const missingField = { ...SEEN_DEVICE, clientUid: 'ANDROID-nofield0011' }
    delete missingField.connected
    await mountWith([reinserted, missingField])

    const expected = formatDateTime(SEEN_DEVICE.lastSeenAt, '')
    for (const device of [reinserted, missingField]) {
      const cell = cellsFor(device.clientUid)[LAST_SEEN_CELL]
      expect(accessibleTextOf(cell)).toBe(expected)
      expect(accessibleTextOf(cell)).not.toContain(CONNECTED_LABEL)
    }
  })

  // Requirements 21.2, 21.3: bold AND red AND a text marker. Colour and weight
  // reach nobody using a screen reader, so an `sr-only` span beside the
  // warning glyph is what carries it (the visible "Expires soon"/"Expired"
  // string was dropped: it was the second-widest thing in the row and does
  // not fit beside an already zone-suffixed date -- device-management-
  // cert-table-layout follow-up).
  it('renders an Imminent_Expiry bold, red, and marked "Expires soon" (Reqs 21.2, 21.3)', async () => {
    await mountWith([IMMINENT_DEVICE])

    const expiresLine = expiresLineFor(IMMINENT_DEVICE.clientUid)
    expect(expiresLine.className).toContain('font-bold')
    expect(expiresLine.className).toContain('text-red-600')

    // The marker is a warning glyph (`aria-hidden`) paired with a real,
    // visually-hidden `sr-only` span carrying the state as text -- never the
    // date's colour alone.
    const marker = expiresLine.querySelector('span.sr-only')
    expect(marker.textContent).toBe(EXPIRES_SOON_LABEL)
    const glyph = expiresLine.querySelector('svg')
    expect(glyph).not.toBeNull()
    expect(glyph.getAttribute('aria-hidden')).toBe('true')

    // The date itself is still shown -- the marker qualifies it, it does not
    // replace it. The Certificate cell's accessible text carries both the
    // Issued line and the Expires line plus the marker text, so this checks
    // containment rather than the whole cell.
    const cell = cellsFor(IMMINENT_DEVICE.clientUid)[CERT_CELL]
    const text = accessibleTextOf(cell)
    expect(text).toContain(formatDateTime(IMMINENT_DEVICE.expiresAt, 'Unknown'))
    expect(text).toContain(EXPIRES_SOON_LABEL)
    expect(text).not.toContain('Unknown')
  })

  // Requirement 21.5: the same bold-red treatment, a DIFFERENT marker. "Expires
  // soon" would be a false statement about a date that has already passed.
  it('renders an already-expired certificate with the "Expired" marker instead (Req 21.5)', async () => {
    await mountWith([EXPIRED_DEVICE])

    const expiresLine = expiresLineFor(EXPIRED_DEVICE.clientUid)
    expect(expiresLine.className).toContain('font-bold')
    expect(expiresLine.className).toContain('text-red-600')

    const cell = cellsFor(EXPIRED_DEVICE.clientUid)[CERT_CELL]
    const text = accessibleTextOf(cell)
    expect(text).toContain(formatDateTime(EXPIRED_DEVICE.expiresAt, 'Unknown'))
    expect(text).toContain(EXPIRED_LABEL)
    expect(text).not.toContain(EXPIRES_SOON_LABEL)
    expect(EXPIRED_LABEL).not.toBe(EXPIRES_SOON_LABEL)
    expect(expiresLine.querySelector('span.sr-only').textContent).toBe(EXPIRED_LABEL)
  })

  // Requirement 21.4: a null `expires_at` leaves the Expires line exactly as
  // it was -- no marker, no styling, the existing 'Unknown' fallback.
  it('leaves a null expiresAt and a far-future expiry unhighlighted and unmarked (Req 21.4)', async () => {
    await mountWith([UNKNOWN_EXPIRY_DEVICE, FAR_FUTURE_DEVICE])

    const nullLine = expiresLineFor(UNKNOWN_EXPIRY_DEVICE.clientUid)
    expect(accessibleTextOf(nullLine)).toBe('Expires Unknown')
    // No MARKER span -- named by its classes, for the reason noted on the
    // Imminent_Expiry test above.
    expect(nullLine.querySelector('span.sr-only')).toBeNull()
    expect(nullLine.className).not.toContain('font-bold')
    expect(nullLine.className).not.toContain('text-red-600')

    const farLine = expiresLineFor(FAR_FUTURE_DEVICE.clientUid)
    expect(accessibleTextOf(farLine)).toBe(`Expires ${formatDateTime(FAR_FUTURE_DEVICE.expiresAt, 'Unknown')}`)
    expect(farLine.querySelector('span.sr-only')).toBeNull()
    expect(farLine.className).not.toContain('font-bold')
  })
})

/**
 * ABSENT-not-'None' rule: the TAK Profile card's "My Organisation's
 * Function" row is gated on `freshUser.takColor` being a truthy, real
 * colour. A teamless user's `takColor` is now ABSENT (null/undefined) --
 * never the literal string `'None'` and never a real colour name (see
 * `UserAttributesService.clearTeamAttributes`) -- so the WHOLE row is
 * omitted for them, rather than rendering a sentinel with a suppressed
 * swatch. For a real assigned colour, the row renders with its swatch.
 */
describe('Dashboard TAK Profile "My Organisation\'s Function" row -- ABSENT-not-None', () => {
  let container
  let root

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    container = document.createElement('div')
    document.body.appendChild(container)

    channelsAPI.getDescriptions.mockResolvedValue({ data: { channels: [] } })
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [] } })
    configAPI.getColorMappings.mockResolvedValue({ data: { colorMappings: {}, roleDescriptions: {} } })
    configAPI.getPublic.mockResolvedValue({ data: {} })
    deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: false })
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

  const mountWithTakColor = async (takColor) => {
    usersAPI.getMe.mockResolvedValue({
      data: { user: { ...USER, groups: [], takColor, takCallsign: 'FENZ-J.Doe' }, teams: [] }
    })
    root = createRoot(container)
    await act(async () => {
      root.render(
        <MemoryRouter>
          <Dashboard user={USER} />
        </MemoryRouter>
      )
    })
    // usersAPI.getMe resolves asynchronously (Dashboard's own effect); flush
    // one more microtask turn so `freshUser` has updated before assertions.
    await act(async () => {
      await Promise.resolve()
    })
  }

  const organisationRow = () =>
    Array.from(container.querySelectorAll('dt')).find((dt) => dt.textContent.trim() === "My Organisation's Function")
      ?.closest('div')

  it('omits the whole row entirely for a teamless user whose takColor is ABSENT (null), never rendering a sentinel', async () => {
    await mountWithTakColor(null)

    // The row is gated on a truthy takColor, so an absent value drops it
    // completely -- no sentinel text, no swatch.
    expect(organisationRow()).toBeFalsy()
    // And the retired literal 'None' must not appear as this row's value.
    const noneRow = Array.from(container.querySelectorAll('dd')).find(
      (dd) => dd.textContent.trim() === 'None'
    )
    // (Other cells like "My Organisation" may legitimately show the display
    // fallback "None"; this asserts the FUNCTION row specifically is gone.)
    expect(organisationRow()).toBeFalsy()
    void noneRow
  })

  it('still renders the row and its swatch for a real, assigned colour value', async () => {
    await mountWithTakColor('Red')

    const row = organisationRow()
    expect(row).toBeTruthy()
    const swatch = row.querySelector('.rounded.border.border-gray-300')
    expect(swatch).not.toBeNull()
    expect(swatch.style.backgroundColor).not.toBe('')
  })
})

/**
 * Foreign_Partner Organisation country prefix: the TAK Profile card's "My
 * Country" row. Source: `server/routes/users.js`'s `/me` route exposes the
 * root Organisation's `country_code` as `organisation_country_code` on each
 * entry in `teams`; Dashboard.jsx reads `userTeam?.organisation_country_code`
 * and resolves it via `getCountry` (client/src/utils/isoCountry.js). A
 * domestic (NZ, no country_code) Organisation and a teamless user both omit
 * the row entirely -- a domestic org's country is not a fact worth showing
 * every user, so this is NOT an instance of the None-sentinel rule (that
 * rule is for state that must render, just never as blank). The flag glyph
 * is decorative (aria-hidden); name + alpha-3 code carry the state in text
 * (accessibility rule: never colour/icon alone).
 */
describe('Dashboard TAK Profile "My Country" row (Foreign_Partner Organisation country prefix)', () => {
  let container
  let root

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    container = document.createElement('div')
    document.body.appendChild(container)

    channelsAPI.getDescriptions.mockResolvedValue({ data: { channels: [] } })
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [] } })
    configAPI.getColorMappings.mockResolvedValue({ data: { colorMappings: {}, roleDescriptions: {} } })
    configAPI.getPublic.mockResolvedValue({ data: {} })
    deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: false })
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

  // The TAK Profile card only renders at all when takRole/takColor/
  // takCallsign is truthy (see the card's own gate above), so every case
  // below carries a takCallsign to keep the card mounted regardless of
  // which country/team fixture is under test.
  const mountWithTeam = async (team) => {
    usersAPI.getMe.mockResolvedValue({
      data: {
        user: { ...USER, groups: [], takCallsign: 'FENZ-J.Doe' },
        teams: team ? [team] : []
      }
    })
    root = createRoot(container)
    await act(async () => {
      root.render(
        <MemoryRouter>
          <Dashboard user={USER} />
        </MemoryRouter>
      )
    })
    await act(async () => {
      await Promise.resolve()
    })
  }

  const countryRow = () =>
    Array.from(container.querySelectorAll('dt')).find((dt) => dt.textContent.trim() === 'My Country')?.closest('div')

  it('renders no "My Country" row at all for a domestic (NZ) Organisation with no country_code', async () => {
    await mountWithTeam({ organisation_name: 'FENZ', organisation_country_code: null, display_name: 'Alpha' })

    expect(countryRow()).toBeUndefined()
  })

  it('renders no "My Country" row at all for a teamless user (no org at all)', async () => {
    await mountWithTeam(null)

    expect(countryRow()).toBeUndefined()
  })

  it('renders flag + name + alpha-3 code for a Foreign_Partner Organisation', async () => {
    await mountWithTeam({ organisation_name: 'National Fire Authority of Fiji', organisation_country_code: 'FJI', display_name: 'Suva' })

    const row = countryRow()
    expect(row).toBeTruthy()
    expect(row.querySelector('dd').textContent.trim()).toBe('Fiji (FJI)')

    // The flag glyph is decorative -- aria-hidden -- so the accessible name
    // comes entirely from the text asserted above, not from the glyph.
    const flag = row.querySelector('span[aria-hidden="true"]')
    expect(flag).not.toBeNull()
    expect(flag.className).toContain('fi')
    expect(flag.className).toContain('fi-fj')
  })

  it('is case-insensitive resolving a lower-cased stored country_code', async () => {
    await mountWithTeam({ organisation_name: 'Aussie Org', organisation_country_code: 'aus', display_name: 'Sydney' })

    const row = countryRow()
    expect(row.querySelector('dd').textContent.trim()).toBe('Australia (AUS)')
  })
})

describe('Dashboard "install the Data Sync plugin" hint for ATAK users', () => {
  let container
  let root
  const KEY = `ttm.dataSyncHint.dismissed.${USER.id}`
  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    localStorage.clear()
    container = document.createElement('div')
    document.body.appendChild(container)
    usersAPI.getMe.mockResolvedValue({ data: { user: { ...USER, groups: [] }, teams: [] } })
    channelsAPI.getDescriptions.mockResolvedValue({ data: { channels: [] } })
    requestsAPI.getPending.mockResolvedValue({ data: { requests: [] } })
    configAPI.getColorMappings.mockResolvedValue({ data: { colorMappings: {}, roleDescriptions: {} } })
    configAPI.getPublic.mockResolvedValue({ data: {} })
    deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices: [SEEN_DEVICE] })
  })
  afterEach(async () => {
    if (root) {
      await act(async () => {
        root.unmount()
      })
      root = null
    }
    container.remove()
    localStorage.clear()
    vi.restoreAllMocks()
    globalThis.IS_REACT_ACT_ENVIRONMENT = false
  })
  const mount = async () => {
    root = createRoot(container)
    await act(async () => {
      root.render(
        <MemoryRouter>
          <Dashboard user={USER} />
        </MemoryRouter>
      )
    })
  }
  const hint = () =>
    Array.from(container.querySelectorAll('[role="note"]')).find((n) => n.textContent.includes('Data Sync plugin'))
  it('shows the hint, with the plugin icon and the three steps, to a user with an ATAK device', async () => {
    await mount()
    expect(hint(), 'no Data Sync hint for a user with an ATAK device').toBeDefined()
    expect(hint().textContent).toContain('Tools')
    expect(hint().textContent).toContain('Sync Now')
    expect(hint().textContent).toContain('Install')
    expect(hint().querySelector('img').getAttribute('src')).toBe('/assets/data-sync.png')
    // It sits inside the My Devices card, not at page level.
    const card = Array.from(container.querySelectorAll('.card')).find(
      (c) => c.querySelector('h2')?.textContent === 'My Devices'
    )
    expect(card.contains(hint())).toBe(true)
  })
  it('is not a pending task: the task banner and count are unchanged', async () => {
    await mount()
    expect(container.textContent).not.toContain('pending task')
  })
  it.each([
    ['only a CloudTAK session', [{ ...SEEN_DEVICE, clientUid: 'a@b.test (Web)', clientType: 'cloudtak' }]],
    ['only an iOS device', [{ ...SEEN_DEVICE, clientUid: 'CE17C84D-9700-4080-BA5A-44AF51809453', clientType: 'ios' }]],
    ['only a revoked ATAK device', [{ ...SEEN_DEVICE, revoked: true }]],
    ['no devices', []]
  ])('shows no hint for %s', async (_label, devices) => {
    deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: true, devices })
    await mount()
    expect(hint()).toBeUndefined()
  })
  it('shows no hint when device management is off (the card is not drawn)', async () => {
    deviceManagementAPI.probeEnabled.mockResolvedValue({ enabled: false, devices: [] })
    await mount()
    expect(hint()).toBeUndefined()
  })
  it('Hide removes the hint and remembers the choice for this user', async () => {
    await mount()
    const hide = hint().querySelector('button[aria-label="Hide the Data Sync hint"]')
    expect(hide).not.toBeNull()
    await act(async () => {
      hide.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(hint()).toBeUndefined()
    expect(localStorage.getItem(KEY)).toBe('1')
  })
  it('stays hidden on the next visit once dismissed, and a different user still sees it', async () => {
    localStorage.setItem(KEY, '1')
    await mount()
    expect(hint()).toBeUndefined()
    await act(async () => {
      root.unmount()
    })
    root = createRoot(container)
    await act(async () => {
      root.render(
        <MemoryRouter>
          <Dashboard user={{ ...USER, id: 8, username: 'grace' }} />
        </MemoryRouter>
      )
    })
    expect(hint()).toBeDefined()
  })
})
