import { useCallback, useEffect, useState } from 'react'
import toast from 'react-hot-toast'
import { ExclamationTriangleIcon } from '@heroicons/react/24/outline'
import { jointChannelsAPI } from '../services/api'
import FormattedDate, { DATE_PRECISION } from './FormattedDate'
import { DataList, Modal, Section, errorText } from './DeploymentParts'

const list = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`)

/**
 * The new organisations the viewer is asked to let onto a joint channel, on the Tasks page. Renders nothing when there
 * are none (or the feature is off).
 */
export default function JointChannelApprovals({ onCount }) {
  const [approvals, setApprovals] = useState([])
  const [reviewing, setReviewing] = useState(null)
  const [deciding, setDeciding] = useState(false)

  const load = useCallback(async () => {
    try {
      const response = await jointChannelsAPI.approvals()
      const found = response.data?.approvals || []
      setApprovals(found)
      onCount?.(found.length)
    } catch {
      // A failed refresh keeps what is on screen.
    }
  }, [onCount])
  useEffect(() => { load() }, [load])

  const decide = async (approve) => {
    setDeciding(true)
    try {
      const call = approve ? jointChannelsAPI.approve : jointChannelsAPI.decline
      await call(reviewing.invitationId, reviewing.organisation.id)
      toast.success(approve ? 'Approved' : 'Declined')
      setReviewing(null)
    } catch (error) {
      toast.error(errorText(error, 'Could not decide the request'))
      setReviewing(null)
    } finally {
      setDeciding(false)
    }
    await load()
  }

  if (approvals.length === 0) return null

  return (
    // A div, so that the page's spacing does not reach the dialog's backdrop.
    <div>
      <Section
        title={`Joint channel approvals (${approvals.length})`}
        note="Nobody new joins a channel your people are on until you approve it."
      >
        <DataList
          rows={approvals}
          columns={[
            { header: 'Channel', cell: (a) => <span className="font-medium">{a.channelName}</span> },
            { header: 'Request', cell: (a) => `${a.invitedBy} wants to add ${a.invited}` },
            { header: 'Your organisation', cell: (a) => a.organisation.name },
            {
              header: 'Asked',
              cell: (a) => (<><FormattedDate value={a.invitedAt} precision={DATE_PRECISION.DATE} />{a.invitedByPerson ? `, ${a.invitedByPerson}` : ''}</>)
            },
            {
              right: true,
              cell: (a) => (
                <button type="button" className="btn-primary" onClick={() => setReviewing(a)}>
                  Review<span className="sr-only"> {a.invited} on {a.channelName}</span>
                </button>
              )
            }
          ]}
        />
      </Section>

      {reviewing && (
        <Modal
          title={`Add ${reviewing.invited} to ${reviewing.channelName}?`}
          onClose={() => setReviewing(null)}
          footer={
            <>
              <button type="button" className="btn-secondary" disabled={deciding} onClick={() => decide(false)}>Decline</button>
              <button type="button" className="btn-primary" disabled={deciding} onClick={() => decide(true)}>Approve</button>
            </>
          }
        >
          <div className="space-y-3 text-sm text-gray-700 dark:text-gray-300">
            <p>On the channel now: {list(reviewing.onChannel)}.</p>
            <p>Your people on it: <strong>{reviewing.yourPeople}</strong></p>
            <div className="flex gap-2 rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/40 p-3 text-amber-900 dark:text-amber-200">
              <ExclamationTriangleIcon className="h-5 w-5 flex-shrink-0" aria-hidden="true" />
              <div>
                <p className="font-medium">
                  {reviewing.invited} will see, in TAK, the callsign and position of each of your people on this channel.
                </p>
                {reviewing.yourPrivateTeams.length > 0 && (
                  <p className="mt-1">Shared from private teams: {list(reviewing.yourPrivateTeams)}. Callsigns can include a team code.</p>
                )}
              </div>
            </div>
            <p>If you decline, {reviewing.invited} is not added and nothing else changes.</p>
          </div>
        </Modal>
      )}
    </div>
  )
}
