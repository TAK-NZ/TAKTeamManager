import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import toast from 'react-hot-toast'
import { deploymentsAPI } from '../services/api'
import FormattedDate, { DATE_PRECISION } from './FormattedDate'
import { DataList, Section, errorText } from './DeploymentParts'

/**
 * Requests to join a deployment that the viewer can approve or decline: all of them on the Tasks page, or one
 * deployment's on its own page. Renders nothing when there are none (or the feature is off).
 */
export default function DeploymentRequests({ deploymentId, onDecided, onCount }) {
  const [requests, setRequests] = useState([])

  const load = useCallback(async () => {
    try {
      const response = await deploymentsAPI.requests()
      const found = response.data?.requests || []
      setRequests(found)
      onCount?.(found.length)
    } catch {
      // A failed refresh keeps what is on screen.
    }
  }, [onCount])

  useEffect(() => { load() }, [load])

  const decide = async (request, approve) => {
    try {
      await (approve ? deploymentsAPI.approveRequest(request.id) : deploymentsAPI.declineRequest(request.id))
      toast.success(approve ? 'Approved' : 'Declined')
    } catch (error) {
      toast.error(errorText(error, 'Could not decide the request'))
    }
    await load()
    onDecided?.()
  }

  const shown = deploymentId ? requests.filter((r) => r.deploymentId === Number(deploymentId)) : requests
  if (shown.length === 0) return null

  return (
    <Section title={`Deployment requests (${shown.length})`} note="Approving shows them everyone active on the channel.">
      <DataList
        rows={shown}
        columns={[
          { header: 'Who', cell: (r) => <span className="font-medium">{r.who}</span> },
          ...(deploymentId
            ? []
            : [{
                header: 'Deployment',
                cell: (r) => <Link className="text-blue-600 dark:text-blue-400" to={`/deployments/${r.deploymentId}`}>{r.deploymentName}</Link>
              }]),
          { header: 'Request', cell: (r) => (r.type === 'organisation' ? 'Organisation asks to join' : `Member of ${r.organisationName} asks to join`) },
          {
            header: 'Asked',
            cell: (r) => (<><FormattedDate value={r.requestedAt} precision={DATE_PRECISION.DATE} />{r.requestedBy ? `, ${r.requestedBy}` : ''}</>)
          },
          {
            right: true,
            cell: (r) => (
              <div className="flex gap-2 justify-end">
                <button type="button" className="btn-primary" onClick={() => decide(r, true)}>
                  Approve<span className="sr-only"> {r.who}</span>
                </button>
                <button type="button" className="btn-secondary" onClick={() => decide(r, false)}>
                  Decline<span className="sr-only"> {r.who}</span>
                </button>
              </div>
            )
          }
        ]}
      />
    </Section>
  )
}
