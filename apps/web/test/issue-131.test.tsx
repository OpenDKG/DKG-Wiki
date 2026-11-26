// SPDX-License-Identifier: GPL-3.0-or-later
import { render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from '../src/api/client'
import { App } from '../src/App'
import { SettingsView } from '../src/views/SettingsView'

function problem(status: number, title: string) {
  return new Response(JSON.stringify({ title, status, code: 'internal_error' }), {
    status,
    headers: { 'content-type': 'application/problem+json' }
  })
}

describe('#131 empty workspace project guard and module-list errors', () => {
  beforeEach(() => {
    localStorage.clear()
    window.history.replaceState({}, '', '/')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('disables project creation and skips agent calls without a workspace', async () => {
    const urls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        urls.push(String(input))
        return Response.json({ items: [] })
      })
    )

    render(
      <SettingsView
        api={new ApiClient('opd_test')}
        workspaceId=""
        projectId=""
        members={[]}
        projects={[]}
        modules={[]}
        onUpdated={async () => {}}
      />
    )

    expect(screen.getByText(/Create or select a workspace first/)).toBeInTheDocument()
    const projectsForm = screen.getByText(/^Projects \(/).closest('form')
    expect(projectsForm).not.toBeNull()
    expect(within(projectsForm as HTMLElement).getByRole('button', { name: 'Add' })).toBeDisabled()
    expect(urls.some((url) => url.includes('/agents'))).toBe(false)
    expect(urls.some((url) => url.includes('/projects'))).toBe(false)
  })

  it('surfaces a settings-list load failure instead of swallowing it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => problem(500, 'Agents unavailable'))
    )

    render(
      <SettingsView
        api={new ApiClient('opd_test')}
        workspaceId="ws-1"
        projectId="proj-1"
        members={[]}
        projects={[]}
        modules={[]}
        onUpdated={async () => {}}
      />
    )

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/Agents unavailable|Nothing changed/)
  })

  it('shows a load error when the module list request fails', async () => {
    localStorage.setItem('opendkg_token', 'opd_stored')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/api/v1/session')) {
          return Response.json({
            principal: { id: 'usr-1', kind: 'human', displayName: 'Alice', ownerPrincipalId: null },
            memberships: [{ workspaceId: 'ws-1', workspaceName: 'OpenDKG', role: 'admin', moduleId: null }]
          })
        }
        if (url.endsWith('/api/v1/workspaces')) {
          return Response.json({ items: [{ id: 'ws-1', slug: 'opendkg', name: 'OpenDKG', createdAt: '2026-11-25T00:00:00.000Z' }] })
        }
        if (url.endsWith('/projects')) {
          return Response.json({ items: [{ id: 'proj-1', workspaceId: 'ws-1', slug: 'app', name: 'Workspace', createdAt: '2026-11-25T00:00:00.000Z' }] })
        }
        if (url.includes('/projects/') && url.endsWith('/modules')) {
          return problem(500, 'Modules unavailable')
        }
        if (url.includes('/api/v1/nodes?') || url.includes('/api/v1/inbox?')) return Response.json({ items: [] })
        return Response.json({ items: [] })
      })
    )

    render(<App />)

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/Modules unavailable/)
    })
  })
})
