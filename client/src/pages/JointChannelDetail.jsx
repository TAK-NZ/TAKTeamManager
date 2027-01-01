import { useCallback, useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import toast from 'react-hot-toast'
import { ArrowLeftIcon, ExclamationTriangleIcon, PlusIcon } from '@heroicons/react/24/outline'
import { jointChannelsAPI } from '../services/api'
import FormattedDate, { DATE_PRECISION } from '../components/FormattedDate'
import { Badge, Confirm, DataList, EndDate, Field, LinkButton, Modal, Picker, Section, errorText, todayIso } from '../components/DeploymentParts'

const ADDITION_TYPES = { person: 'Person', team: 'Team (follows its members)' }

const list = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`)

/** Shown when the server asks for a private team to be shared knowingly. */
function PrivateTeamConfirm({ channelName, choice, warning, onConfirm, onClose }) {
  const [told, setTold] = useState(false)
  const partners = warning.partners.length ? list(warning.partners) : 'Other organisations on the channel'
  return (
    <Modal
      title={`Add ${choice.name}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>Cancel</button>
          <button type="button" className="btn-primary" disabled={!told} onClick={onConfirm}>Add</button>
        </>
      }
    >
      <div className="space-y-3 text-sm text-gray-700 dark:text-gray-300">
        <p>
          {choice.target.teamId
            ? `Everyone in ${choice.name}, including people who join it later, will get ${channelName}.`
            : `${choice.name} will get ${channelName}.`}
        </p>
        <div className="flex gap-2 rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/40 p-3 text-amber-900 dark:text-amber-200">
          <ExclamationTriangleIcon className="h-5 w-5 flex-shrink-0" aria-hidden="true" />
          <div>
            <p className="font-medium">
              This shares {warning.privateTeams.length === 1 ? 'a private team' : 'private teams'} ({list(warning.privateTeams)}).
              {' '}{partners} will see, in TAK:
            </p>
            <ul className="list-disc pl-5 mt-1">
              <li>
                each member&apos;s callsign, which can include the team code
                {warning.exampleCallsign ? <>, for example <strong>{warning.exampleCallsign}</strong></> : null};
              </li>
              <li>each member&apos;s position, as soon as they get the channel. New channels start switched on.</li>
            </ul>
          </div>
        </div>
        <label className="flex items-start gap-2 -m-2 p-2 rounded-lg cursor-pointer">
          <input type="checkbox" className="mt-1" checked={told} onChange={(event) => setTold(event.target.checked)} />
          <span>I have told the people concerned, and this is what we want.</span>
        </label>
      </div>
    </Modal>
  )
}

function EditDialog({ channel, onSave, onClose }) {
  const [form, setForm] = useState({ endsAt: channel.endsAt, description: channel.description || '' })
  const submit = (event) => {
    event.preventDefault()
    onSave(form)
  }
  return (
    <Modal
      title="Edit channel"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="joint-edit" className="btn-primary">Save</button>
        </>
      }
    >
      <form id="joint-edit" onSubmit={submit} className="space-y-4">
        <Field id="joint-edit-end" label="End date" hint="At most 12 months from today. You can extend it again later, as long as the channel has not ended. Everyone is removed after this day.">
          <input
            id="joint-edit-end" type="date" className="input" required min={todayIso()} max={channel.latestEndDate}
            value={form.endsAt} onChange={(e) => setForm({ ...form, endsAt: e.target.value })}
          />
        </Field>
        <Field id="joint-edit-description" label="Description" hint="Also shown in TAK.">
          <input id="joint-edit-description" className="input" maxLength={500} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
        </Field>
      </form>
    </Modal>
  )
}

/** One joint channel, for Global Managers and the admins of the organisations on it. */
export default function JointChannelDetail() {
  const { channelId } = useParams()
  const navigate = useNavigate()
  const [channel, setChannel] = useState(null)
  const [missing, setMissing] = useState(false)
  const [dialog, setDialog] = useState(null)

  const load = useCallback(async () => {
    try {
      const response = await jointChannelsAPI.detail(channelId)
      setChannel(response.data)
    } catch (error) {
      if (error?.response?.status === 404) setMissing(true)
      else toast.error(errorText(error, 'Could not load the channel'))
    }
  }, [channelId])
  useEffect(() => { load() }, [load])

  /** Run a change, close the dialog and reload. */
  const run = async (action, success) => {
    try {
      const response = await action()
      toast.success(typeof success === 'function' ? success(response) : success)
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

  // These can take the page away from the viewer, so go back to the list.
  const leavePage = async (action, success) => {
    try {
      await action()
      toast.success(success)
      navigate('/joint-channels')
    } catch (error) {
      toast.error(errorText(error, 'The change failed'))
    }
  }

  const add = async (organisationId, choice, acknowledgePrivate = false) => {
    try {
      await jointChannelsAPI.addAddition(channel.id, { organisationId, ...choice.target, acknowledgePrivate })
      toast.success('Added')
      setDialog(null)
      await load()
    } catch (error) {
      const warning = error?.response?.data
      if (warning?.code === 'private_team') setDialog({ kind: 'private', organisationId, choice, warning })
      else toast.error(errorText(error, 'The change failed'))
    }
  }

  if (missing) return <p className="text-gray-600 dark:text-gray-400">Channel not found.</p>
  if (!channel) return <p className="text-gray-600 dark:text-gray-400">Loading…</p>

  const ended = Boolean(channel.endedAt)
  const taken = [...channel.organisations.map((o) => o.id), ...channel.invitations.map((i) => i.organisation.id)]
  const organisationRows = [
    ...channel.organisations,
    ...channel.invitations.map((i) => ({ id: `invitation-${i.id}`, name: i.organisation.name, invitation: i }))
  ]

  return (
    // The dialogs sit outside the spaced column, or their backdrop takes its margin.
    <>
    <div className="space-y-6">
      <Link to="/joint-channels" className="inline-flex items-center gap-1 text-sm text-gray-500 dark:text-gray-400">
        <ArrowLeftIcon className="h-4 w-4" aria-hidden="true" />Joint Channels
      </Link>

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">{channel.name}</h1>
          {channel.description && <p className="text-gray-600 dark:text-gray-400">{channel.description}</p>}
          <div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
            <Badge>Private</Badge>
            <span>Owner: {channel.owner?.name || 'TAK.NZ'}</span>
            <span aria-hidden="true">·</span>
            {!ended && <span>Ends</span>}
            <EndDate deployment={channel} />
          </div>
        </div>
        {channel.canManage && (
          <div className="flex gap-2">
            <button type="button" className="btn-primary" onClick={() => setDialog({ kind: 'edit' })}>Edit</button>
            <button type="button" className="btn-danger" onClick={() => setDialog({ kind: 'end' })}>End channel</button>
          </div>
        )}
      </div>

      {!ended && (
        <Section
          title={`Organisations (${channel.organisations.length})`}
          note="Each organisation's admins choose their own people and see only a head count for the others. A new organisation needs the approval of every organisation with people here."
          action={channel.canManage && (
            <button type="button" className="btn-secondary flex items-center" onClick={() => open(jointChannelsAPI.options, { kind: 'invite' })}>
              <PlusIcon className="h-4 w-4 mr-2" aria-hidden="true" />Invite organisation
            </button>
          )}
        >
          <DataList
            empty="No organisation takes part."
            rows={organisationRows}
            columns={[
              {
                header: 'Organisation',
                cell: (o) => (
                  <>
                    <span className="font-medium">{o.name}</span>{' '}
                    {o.isOwner && <Badge>Owner</Badge>}
                    {o.invitation && (
                      <>
                        <Badge tone="amber">Waiting for approval</Badge>
                        <span className="block text-xs font-normal text-gray-500 dark:text-gray-400">
                          Waiting for {list(o.invitation.waitingFor)}.
                          {o.invitation.approved.length > 0 && ` Approved by ${list(o.invitation.approved)}.`}
                        </span>
                      </>
                    )}
                  </>
                )
              },
              { header: 'People', right: true, cell: (o) => (o.invitation ? '–' : o.people) },
              { header: 'Joined', cell: (o) => (o.invitation ? '–' : <FormattedDate value={o.joinedAt} precision={DATE_PRECISION.DATE} />) },
              {
                right: true,
                cell: (o) => {
                  if (o.invitation) {
                    return o.invitation.canWithdraw && (
                      <LinkButton danger onClick={() => run(() => jointChannelsAPI.withdrawInvitation(channel.id, o.invitation.id), 'Withdrawn')}>
                        Withdraw<span className="sr-only"> {o.name}</span>
                      </LinkButton>
                    )
                  }
                  return o.canRemove && (
                    <LinkButton danger onClick={() => setDialog({ kind: 'removeOrganisation', organisation: o })}>
                      {o.isOwn ? 'Leave' : 'Remove'}<span className="sr-only"> {o.name}</span>
                    </LinkButton>
                  )
                }
              }
            ]}
          />
        </Section>
      )}

      {!ended && channel.organisations.filter((o) => o.canManagePeople).map((organisation) => (
        <Section
          key={organisation.id}
          title={`${organisation.name}: people (${organisation.people})`}
          action={
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn-secondary" onClick={() => open(() => jointChannelsAPI.candidates(channel.id, organisation.id), { kind: 'person', organisation })}>Add person</button>
              <button type="button" className="btn-secondary" onClick={() => open(() => jointChannelsAPI.candidates(channel.id, organisation.id), { kind: 'team', organisation })}>Add team</button>
            </div>
          }
        >
          <DataList
            empty="Nobody has been added yet."
            rows={channel.additions.filter((a) => a.organisationId === organisation.id)}
            columns={[
              {
                header: 'Added',
                cell: (a) => (
                  <>
                    <span className="font-medium">{a.name}</span>{' '}
                    {a.isPrivate && <Badge tone="amber">Private team</Badge>}
                  </>
                )
              },
              { header: 'Type', cell: (a) => ADDITION_TYPES[a.type] },
              { header: 'People', right: true, cell: (a) => a.people },
              { header: 'Added by', cell: (a) => (<>{a.addedBy || 'Unknown'}, <FormattedDate value={a.addedAt} precision={DATE_PRECISION.DATE} /></>) },
              {
                right: true,
                cell: (a) => (
                  <LinkButton danger onClick={() => run(() => jointChannelsAPI.removeAddition(channel.id, a.id), 'Removed')}>
                    Remove<span className="sr-only"> {a.name}</span>
                  </LinkButton>
                )
              }
            ]}
          />
        </Section>
      ))}

    </div>

      {dialog?.kind === 'edit' && (
        <EditDialog channel={channel} onClose={() => setDialog(null)} onSave={(data) => run(() => jointChannelsAPI.update(channel.id, data), 'Saved')} />
      )}
      {dialog?.kind === 'invite' && (
        <Picker
          title="Invite organisation"
          items={dialog.data.organisations.filter((o) => !taken.includes(o.id))}
          onClose={() => setDialog(null)}
          onPick={(o) => run(
            () => jointChannelsAPI.invite(channel.id, o.id),
            (response) => (response.data?.pending ? `${o.name} joins once approved` : `Invited ${o.name}`)
          )}
        />
      )}
      {dialog?.kind === 'person' && (
        <Picker title="Add person" items={dialog.data.users} onClose={() => setDialog(null)}
          onPick={(user) => add(dialog.organisation.id, { name: user.name, target: { userId: user.id } })} />
      )}
      {dialog?.kind === 'team' && (
        <Picker title="Add team" items={dialog.data.teams} onClose={() => setDialog(null)}
          onPick={(team) => add(dialog.organisation.id, { name: team.name, target: { teamId: team.id } })} />
      )}
      {dialog?.kind === 'private' && (
        <PrivateTeamConfirm
          channelName={channel.name}
          choice={dialog.choice}
          warning={dialog.warning}
          onClose={() => setDialog(null)}
          onConfirm={() => add(dialog.organisationId, dialog.choice, true)}
        />
      )}
      {dialog?.kind === 'removeOrganisation' && (
        <Confirm
          title={dialog.organisation.isOwn ? 'Leave channel' : 'Remove organisation'}
          confirmLabel={dialog.organisation.isOwn ? 'Leave' : 'Remove'}
          onClose={() => setDialog(null)}
          onConfirm={() => {
            const action = () => jointChannelsAPI.removeOrganisation(channel.id, dialog.organisation.id)
            if (dialog.organisation.isOwn && !channel.isGlobalManager) leavePage(action, 'Left the channel')
            else run(action, 'Removed')
          }}
        >
          Everyone {dialog.organisation.name} added loses {channel.name}.
          {channel.organisations.length === 1 && ' It is the last organisation, so the channel ends.'}
        </Confirm>
      )}
      {dialog?.kind === 'end' && (
        <Confirm
          title="End channel"
          confirmLabel="End channel"
          onClose={() => setDialog(null)}
          onConfirm={() => leavePage(() => jointChannelsAPI.end(channel.id), 'Channel ended')}
        >
          Everyone loses {channel.name} now. The name cannot be used again.
        </Confirm>
      )}
    </>
  )
}
