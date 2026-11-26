// SPDX-License-Identifier: GPL-3.0-or-later
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App'

function makeWorkflowFetch() {
  const calls: { url: string; method: string; body?: unknown }[] = []

  const pageNode = {
    id: 'page-1',
    type: 'page',
    workspaceId: 'ws-1',
    projectId: 'proj-1',
    moduleId: 'mod-1',
    key: 'architecture/auth',
    title: 'Auth Contract',
    body: 'Line 1\nOld line\nLine 3',
    status: 'published',
    version: 2,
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

  const noteNode = {
    id: 'note-1',
    type: 'note',
    workspaceId: 'ws-1',
    projectId: 'proj-1',
    moduleId: 'mod-1',
    key: 'note/one',
    title: 'Important note',
    body: 'Remember zero privilege escalation',
    status: 'active',
    version: 1,
    createdBy: 'usr-1',
    updatedBy: 'usr-1',
    createdAt: '2026-11-25T00:00:00.000Z',
    updatedAt: '2026-11-25T00:00:00.000Z',
    deletedAt: null,
    dkgRef: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    meta: { pinned: false, tags: ['security'] }
  }

  const taskNode = {
    id: 'task-1',
    type: 'task',
    workspaceId: 'ws-1',
    projectId: 'proj-1',
    moduleId: 'mod-1',
    key: 'task/1',
    title: 'Verify WS handshake',
    body: '',
    status: 'backlog',
    version: 1,
    createdBy: 'usr-1',
    updatedBy: 'usr-1',
    createdAt: '2026-11-25T00:00:00.000Z',
    updatedAt: '2026-11-25T00:00:00.000Z',
    deletedAt: null,
    dkgRef: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    meta: { assignee: null, artifacts: [] }
  }

  const overdueHandoff = {
    id: 'handoff-1',
    type: 'handoff',
    workspaceId: 'ws-1',
    projectId: 'proj-1',
    moduleId: 'mod-1',
    key: 'handoff/1',
    title: 'Review P0 patch',
    body: '',
    status: 'sent',
    version: 1,
    createdBy: 'agent-1',
    updatedBy: 'agent-1',
    createdAt: new Date(Date.now() - 30 * 3_600_000).toISOString(),
    updatedAt: new Date(Date.now() - 30 * 3_600_000).toISOString(),
    deletedAt: null,
    dkgRef: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    meta: {
      toPrincipalId: 'usr-1',
      fromPrincipalId: 'agent-1',
      summary: 'Review P0 patch',
      blockers: [],
      nextSteps: ['Check tests']
    }
  }

  const proposal = {
    id: 'prop-1',
    nodeId: 'page-1',
    workspaceId: 'ws-1',
    baseVersion: 2,
    body: 'Line 1\nNew improved line\nLine 3',
    summary: 'Update auth wording',
    authorPrincipalId: 'agent-1',
    status: 'open',
    decidedBy: null,
    decidedAt: null,
    decisionNote: null,
    createdAt: '2026-11-25T00:00:00.000Z'
  }

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const parsedBody = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined
    calls.push({ url, method, body: parsedBody })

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
      return Response.json({ items: [{ id: 'mod-1', projectId: 'proj-1', slug: 'core', name: 'Core' }] })
    }
    if (url.endsWith('/projects')) {
      return Response.json({ items: [{ id: 'proj-1', workspaceId: 'ws-1', slug: 'app', name: 'App', createdAt: '2026-11-25T00:00:00.000Z' }] })
    }
    if (url.includes('/api/v1/nodes?')) {
      return Response.json({ items: [pageNode, noteNode, taskNode] })
    }
    if (url.includes('/api/v1/inbox?')) {
      return Response.json({ items: [overdueHandoff] })
    }
    if (url.includes('/api/v1/notes?')) {
      return Response.json({ items: [noteNode] })
    }
    if (url.endsWith('/pin') && method === 'POST') {
      return Response.json({ ...noteNode, meta: { ...noteNode.meta, pinned: true } })
    }
    if (url.endsWith('/members')) {
      return Response.json({ items: [{ membershipId: 'm1', principalId: 'usr-1', displayName: 'Alice', kind: 'human', role: 'admin', moduleId: null }] })
    }
    if (url.endsWith('/radar')) {
      return Response.json({ items: [] })
    }
    if (url.endsWith('/tree')) {
      return Response.json({ items: [{ node: pageNode, children: [] }] })
    }
    if (url.includes('/proposals?status=open')) {
      return Response.json({ items: [proposal] })
    }
    if (url.endsWith('/proposals/prop-1/accept') && method === 'POST') {
      return Response.json({
        node: { ...pageNode, body: proposal.body, version: 3 },
        proposal: { ...proposal, status: 'accepted' }
      })
    }
    if (url.endsWith('/tasks/task-1/claim') && method === 'POST') {
      return Response.json({ ...taskNode, status: 'in_progress', leaseOwner: 'usr-1' })
    }
    if (url.endsWith('/handoffs/handoff-1/ack') && method === 'POST') {
      return Response.json({ ...overdueHandoff, status: 'acknowledged' })
    }
    if (url.includes('/api/v1/search?')) {
      return Response.json({ items: [pageNode] })
    }
    if (url.endsWith('/backlinks')) {
      return Response.json({ items: [] })
    }
    if (url.includes('/api/v1/notebooks?')) {
      return Response.json({
        items: [
          {
            id: 'nb-1',
            workspaceId: 'ws-1',
            projectId: 'proj-1',
            moduleId: 'mod-1',
            title: 'Workspace Notebook',
            editorDraft: '',
            createdBy: 'usr-1',
            createdAt: '2026-11-25T00:00:00.000Z',
            updatedAt: '2026-11-25T00:00:00.000Z'
          }
        ]
      })
    }
    if (url.endsWith('/api/v1/notebooks/nb-1') && method === 'GET') {
      return Response.json({
        notebook: {
          id: 'nb-1',
          workspaceId: 'ws-1',
          projectId: 'proj-1',
          moduleId: 'mod-1',
          title: 'Workspace Notebook',
          editorDraft: '',
          createdBy: 'usr-1',
          createdAt: '2026-11-25T00:00:00.000Z',
          updatedAt: '2026-11-25T00:00:00.000Z'
        },
        sources: [
          {
            id: 'src-1',
            notebookId: 'nb-1',
            workspaceId: 'ws-1',
            sourceNodeId: 'page-1',
            sourceType: 'page',
            title: 'Auth Contract',
            dkgUal: null,
            contentHash: 'hash-1',
            isSelected: true,
            syncStatus: 'indexed',
            syncError: null,
            createdBy: 'usr-1',
            createdAt: '2026-11-25T00:00:00.000Z',
            updatedAt: '2026-11-25T00:00:00.000Z'
          }
        ],
        messages: [],
        notes: []
      })
    }
    if (url.endsWith('/api/v1/notebooks/nb-1') && method === 'PATCH') {
      const body = parsedBody as { editorDraft?: string }
      return Response.json({
        id: 'nb-1',
        workspaceId: 'ws-1',
        projectId: 'proj-1',
        moduleId: 'mod-1',
        title: 'Workspace Notebook',
        editorDraft: body.editorDraft ?? '',
        createdBy: 'usr-1',
        createdAt: '2026-11-25T00:00:00.000Z',
        updatedAt: '2026-11-25T00:00:00.000Z'
      })
    }
    if (url.endsWith('/api/v1/notebooks/nb-1/chat') && method === 'POST') {
      const body = parsedBody as { question: string }
      const citations = [
        {
          marker: 1,
          sourceId: 'src-1',
          chunkId: 'chk-1',
          headingPath: 'Auth',
          sourceTitle: 'Auth Contract',
          quote: 'Line 1'
        }
      ]
      return Response.json({
        userMessage: {
          id: 'msg-u1',
          notebookId: 'nb-1',
          role: 'user',
          body: body.question,
          citations: [],
          createdBy: 'usr-1',
          createdAt: '2026-11-25T00:00:00.000Z'
        },
        assistantMessage: {
          id: 'msg-a1',
          notebookId: 'nb-1',
          role: 'assistant',
          body: 'Auth Contract specifies Line 1 [1].',
          citations,
          createdBy: 'usr-1',
          createdAt: '2026-11-25T00:00:01.000Z'
        },
        citations
      })
    }
    if (url.endsWith('/api/v1/notebooks/nb-1/chunks/chk-1') && method === 'GET') {
      return Response.json({
        id: 'chk-1',
        sourceId: 'src-1',
        notebookId: 'nb-1',
        chunkIndex: 0,
        headingPath: 'Auth',
        content: 'Line 1',
        sourceTitle: 'Auth Contract',
        sourceType: 'page',
        sourceNodeId: 'page-1',
        createdAt: '2026-11-25T00:00:00.000Z'
      })
    }
    if (url.endsWith('/api/v1/notebooks/nb-1/studio') && method === 'POST') {
      return Response.json({
        kind: 'briefing',
        title: 'Briefing Doc',
        body: '# Briefing Doc\n\n- Line 1 [1]',
        citations: [],
        notebookNote: {
          id: 'nb-note-1',
          notebookId: 'nb-1',
          workspaceId: 'ws-1',
          noteNodeId: 'note-2',
          originType: 'studio_briefing',
          title: 'Briefing Doc',
          body: '# Briefing Doc\n\n- Line 1 [1]',
          citations: [],
          promotedSourceId: null,
          createdBy: 'usr-1',
          createdAt: '2026-11-25T00:00:02.000Z'
        }
      })
    }
    if (url.endsWith('/api/v1/notebooks/nb-1/notes/nb-note-1/promote') && method === 'POST') {
      return Response.json({
        source: {
          id: 'src-promoted-1',
          notebookId: 'nb-1',
          workspaceId: 'ws-1',
          sourceNodeId: 'note-2',
          sourceType: 'note_promoted',
          title: 'Briefing Doc',
          dkgUal: null,
          contentHash: 'hash-p1',
          isSelected: true,
          syncStatus: 'indexed',
          syncError: null,
          createdBy: 'usr-1',
          createdAt: '2026-11-25T00:00:03.000Z',
          updatedAt: '2026-11-25T00:00:03.000Z'
        },
        chunkCount: 1,
        notebookNote: {
          id: 'nb-note-1',
          notebookId: 'nb-1',
          workspaceId: 'ws-1',
          noteNodeId: 'note-2',
          originType: 'studio_briefing',
          title: 'Briefing Doc',
          body: '# Briefing Doc\n\n- Line 1 [1]',
          citations: [],
          promotedSourceId: 'src-promoted-1',
          createdBy: 'usr-1',
          createdAt: '2026-11-25T00:00:02.000Z'
        },
        publishedToArchive: false
      })
    }
    return Response.json({ items: [] })
  })

  return { fetchMock, calls }
}

describe('Core workflows: Command Palette, Proposals, Notes, Board, Inbox, Notebook (#46)', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('opendkg_token', 'opd_test_token')
    window.history.replaceState({}, '', '/')
  })

  it('supports Cmd/Ctrl+K search, inline proposal accept, notes pinning, task claim, handoff ack, and notebook 3-pane draft persistence', async () => {
    const { fetchMock, calls } = makeWorkflowFetch()
    vi.stubGlobal('fetch', fetchMock)

    render(<App />)

    await waitFor(() => {
      expect(screen.getByText('Workspace overview')).toBeInTheDocument()
    })

    // 1. Command Palette search with Ctrl+K
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    const searchInput = await screen.findByLabelText('Command search')
    fireEvent.change(searchInput, { target: { value: 'Auth' } })

    await waitFor(() => {
      expect(calls.some((c) => c.url.includes('/api/v1/search?workspaceId=ws-1&q=Auth'))).toBe(true)
    })
    fireEvent.keyDown(searchInput, { key: 'Enter' })

    // 2. Wiki page opens with inline proposal diff -> Accept
    await waitFor(() => {
      expect(screen.getByText('Pending proposal')).toBeInTheDocument()
      expect(screen.getByText(/\+ New improved line/)).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }))
    await waitFor(() => {
      expect(calls.some((c) => c.url.endsWith('/api/v1/proposals/prop-1/accept'))).toBe(true)
    })

    // 3. Notes Grid -> Pin note
    fireEvent.click(screen.getByRole('button', { name: 'Notes cards' }))
    await waitFor(() => {
      expect(screen.getByText('Important note')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Pin note' }))
    await waitFor(() => {
      expect(calls.some((c) => c.url.endsWith('/api/v1/notes/note-1/pin'))).toBe(true)
    })

    // 4. Task Board -> Claim lease
    fireEvent.click(screen.getByRole('button', { name: 'Task board' }))
    await waitFor(() => {
      expect(screen.getByText('Verify WS handshake')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Claim' }))
    await waitFor(() => {
      expect(calls.some((c) => c.url.endsWith('/api/v1/tasks/task-1/claim'))).toBe(true)
    })

    // 5. Handoff Inbox -> >24h highlight & Acknowledge
    fireEvent.click(screen.getByRole('button', { name: /Inbox/ }))
    await waitFor(() => {
      expect(screen.getByText(/Overdue \(>24h unacknowledged\)/)).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge' }))
    await waitFor(() => {
      expect(calls.some((c) => c.url.endsWith('/api/v1/handoffs/handoff-1/ack'))).toBe(true)
    })

    // 6. Notebook 3-Pane -> source inclusion toggle, grounded citation, tab draft persistence
    fireEvent.click(screen.getByRole('button', { name: 'Notebook' }))
    await waitFor(() => {
      expect(screen.getByText(/Sources \(1\/1\)/)).toBeInTheDocument()
    })
    fireEvent.change(screen.getByPlaceholderText('Ask across selected sources…'), {
      target: { value: 'Summarize auth' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /\[1\] Auth Contract/ })).toBeInTheDocument()
    })

    // Switch to Editor, write draft, switch away and back -> draft preserved
    fireEvent.click(screen.getByRole('tab', { name: 'Editor' }))
    const editor = screen.getByLabelText('Notebook draft editor')
    fireEvent.change(editor, { target: { value: 'Preserved synthesis draft' } })
    fireEvent.click(screen.getByRole('tab', { name: 'Grounded chat' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Editor' }))
    expect(screen.getByLabelText('Notebook draft editor')).toHaveValue('Preserved synthesis draft')

    // Studio generator -> Saved Note -> Promote to selected sources
    fireEvent.click(screen.getByRole('button', { name: 'Briefing Doc' }))
    await waitFor(() => {
      expect(screen.getByText('Saved Notes (1)')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Promote to selected sources' }))
    await waitFor(() => {
      expect(screen.getByText(/Sources \(2\/2\)/)).toBeInTheDocument()
    })
  }, 15_000)
})
