import { useEffect, useState } from 'react'
import toast from 'react-hot-toast'
import { deploymentsAPI } from '../services/api'
import { Modal, Field, errorText, todayIso } from './DeploymentParts'

/** Create a deployment, or reopen an ended one for the same country. */
export default function DeploymentFormDialog({ isGlobalManager, organisationName, onClose, onCreated }) {
  const [options, setOptions] = useState(null)
  const [form, setForm] = useState({ countryCode: '', endsAt: '', description: '', ownerTeamId: '', invite: [], listed: true })
  const [saving, setSaving] = useState(false)
  // The active deployment already holding the chosen country, when the server offers asking to join it.
  const [taken, setTaken] = useState(null)

  useEffect(() => {
    deploymentsAPI.options()
      .then((response) => setOptions(response.data))
      .catch((error) => toast.error(errorText(error, 'Could not load the countries')))
  }, [])

  const set = (key) => (event) => {
    if (key === 'countryCode') setTaken(null)
    setForm((current) => ({ ...current, [key]: event.target.value }))
  }
  const askToJoin = async () => {
    try {
      await deploymentsAPI.requestToJoin(taken, 'organisation')
      toast.success('Request sent')
      onCreated()
    } catch (error) {
      toast.error(errorText(error, 'Could not send the request'))
    }
  }
  const country = options?.countries.find((c) => c.code === form.countryCode)
  const standing = Boolean(country?.standing)
  const organisations = options?.organisations || []
  const chosen = organisations.filter((o) => form.invite.includes(o.id))

  const submit = async (event) => {
    event.preventDefault()
    setSaving(true)
    try {
      await deploymentsAPI.create({
        countryCode: form.countryCode,
        endsAt: standing ? null : form.endsAt,
        description: form.description,
        listed: form.listed,
        ownerTeamId: form.ownerTeamId ? Number(form.ownerTeamId) : null,
        invite: form.invite
      })
      toast.success('Deployment created')
      onCreated()
    } catch (error) {
      toast.error(errorText(error, 'Could not create the deployment'))
      if (!isGlobalManager && error?.response?.data?.deploymentId) setTaken(error.response.data.deploymentId)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      title="Create deployment"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="deployment-form" className="btn-primary" disabled={saving || !options}>Create</button>
        </>
      }
    >
      <form id="deployment-form" onSubmit={submit} className="space-y-4">
        <Field
          id="deployment-country"
          label="Country"
          hint={country ? `Channel name: Overseas - ${country.name}` : undefined}
        >
          <select id="deployment-country" className="input" required value={form.countryCode} onChange={set('countryCode')}>
            <option value="">Choose a country</option>
            {options?.countries.map((c) => (
              <option key={c.code} value={c.code}>{c.name}{c.standing ? ' (standing)' : ''}</option>
            ))}
          </select>
        </Field>

        {standing ? (
          <p className="text-sm text-gray-600 dark:text-gray-400">A standing Pacific channel has no end date.</p>
        ) : (
          <Field id="deployment-end" label="End date" hint="Everyone is removed after this day. You can extend it.">
            <input id="deployment-end" type="date" className="input" required min={todayIso()} value={form.endsAt} onChange={set('endsAt')} />
          </Field>
        )}

        {taken && (
          <div className="rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/40 p-3 text-sm text-amber-900 dark:text-amber-200">
            <p>There is already a deployment for this country.</p>
            <button type="button" className="btn-secondary mt-2" onClick={askToJoin}>Ask to join it</button>
          </div>
        )}

        <Field id="deployment-description" label="Description">
          <input id="deployment-description" className="input" maxLength={500} value={form.description} onChange={set('description')} />
        </Field>

        {isGlobalManager && (
          <Field id="deployment-owner" label="Owning organisation (optional)" hint="Without one, Global Managers manage it.">
            <select id="deployment-owner" className="input" value={form.ownerTeamId} onChange={set('ownerTeamId')}>
              <option value="">None</option>
              {organisations.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          </Field>
        )}

        <Field id="deployment-invite" label="Invite organisations (optional)" hint="Their admins choose their own people.">
          <select
            id="deployment-invite"
            className="input"
            value=""
            onChange={(event) => {
              const teamId = Number(event.target.value)
              if (teamId) setForm((current) => ({ ...current, invite: [...new Set([...current.invite, teamId])] }))
            }}
          >
            <option value="">Add an organisation</option>
            {organisations
              .filter((o) => !form.invite.includes(o.id) && o.name !== organisationName)
              .map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
          {chosen.length > 0 && (
            <ul className="mt-2 flex flex-wrap gap-2">
              {chosen.map((o) => (
                <li key={o.id}>
                  <button
                    type="button"
                    className="rounded-full bg-gray-100 dark:bg-gray-700 px-3 py-2 text-sm text-gray-900 dark:text-gray-100"
                    onClick={() => setForm((current) => ({ ...current, invite: current.invite.filter((i) => i !== o.id) }))}
                  >
                    {o.name} <span aria-hidden="true">×</span><span className="sr-only">(remove)</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Field>

        <label className="flex items-start gap-2 -m-2 p-2 rounded-lg cursor-pointer text-sm text-gray-700 dark:text-gray-300">
          <input
            type="checkbox"
            className="mt-1"
            checked={form.listed}
            onChange={(event) => setForm((current) => ({ ...current, listed: event.target.checked }))}
          />
          <span>List it for other organisations, so they can ask to join</span>
        </label>

        {!isGlobalManager && organisationName && (
          <p className="text-sm text-gray-600 dark:text-gray-400">Owner: <strong>{organisationName}</strong></p>
        )}
      </form>
    </Modal>
  )
}
