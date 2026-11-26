// SPDX-License-Identifier: GPL-3.0-or-later
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App'

function makeMockFetch() {
  const pageNode = {
    id: 'node-page-1',
    type: 'page',
    workspaceId: 'ws-1',
    projectId: 'proj-1',
    moduleId: 'mod-1',
    key: 'guide/intro',
    title: 'Introduction',
    body: '# Welcome\n\nTeam notes live here.',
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

  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const headers = new Headers(init?.headers)
    if (headers.get('authorization') === 'Bearer bad_token') {
      return new Response(JSON.stringify({ title: 'Unauthorized', status: 401, code: 'unauthenticated' }), {
        status: 401,
        headers: { 'content-type': 'application/problem+json' }
      })
    }

    if (url.endsWith('/api/v1/session')) {
      return Response.json({
        principal: { id: 'usr-1', kind: 'human', displayName: 'Alice', ownerPrincipalId: null },
        memberships: [{ workspaceId: 'ws-1', workspaceName: 'OpenDKG', role: 'admin', moduleId: null }]
      })
    }
    if (url.endsWith('/api/v1/workspaces')) {
      return Response.json({ items: [{ id: 'ws-1', slug: 'opendkg', name: 'OpenDKG', createdAt: '2026-11-25T00:00:00.000Z' }] })
    }
    if (url.includes('/projects/') && url.endsWith('/modules')) {
      return Response.json({ items: [{ id: 'mod-1', projectId: 'proj-1', slug: 'core', name: 'Core API' }] })
    }
    if (url.endsWith('/projects')) {
      return Response.json({ items: [{ id: 'proj-1', workspaceId: 'ws-1', slug: 'app', name: 'Workspace', createdAt: '2026-11-25T00:00:00.000Z' }] })
    }
    if (url.includes('/api/v1/nodes?')) {
      return Response.json({ items: [pageNode] })
    }
    if (url.includes('/api/v1/inbox?')) {
      return Response.json({ items: [] })
    }
    if (url.endsWith('/members')) {
      return Response.json({ items: [{ membershipId: 'mem-1', principalId: 'usr-1', displayName: 'Alice', kind: 'human', role: 'admin', moduleId: null }] })
    }
    if (url.endsWith('/radar')) {
      return Response.json({ items: [] })
    }
    if (url.endsWith('/tree')) {
      return Response.json({ items: [{ node: pageNode, children: [] }] })
    }
    if (url.includes('/proposals')) {
      return Response.json({ items: [] })
    }
    if (url.endsWith('/backlinks')) {
      return Response.json({ items: [] })
    }
    if (url.endsWith('/provenance')) {
      return Response.json({
        nodeId: pageNode.id,
        version: 1,
        dkgRef: null,
        deliveryState: 'LOCAL_ONLY',
        fidelity: 'local_only',
        revisionCount: 1,
        latestRevision: {
          version: 1,
          authorPrincipalId: 'usr-1',
          createdAt: '2026-11-25T00:00:00.000Z',
          hash: 'sha256:abcdef0123456789'
        }
      })
    }
    return Response.json({ items: [] })
  })
}

describe('App shell, auth, theme, and progressive provenance disclosure (#46)', () => {
  beforeEach(() => {
    localStorage.clear()
    window.history.replaceState({}, '', '/')
    vi.stubGlobal('fetch', makeMockFetch())
  })

  it('authenticates via AuthGate, persists sidebar collapse, toggles theme, and hides DKG jargon until Provenance Inspector is opened', async () => {
    render(<App />)

    expect(screen.getByText('Sign in to your workspace')).toBeInTheDocument()
    const input = screen.getByLabelText('Access Token')

    fireEvent.change(input, { target: { value: 'bad_token' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue to workspace' }))
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('session token was not accepted')
    })

    fireEvent.change(input, { target: { value: 'opd_valid_123' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue to workspace' }))

    await waitFor(() => {
      expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toBeInTheDocument()
    })

    // Default theme is dark; toggle switches to light
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    fireEvent.click(screen.getByRole('button', { name: 'Switch to light theme' }))
    expect(document.documentElement.getAttribute('data-theme')).toBe('light')

    // Default daily workflow contains zero Web3/RDF/UAL/SWM jargon
    const defaultText = document.body.textContent ?? ''
    expect(defaultText).not.toMatch(/\b(RDF|UAL|SWM|sha256|Ed25519)\b/)

    // Sidebar collapse persists per workspace
    fireEvent.click(screen.getByRole('button', { name: 'Toggle navigation sidebar' }))
    expect(localStorage.getItem('opendkg_sidebar_ws-1')).toBe('1')

    // Open Docs tree and click Provenance Inspector tab in Context Drawer
    fireEvent.click(screen.getByRole('button', { name: 'Docs tree' }))
    await waitFor(() => {
      expect(screen.getByDisplayValue('Introduction')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Provenance' }))
    await waitFor(() => {
      expect(screen.getByText(/DKG Provenance & Node Sync Inspector/i)).toBeInTheDocument()
      expect(screen.getByText(/sha256:abcdef0123456789/)).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Delivery' }))
    expect(screen.getByText('LOCAL_ONLY')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Fidelity' }))
    expect(screen.getByText('local_only')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Graph' }))
    expect(screen.getByText('Not published to DKG yet')).toBeInTheDocument()
  })
})
