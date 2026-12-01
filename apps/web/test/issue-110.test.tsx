// SPDX-License-Identifier: GPL-3.0-or-later
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from '../src/api/client'
import type { MemberRow, NodeEnvelope } from '../src/api/types'
import { ContextDrawer } from '../src/components/ContextDrawer'
import { ModuleHomeView } from '../src/views/ModuleHomeView'
import { TaskBoardView } from '../src/views/TaskBoardView'
import { WikiPageView } from '../src/views/WikiPageView'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const MEMBERS: MemberRow[] = [
  {
    membershipId: 'mem-1',
    principalId: 'usr-11111111-aaaa-bbbb-cccc-111111111111',
    displayName: 'Alice Founder',
    kind: 'human',
    role: 'admin',
    moduleId: null
  },
  {
    membershipId: 'mem-2',
    principalId: 'agt-22222222-dddd-eeee-ffff-222222222222',
    displayName: 'Builder Bot',
    kind: 'agent',
    role: 'member',
    moduleId: 'mod-1'
  }
]

function makeNode(overrides: Partial<NodeEnvelope> = {}): NodeEnvelope {
  return {
    id: 'node-1',
    type: 'page',
    workspaceId: 'ws-1',
    projectId: 'proj-1',
    moduleId: 'mod-1',
    key: 'docs/architecture',
    title: 'System Architecture',
    body: '# Architecture',
    status: 'draft',
    version: 1,
    createdBy: MEMBERS[0]!.principalId,
    updatedBy: MEMBERS[0]!.principalId,
    createdAt: '2026-11-25T00:00:00.000Z',
    updatedAt: '2026-11-25T00:00:00.000Z',
    deletedAt: null,
    dkgRef: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    meta: {},
    ...overrides
  }
}

describe('Wave 2 #110 UX & Provenance Actions', () => {
  it('supports Publish to DKG Archive and Re-hydrate SWM actions in ContextDrawer Provenance tab', async () => {
    const page = makeNode()
    let dkgRef: string | null = null
    let deliveryState: 'LOCAL_ONLY' | 'CONFIRMED' = 'LOCAL_ONLY'

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith(`/nodes/${page.id}/provenance`)) {
        return Response.json({
          nodeId: page.id,
          version: page.version,
          dkgRef,
          deliveryState,
          fidelity: dkgRef ? 'confirmed' : 'local_only',
          tier: dkgRef ? 'archive' : 'swm',
          archiveState: dkgRef ? 'CONFIRMED' : null,
          acks: [],
          latestRevision: {
            id: 'rev-1',
            version: 1,
            authorPrincipalId: MEMBERS[0]!.principalId,
            createdAt: '2026-11-25T00:00:00.000Z',
            hash: 'sha256:abc'
          },
          revisionCount: 1
        })
      }
      if (url.endsWith(`/nodes/${page.id}/publish`) && init?.method === 'POST') {
        dkgRef = 'ual:dkg:v10:published-1'
        deliveryState = 'CONFIRMED'
        return Response.json({
          manifest: {
            revisionId: 'rev-1',
            nodeId: page.id,
            workspaceId: 'ws-1',
            contentHash: 'sha256:abc',
            state: 'CONFIRMED',
            dkgRef,
            createdAt: '2026-11-25T00:00:01.000Z',
            confirmedAt: '2026-11-25T00:00:01.000Z'
          },
          node: { ...page, dkgRef, version: 2 }
        })
      }
      if (url.endsWith('/api/v1/memory/rehydrate') && init?.method === 'POST') {
        return Response.json({
          revisionId: 'rev-1',
          fidelity: 'restored',
          content: '# Architecture',
          hashMatches: true
        })
      }
      return Response.json({ items: [] })
    })
    vi.stubGlobal('fetch', fetchMock)

    const onNodeUpdated = vi.fn()
    const api = new ApiClient('opd_test')
    render(
      <ContextDrawer
        open
        tab="provenance"
        node={page}
        api={api}
        allNodes={[page]}
        principalKind="human"
        members={MEMBERS}
        onSelectTab={vi.fn()}
        onClose={vi.fn()}
        onNodeUpdated={onNodeUpdated}
        onOpenNode={vi.fn()}
      />
    )

    const publishBtn = (await screen.findByRole('button', { name: 'Publish to DKG Archive' })) as HTMLButtonElement
    const rehydrateBtn = screen.getByRole('button', { name: 'Re-hydrate SWM' }) as HTMLButtonElement
    await waitFor(() => expect(rehydrateBtn.disabled).toBe(false))
    expect(publishBtn.disabled).toBe(false)
    expect(screen.getByText('Alice Founder')).toBeInTheDocument()

    fireEvent.click(publishBtn)
    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain('Published to DKG Archive (ual:dkg:v10:published-1)')
    })
    expect(onNodeUpdated).toHaveBeenCalledWith(expect.objectContaining({ dkgRef: 'ual:dkg:v10:published-1' }))

    fireEvent.click(rehydrateBtn)
    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain('SWM re-hydration: restored (hash verified)')
    })

    // Agents see Publish to DKG Archive disabled with human-only guidance
    cleanup()
    render(
      <ContextDrawer
        open
        tab="provenance"
        node={page}
        api={api}
        allNodes={[page]}
        principalKind="agent"
        members={MEMBERS}
        onSelectTab={vi.fn()}
        onClose={vi.fn()}
        onNodeUpdated={vi.fn()}
        onOpenNode={vi.fn()}
      />
    )
    const agentPublishBtn = (await screen.findByRole('button', { name: 'Publish to DKG Archive' })) as HTMLButtonElement
    expect(agentPublishBtn.disabled).toBe(true)
    expect(screen.getByText('Human principal required to publish to DKG Archive.')).toBeInTheDocument()
  })

  it('allows renaming page key in WikiPageView and notifies route selection on save', async () => {
    const page = makeNode()
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith(`/nodes/${page.id}`) && init?.method === 'PATCH') {
        const patch = JSON.parse(String(init.body)) as { key?: string; title?: string; body?: string }
        return Response.json({ ...page, key: patch.key ?? page.key, version: 2 })
      }
      if (url.endsWith('/tree')) return Response.json({ items: [{ node: page, children: [] }] })
      return Response.json({ items: [] })
    })
    vi.stubGlobal('fetch', fetchMock)

    const onSelectNodeKey = vi.fn()
    const onNodeChanged = vi.fn(async () => {})
    const api = new ApiClient('opd_test')

    render(
      <WikiPageView
        api={api}
        workspaceId="ws-1"
        projectId="proj-1"
        moduleId="mod-1"
        principalKind="human"
        selectedNodeKey={page.key}
        pages={[page]}
        allNodes={[page]}
        onSelectNodeKey={onSelectNodeKey}
        onOpenNode={vi.fn()}
        onOpenDrawer={vi.fn()}
        onNodeChanged={onNodeChanged}
        onNewPage={vi.fn()}
      />
    )

    const keyInput = (await screen.findByLabelText('Page key')) as HTMLInputElement
    expect(keyInput.value).toBe('docs/architecture')
    fireEvent.change(keyInput, { target: { value: 'guides/architecture-v2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(onSelectNodeKey).toHaveBeenCalledWith('guides/architecture-v2')
    })
    expect(onNodeChanged).toHaveBeenCalled()
    expect(screen.getByText('Page moved and saved.')).toBeInTheDocument()
  })

  it('resolves principal displayNames with Human/Agent badges in ModuleHomeView and TaskBoardView', () => {
    const updatedPage = makeNode({ updatedBy: MEMBERS[0]!.principalId })
    const leasedTask = makeNode({
      id: 'task-1',
      type: 'task',
      key: 'task/1',
      title: 'Verify Graph Sync',
      status: 'in_progress',
      leaseOwner: MEMBERS[1]!.principalId,
      meta: { assignee: MEMBERS[0]!.principalId }
    })

    const api = new ApiClient('opd_test')
    render(
      <div>
        <ModuleHomeView
          workspaceId="ws-1"
          hasProject
          selectedModule={null}
          nodes={[updatedPage, leasedTask]}
          inbox={[]}
          radar={[]}
          members={MEMBERS}
          loading={false}
          error={null}
          onRetry={vi.fn()}
          onOpenNode={vi.fn()}
          onNavigate={vi.fn()}
          onNewPage={vi.fn()}
        />
        <TaskBoardView
          api={api}
          workspaceId="ws-1"
          projectId="proj-1"
          moduleId="mod-1"
          principalId={MEMBERS[0]!.principalId}
          tasks={[leasedTask]}
          members={MEMBERS}
          onOpenDrawer={vi.fn()}
          onTasksChanged={vi.fn(async () => {})}
        />
      </div>
    )

    expect(screen.getAllByText('Alice Founder').length).toBeGreaterThanOrEqual(2)
    expect(screen.getAllByText('Builder Bot').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('Human').length).toBeGreaterThanOrEqual(2)
    expect(screen.getAllByText('Agent').length).toBeGreaterThanOrEqual(1)
    expect(screen.queryByText('usr-1111')).not.toBeInTheDocument()
    expect(screen.queryByText('agt-222222')).not.toBeInTheDocument()
  })
})
