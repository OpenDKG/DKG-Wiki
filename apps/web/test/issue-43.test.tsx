// SPDX-License-Identifier: GPL-3.0-or-later
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from '../src/api/client'
import type { MemberRow, NodeEnvelope } from '../src/api/types'
import { ContextDrawer } from '../src/components/ContextDrawer'
import { SettingsView } from '../src/views/SettingsView'
import { TaskBoardView } from '../src/views/TaskBoardView'

describe('#43 Web UI: Agent presence, Task delegation/assistance, and WS node chat', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('renders agent presence dot, status, heartbeat, task, and note in SettingsView', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/v1/agents?')) {
        return Response.json({
          items: [
            {
              id: 'agent-1',
              displayName: 'PlannerBot',
              ownerPrincipalId: 'usr-1',
              status: 'active',
              capabilities: ['task.transition'],
              role: 'member',
              presence: 'online',
              lastHeartbeatAt: '2026-11-25T10:00:00.000Z',
              currentTaskId: 'task-42',
              note: 'Indexing specs'
            }
          ]
        })
      }
      return Response.json({ items: [] })
    })
    vi.stubGlobal('fetch', fetchMock)

    const api = new ApiClient('opd_test')
    render(
      <SettingsView
        api={api}
        workspaceId="ws-1"
        projectId="proj-1"
        members={[]}
        projects={[]}
        modules={[]}
        onUpdated={async () => {}}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('PlannerBot')).toBeInTheDocument()
    })
    expect(screen.getByText('online')).toBeInTheDocument()
    expect(screen.getByText(/Task: task-42/)).toBeInTheDocument()
    expect(screen.getByText(/Note: Indexing specs/)).toBeInTheDocument()
  })

  it('supports subtask badge, inline delegation, and assistance request on TaskBoardView', async () => {
    const calls: { url: string; method: string; body?: unknown }[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })
      if (url.endsWith('/delegate')) {
        return Response.json({ id: 'task-child', status: 'assigned' }, { status: 201 })
      }
      if (url.endsWith('/assistance')) {
        return Response.json(
          { task: { id: 'task-1', status: 'needs_assistance' }, handoff: { id: 'ho-1' } },
          { status: 201 }
        )
      }
      return Response.json({})
    })
    vi.stubGlobal('fetch', fetchMock)

    const api = new ApiClient('opd_test')
    const tasks: NodeEnvelope[] = [
      {
        id: 'task-1',
        type: 'task',
        workspaceId: 'ws-1',
        projectId: 'proj-1',
        moduleId: 'mod-1',
        key: 'task/1',
        title: 'Build delegation UI',
        body: '',
        status: 'in_progress',
        version: 1,
        createdBy: 'usr-1',
        updatedBy: 'usr-1',
        createdAt: '2026-11-25T00:00:00.000Z',
        updatedAt: '2026-11-25T00:00:00.000Z',
        deletedAt: null,
        dkgRef: null,
        leaseOwner: 'usr-1',
        leaseExpiresAt: null,
        meta: { assignee: 'usr-1', artifacts: [] }
      },
      {
        id: 'task-2',
        type: 'task',
        workspaceId: 'ws-1',
        projectId: 'proj-1',
        moduleId: 'mod-1',
        key: 'task/2',
        title: 'Child verification',
        body: '',
        status: 'assigned',
        version: 1,
        createdBy: 'usr-1',
        updatedBy: 'usr-1',
        createdAt: '2026-11-25T00:00:00.000Z',
        updatedAt: '2026-11-25T00:00:00.000Z',
        deletedAt: null,
        dkgRef: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        meta: { parentTaskId: 'task-1', assignee: 'agent-1', artifacts: [] }
      }
    ]
    const members: MemberRow[] = [
      {
        membershipId: 'm-1',
        principalId: 'usr-2',
        displayName: 'Bob',
        kind: 'human',
        role: 'maintainer',
        moduleId: null
      }
    ]
    const onTasksChanged = vi.fn(async () => {})

    render(
      <TaskBoardView
        api={api}
        workspaceId="ws-1"
        projectId="proj-1"
        moduleId="mod-1"
        principalId="usr-1"
        tasks={tasks}
        members={members}
        onOpenDrawer={() => {}}
        onTasksChanged={onTasksChanged}
      />
    )

    expect(screen.getByText('Subtask')).toBeInTheDocument()

    // Delegate from task-1
    const task1Card = screen.getByText('Build delegation UI').closest('div[draggable="true"]') as HTMLElement
    fireEvent.click(within(task1Card).getByRole('button', { name: 'Delegate' }))
    fireEvent.change(within(task1Card).getByPlaceholderText('Subtask title…'), {
      target: { value: 'Verify API' }
    })
    fireEvent.change(within(task1Card).getByLabelText('Delegate assignee'), { target: { value: 'usr-2' } })
    fireEvent.click(within(task1Card).getByRole('button', { name: 'Create subtask' }))

    await waitFor(() => {
      expect(calls.some((c) => c.url.endsWith('/api/v1/tasks/task-1/delegate'))).toBe(true)
    })
    expect(calls.find((c) => c.url.endsWith('/delegate'))?.body).toMatchObject({
      title: 'Verify API',
      assignee: 'usr-2'
    })

    // Request assistance on in_progress task-1
    fireEvent.click(screen.getByRole('button', { name: 'Need help' }))
    fireEvent.change(screen.getByLabelText('Assistance recipient'), { target: { value: 'usr-2' } })
    fireEvent.change(screen.getByPlaceholderText('Assistance summary…'), { target: { value: 'Need review' } })
    fireEvent.change(screen.getByPlaceholderText('Blockers (comma-separated)…'), { target: { value: 'Spec unclear' } })
    fireEvent.click(screen.getByRole('button', { name: 'Request help' }))

    await waitFor(() => {
      expect(calls.some((c) => c.url.endsWith('/api/v1/tasks/task-1/assistance'))).toBe(true)
    })
    expect(calls.find((c) => c.url.endsWith('/assistance'))?.body).toMatchObject({
      toPrincipalId: 'usr-2',
      summary: 'Need review',
      blockers: ['Spec unclear']
    })
  })

  it('subscribes ContextDrawer chat tab to /api/v1/ws node stream and deduplicates incoming messages', async () => {
    const createdSockets: { url: string; listeners: Record<string, ((evt: { data: string }) => void)[]>; close: ReturnType<typeof vi.fn> }[] = []
    class FakeWebSocket {
      static OPEN = 1
      listeners: Record<string, ((evt: { data: string }) => void)[]> = {}
      close = vi.fn()
      constructor(public url: string) {
        createdSockets.push(this)
      }
      addEventListener(type: string, cb: (evt: { data: string }) => void) {
        this.listeners[type] = this.listeners[type] ?? []
        this.listeners[type]!.push(cb)
      }
    }
    vi.stubGlobal('WebSocket', FakeWebSocket)

    const msg1: NodeEnvelope = {
      id: 'msg-1',
      type: 'message',
      workspaceId: 'ws-1',
      projectId: 'proj-1',
      moduleId: 'mod-1',
      key: 'chat/1',
      title: '',
      body: 'Initial thread comment',
      status: 'sent',
      version: 1,
      createdBy: 'usr-1',
      updatedBy: 'usr-1',
      createdAt: '2026-11-25T00:00:00.000Z',
      updatedAt: '2026-11-25T00:00:00.000Z',
      deletedAt: null,
      dkgRef: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      meta: { threadNodeId: 'task-1' }
    }
    const msg2: NodeEnvelope = { ...msg1, id: 'msg-2', key: 'chat/2', body: 'Live WS reply' }

    let chatCall = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).endsWith('/chat')) {
          chatCall += 1
          return Response.json({ items: chatCall === 1 ? [msg1] : [msg1, msg2] })
        }
        return Response.json({ items: [] })
      })
    )

    const node: NodeEnvelope = {
      id: 'task-1',
      type: 'task',
      workspaceId: 'ws-1',
      projectId: 'proj-1',
      moduleId: 'mod-1',
      key: 'task/1',
      title: 'Target Task',
      body: '',
      status: 'in_progress',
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

    const api = new ApiClient('opd_test')
    render(
      <ContextDrawer
        open
        tab="chat"
        node={node}
        api={api}
        allNodes={[node]}
        onSelectTab={() => {}}
        onClose={() => {}}
        onNodeUpdated={() => {}}
        onOpenNode={() => {}}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('Initial thread comment')).toBeInTheDocument()
    })

    expect(createdSockets).toHaveLength(1)
    expect(createdSockets[0]!.url).toContain('/api/v1/ws?workspaceId=ws-1&nodeId=task-1')

    // Emit live WS event -> triggers refresh and appends msg-2 without duplicating msg-1
    for (const cb of createdSockets[0]!.listeners.message ?? []) {
      cb({
        data: JSON.stringify({
          type: 'event',
          seq: 2,
          event: {
            id: 'evt-2',
            seq: 2,
            type: 'node.created',
            workspaceId: 'ws-1',
            principalId: 'usr-2',
            nodeId: 'msg-2',
            createdAt: '2026-11-25T00:00:01.000Z'
          }
        })
      })
    }

    await waitFor(() => {
      expect(screen.getByText('Live WS reply')).toBeInTheDocument()
    })
    expect(screen.getAllByText('Initial thread comment')).toHaveLength(1)
  })
})
