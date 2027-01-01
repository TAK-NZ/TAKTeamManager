/** The Deployments pages: each role gets its own sections, and actions send what the server expects. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import Deployments from './Deployments'
import DeploymentDetail from './DeploymentDetail'
import { deploymentsAPI } from '../services/api'

globalThis.React = React

vi.mock('../services/api', () => ({
  deploymentsAPI: {
    overview: vi.fn(),
    detail: vi.fn(),
    options: vi.fn(),
    create: vi.fn(),
    candidates: vi.fn(),
    addAddition: vi.fn(),
    removeAddition: vi.fn(),
    end: vi.fn(),
    removeOrganisation: vi.fn(),
    setEndDate: vi.fn(),
    seedStanding: vi.fn(),
    leave: vi.fn(),
    withdrawRequest: vi.fn(),
    requests: vi.fn().mockResolvedValue({ data: { requests: [] } }),
    requestToJoin: vi.fn(),
    approveRequest: vi.fn(),
    declineRequest: vi.fn()
  }
}))
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }))

const canada = {
  id: 3, countryCode: 'CAN', name: 'Overseas - Canada', description: 'Wildfire support', standing: false,
  owner: { id: 1, name: 'Fire' }, endsAt: '2099-08-30', endedAt: null
}
const member = {
  isGlobalManager: false, isOrgAdmin: false, canCreate: false, organisation: { id: 2, name: 'Police' },
  mine: [{ ...canada, canLeave: false, stayReason: 'team', stayTeam: 'Liaison' }], organisationAlso: []
}

let container
let root

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  vi.clearAllMocks()
  deploymentsAPI.requests.mockResolvedValue({ data: { requests: [] } })
  container = document.createElement('div')
  document.body.appendChild(container)
})

afterEach(async () => {
  if (root) {
    await act(async () => root.unmount())
    root = null
  }
  container.remove()
  globalThis.IS_REACT_ACT_ENVIRONMENT = false
})

const renderAt = async (path) => {
  root = createRoot(container)
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/deployments" element={<Deployments />} />
          <Route path="/deployments/:deploymentId" element={<DeploymentDetail />} />
        </Routes>
      </MemoryRouter>
    )
  })
}

const all = (selector) => Array.from(container.querySelectorAll(selector))
const text = () => container.textContent
const headings = () => all('h2').map((h) => h.textContent)
const button = (name) => all('button').find((b) => b.textContent.trim() === name)
const dialog = () => container.querySelector('[role="dialog"]')

const click = async (element) => {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

/** React tracks the value it last saw, so set it through the prototype's setter before firing the event. */
const change = async (selector, value) => {
  const element = container.querySelector(selector)
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set
  await act(async () => {
    setter.call(element, value)
    element.dispatchEvent(new Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
}

describe('Deployments', () => {
  it('shows a member their own channels and no admin controls', async () => {
    deploymentsAPI.overview.mockResolvedValue({ data: member })
    await renderAt('/deployments')

    expect(text()).toContain('Overseas - Canada')
    expect(text()).toContain('Added as part of Liaison')
    expect(button('Create deployment')).toBeUndefined()
    expect(headings()).toEqual(['Your deployments'])
  })

  it('creates a temporary deployment with an end date', async () => {
    deploymentsAPI.overview.mockResolvedValue({
      data: { ...member, isOrgAdmin: true, canCreate: true, mine: [], organisationDeployments: [], otherDeployments: [] }
    })
    deploymentsAPI.options.mockResolvedValue({
      data: { countries: [{ code: 'JPN', name: 'Japan', standing: false }], organisations: [{ id: 1, name: 'Fire' }] }
    })
    deploymentsAPI.create.mockResolvedValue({ data: { id: 9 } })
    await renderAt('/deployments')

    await click(button('Create deployment'))
    await change('#deployment-country', 'JPN')
    await change('#deployment-end', '2099-01-01')
    await change('#deployment-invite', '1')
    await act(async () => dialog().querySelector('form').requestSubmit())

    expect(deploymentsAPI.create).toHaveBeenCalledWith({
      countryCode: 'JPN', endsAt: '2099-01-01', description: '', ownerTeamId: null, invite: [1]
    })
  })

  it('asks to join a deployment the organisation is on', async () => {
    deploymentsAPI.overview.mockResolvedValue({
      data: { ...member, mine: [], organisationAlso: [{ ...canada, requestedAt: null }] }
    })
    deploymentsAPI.requestToJoin.mockResolvedValue({ data: { id: 1 } })
    await renderAt('/deployments')

    await click(all('button').find((b) => b.textContent.startsWith('Ask to join')))

    expect(deploymentsAPI.requestToJoin).toHaveBeenCalledWith(3, 'member')
  })

  it('explains why someone their organisation added cannot leave', async () => {
    deploymentsAPI.overview.mockResolvedValue({ data: member })
    await renderAt('/deployments')

    expect(all('button').filter((b) => b.textContent.startsWith('Leave'))).toEqual([])
    const info = container.querySelector('[aria-label="Why you cannot leave Overseas - Canada"]')
    expect(info.getAttribute('tabindex')).toBe('0')
    expect(info.textContent).toContain('Your team Liaison was added')
    expect(info.textContent).toContain('switch the channel off in your TAK app')
  })

  it.each([
    ['someone another person added', {}, 'An administrator added you, so only an administrator can take you off.'],
    ['a Global Manager', { isGlobalManager: true, allDeployments: [], missingStanding: [] }, 'choose Manage under All deployments']
  ])('tells %s why there is no Leave button', async (_who, viewer, expected) => {
    deploymentsAPI.overview.mockResolvedValue({
      data: { ...member, ...viewer, mine: [{ ...canada, canLeave: false, stayReason: 'added' }] }
    })
    await renderAt('/deployments')
    expect(all('button').filter((b) => b.textContent.startsWith('Leave'))).toEqual([])
    const info = container.querySelector('[aria-label="Why you cannot leave Overseas - Canada"]')
    expect(info.textContent).toContain(expected)
  })
  it('lets someone who asked to join leave, after confirming', async () => {
    deploymentsAPI.overview.mockResolvedValue({ data: { ...member, mine: [{ ...canada, canLeave: true }] } })
    deploymentsAPI.leave.mockResolvedValue({ data: {} })
    await renderAt('/deployments')

    await click(all('button').find((b) => b.textContent.startsWith('Leave')))
    expect(deploymentsAPI.leave).not.toHaveBeenCalled()
    await click(button('Leave'))

    expect(deploymentsAPI.leave).toHaveBeenCalledWith(3)
  })

  it('withdraws a waiting request', async () => {
    deploymentsAPI.overview.mockResolvedValue({
      data: { ...member, mine: [], organisationAlso: [{ ...canada, requestedAt: '2027-08-14T00:00:00Z' }] }
    })
    deploymentsAPI.withdrawRequest.mockResolvedValue({ data: {} })
    await renderAt('/deployments')

    await click(all('button').find((b) => b.textContent.startsWith('Withdraw')))

    expect(deploymentsAPI.withdrawRequest).toHaveBeenCalledWith(3, 'member')
  })

  it('says so when the feature is off', async () => {
    deploymentsAPI.overview.mockRejectedValue({ response: { status: 404 } })
    await renderAt('/deployments')
    expect(text()).toContain('Deployments are not available.')
  })
})

describe('DeploymentDetail', () => {
  const detail = {
    ...canada, canManage: false, isGlobalManager: false,
    organisations: [
      { id: 1, name: 'Fire', joinedAt: '2027-07-02T00:00:00Z', isOwner: true, people: 59, canRemove: false, canManagePeople: false },
      { id: 2, name: 'Police', joinedAt: '2027-07-03T00:00:00Z', isOwner: false, isOwn: true, endsAt: '2099-08-30', people: 0, canRemove: true, canSetEndDate: true, canManagePeople: true }
    ],
    additions: []
  }

  it("adds a person to the viewer's own organisation only", async () => {
    deploymentsAPI.detail.mockResolvedValue({ data: detail })
    deploymentsAPI.candidates.mockResolvedValue({ data: { users: [{ id: 7, name: 'Jordan Lee', username: 'jlee' }], teams: [] } })
    deploymentsAPI.addAddition.mockResolvedValue({ data: {} })
    await renderAt('/deployments/3')

    expect(headings()).toEqual(['Organisations (2)', 'Police: people (0)'])
    expect(button('End deployment')).toBeUndefined()

    await click(button('Add person'))
    await click(all('button').find((b) => b.textContent.startsWith('Jordan Lee')))

    expect(deploymentsAPI.candidates).toHaveBeenCalledWith(3, 2)
    expect(deploymentsAPI.addAddition).toHaveBeenCalledWith(3, { organisationId: 2, userId: 7 })
  })

  it('confirms before adding a whole organisation', async () => {
    deploymentsAPI.detail.mockResolvedValue({ data: detail })
    deploymentsAPI.addAddition.mockResolvedValue({ data: {} })
    await renderAt('/deployments/3')

    await click(button('Add whole organisation'))
    expect(deploymentsAPI.addAddition).not.toHaveBeenCalled()
    await click(button('Add everyone'))

    expect(deploymentsAPI.addAddition).toHaveBeenCalledWith(3, { organisationId: 2, teamId: 2 })
  })

  it("approves a waiting request on the deployment's page", async () => {
    deploymentsAPI.detail.mockResolvedValue({ data: detail })
    deploymentsAPI.requests.mockResolvedValue({
      data: { requests: [
        { id: 5, deploymentId: 3, type: 'member', who: 'Jordan Lee', organisationName: 'Police', requestedAt: '2027-08-14T00:00:00Z' },
        { id: 6, deploymentId: 99, type: 'member', who: 'Someone Else', organisationName: 'Police', requestedAt: '2027-08-14T00:00:00Z' }
      ] }
    })
    deploymentsAPI.approveRequest.mockResolvedValue({ data: {} })
    await renderAt('/deployments/3')

    expect(text()).toContain('Jordan Lee')
    expect(text()).not.toContain('Someone Else')
    await click(all('button').find((b) => b.textContent.startsWith('Approve')))

    expect(deploymentsAPI.approveRequest).toHaveBeenCalledWith(5)
  })

  it("changes the viewer's own organisation's end date", async () => {
    deploymentsAPI.detail.mockResolvedValue({ data: detail })
    deploymentsAPI.setEndDate.mockResolvedValue({ data: {} })
    await renderAt('/deployments/3')

    await click(all('button').find((b) => b.textContent.startsWith('Change')))
    await change('#organisation-end', '2099-09-30')
    await act(async () => dialog().querySelector('form').requestSubmit())

    expect(deploymentsAPI.setEndDate).toHaveBeenCalledWith(3, 2, '2099-09-30')
  })

  it('leaves the deployment for their own organisation and returns to the list', async () => {
    deploymentsAPI.detail.mockResolvedValue({ data: detail })
    deploymentsAPI.overview.mockResolvedValue({ data: { ...member, mine: [] } })
    deploymentsAPI.removeOrganisation.mockResolvedValue({ data: {} })
    await renderAt('/deployments/3')

    await click(all('button').find((b) => b.textContent.startsWith('Leave')))
    await click(button('Leave'))

    expect(deploymentsAPI.removeOrganisation).toHaveBeenCalledWith(3, 2)
    expect(headings()).toEqual(['Your deployments'])
  })

  it('answers with "not found" for a deployment the viewer may not open', async () => {
    deploymentsAPI.detail.mockRejectedValue({ response: { status: 404 } })
    await renderAt('/deployments/3')
    expect(text()).toContain('Deployment not found.')
  })
})
