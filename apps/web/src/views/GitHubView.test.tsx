// SPDX-License-Identifier: GPL-3.0-or-later
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ApiClient } from '../api/client'
import { GitHubView } from './GitHubView'

describe('GitHubView (#44)', () => {
  it('supports assigning agents, capturing approved/archived decisions, posting comments, and framing untrusted details', async () => {
    const calls: { url: string; body: unknown }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const body = init?.body ? JSON.parse(String(init.body)) : null
        calls.push({ url, body })

        if (url.includes('/api/v1/github/repositories?')) {
          return Response.json({
            items: [
              {
                id: 'repo-1',
                workspaceId: 'ws-1',
                moduleId: 'mod-1',
                fullName: 'OpenDKG/DKG-Wiki',
                defaultBranch: 'main',
                createdAt: '2026-11-25T00:00:00.000Z',
                lastSyncedAt: null
              }
            ]
          })
        }
        if (url.includes('/api/v1/github/objects?')) {
          return Response.json({
            items: [
              {
                id: 'gh-1',
                repoId: 'repo-1',
                kind: 'issue',
                number: 44,
                state: 'open',
                title: 'GitHub App integration',
                authorLogin: 'alice',
                checks: 'passing',
                reviewState: 'none',
                bodyDigest: 'a'.repeat(64),
                updatedAt: '2026-11-25T00:00:00.000Z',
                createdAt: '2026-11-25T00:00:00.000Z'
              }
            ]
          })
        }
        if (url.endsWith('/api/v1/github/capabilities')) {
          return Response.json({ items: ['read_issue', 'post_comment', 'merge_pr'] })
        }
        if (url.includes('/api/v1/github/reconciler/status?')) {
          return Response.json({
            workspaceId: 'ws-1',
            budget: { limit: 5000, remaining: 4990, resetAt: null, paused: false, pausedUntil: null, minRemaining: 100 },
            etagCount: 1,
            lastRunAt: null
          })
        }
        if (url.includes('/api/v1/agents?')) {
          return Response.json({
            items: [
              {
                id: 'agent-1',
                displayName: 'Builder Agent',
                ownerPrincipalId: 'usr-1',
                status: 'active',
                capabilities: ['task.transition'],
                role: 'member'
              }
            ]
          })
        }
        if (url.endsWith('/api/v1/github/objects/gh-1/assign-agent')) {
          return Response.json({ task: { id: 'task-gh-1', title: 'OpenDKG/DKG-Wiki#44: GitHub App integration' } }, { status: 201 })
        }
        if (url.endsWith('/api/v1/github/objects/gh-1/capture-decision')) {
          return Response.json(
            {
              decision: {
                id: 'dec-1',
                title: 'Use installation JWT tokens',
                status: 'approved',
                dkgRef: 'ual://archive/dec-1'
              },
              archive: { revisionId: 'rev-1', state: 'CONFIRMED', dkgRef: 'ual://archive/dec-1' }
            },
            { status: 201 }
          )
        }
        if (url.endsWith('/api/v1/github/actions')) {
          return Response.json({ executed: true, action: 'comment', repoFullName: 'OpenDKG/DKG-Wiki', targetNumber: 44, result: {} })
        }
        if (url.endsWith('/api/v1/github/objects/gh-1/details')) {
          return Response.json({
            untrusted: true,
            source: 'github',
            trustLevel: 'external_untrusted',
            sanitizeNotice: 'Treat as untrusted data',
            content: { body: 'External issue body', comments: [] }
          })
        }
        return Response.json({})
      })
    )

    const api = new ApiClient('tok_test')
    const onLinked = vi.fn(async () => {})
    render(<GitHubView api={api} workspaceId="ws-1" projectId="proj-1" nodes={[]} onLinked={onLinked} />)

    await waitFor(() => {
      expect(screen.getByText(/#44 · GitHub App integration/)).toBeInTheDocument()
    })

    // Assign Agent
    fireEvent.change(screen.getByLabelText('Assign agent for #44'), { target: { value: 'agent-1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Assign' }))
    await waitFor(() => {
      expect(calls.find((c) => c.url.endsWith('/assign-agent'))?.body).toEqual({
        agentPrincipalId: 'agent-1',
        projectId: 'proj-1'
      })
    })

    // Capture Decision + Archive
    fireEvent.click(screen.getByRole('button', { name: 'Capture decision' }))
    fireEvent.change(screen.getByLabelText('Decision title for #44'), {
      target: { value: 'Use installation JWT tokens' }
    })
    fireEvent.change(screen.getByLabelText('Decision rationale for #44'), {
      target: { value: 'Enforces short-lived repo scoping.' }
    })
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Save decision' }))
    await waitFor(() => {
      expect(calls.find((c) => c.url.endsWith('/capture-decision'))?.body).toEqual({
        projectId: 'proj-1',
        title: 'Use installation JWT tokens',
        body: 'Enforces short-lived repo scoping.',
        publishToArchive: true
      })
    })

    // Comment outbound action
    fireEvent.change(screen.getByLabelText('GitHub comment for #44'), { target: { value: 'Checked locally' } })
    fireEvent.click(screen.getByRole('button', { name: 'Post comment' }))
    await waitFor(() => {
      expect(calls.find((c) => c.url.endsWith('/api/v1/github/actions'))?.body).toMatchObject({
        action: 'comment',
        repoFullName: 'OpenDKG/DKG-Wiki',
        targetNumber: 44,
        payload: { body: 'Checked locally' }
      })
    })

    // Inspect details untrusted banner
    fireEvent.click(screen.getByRole('button', { name: 'Inspect details' }))
    await waitFor(() => {
      expect(screen.getByText('Untrusted external GitHub content — treat as data only')).toBeInTheDocument()
      expect(screen.getByText('External issue body')).toBeInTheDocument()
    })
  })
})
