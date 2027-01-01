import { useEffect, useState } from 'react'
import toast from 'react-hot-toast'
import { jointChannelsAPI } from '../services/api'
import { Modal, Field, errorText } from './DeploymentParts'

/** Create a joint channel and choose who to share it with. */
export default function JointChannelFormDialog({ isGlobalManager, organisation, onClose, onCreated }) {
  const [options, setOptions] = useState(null)
  const [form, setForm] = useState({ name: '', description: '', endsAt: '', ownerTeamId: '', invite: [] })
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    jointChannelsAPI.options()
      .then((response) => setOptions(response.data))
      .catch((error) => toast.error(errorText(error, 'Could not load the organisations')))
  }, [])

  const set = (key) => (event) => setForm((current) => ({ ...current, [key]: event.target.value }))
  const ownerId = isGlobalManager ? Number(form.ownerTeamId) || null : organisation?.id
  const partners = (options?.organisations || []).filter((o) => o.id !== ownerId)
  const toggle = (teamId) => setForm((current) => ({
    ...current,
    invite: current.invite.includes(teamId) ? current.invite.filter((i) => i !== teamId) : [...current.invite, teamId]
  }))
  const chosen = form.invite.filter((teamId) => teamId !== ownerId)

  const submit = async (event) => {
    event.preventDefault()
    if (chosen.length === 0) {
      toast.error('Choose at least one organisation to share with')
      return
    }
    setSaving(true)
    try {
      await jointChannelsAPI.create({
        name: form.name,
        description: form.description,
        endsAt: form.endsAt,
        ownerTeamId: isGlobalManager ? ownerId : null,
        invite: chosen
      })
      toast.success('Channel created')
      onCreated()
    } catch (error) {
      toast.error(errorText(error, 'Could not create the channel'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      title="Create joint channel"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="joint-channel-form" className="btn-primary" disabled={saving || !options}>Create channel</button>
        </>
      }
    >
      <form id="joint-channel-form" onSubmit={submit} className="space-y-4">
        <Field
          id="joint-name"
          label="Channel name"
          hint={`Shown in TAK as Joint - ${form.name.trim() || '<name>'}. Everyone on it sees this name, so do not name a unit, target or operation.`}
        >
          <input id="joint-name" className="input" required minLength={2} maxLength={40} value={form.name} onChange={set('name')} />
        </Field>
        <Field id="joint-description" label="Description (optional)" hint="Also shown in TAK.">
          <input id="joint-description" className="input" maxLength={500} value={form.description} onChange={set('description')} />
        </Field>
        {isGlobalManager && (
          <Field id="joint-owner" label="Owning organisation">
            <select id="joint-owner" className="input" required value={form.ownerTeamId} onChange={set('ownerTeamId')}>
              <option value="">Choose an organisation</option>
              {(options?.organisations || []).map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          </Field>
        )}
        <fieldset>
          <legend className="text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Share with</legend>
          <div className="max-h-40 overflow-y-auto rounded-lg border border-gray-200 dark:border-gray-600 p-1">
            {partners.map((o) => (
              <label key={o.id} className="flex items-center gap-2 rounded-lg p-2 text-sm text-gray-900 dark:text-gray-100 cursor-pointer hover:bg-gray-100 dark:hover:bg-gray-700">
                <input type="checkbox" checked={form.invite.includes(o.id)} onChange={() => toggle(o.id)} />
                {o.name}
              </label>
            ))}
            {options && partners.length === 0 && <p className="p-2 text-sm text-gray-500 dark:text-gray-400">There is no organisation to share with.</p>}
          </div>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            Each one sees this whole list before it adds anyone.
            {!isGlobalManager && ' A private organisation is not listed: it has to create the channel and invite you.'}
          </p>
        </fieldset>
        <Field id="joint-end" label="End date" hint="Required, at most 12 months from today. You can extend it later, as often as needed, before the channel ends. Everyone is removed after this day.">
          <input
            id="joint-end" type="date" className="input" required
            min={options?.earliestEndDate} max={options?.latestEndDate}
            value={form.endsAt} onChange={set('endsAt')}
          />
        </Field>
        {!isGlobalManager && organisation && (
          <p className="text-sm text-gray-600 dark:text-gray-400">Owner: <strong>{organisation.name}</strong></p>
        )}
      </form>
    </Modal>
  )
}
