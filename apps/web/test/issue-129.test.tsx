// SPDX-License-Identifier: GPL-3.0-or-later
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App'

const TOKEN_KEY = 'opendkg_token'

const pageNode = {
  id: 'node-page-1',
  type: 'page',
  workspaceId: 'ws-1',
  projectId: 'proj-1',
  moduleId: null,
  key: 'guide/intro',
  title: 'Introduction',
  body: '# Welcome',
  status: 'draft',
  version: 1,
  createdBy: 'usr-1',
  updatedBy: 'usr-1',
  createdAt: '2026-11-25T00:00:00.000Z',
  updatedAt: '2026-11-25T00:00:00.000Z',
  deletedAt: null,
  dkgRef: null,
  leaseOwner: null,
  leaseExpiresAt: null,
  meta: {}
}

function problem(status: number, title: string) {
  return new Response(JSON.stringify({ title, status, code: status === 401 ? 'unauthenticated' : 'internal_error' }), {
    status,
    headers: { 'content-type': 'application/problem+json' }
  })
}

interface Scenario {
  session?: () => Response | Promise<Response>
  projects?: () => Response | Promise<Response>
  workspaces?: () => Response | Promise<Response>
  nodes?: () => Response | Promise<Response>
  inbox?: () => Response | Promise<Response>
}

function makeFetch(scenario: Scenario = {}) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.endsWith('/api/v1/session')) {
      return scenario.session
        ? scenario.session()
        : Response.json({
            principal: { id: 'usr-1', kind: 'human', displayName: 'Alice', ownerPrincipalId: null },
            memberships: [{ workspaceId: 'ws-1', workspaceName: 'OpenDKG', role: 'admin', moduleId: null }]
          })
    }
    if (url.endsWith('/api/v1/workspaces')) {
      return scenario.workspaces
        ? scenario.workspaces()
        : Response.json({ items: [{ id: 'ws-1', slug: 'opendkg', name: 'OpenDKG', createdAt: '2026-11-25T00:00:00.000Z' }] })
    }
    if (url.endsWith('/projects')) {
      return scenario.projects
        ? scenario.projects()
        : Response.json({ items: [{ id: 'proj-1', workspaceId: 'ws-1', slug: 'app', name: 'Workspace', createdAt: '2026-11-25T00:00:00.000Z' }] })
    }
    if (url.includes('/api/v1/nodes?'))
      return scenario.nodes ? scenario.nodes() : Response.json({ items: [pageNode] })
    if (url.includes('/api/v1/inbox?'))
      return scenario.inbox ? scenario.inbox() : Response.json({ items: [] })
    if (url.endsWith('/members')) return Response.json({ items: [] })
    if (url.endsWith('/radar')) return Response.json({ items: [] })
    return Response.json({ items: [] })
  })
}

describe('#129 startup token handling and workspace loading state', () => {
  beforeEach(() => {
    localStorage.clear()
    window.history.replaceState({}, '', '/')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('keeps the saved token on a 5xx startup error and recovers through Retry', async () => {
    localStorage.setItem(TOKEN_KEY, 'opd_stored')
    let failSession = true
    vi.stubGlobal(
      'fetch',
      makeFetch({
        session: () =>
          failSession
            ? problem(503, 'Service unavailable')
            : Response.json({
                principal: { id: 'usr-1', kind: 'human', displayName: 'Alice', ownerPrincipalId: null },
                memberships: [{ workspaceId: 'ws-1', workspaceName: 'OpenDKG', role: 'admin', moduleId: null }]
              })
      })
    )

    render(<App />)

    await waitFor(() => {
      expect(screen.getByText('Workspace connection failed')).toBeInTheDocument()
    })
    expect(screen.getByRole('alert')).toHaveTextContent(/No changes were saved/)
    expect(localStorage.getItem(TOKEN_KEY)).toBe('opd_stored')
    expect(screen.queryByText('Sign in to your workspace')).not.toBeInTheDocument()

    failSession = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    await waitFor(() => {
      expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toBeInTheDocument()
    })
  })

  it('clears the saved token and shows the auth gate on 401', async () => {
    localStorage.setItem(TOKEN_KEY, 'opd_stored')
    vi.stubGlobal('fetch', makeFetch({ session: () => problem(401, 'Unauthorized') }))

    render(<App />)

    await waitFor(() => {
      expect(screen.getByText('Sign in to your workspace')).toBeInTheDocument()
    })
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull()
  })

  it('shows error and Retry instead of the empty-project CTA when workspace data fails', async () => {
    localStorage.setItem(TOKEN_KEY, 'opd_stored')
    let failProjects = true
    vi.stubGlobal(
      'fetch',
      makeFetch({
        projects: () =>
          failProjects
            ? problem(500, 'Database unavailable')
            : Response.json({ items: [{ id: 'proj-1', workspaceId: 'ws-1', slug: 'app', name: 'Workspace', createdAt: '2026-11-25T00:00:00.000Z' }] })
      })
    )

    render(<App />)

    await waitFor(() => {
      expect(screen.getByText('Workspace data could not be loaded')).toBeInTheDocument()
    })
    expect(screen.queryByText(/No project exists yet/)).not.toBeInTheDocument()

    failProjects = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    await waitFor(() => {
      expect(screen.getByText('Introduction')).toBeInTheDocument()
    })
  })

  it('shows a loading state while workspace data is pending, not the empty-project CTA', async () => {
    localStorage.setItem(TOKEN_KEY, 'opd_stored')
    let resolveProjects: ((response: Response) => void) | undefined
    const pendingProjects = new Promise<Response>((resolve) => {
      resolveProjects = resolve
    })
    vi.stubGlobal(
      'fetch',
      makeFetch({
        projects: () => pendingProjects,
        nodes: () => Response.json({ items: [] }),
        inbox: () => Response.json({ items: [] })
      })
    )

    render(<App />)

    await waitFor(() => {
      expect(screen.getByText('Loading workspace…')).toBeInTheDocument()
    })
    expect(screen.queryByText(/No project exists yet/)).not.toBeInTheDocument()

    resolveProjects?.(Response.json({ items: [] }))
    await waitFor(() => {
      expect(screen.getByText(/No project exists yet/)).toBeInTheDocument()
    })
  })
})
