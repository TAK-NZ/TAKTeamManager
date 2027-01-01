import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import toast from 'react-hot-toast'
import { PlusIcon } from '@heroicons/react/24/outline'
import { jointChannelsAPI } from '../services/api'
import JointChannelFormDialog from '../components/JointChannelFormDialog'
import { DataList, EndDate, Section, errorText } from '../components/DeploymentParts'

const nameColumn = {
  header: 'Channel',
  cell: (c) => (
    <>
      <span className="font-medium">{c.name}</span>
      {(c.addedThrough || c.description) && (
        <span className="block text-xs font-normal text-gray-500 dark:text-gray-400">
          {c.addedThrough ? `Added as part of ${c.addedThrough}` : c.description}
        </span>
      )}
    </>
  )
}
const sharedColumn = { header: 'Shared with', cell: (c) => c.sharedWith.join(', ') }
const ownerColumn = { header: 'Owner', cell: (c) => c.owner?.name || 'TAK.NZ' }
const manageColumn = {
  right: true,
  cell: (c) => (
    <Link to={`/joint-channels/${c.id}`} className="-m-2 p-2 rounded-lg text-sm font-medium text-blue-600 dark:text-blue-400">
      Manage<span className="sr-only"> {c.name}</span>
    </Link>
  )
}

/** The Joint Channels page: which sections it has depends on the viewer's role, as the server returns them. */
export default function JointChannels() {
  const [data, setData] = useState(null)
  const [unavailable, setUnavailable] = useState(false)
  const [creating, setCreating] = useState(false)

  const load = useCallback(async () => {
    try {
      const response = await jointChannelsAPI.overview()
      setData(response.data)
    } catch (error) {
      if (error?.response?.status === 404) setUnavailable(true)
      else toast.error(errorText(error, 'Could not load joint channels'))
    }
  }, [])
  useEffect(() => { load() }, [load])

  if (unavailable) return <p className="text-gray-600 dark:text-gray-400">Joint channels are not available.</p>
  if (!data) return <p className="text-gray-600 dark:text-gray-400">Loading…</p>

  return (
    // The dialogs sit outside the spaced column, or their backdrop takes its margin.
    <>
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Joint Channels</h1>
          <p className="text-gray-600 dark:text-gray-400">
            Private channels shared with other organisations. Only the organisations on a channel can see that it exists.
          </p>
        </div>
        {data.canCreate && (
          <button type="button" className="btn-primary flex items-center" onClick={() => setCreating(true)}>
            <PlusIcon className="h-4 w-4 mr-2" aria-hidden="true" />Create joint channel
          </button>
        )}
      </div>

      <Section title="Your joint channels">
        <DataList
          empty="You are not on any joint channel."
          rows={data.mine}
          columns={[nameColumn, sharedColumn, { header: 'You have it until', cell: (c) => <EndDate deployment={c} /> }]}
        />
      </Section>

      {data.isOrgAdmin && (
        <Section title={`${data.organisation?.name}'s joint channels`}>
          <DataList
            empty="Your organisation is not on any joint channel."
            rows={data.organisationChannels}
            columns={[
              nameColumn,
              sharedColumn,
              ownerColumn,
              { header: 'Your people', right: true, cell: (c) => c.organisationPeople },
              { header: 'Ends', cell: (c) => <EndDate deployment={c} /> },
              manageColumn
            ]}
          />
        </Section>
      )}

      {data.isGlobalManager && (
        <Section title="All joint channels" note="Visible to Global Managers. An ended channel keeps its name.">
          <DataList
            empty="No joint channels yet."
            rows={data.allChannels}
            columns={[
              nameColumn,
              ownerColumn,
              { header: 'Organisations', right: true, cell: (c) => c.organisationCount },
              { header: 'People', right: true, cell: (c) => c.people },
              { header: 'Ends', cell: (c) => <EndDate deployment={c} /> },
              manageColumn
            ]}
          />
        </Section>
      )}

    </div>

      {creating && (
        <JointChannelFormDialog
          isGlobalManager={data.isGlobalManager}
          organisation={data.organisation}
          onClose={() => setCreating(false)}
          onCreated={() => { setCreating(false); load() }}
        />
      )}
    </>
  )
}
