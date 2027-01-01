import { useState, useEffect, useCallback } from 'react'
import { Link } from 'react-router-dom'
import { CheckIcon, XMarkIcon, ClockIcon, InformationCircleIcon } from '@heroicons/react/24/outline'
import toast from 'react-hot-toast'
import { requestsAPI, deviceManagementAPI, devicesAPI } from '../services/api'
import OrgInterestRequests from '../components/OrgInterestRequests'
import DeviceTypeIcon from '../components/DeviceTypeIcon'
import FormattedDate, { DATE_PRECISION, TOOLTIP_SIDES } from '../components/FormattedDate'
import { filterDevicesNeedingRenewal } from '../utils/expiryWarning'
import { startVisibilityPausedRefresh } from '../utils/visibilityPausedRefresh'
import EnrollmentView from './EnrollmentView'
import DeploymentRequests from '../components/DeploymentRequests'
import JointChannelApprovals from '../components/JointChannelApprovals'

// Requirement 11.11/11.12: pure helper computing the initial per-request
// "Callsign Suffix" input value map from a `GET /api/requests/pending`
// response's `requests` array -- extracted as a standalone function (rather
// than inlined in the fetch effect) so the pre-fill rule can be unit tested
// without rendering the component.
export function getInitialCallsignSuffixMap(requestsList) {
  return Object.fromEntries(requestsList.map((r) => [r.id, r.effective_callsign_suffix || '']))
}

// Requirement 11.17: pure helper extracting a callsign-suffix collision
// message from a rejected `requestsAPI.approveRequest` call, or `null` when
// the failure is not a shaped 400 collision response (server/routes/
// requests.js maps `CallsignSuffixConflictError` to `res.status(400).json({
// error: error.message })`; every other approve failure keeps the existing
// generic-toast behavior).
export function extractCallsignSuffixConflictError(error) {
  const status = error?.response?.status
  const serverError = error?.response?.data?.error
  if (status === 400 && typeof serverError === 'string') {
    return serverError
  }
  return null
}

// Requirement 16.1: a `team_change` card names the Transferred_User and the
// Initiating_Admin. Both come from the server as separate first/last columns
// (`transferred_user_*` / `initiated_by_*` -- see server/routes/requests.js's
// enrichPendingRequests), either of which may be null, so joining them is a
// small pure helper rather than inline JSX.
export function formatPersonName(firstName, lastName) {
  return [firstName, lastName].filter(Boolean).join(' ').trim()
}

// cert-expiry-notifications Requirement 7.3(a): the "needs renewal" filter now
// lives in `client/src/utils/expiryWarning.js` (a pure, React-free util),
// beside the `classifyExpiry`/`getExpiryWarningDays` it is built from, so that
// BOTH this page and the Layout's outstanding-task badge derive the count from
// one rule and can never disagree. Re-exported here so existing importers of
// it from this module keep working.
export { filterDevicesNeedingRenewal }

export default function Requests({ user }) {
  const [requests, setRequests] = useState([])
  const [loading, setLoading] = useState(true)
  // Requirement 11.11/11.12: per-request editable "Callsign Suffix" value,
  // keyed by request id and seeded from that request's `effective_callsign_suffix`
  // (the request's own submitted value when present, otherwise the
  // server-computed default -- see server/routes/requests.js's GET /pending).
  const [callsignSuffixByRequestId, setCallsignSuffixByRequestId] = useState({})
  // Per-request editable first/last name, keyed by request id and seeded
  // from the request's requester_first_name / requester_last_name.
  const [namesByRequestId, setNamesByRequestId] = useState({})
  // Requirement 11.17: per-request inline collision error, surfaced instead
  // of (never in addition to) the generic toast when POST .../approve 400s
  // with a callsign_suffix conflict.
  const [callsignSuffixErrorByRequestId, setCallsignSuffixErrorByRequestId] = useState({})
  // Denial reason modal state
  const [denyingRequestId, setDenyingRequestId] = useState(null)
  const [denialReason, setDenialReason] = useState('')
  const [deploymentRequestCount, setDeploymentRequestCount] = useState(0)
  const [jointApprovalCount, setJointApprovalCount] = useState(0)

  // cert-expiry-notifications Requirement 7.3(a): the current viewer's own
  // devices needing renewal, visible to every user regardless of admin
  // status. Reuses the SAME probe `Dashboard.jsx`'s "My Devices" card
  // already calls -- `deviceManagementAPI.getMyDevices()` 404s (device
  // management disabled) exactly the same way `probeEnabled()`'s own
  // wrapped call does, so a 404 here is treated identically: no section,
  // no error surfaced.
  const [myDevicesNeedingRenewal, setMyDevicesNeedingRenewal] = useState([])
  // cert-expiry-notifications Requirement 7.3(b): Team-Owned_Devices
  // needing renewal across every team the viewer administers, visible only
  // to a Team_Admin/Global_Manager.
  const [teamDevicesNeedingRenewal, setTeamDevicesNeedingRenewal] = useState([])
  const [enrollingDevice, setEnrollingDevice] = useState(null)
  const canManageTeams = Boolean(user?.isAdmin || user?.isTeamAdmin || user?.is_global_manager)

  // Callsign-mismatch detection (docs/ARCHITECTURE.md ("Callsign Mismatch Detection" section), Phase 2):
  // the viewer's own devices currently connected under a callsign that does not
  // preserve their assigned callsign. Visible to every user. Same 404-as-off
  // convention as the renewal probe above: device management disabled means no
  // section and no surfaced error.
  const [myCallsignMismatches, setMyCallsignMismatches] = useState([])

  const fetchMyCallsignMismatches = useCallback(async () => {
    try {
      const response = await deviceManagementAPI.getMyCallsignStatus()
      setMyCallsignMismatches(response.data?.mismatches || [])
    } catch (error) {
      if (error?.response?.status !== 404) {
        console.error('Failed to fetch my callsign status:', error)
      }
      setMyCallsignMismatches([])
    }
  }, [])

  const fetchMyDevicesNeedingRenewal = useCallback(async () => {
    try {
      const response = await deviceManagementAPI.getMyDevices()
      setMyDevicesNeedingRenewal(filterDevicesNeedingRenewal(response.data?.devices))
    } catch (error) {
      // Requirement 7.3(a): device management may simply be disabled
      // (404) -- an ordinary, silent "no section" outcome, matching
      // Dashboard.jsx's own probeEnabled() convention. Any other failure
      // is logged but likewise renders no section rather than an error
      // block, since this is an additive convenience section on a page
      // whose primary purpose (access requests) must keep working
      // regardless.
      if (error?.response?.status !== 404) {
        console.error('Failed to fetch my devices for renewal check:', error)
      }
      setMyDevicesNeedingRenewal([])
    }
  }, [])

  const fetchTeamDevicesNeedingRenewal = useCallback(async () => {
    if (!canManageTeams) {
      setTeamDevicesNeedingRenewal([])
      return
    }
    try {
      const response = await devicesAPI.getAll({ expiringOnly: true, pageSize: 200 })
      setTeamDevicesNeedingRenewal(response.data?.devices || [])
    } catch (error) {
      console.error('Failed to fetch team devices for renewal check:', error)
      setTeamDevicesNeedingRenewal([])
    }
  }, [canManageTeams])

  useEffect(() => {
    fetchMyDevicesNeedingRenewal()
    fetchTeamDevicesNeedingRenewal()
    fetchMyCallsignMismatches()
  }, [fetchMyDevicesNeedingRenewal, fetchTeamDevicesNeedingRenewal, fetchMyCallsignMismatches])

  // Keep the device-renewal sections current on the shared visibility-paused
  // 60s interval (the same mechanism the Dashboard/Admin cards use). Separate
  // from the first-load effect above so mounting still performs exactly one
  // fetch -- `startVisibilityPausedRefresh` only SCHEDULES subsequent
  // refreshes, it does not fetch up front.
  //
  // Deliberately refreshes ONLY the two READ-ONLY device-renewal sections,
  // NOT the pending-access-requests list (`fetchRequests` below). That fetch
  // re-seeds the per-request editable "Callsign Suffix" and First/Last Name
  // inputs (`callsignSuffixByRequestId`/`namesByRequestId`) from the server
  // response, so auto-refreshing it would wipe out whatever a reviewing admin
  // is mid-way through typing into a pending row -- the same "never refresh an
  // editor surface out from under an operator" rule the Admin page's editor
  // tabs follow. The renewal sections carry no such in-progress input, and it
  // is their count (own certificate renewals) that feeds the nav task badge,
  // so refreshing them is exactly what keeps the badge and this page agreeing.
  useEffect(() => {
    const refresh = () => {
      fetchMyDevicesNeedingRenewal()
      fetchTeamDevicesNeedingRenewal()
    }
    return startVisibilityPausedRefresh(refresh)
  }, [fetchMyDevicesNeedingRenewal, fetchTeamDevicesNeedingRenewal])

  useEffect(() => {
    const fetchRequests = async () => {
      try {
        const response = await requestsAPI.getPending()
        const fetchedRequests = response.data.requests
        setRequests(fetchedRequests)
        setCallsignSuffixByRequestId(getInitialCallsignSuffixMap(fetchedRequests))
        // Seed editable first/last name per request
        setNamesByRequestId(Object.fromEntries(fetchedRequests.map((r) => [
          r.id,
          { firstName: r.requester_first_name || '', lastName: r.requester_last_name || '' }
        ])))
      } catch (error) {
        console.error('Failed to fetch requests:', error)
      } finally {
        setLoading(false)
      }
    }

    fetchRequests()
  }, [])

  const handleCallsignSuffixChange = (requestId, value) => {
    setCallsignSuffixByRequestId((prev) => ({ ...prev, [requestId]: value }))
    // Editing the value after a collision is exactly the retry the inline
    // error is meant to invite -- clear the stale error rather than leaving
    // it displayed against a value the reviewer has already changed.
    setCallsignSuffixErrorByRequestId((prev) => ({ ...prev, [requestId]: null }))
  }

  const clearRequestState = (requestId) => {
    setRequests((prev) => prev.filter(r => r.id !== requestId))
    setCallsignSuffixByRequestId((prev) => {
      const { [requestId]: _removed, ...rest } = prev
      return rest
    })
    setCallsignSuffixErrorByRequestId((prev) => {
      const { [requestId]: _removed, ...rest } = prev
      return rest
    })
    setNamesByRequestId((prev) => {
      const { [requestId]: _removed, ...rest } = prev
      return rest
    })
  }

  const handleApprove = async (requestId) => {
    // A `team_change` row shows no First Name / Last Name / Callsign Suffix
    // inputs, so it must not submit those fields either: on the server
    // `firstName`/`lastName` overwrite the request's `requested_*` columns
    // (which hold the Initiating_Admin's name on a Transfer_Request) and
    // `callsignSuffix` becomes the Callsign_Suffix applied to the
    // Transferred_User. Sending the seeded values would apply the
    // Initiating_Admin's suffix to the transferred member.
    const isTeamChange = requests.find((r) => r.id === requestId)?.request_type === 'team_change'
    try {
      await requestsAPI.approveRequest(requestId, isTeamChange ? {
        additionalDetails: ''
      } : {
        additionalDetails: '',
        callsignSuffix: callsignSuffixByRequestId[requestId] || '',
        firstName: namesByRequestId[requestId]?.firstName || '',
        lastName: namesByRequestId[requestId]?.lastName || ''
      })
      clearRequestState(requestId)
      toast.success('Request approved successfully')
    } catch (error) {
      // Requirement 11.17: a `callsign_suffix` collision (400, with a plain
      // `error` string body -- see server/routes/requests.js mapping
      // `CallsignSuffixConflictError` to 400) is surfaced inline next to the
      // field, and the field/card stays open for the reviewer to retry with
      // a different value, instead of the generic toast used for every
      // other approve failure (which does close/remove nothing either, but
      // gives no field-specific feedback).
      const conflictMessage = extractCallsignSuffixConflictError(error)
      if (isTeamChange) {
        // Requirement 16.6: a `team_change` card renders no Callsign Suffix
        // field to hang an inline error off, so its failures (a 400 suffix
        // conflict, a 409 stale or cross-Organisation rejection) surface as a
        // toast carrying the server's own message. The row stays in the list
        // either way, since nothing is removed before the await resolves.
        toast.error(error?.response?.data?.error || 'Failed to approve request')
      } else if (conflictMessage) {
        setCallsignSuffixErrorByRequestId((prev) => ({ ...prev, [requestId]: conflictMessage }))
      } else {
        toast.error('Failed to approve request')
      }
    }
  }

  const handleDeny = (requestId) => {
    setDenyingRequestId(requestId)
    setDenialReason('')
  }

  const confirmDeny = async () => {
    if (!denialReason.trim()) return
    try {
      await requestsAPI.denyRequest(denyingRequestId, { denialReason })
      clearRequestState(denyingRequestId)
      setDenyingRequestId(null)
      setDenialReason('')
      toast.success('Request denied successfully')
    } catch (error) {
      toast.error('Failed to deny request')
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary-600"></div>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Tasks</h1>
        <p className="text-gray-600 dark:text-gray-400">Review and manage your assigned tasks.</p>
      </div>

      <DeploymentRequests onCount={setDeploymentRequestCount} />
      <JointChannelApprovals onCount={setJointApprovalCount} />

      {/* cert-expiry-notifications Requirement 7.3(a): the current viewer's
          own devices needing renewal. Visible to every user; rendered
          first per Requirement 7.3's fixed section ordering. */}
      {myDevicesNeedingRenewal.length > 0 && (
        <div className="card">
          <h2 className="text-lg font-medium text-gray-900 dark:text-gray-100 mb-4 flex items-center">
            <InformationCircleIcon className="h-5 w-5 mr-2 text-amber-600 dark:text-amber-400" aria-hidden="true" />
            My certificates needing renewal
          </h2>
          <div className="divide-y divide-gray-200 dark:divide-gray-700">
            {myDevicesNeedingRenewal.map((device) => (
              <div
                key={device.clientUid}
                className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 py-3"
              >
                {/* Bugfix: this row previously rendered `device.username`,
                    which the self-view (deviceManagementAPI.getMyDevices ->
                    DeviceManagementService.mapDevice) never returns -- a
                    self-owned Device carries no username field -- so the label
                    was always blank. Identify the device the SAME way every
                    other self-owned-device surface does (DeviceListRow's
                    Dashboard card and the user-details modal): its
                    DeviceTypeIcon (platform glyph + accessible name) plus its
                    stable clientUid. */}
                <div className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300 min-w-0">
                  <DeviceTypeIcon clientType={device.clientType} />
                  <span className="min-w-0">
                    <span className="font-medium break-all">{device.clientUid}</span>
                    {' -- expires '}
                    <FormattedDate
                      value={device.expiresAt}
                      fallback="Unknown"
                      precision={DATE_PRECISION.DATE}
                      side={TOOLTIP_SIDES.RIGHT}
                    />
                  </span>
                </div>
                {/* Requirement 6.2/7.4: no per-device mint action for a
                    self-owned device -- links to the SAME /enrollment flow
                    the Dashboard renew banner already uses, since a
                    self-service mint is not scoped to one existing
                    certificate row. */}
                <Link to="/enrollment" className="btn-primary text-sm self-start sm:self-auto">
                  Renew
                </Link>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Callsign-mismatch detection (docs/ARCHITECTURE.md ("Callsign Mismatch Detection" section),
          Phase 2): the viewer's own devices currently connected under a
          callsign that does not preserve their assigned callsign. Visible to
          every user. The mismatch and the two callsigns are stated in TEXT
          (never colour alone), so the state reaches assistive technology. */}
      {myCallsignMismatches.length > 0 && (
        <div className="card">
          <h2 className="text-lg font-medium text-gray-900 dark:text-gray-100 mb-4 flex items-center">
            <InformationCircleIcon className="h-5 w-5 mr-2 text-amber-600 dark:text-amber-400" aria-hidden="true" />
            Callsign needs correcting
          </h2>
          <p className="text-sm text-gray-600 dark:text-gray-400 mb-4">
            One or more of your connected devices is using a callsign that does not match your
            assigned callsign. You may add to the end of it, but the assigned part must stay
            unchanged. Please correct the callsign in your TAK client.
          </p>
          <div className="divide-y divide-gray-200 dark:divide-gray-700">
            {myCallsignMismatches.map((device) => (
              <div key={device.clientUid} className="flex items-start gap-2 py-3">
                <DeviceTypeIcon clientType={device.clientType} />
                <div className="min-w-0 text-sm text-gray-700 dark:text-gray-300">
                  <div className="font-medium break-all">{device.clientUid}</div>
                  <div className="mt-1">
                    <span className="text-gray-500 dark:text-gray-400">Assigned: </span>
                    <code className="break-all">{device.assignedCallsign || 'None'}</code>
                  </div>
                  <div>
                    <span className="text-gray-500 dark:text-gray-400">Connected as: </span>
                    <code className="break-all">{device.observedCallsign}</code>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* cert-expiry-notifications Requirement 7.3(b): Team-Owned_Devices
          needing renewal across every team the viewer administers.
          Visible only to a Team_Admin/Global_Manager; rendered second,
          ahead of the existing pending-access-request/Org_Interest
          sections. */}
      {canManageTeams && teamDevicesNeedingRenewal.length > 0 && (
        <div className="card">
          <h2 className="text-lg font-medium text-gray-900 dark:text-gray-100 mb-4 flex items-center">
            <InformationCircleIcon className="h-5 w-5 mr-2 text-amber-600 dark:text-amber-400" aria-hidden="true" />
            Team devices needing renewal
          </h2>
          <div className="divide-y divide-gray-200 dark:divide-gray-700">
            {teamDevicesNeedingRenewal.map((device) => (
              <div
                key={device.deviceUserId}
                className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 py-3"
              >
                <div className="text-sm text-gray-700 dark:text-gray-300">
                  <span className="font-medium">{device.deviceLabel || device.username}</span>
                  {device.teamName && (
                    <span className="text-gray-500 dark:text-gray-400"> ({device.teamName})</span>
                  )}
                  {' -- expires '}
                  <FormattedDate
                    value={device.expiresAt}
                    fallback="Unknown"
                    precision={DATE_PRECISION.DATE}
                    side={TOOLTIP_SIDES.RIGHT}
                  />
                </div>
                {/* Requirement 7.4: the SAME enrollment/QR-generation flow
                    /devices and a Team Devices tab already open for this
                    device -- no new minting code path. */}
                <button
                  type="button"
                  onClick={() => setEnrollingDevice(device)}
                  className="btn-primary text-sm self-start sm:self-auto"
                  disabled={!device.canManage}
                >
                  Renew
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {requests.length === 0 ? (
        deploymentRequestCount === 0 && jointApprovalCount === 0 && <div className="card text-center py-12">
          <ClockIcon className="h-12 w-12 text-gray-400 dark:text-gray-500 mx-auto mb-4" />
          <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100 mb-2">No pending requests</h3>
          <p className="text-gray-500 dark:text-gray-400">
            All team access requests have been reviewed. New requests will appear here.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {requests.map((request) => (
            <div key={request.id} className="card">
              {/* Bugfix (mobile responsiveness parity with /dashboard,
                  /downloads, /enrollment, /teams, /users): below `sm:`, the
                  Approve/Deny buttons now drop underneath the request's own
                  content and go full-width side by side, rather than being
                  squeezed into a fixed-width `ml-6` column beside
                  potentially several lines of text -- the same
                  stack-below-`sm:` pattern Dashboard.jsx's "Review Requests"
                  banner already uses. `sm:` and up is the original
                  side-by-side row, unchanged. */}
              <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
                <div className="flex-1">
                  <div className="flex items-center space-x-3 mb-2">
                    <span className="px-2 py-1 text-xs font-medium bg-yellow-100 text-yellow-800 rounded-full">
                      Pending
                    </span>
                    {request.request_type === 'team_change' && (
                      <span className="px-2 py-1 text-xs font-medium bg-blue-100 text-blue-800 rounded-full">
                        Team Transfer
                      </span>
                    )}
                  </div>

                  {request.request_type === 'team_change' ? (
                    /* Requirement 16.1/16.3: a Transfer_Request describes an
                       existing user moving between two teams, so the card names
                       the Transferred_User (not `requester_*`, which on this row
                       holds the Initiating_Admin's values), both hierarchy paths,
                       and the admin-rights consequence of approval. The First
                       Name / Last Name / Callsign Suffix inputs are deliberately
                       absent -- they edit the Initiating_Admin's columns and are
                       meaningful only for `new_account`. */
                    <>
                      <div className="space-y-2 text-sm text-gray-600 dark:text-gray-400">
                        <p>
                          <span className="font-medium">Member:</span>{' '}
                          {formatPersonName(request.transferred_user_first_name, request.transferred_user_last_name)}
                        </p>
                        <p><span className="font-medium">Email:</span> {request.transferred_user_email}</p>
                        <p><span className="font-medium">Current Team:</span> {request.source_team_path}</p>
                        <p><span className="font-medium">Destination Team:</span> {request.team_path}</p>
                        <p>
                          <span className="font-medium">Requested By:</span>{' '}
                          {formatPersonName(request.initiated_by_first_name, request.initiated_by_last_name)}
                        </p>
                        {/* Criteria 2.1/2.3/3.8: the value renders through the one
                            shared Formatted_Date so it carries the Date_Tooltip,
                            with the string itself unchanged character for
                            character. This is a non-table Date_Render_Position --
                            a `<p>` inside a card -- and it deliberately takes the
                            same Sideways_Tooltip_Placement as the table cells, so
                            the application has ONE tooltip behaviour rather than
                            one per surrounding element type. `fallback=''` is the
                            Date_Format_Helpers' own default, which is what this
                            site renders today for an absent or unparseable value. */}
                        <p>
                          <span className="font-medium">Submitted:</span>{' '}
                          <FormattedDate
                            value={request.created_at}
                            fallback=""
                            precision={DATE_PRECISION.DATE}
                            side={TOOLTIP_SIDES.RIGHT}
                          />
                        </p>
                      </div>

                      <div className="mt-4">
                        <p className="font-medium text-gray-900 dark:text-gray-100 mb-2">Reason for Transfer:</p>
                        <p className="text-gray-600 dark:text-gray-400 bg-gray-50 dark:bg-gray-700 p-3 rounded-lg">{request.justification}</p>
                      </div>

                      <p className="mt-4 text-sm text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-900 p-3 rounded-lg">
                        Approving this transfer removes this member&apos;s admin rights in their current
                        team{request.source_team_path ? ` (${request.source_team_path})` : ''}. Admin rights
                        must be granted again in the destination team if required.
                      </p>
                    </>
                  ) : (
                    <>
                      <div className="space-y-2 text-sm text-gray-600 dark:text-gray-400">
                        <p><span className="font-medium">Email:</span> {request.requester_email}</p>
                        <p><span className="font-medium">Requested Team:</span> {request.team_path || request.team_name}</p>
                        {/* The new_account card's own "Submitted" value, the second
                            of this page's two Date_Render_Position call sites, on
                            the same terms as the team_change one above. */}
                        <p>
                          <span className="font-medium">Submitted:</span>{' '}
                          <FormattedDate
                            value={request.created_at}
                            fallback=""
                            precision={DATE_PRECISION.DATE}
                            side={TOOLTIP_SIDES.RIGHT}
                          />
                        </p>
                      </div>

                      {/* account-lifecycle-management Requirement 5.2:
                          distinguishes a Reclaimable_Account match from an
                          ordinary brand-new-person request -- the same
                          amber-notice treatment the team_change card above
                          uses for its own admin-rights consequence, so both
                          cards' "worth a second look before approving"
                          notices read consistently. Additive: rendered only
                          when the server found an orphaned match
                          (`request.reclaimableAccount` is non-null), never
                          changes the request's own displayed type/badge. */}
                      {request.reclaimableAccount && (
                        <p className="mt-4 text-sm text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-900 p-3 rounded-lg">
                          This email matches a previous account whose Authentik identity no
                          longer exists (Account_Status: orphaned). Approving this request will
                          reclaim that existing account rather than creating a new one -- its
                          prior activity history is preserved, but its team membership and any
                          admin rights are NOT automatically restored; assign them fresh as part
                          of this approval.
                        </p>
                      )}

                      <div className="mt-4">
                        <p className="font-medium text-gray-900 dark:text-gray-100 mb-2">Reason for Access:</p>
                        <p className="text-gray-600 dark:text-gray-400 bg-gray-50 dark:bg-gray-700 p-3 rounded-lg">{request.justification}</p>
                      </div>

                      <div className="mt-4 grid grid-cols-1 sm:grid-cols-3 gap-4 max-w-2xl">
                        <div>
                          <label
                            htmlFor={`first-name-${request.id}`}
                            className="block font-medium text-gray-900 dark:text-gray-100 mb-1 text-sm"
                          >
                            First Name
                          </label>
                          <input
                            id={`first-name-${request.id}`}
                            type="text"
                            className="input w-full"
                            value={namesByRequestId[request.id]?.firstName ?? ''}
                            onChange={(e) => setNamesByRequestId((prev) => ({
                              ...prev,
                              [request.id]: { ...prev[request.id], firstName: e.target.value }
                            }))}
                          />
                        </div>
                        <div>
                          <label
                            htmlFor={`last-name-${request.id}`}
                            className="block font-medium text-gray-900 dark:text-gray-100 mb-1 text-sm"
                          >
                            Last Name
                          </label>
                          <input
                            id={`last-name-${request.id}`}
                            type="text"
                            className="input w-full"
                            value={namesByRequestId[request.id]?.lastName ?? ''}
                            onChange={(e) => setNamesByRequestId((prev) => ({
                              ...prev,
                              [request.id]: { ...prev[request.id], lastName: e.target.value }
                            }))}
                          />
                        </div>
                        <div>
                          <label
                            htmlFor={`callsign-suffix-${request.id}`}
                            className="block font-medium text-gray-900 dark:text-gray-100 mb-1 text-sm"
                          >
                            Callsign Suffix
                          </label>
                          <input
                            id={`callsign-suffix-${request.id}`}
                            type="text"
                            className="input w-full"
                            value={callsignSuffixByRequestId[request.id] ?? ''}
                            onChange={(e) => handleCallsignSuffixChange(request.id, e.target.value)}
                          />
                          {callsignSuffixErrorByRequestId[request.id] && (
                            <p role="alert" className="text-red-600 dark:text-red-400 text-sm mt-1">
                              {callsignSuffixErrorByRequestId[request.id]}
                            </p>
                          )}
                        </div>
                      </div>
                    </>
                  )}
                </div>
                
                <div className="flex gap-2 sm:ml-6">
                  <button
                    onClick={() => handleApprove(request.id)}
                    className="flex-1 sm:flex-initial flex items-center justify-center px-3 py-2 bg-green-600 text-white text-sm font-medium rounded-lg hover:bg-green-700 transition-colors"
                  >
                    <CheckIcon className="h-4 w-4 mr-1" />
                    Approve
                  </button>
                  <button
                    onClick={() => handleDeny(request.id)}
                    className="flex-1 sm:flex-initial flex items-center justify-center px-3 py-2 bg-red-600 text-white text-sm font-medium rounded-lg hover:bg-red-700 transition-colors"
                  >
                    <XMarkIcon className="h-4 w-4 mr-1" />
                    Deny
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
      {/* Org Interest Requests (global admin only) */}
      {user?.is_global_manager && (
        <div className="card">
          <OrgInterestRequests />
        </div>
      )}

      {/* cert-expiry-notifications Requirement 7.4/7.6: the SAME
          Enrollment_View modal Devices.jsx/TeamDeviceList.jsx already open
          for a Team_Owned_Device's Renew action -- no new minting code
          path. On close, the section's own list is refetched so a
          successfully renewed device (its certificate now well outside
          the expiry window) drops out without a full page reload. */}
      {enrollingDevice && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center sm:p-4 z-50">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="renew-device-title"
            className="bg-white dark:bg-gray-800 shadow-xl w-full h-full sm:rounded-lg sm:max-w-3xl sm:h-auto sm:max-h-[90vh] overflow-y-auto"
          >
            <div className="flex items-center justify-between p-6 border-b border-gray-200 dark:border-gray-700">
              <h3 id="renew-device-title" className="text-xl font-semibold text-gray-900 dark:text-gray-100">
                Renew {enrollingDevice.deviceLabel || enrollingDevice.username}
              </h3>
              <button
                onClick={() => {
                  setEnrollingDevice(null)
                  fetchTeamDevicesNeedingRenewal()
                }}
                className="text-gray-400 hover:text-gray-500 dark:hover:text-gray-300"
                aria-label="Close"
              >
                <XMarkIcon className="h-6 w-6" />
              </button>
            </div>
            <div className="p-6">
              <EnrollmentView
                fetchEnrollment={async () => {
                  const response = await devicesAPI.generateQrCode(enrollingDevice.deviceUserId)
                  return response.data.qrCode
                }}
                fetchPreview={async () => {
                  const response = await devicesAPI.previewQrCode(enrollingDevice.deviceUserId)
                  return response.data.preview
                }}
              />
            </div>
          </div>
        </div>
      )}

      {/* Denial reason modal */}
      {denyingRequestId && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center p-4 z-50">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="deny-request-title"
            className="bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-md w-full p-6"
          >
            <h3 id="deny-request-title" className="text-lg font-medium text-gray-900 dark:text-gray-100 mb-4">
              Deny Request
            </h3>
            <div className="mb-4">
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                Reason for denial (not sent to the requester)
              </label>
              <textarea
                className="input w-full"
                value={denialReason}
                onChange={(e) => setDenialReason(e.target.value)}
                rows={3}
                placeholder="Please explain why this request is being denied..."
                autoFocus
              />
            </div>
            <div className="flex justify-end space-x-3">
              <button
                onClick={() => { setDenyingRequestId(null); setDenialReason('') }}
                className="btn-secondary px-4 py-2 text-sm"
              >
                Cancel
              </button>
              <button
                onClick={confirmDeny}
                disabled={!denialReason.trim()}
                className="btn-danger text-sm disabled:opacity-50"
              >
                Deny Request
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
