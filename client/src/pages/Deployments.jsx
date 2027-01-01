import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import toast from 'react-hot-toast'
import { PlusIcon } from '@heroicons/react/24/outline'
import { deploymentsAPI } from '../services/api'
import DeploymentFormDialog from '../components/DeploymentFormDialog'
import FormattedDate, { DATE_PRECISION, TOOLTIP_SIDES } from '../components/FormattedDate'
import { Badge, DataList, EndDate, Section, TypeBadge, ownerName, errorText } from '../components/DeploymentParts'

const nameColumn = {
  header: 'Channel',
  cell: (d) => (
    <>
      <span className="font-medium">{d.name}</span>
      {d.description && <span className="block text-xs font-normal text-gray-500 dark:text-gray-400">{d.description}</span>}
    </>
  )
}
const typeColumn = { header: 'Type', cell: (d) => <TypeBadge deployment={d} /> }
const ownerColumn = { header: 'Owner', cell: ownerName }
const endsColumn = { header: 'Ends', cell: (d) => <EndDate deployment={d} /> }

const askColumn = (onAsk) => ({
  right: true,
  cell: (d) =>
    d.requestedAt ? (
      <Badge tone="amber">Requested <FormattedDate value={d.requestedAt} precision={DATE_PRECISION.DATE} side={TOOLTIP_SIDES.LEFT} /></Badge>
    ) : (
      <button type="button" className="btn-secondary" onClick={() => onAsk(d)}>
        Ask to join<span className="sr-only"> {d.name}</span>
      </button>
    )
})

const manageLink = (label) => ({
  right: true,
  cell: (d) => (
    <Link to={`/deployments/${d.id}`} className="-m-2 p-2 rounded-lg text-sm font-medium text-blue-600 dark:text-blue-400">
      {label(d)}<span className="sr-only"> {d.name}</span>
    </Link>
  )
})

/** The Deployments page: which sections it has depends on the viewer's role, as the server returns them. */
export default function Deployments() {
  const [data, setData] = useState(null)
  const [unavailable, setUnavailable] = useState(false)
  const [creating, setCreating] = useState(false)

  const load = useCallback(async () => {
    try {
      const response = await deploymentsAPI.overview()
      setData(response.data)
    } catch (error) {
      if (error?.response?.status === 404) setUnavailable(true)
      else toast.error(errorText(error, 'Could not load deployments'))
    }
  }, [])

  useEffect(() => { load() }, [load])

  const seed = async () => {
    try {
      const response = await deploymentsAPI.seedStanding()
      toast.success(`Created ${response.data.created} standing channels`)
      load()
    } catch (error) {
      toast.error(errorText(error, 'Could not create the standing channels'))
    }
  }

  const ask = (type) => async (deployment) => {
    try {
      await deploymentsAPI.requestToJoin(deployment.id, type)
      toast.success('Request sent')
      load()
    } catch (error) {
      toast.error(errorText(error, 'Could not send the request'))
    }
  }

  if (unavailable) return <p className="text-gray-600 dark:text-gray-400">Deployments are not available.</p>
  if (!data) return <p className="text-gray-600 dark:text-gray-400">Loading…</p>

  const organisation = data.organisation?.name

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Deployments</h1>
          <p className="text-gray-600 dark:text-gray-400">Overseas channels for people deployed outside New Zealand.</p>
        </div>
        {data.canCreate && (
          <button type="button" className="btn-primary flex items-center" onClick={() => setCreating(true)}>
            <PlusIcon className="h-4 w-4 mr-2" aria-hidden="true" />Create deployment
          </button>
        )}
      </div>

      <Section title="Your deployments">
        <DataList
          empty="You are not on any deployment."
          rows={data.mine}
          columns={[
            {
              header: 'Channel',
              cell: (d) => (
                <>
                  <span className="font-medium">{d.name}</span>
                  <span className="block text-xs font-normal text-gray-500 dark:text-gray-400">
                    {d.addedThrough ? `Added as part of ${d.addedThrough}` : d.description}
                  </span>
                </>
              )
            },
            typeColumn,
            ownerColumn,
            { header: 'You have it until', cell: (d) => <EndDate deployment={d} /> }
          ]}
        />
      </Section>

      {!data.isOrgAdmin && data.organisationAlso.length > 0 && (
        <Section title={`${organisation} is also on`} note="Your organisation's admin approves requests to join.">
          <DataList rows={data.organisationAlso} columns={[nameColumn, typeColumn, ownerColumn, endsColumn, askColumn(ask('member'))]} />
        </Section>
      )}

      {data.isOrgAdmin && (
        <Section title={`${organisation}'s deployments`}>
          <DataList
            empty="Your organisation is not on any deployment."
            rows={data.organisationDeployments}
            columns={[
              nameColumn,
              typeColumn,
              ownerColumn,
              { header: 'Your people', right: true, cell: (d) => d.organisationPeople },
              endsColumn,
              manageLink((d) => (d.organisationPeople === 0 ? 'Add people' : 'Manage'))
            ]}
          />
        </Section>
      )}

      {data.isOrgAdmin && data.otherDeployments.length > 0 && (
        <Section title="Other active deployments" note="Your organisation is not on these. The owner approves requests to join.">
          <DataList rows={data.otherDeployments} columns={[nameColumn, typeColumn, ownerColumn, endsColumn, askColumn(ask('organisation'))]} />
        </Section>
      )}

      {data.isGlobalManager && (
        <Section
          title="All deployments"
          note="Visible to Global Managers."
          action={data.missingStanding.length > 0 && (
            <button type="button" className="btn-secondary" onClick={seed}>
              Create standing Pacific channels ({data.missingStanding.length})
            </button>
          )}
        >
          <DataList
            empty="No deployments yet."
            rows={data.allDeployments}
            columns={[
              nameColumn,
              typeColumn,
              { header: 'Owner', cell: (d) => (<>{ownerName(d)} {!d.listed && <Badge>Unlisted</Badge>}</>) },
              { header: 'Organisations', right: true, cell: (d) => d.organisationCount },
              { header: 'People', right: true, cell: (d) => d.people },
              endsColumn,
              manageLink(() => 'Manage')
            ]}
          />
        </Section>
      )}

      {creating && (
        <DeploymentFormDialog
          isGlobalManager={data.isGlobalManager}
          organisationName={organisation}
          onClose={() => setCreating(false)}
          onCreated={() => { setCreating(false); load() }}
        />
      )}
    </div>
  )
}
