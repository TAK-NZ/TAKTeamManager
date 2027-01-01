import { useCallback, useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import toast from 'react-hot-toast'
import { ArrowLeftIcon, PlusIcon } from '@heroicons/react/24/outline'
import { deploymentsAPI } from '../services/api'
import FormattedDate, { DATE_PRECISION } from '../components/FormattedDate'
import DeploymentRequests from '../components/DeploymentRequests'
import { Badge, DataList, EndDate, Field, LinkButton, Modal, Section, TypeBadge, errorText, ownerName, todayIso } from '../components/DeploymentParts'

const ADDITION_TYPES = { person: 'Person', team: 'Team (follows its members)', organisation: 'Whole organisation' }

/** Pick one entry of a long list: type to filter, then press the entry. */
function Picker({ title, items, onPick, onClose }) {
  const [filter, setFilter] = useState('')
  const needle = filter.trim().toLowerCase()
  const matches = items.filter((item) => `${item.name} ${item.username || ''}`.toLowerCase().includes(needle))
  return (
    <Modal title={title} onClose={onClose} footer={<button type="button" className="btn-secondary" onClick={onClose}>Cancel</button>}>
      <Field id="picker-filter" label="Search">
        <input id="picker-filter" className="input" value={filter} onChange={(event) => setFilter(event.target.value)} />
      </Field>
      <ul className="max-h-72 overflow-y-auto divide-y divide-gray-200 dark:divide-gray-700">
        {matches.slice(0, 50).map((item) => (
          <li key={item.id}>
            <button type="button" className="w-full text-left px-2 py-3 text-sm text-gray-900 dark:text-gray-100 hover:bg-gray-100 dark:hover:bg-gray-700" onClick={() => onPick(item)}>
              {item.name}
              {item.username && <span className="block text-xs text-gray-500 dark:text-gray-400">{item.username}</span>}
            </button>
          </li>
        ))}
      </ul>
      {matches.length === 0 && <p className="text-sm text-gray-500 dark:text-gray-400">Nothing matches.</p>}
      {matches.length > 50 && <p className="text-xs text-gray-500 dark:text-gray-400">Showing 50 of {matches.length}. Type to narrow the list.</p>}
    </Modal>
  )
}

function Confirm({ title, children, confirmLabel, onConfirm, onClose }) {
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>Cancel</button>
          <button type="button" className="btn-danger" onClick={onConfirm}>{confirmLabel}</button>
        </>
      }
    >
      <p className="text-sm text-gray-700 dark:text-gray-300">{children}</p>
    </Modal>
  )
}

function EditDialog({ deployment, organisations, onSave, onClose }) {
  const [form, setForm] = useState({
    description: deployment.description || '',
    ownerTeamId: deployment.owner?.id || ''
  })
  const submit = (event) => {
    event.preventDefault()
    onSave({
      description: form.description,
      ...(deployment.isGlobalManager ? { ownerTeamId: form.ownerTeamId ? Number(form.ownerTeamId) : null } : {})
    })
  }
  return (
    <Modal
      title="Edit deployment"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="deployment-edit" className="btn-primary">Save</button>
        </>
      }
    >
      <form id="deployment-edit" onSubmit={submit} className="space-y-4">
        <Field id="edit-description" label="Description">
          <input id="edit-description" className="input" maxLength={500} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
        </Field>
        {deployment.isGlobalManager && (
          <Field id="edit-owner" label="Owning organisation">
            <select id="edit-owner" className="input" value={form.ownerTeamId} onChange={(e) => setForm({ ...form, ownerTeamId: e.target.value })}>
              <option value="">None (Global Managers)</option>
              {organisations.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          </Field>
        )}
      </form>
    </Modal>
  )
}

function EndDateDialog({ organisation, onSave, onClose }) {
  const [endsAt, setEndsAt] = useState(organisation.endsAt || '')
  const submit = (event) => {
    event.preventDefault()
    onSave(endsAt)
  }
  return (
    <Modal
      title={`End date for ${organisation.name}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="deployment-end-date" className="btn-primary">Save</button>
        </>
      }
    >
      <form id="deployment-end-date" onSubmit={submit}>
        <Field id="organisation-end" label="End date" hint="Its people are removed after this day. Other organisations keep their own dates.">
          <input id="organisation-end" type="date" className="input" required min={todayIso()} value={endsAt} onChange={(e) => setEndsAt(e.target.value)} />
        </Field>
      </form>
    </Modal>
  )
}

/** One deployment, for Global Managers and the admins of participating organisations. */
export default function DeploymentDetail() {
  const { deploymentId } = useParams()
  const navigate = useNavigate()
  const [deployment, setDeployment] = useState(null)
  const [missing, setMissing] = useState(false)
  const [dialog, setDialog] = useState(null)

  const load = useCallback(async () => {
    try {
      const response = await deploymentsAPI.detail(deploymentId)
      setDeployment(response.data)
    } catch (error) {
      if (error?.response?.status === 404) setMissing(true)
      else toast.error(errorText(error, 'Could not load the deployment'))
    }
  }, [deploymentId])

  useEffect(() => { load() }, [load])

  /** Run a change, close the dialog and reload. */
  const run = async (action, success) => {
    try {
      await action()
      toast.success(success)
      setDialog(null)
      await load()
    } catch (error) {
      toast.error(errorText(error, 'The change failed'))
    }
  }

  const open = async (loader, next) => {
    try {
      setDialog({ ...next, data: (await loader()).data })
    } catch (error) {
      toast.error(errorText(error, 'Could not load the list'))
    }
  }

  /** For a change after which this page may no longer be the viewer's to see: go back to the list. */
  const runAndLeavePage = async (action, success) => {
    try {
      await action()
      toast.success(success)
      navigate('/deployments')
    } catch (error) {
      toast.error(errorText(error, 'The change failed'))
    }
  }

  const removeOrganisation = (organisation) => {
    const action = () => deploymentsAPI.removeOrganisation(deployment.id, organisation.id)
    return organisation.isOwn && !deployment.isGlobalManager
      ? runAndLeavePage(action, `You have left ${deployment.name}`)
      : run(action, 'Removed')
  }

  const add = (organisationId, target) =>
    run(() => deploymentsAPI.addAddition(deployment.id, { organisationId, ...target }), 'Added')

  if (missing) return <p className="text-gray-600 dark:text-gray-400">Deployment not found.</p>
  if (!deployment) return <p className="text-gray-600 dark:text-gray-400">Loading…</p>

  const ended = Boolean(deployment.endedAt)
  const invitable = (organisations) =>
    organisations.filter((o) => !deployment.organisations.some((p) => p.id === o.id))

  return (
    <div className="space-y-6">
      <Link to="/deployments" className="inline-flex items-center gap-1 text-sm text-gray-500 dark:text-gray-400">
        <ArrowLeftIcon className="h-4 w-4" aria-hidden="true" />Deployments
      </Link>

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">{deployment.name}</h1>
          {deployment.description && <p className="text-gray-600 dark:text-gray-400">{deployment.description}</p>}
          <div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
            <TypeBadge deployment={deployment} />
            <span>Owner: {ownerName(deployment)}</span>
            <span aria-hidden="true">·</span>
            <span>{!ended && deployment.endsAt ? 'Ends ' : ''}</span>
            <EndDate deployment={deployment} />
          </div>
        </div>
        {(deployment.canManage || deployment.canEnd) && (
          <div className="flex gap-2">
            {deployment.canManage && (
              <button
                type="button"
                className="btn-primary"
                onClick={() => (deployment.isGlobalManager
                  ? open(deploymentsAPI.options, { kind: 'edit' })
                  : setDialog({ kind: 'edit', data: { organisations: [] } }))}
              >
                Edit
              </button>
            )}
            {deployment.canEnd && (
              <button type="button" className="btn-danger" onClick={() => setDialog({ kind: 'end' })}>End deployment</button>
            )}
          </div>
        )}
      </div>

      {!ended && <DeploymentRequests deploymentId={deployment.id} onDecided={load} />}

      {!ended && (
        <Section
          title={`Organisations (${deployment.organisations.length})`}
          note={deployment.standing
            ? "Each organisation's admins choose their own people."
            : "Each organisation's admins choose their own people and end date. The channel closes when the last one leaves."}
          action={deployment.canManage && (
            <button type="button" className="btn-secondary flex items-center" onClick={() => open(deploymentsAPI.options, { kind: 'invite' })}>
              <PlusIcon className="h-4 w-4 mr-2" aria-hidden="true" />Invite organisation
            </button>
          )}
        >
          <DataList
            empty="No organisation takes part yet."
            rows={deployment.organisations}
            columns={[
              { header: 'Organisation', cell: (o) => (<><span className="font-medium">{o.name}</span> {o.isOwner && <Badge>Owner</Badge>}</>) },
              { header: 'People', right: true, cell: (o) => o.people },
              { header: 'Joined', cell: (o) => <FormattedDate value={o.joinedAt} precision={DATE_PRECISION.DATE} /> },
              ...(deployment.standing
                ? []
                : [{
                    header: 'Until',
                    cell: (o) => (
                      <span className="inline-flex flex-wrap items-center gap-3">
                        <EndDate deployment={{ endsAt: o.endsAt }} />
                        {o.canSetEndDate && (
                          <LinkButton onClick={() => setDialog({ kind: 'endDate', organisation: o })}>
                            Change<span className="sr-only"> end date for {o.name}</span>
                          </LinkButton>
                        )}
                      </span>
                    )
                  }]),
              {
                right: true,
                cell: (o) => o.canRemove && (
                  <LinkButton danger onClick={() => setDialog({ kind: 'removeOrganisation', organisation: o })}>
                    {o.isOwn ? 'Leave' : 'Remove'}<span className="sr-only"> {o.name}</span>
                  </LinkButton>
                )
              }
            ]}
          />
        </Section>
      )}

      {!ended && deployment.organisations.filter((o) => o.canManagePeople).map((organisation) => (
        <Section
          key={organisation.id}
          title={`${organisation.name}: people (${organisation.people})`}
          action={
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn-secondary" onClick={() => open(() => deploymentsAPI.candidates(deployment.id, organisation.id), { kind: 'person', organisation })}>Add person</button>
              <button type="button" className="btn-secondary" onClick={() => open(() => deploymentsAPI.candidates(deployment.id, organisation.id), { kind: 'team', organisation })}>Add team</button>
              <button type="button" className="btn-secondary" onClick={() => setDialog({ kind: 'everyone', organisation })}>Add whole organisation</button>
            </div>
          }
        >
          <DataList
            empty="Nobody has been added yet."
            rows={deployment.additions.filter((a) => a.organisationId === organisation.id)}
            columns={[
              { header: 'Added', cell: (a) => <span className="font-medium">{a.name}</span> },
              { header: 'Type', cell: (a) => ADDITION_TYPES[a.type] },
              { header: 'People', right: true, cell: (a) => a.people },
              { header: 'Added by', cell: (a) => (<>{a.addedBy || 'Unknown'}, <FormattedDate value={a.addedAt} precision={DATE_PRECISION.DATE} /></>) },
              {
                right: true,
                cell: (a) => (
                  <LinkButton danger onClick={() => run(() => deploymentsAPI.removeAddition(deployment.id, a.id), 'Removed')}>
                    Remove<span className="sr-only"> {a.name}</span>
                  </LinkButton>
                )
              }
            ]}
          />
        </Section>
      ))}

      {dialog?.kind === 'edit' && (
        <EditDialog
          deployment={deployment}
          organisations={dialog.data.organisations}
          onClose={() => setDialog(null)}
          onSave={(data) => run(() => deploymentsAPI.update(deployment.id, data), 'Saved')}
        />
      )}
      {dialog?.kind === 'invite' && (
        <Picker
          title="Invite organisation"
          items={invitable(dialog.data.organisations)}
          onClose={() => setDialog(null)}
          onPick={(o) => run(() => deploymentsAPI.invite(deployment.id, o.id), `Invited ${o.name}`)}
        />
      )}
      {dialog?.kind === 'person' && (
        <Picker title="Add person" items={dialog.data.users} onClose={() => setDialog(null)} onPick={(user) => add(dialog.organisation.id, { userId: user.id })} />
      )}
      {dialog?.kind === 'team' && (
        <Picker title="Add team" items={dialog.data.teams} onClose={() => setDialog(null)} onPick={(team) => add(dialog.organisation.id, { teamId: team.id })} />
      )}
      {dialog?.kind === 'everyone' && (
        <Confirm
          title="Add whole organisation"
          confirmLabel="Add everyone"
          onClose={() => setDialog(null)}
          onConfirm={() => add(dialog.organisation.id, { teamId: dialog.organisation.id })}
        >
          Everyone in {dialog.organisation.name}, including people who join later, will get {deployment.name}. People on
          a channel can see each other&apos;s positions.
        </Confirm>
      )}
      {dialog?.kind === 'removeOrganisation' && (
        <Confirm
          title={dialog.organisation.isOwn ? 'Leave deployment' : 'Remove organisation'}
          confirmLabel={dialog.organisation.isOwn ? 'Leave' : 'Remove'}
          onClose={() => setDialog(null)}
          onConfirm={() => removeOrganisation(dialog.organisation)}
        >
          Everyone {dialog.organisation.name} added loses {deployment.name}.
          {dialog.organisation.isOwner && ' Another organisation, or TAK.NZ, takes over as the owner.'}
          {!deployment.standing && deployment.organisations.length === 1 && ' It is the last organisation, so the channel closes.'}
        </Confirm>
      )}
      {dialog?.kind === 'endDate' && (
        <EndDateDialog
          organisation={dialog.organisation}
          onClose={() => setDialog(null)}
          onSave={(endsAt) => run(() => deploymentsAPI.setEndDate(deployment.id, dialog.organisation.id, endsAt), 'Saved')}
        />
      )}
      {dialog?.kind === 'end' && (
        <Confirm
          title="End deployment"
          confirmLabel="End deployment"
          onClose={() => setDialog(null)}
          onConfirm={() => runAndLeavePage(() => deploymentsAPI.end(deployment.id), 'Deployment ended')}
        >
          Every organisation on it loses {deployment.name} now, not only yours. Creating a deployment for this country
          again starts with nobody on it.
        </Confirm>
      )}
    </div>
  )
}
