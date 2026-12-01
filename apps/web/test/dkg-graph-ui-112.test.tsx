// SPDX-License-Identifier: GPL-3.0-or-later
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from '../src/api/client'
import type { NodeEnvelope } from '../src/api/types'
import { DkgGraphView } from '../src/views/DkgGraphView'

class MockGraphWebSocket {
  static OPEN = 1
  static instances: MockGraphWebSocket[] = []
  readyState = 1
  listeners = new Map<string, Array<(evt: unknown) => void>>()

  constructor(public url: string, public protocols?: string | string[]) {
    MockGraphWebSocket.instances.push(this)
    setTimeout(() => {
      this.emit('open', {})
    }, 0)
  }

  addEventListener(type: string, cb: (evt: unknown) => void) {
    const list = this.listeners.get(type) ?? []
    list.push(cb)
    this.listeners.set(type, list)
  }

  send() {}

  close() {
    this.readyState = 3
  }

  emit(type: string, evt: unknown) {
    for (const cb of this.listeners.get(type) ?? []) cb(evt)
  }
}

function makeWorkspaceNodes(): NodeEnvelope[] {
  return [
    {
      id: 'page-arch',
      type: 'page',
      workspaceId: 'ws-1',
      projectId: 'proj-1',
      moduleId: 'mod-1',
      key: 'specs/architecture',
      title: 'DKG Architecture',
      body: '# Architecture',
      status: 'published',
      version: 2,
      createdBy: 'usr-1',
      updatedBy: 'usr-1',
      createdAt: '2026-11-25T10:00:00.000Z',
      updatedAt: '2026-11-25T12:00:00.000Z',
      deletedAt: null,
      dkgRef: 'ual:dkg:page-arch:v2',
      leaseOwner: null,
      leaseExpiresAt: null,
      meta: {}
    },
    {
      id: 'task-sync',
      type: 'task',
      workspaceId: 'ws-1',
      projectId: 'proj-1',
      moduleId: 'mod-1',
      key: 'task/sync-fix',
      title: 'Verify Peer Sync',
      body: '',
      status: 'in_progress',
      version: 1,
      createdBy: 'agent-1',
      updatedBy: 'agent-1',
      createdAt: '2026-11-25T11:00:00.000Z',
      updatedAt: '2026-11-25T12:15:00.000Z',
      deletedAt: null,
      dkgRef: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      meta: {}
    }
  ]
}

function setupGraphApiMock() {
  const calls: Array<{ url: string; method: string; body?: unknown }> = []
  const expiresSoon = new Date(Date.now() + 125_000).toISOString()

  const allNodes = [
    {
      id: 'page-arch',
      entityType: 'page',
      workspaceId: 'ws-1',
      projectId: 'proj-1',
      moduleId: 'mod-1',
      key: 'specs/architecture',
      title: 'DKG Architecture',
      status: 'published',
      authorId: 'usr-1',
      updatedBy: 'usr-1',
      createdAt: '2026-11-25T10:00:00.000Z',
      updatedAt: '2026-11-25T12:00:00.000Z',
      dkgRef: 'ual:dkg:page-arch:v2',
      meta: { version: 2 },
      telemetry: {
        memoryTier: 'archive',
        deliveryState: 'DELIVERED_ACKED',
        dkgRef: 'ual:dkg:page-arch:v2',
        archiveState: 'CONFIRMED',
        swmExpiresAt: null,
        swmTtlSecondsRemaining: null,
        ttlWarning: false,
        verifiedAckCount: 1,
        expectedPeerCount: 1,
        peerAcks: [
          {
            peerId: 'peer-eu-1',
            revisionId: 'rev-page-2',
            verified: true,
            receivedAt: '2026-11-25T12:01:00.000Z'
          }
        ],
        lastError: null
      }
    },
    {
      id: 'task-sync',
      entityType: 'task',
      workspaceId: 'ws-1',
      projectId: 'proj-1',
      moduleId: 'mod-1',
      key: 'task/sync-fix',
      title: 'Verify Peer Sync',
      status: 'in_progress',
      authorId: 'agent-1',
      updatedBy: 'agent-1',
      createdAt: '2026-11-25T11:00:00.000Z',
      updatedAt: '2026-11-25T12:15:00.000Z',
      dkgRef: null,
      meta: { version: 1 },
      telemetry: {
        memoryTier: 'swm',
        deliveryState: 'FAILED_RETRY',
        dkgRef: null,
        archiveState: null,
        swmExpiresAt: expiresSoon,
        swmTtlSecondsRemaining: 125,
        ttlWarning: true,
        verifiedAckCount: 0,
        expectedPeerCount: 1,
        peerAcks: [],
        lastError: 'Peer relay timeout'
      }
    },
    {
      id: 'ka:rev-page-2',
      entityType: 'knowledge_asset',
      workspaceId: 'ws-1',
      projectId: 'proj-1',
      moduleId: 'mod-1',
      key: 'ual:dkg:page-arch:v2',
      title: 'DKG Architecture (CONFIRMED)',
      status: 'CONFIRMED',
      authorId: 'usr-1',
      updatedBy: 'usr-1',
      createdAt: '2026-11-25T12:00:00.000Z',
      updatedAt: '2026-11-25T12:01:00.000Z',
      dkgRef: 'ual:dkg:page-arch:v2',
      meta: { revisionId: 'rev-page-2', targetNodeId: 'page-arch' },
      telemetry: {
        memoryTier: 'archive',
        deliveryState: 'DELIVERED_ACKED',
        dkgRef: 'ual:dkg:page-arch:v2',
        archiveState: 'CONFIRMED',
        swmExpiresAt: null,
        swmTtlSecondsRemaining: null,
        ttlWarning: false,
        verifiedAckCount: 1,
        expectedPeerCount: 1,
        peerAcks: [],
        lastError: null
      }
    },
    {
      id: 'peer:peer-eu-1',
      entityType: 'peer',
      workspaceId: 'ws-1',
      projectId: null,
      moduleId: null,
      key: 'peer/peer-eu-1',
      title: 'EU Relay Node',
      status: 'active',
      authorId: null,
      updatedBy: null,
      createdAt: '2026-11-25T09:00:00.000Z',
      updatedAt: '2026-11-25T12:01:00.000Z',
      dkgRef: null,
      meta: { peerId: 'peer-eu-1' },
      telemetry: {
        memoryTier: 'swm',
        deliveryState: 'DELIVERED_ACKED',
        dkgRef: null,
        archiveState: null,
        swmExpiresAt: null,
        swmTtlSecondsRemaining: null,
        ttlWarning: false,
        verifiedAckCount: 0,
        expectedPeerCount: 0,
        peerAcks: [],
        lastError: null
      }
    }
  ]

  const allEdges = [
    { id: 'e1', source: 'task-sync', target: 'page-arch', relation: 'references' },
    { id: 'e2', source: 'page-arch', target: 'ka:rev-page-2', relation: 'published_as_ka' },
    { id: 'e3', source: 'page-arch', target: 'peer:peer-eu-1', relation: 'replicated_to' }
  ]

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined
    calls.push({ url, method, body })

    if (url.includes('/api/v1/workspaces/ws-1/graph')) {
      const parsed = new URL(url, 'http://localhost')
      const rootNodeId = parsed.searchParams.get('rootNodeId')
      const depth = parsed.searchParams.get('depth') ? Number(parsed.searchParams.get('depth')) : null
      const memoryTier = parsed.searchParams.get('memoryTier')
      const filtered = allNodes.filter((n) => !memoryTier || n.telemetry.memoryTier === memoryTier)
      const visibleIds = new Set(filtered.map((n) => n.id))
      return Response.json({
        workspaceId: 'ws-1',
        rootNodeId,
        depth,
        nodes: filtered,
        edges: allEdges.filter((e) => visibleIds.has(e.source) && visibleIds.has(e.target)),
        totalNodes: filtered.length,
        totalEdges: allEdges.length,
        limit: 200,
        cursor: null,
        nextCursor: null,
        hasMore: false,
        counts: {
          byEntityType: { page: 1, task: 1, knowledge_asset: 1, peer: 1 },
          byMemoryTier: { local: 0, wm: 0, swm: 2, archive: 2 },
          byDeliveryState: { LOCAL_ONLY: 0, QUEUED_FOR_PEER: 0, DELIVERED_ACKED: 3, FAILED_RETRY: 1 },
          ttlWarnings: 1
        }
      })
    }

    if (url.includes('/api/v1/analytics/workspace?')) {
      return Response.json({
        workspaceId: 'ws-1',
        windowDays: 30,
        generatedAt: '2026-11-25T14:00:00.000Z',
        summary: {
          totalNodes: 2,
          totalLinks: 1,
          totalEvents: 1,
          totalContributors: 2,
          humanCount: 1,
          agentCount: 1,
          systemCount: 0,
          verifiedNodes: 1,
          openTasks: 1,
          doneTasks: 0,
          blockedTasks: 0,
          chainValid: true,
          chainCheckedCount: 1
        },
        dailyActivity: [],
        contributors: [],
        byNodeType: [{ type: 'page', count: 1, verified: 1 }],
        byEventType: [{ type: 'node.created', count: 1 }],
        memoryTiers: { localOnly: 0, wm: 0, swm: 1, archiveConfirmed: 1, failed: 0 },
        moduleBreakdown: [],
        graph: { nodes: [], edges: [], timeline: [] }
      })
    }

    if (url.includes('/api/v1/nodes/task-sync/provenance')) {
      return Response.json({
        nodeId: 'task-sync',
        version: 1,
        dkgRef: null,
        deliveryState: 'FAILED_RETRY',
        fidelity: 'confirmed',
        tier: 'swm',
        archiveState: null,
        lastError: 'Peer relay timeout',
        manifestDigest: 'sha256:manifest-task-sync-0001',
        acks: [
          {
            id: 'ack-1',
            revisionId: 'rev-task-1',
            peerId: 'peer-eu-1',
            contentHash: 'sha256:abc',
            signature: 'sig',
            receivedAt: '2026-11-25T12:15:30.000Z',
            verified: true
          }
        ],
        latestRevision: {
          version: 1,
          authorPrincipalId: 'agent-1',
          createdAt: '2026-11-25T11:00:00.000Z',
          hash: 'sha256:jcs-task-sync-9999'
        },
        revisionCount: 1
      })
    }

    if (url.includes('/api/v1/nodes/task-sync/revisions')) {
      return Response.json({
        items: [
          {
            id: 'rev-task-1',
            nodeId: 'task-sync',
            version: 1,
            snapshot: {},
            diff: null,
            authorPrincipalId: 'agent-1',
            causeNodeId: null,
            createdAt: '2026-11-25T11:00:00.000Z'
          }
        ]
      })
    }

    if (url.endsWith('/api/v1/memory/rehydrate') && method === 'POST') {
      return Response.json({ revisionId: 'rev-task-1', restored: true, tier: 'swm' })
    }

    if (url.includes('/api/v1/federation/status?')) {
      return Response.json({
        peers: [{ peerId: 'peer-eu-1', displayName: 'EU Relay Node', relayUrl: 'https://relay.example.com', status: 'active' }]
      })
    }

    if (url.endsWith('/api/v1/federation/sync/push') && method === 'POST') {
      return Response.json({ queued: true, bundleId: 'bundle-retry-1' })
    }

    if (url.endsWith('/api/v1/nodes/task-sync/publish') && method === 'POST') {
      return Response.json({
        manifest: { state: 'CONFIRMED', dkgRef: 'ual:dkg:task-sync:v1' },
        node: { ...makeWorkspaceNodes()[1]!, dkgRef: 'ual:dkg:task-sync:v1' }
      })
    }

    if (url.endsWith('/api/v1/privacy-policy')) {
      return Response.json({ version: 1, sourceDoc: 'policy.md', private: { deny: [] }, excludePaths: [], secretRules: [] })
    }

    if (url.includes('/api/v1/programs?')) {
      return Response.json({ workspaceId: 'ws-1', programs: [], kernel: null, executions: [] })
    }

    return Response.json({ items: [] })
  })

  vi.stubGlobal('fetch', fetchMock)
  return { calls }
}

describe('Visual DKG Graph UI, Telemetry Overlay, WS Pulse & Drawer Actions (#112)', () => {
  beforeEach(() => {
    MockGraphWebSocket.instances = []
    vi.stubGlobal('WebSocket', MockGraphWebSocket)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('defaults to Knowledge Map without crypto jargon, toggles Telemetry overlay, filters/expands subgraphs, and pulses on WS telemetry', async () => {
    const { calls } = setupGraphApiMock()
    const api = new ApiClient('tok_human')

    render(
      <DkgGraphView
        api={api}
        workspaceId="ws-1"
        projectId="proj-1"
        moduleId={null}
        token="tok_human"
        principalKind="human"
        nodes={makeWorkspaceNodes()}
        members={[]}
        modules={[{ id: 'mod-1', projectId: 'proj-1', slug: 'core', name: 'Core' }]}
        onOpenNode={vi.fn()}
        onChanged={vi.fn(async () => {})}
      />
    )

    // Default Knowledge Map mode renders entities, hides peer/KA protocol nodes & jargon
    const pageNode = await screen.findByTestId('graph-node-page-arch')
    const taskNode = await screen.findByTestId('graph-node-task-sync')
    expect(pageNode).toHaveTextContent('DKG Architecture')
    expect(pageNode.textContent).not.toContain('DELIVERED_ACKED')
    expect(pageNode.textContent).not.toContain('ual:dkg:page-arch:v2')
    expect(taskNode.textContent).not.toContain('FAILED_RETRY')
    expect(screen.queryByTestId('graph-node-peer:peer-eu-1')).not.toBeInTheDocument()
    expect(screen.queryByTestId('graph-node-ka:rev-page-2')).not.toBeInTheDocument()

    // Toggle DKG & Sync Telemetry overlay -> reveals SWM TTL warning, delivery states, peer & KA nodes
    fireEvent.click(screen.getByTestId('toggle-telemetry-overlay'))
    await waitFor(() => {
      expect(screen.getByTestId('graph-node-peer:peer-eu-1')).toBeInTheDocument()
      expect(screen.getByTestId('graph-node-ka:rev-page-2')).toBeInTheDocument()
      expect(screen.getByTestId('graph-node-task-sync')).toHaveTextContent('FAILED_RETRY')
      expect(screen.getByTestId('graph-node-task-sync')).toHaveTextContent('SWM TTL')
      expect(screen.getByTestId('graph-node-page-arch')).toHaveTextContent('DELIVERED_ACKED')
    })

    // Layout switching works
    fireEvent.change(screen.getByTestId('graph-layout-select'), { target: { value: 'hierarchical' } })
    fireEvent.change(screen.getByTestId('graph-layout-select'), { target: { value: 'radial' } })
    fireEvent.change(screen.getByTestId('graph-layout-select'), { target: { value: 'cluster' } })

    // Filter by memoryTier + contextual subgraph expansion (depth=3)
    fireEvent.change(screen.getByTestId('filter-memory-tier'), { target: { value: 'swm' } })
    await waitFor(() => {
      expect(calls.some((c) => c.url.includes('memoryTier=swm'))).toBe(true)
    })
    fireEvent.change(screen.getByTestId('filter-memory-tier'), { target: { value: 'all' } })

    fireEvent.change(screen.getByTestId('graph-depth-select'), { target: { value: '3' } })
    fireEvent.click(screen.getByTestId('graph-node-task-sync'))
    const subgraphButtons = screen.getAllByRole('button', { name: /Subgraph|Focus subgraph/i })
    fireEvent.click(subgraphButtons[0]!)
    await waitFor(() => {
      expect(calls.some((c) => c.url.includes('rootNodeId=task-sync') && c.url.includes('depth=3'))).toBe(true)
    })

    // Live WS sync.telemetry updates node deliveryState & pulses the node
    const ws = MockGraphWebSocket.instances[0]
    expect(ws).toBeDefined()
    ws!.emit('message', {
      data: JSON.stringify({
        type: 'sync.telemetry',
        telemetry: {
          workspaceId: 'ws-1',
          nodeId: 'task-sync',
          kind: 'ack.ingested',
          tier: 'swm',
          deliveryState: 'DELIVERED_ACKED',
          verifiedAckCount: 1,
          expectedPeerCount: 1,
          timestamp: '2026-11-25T12:20:00.000Z'
        }
      })
    })

    await waitFor(() => {
      const updated = screen.getByTestId('graph-node-task-sync')
      expect(updated.getAttribute('data-pulsing')).toBe('true')
      expect(updated).toHaveTextContent('DELIVERED_ACKED')
      expect(screen.getByTestId('live-sync-notice')).toHaveTextContent('ack.ingested')
    })
  })

  it('opens ContextDrawer on node click with UAL, JCS digest, peer ACKs, SWM TTL, and 1-click actions (human vs agent gating)', async () => {
    const { calls } = setupGraphApiMock()
    const api = new ApiClient('tok_human')
    const onOpenNode = vi.fn()

    const { unmount } = render(
      <DkgGraphView
        api={api}
        workspaceId="ws-1"
        projectId="proj-1"
        moduleId={null}
        token="tok_human"
        principalKind="human"
        nodes={makeWorkspaceNodes()}
        members={[]}
        modules={[{ id: 'mod-1', projectId: 'proj-1', slug: 'core', name: 'Core' }]}
        onOpenNode={onOpenNode}
        onChanged={vi.fn(async () => {})}
      />
    )

    fireEvent.click(await screen.findByTestId('graph-node-task-sync'))

    const drawer = await screen.findByRole('complementary', { name: 'Context inspector' })
    await within(drawer).findByText(/sha256:jcs-task-sync-9999/)

    // Delivery subtab shows peer ACKs
    fireEvent.click(within(drawer).getByRole('button', { name: 'Delivery' }))
    await within(drawer).findByTestId('drawer-peer-acks')
    expect(within(drawer).getByTestId('drawer-peer-acks')).toHaveTextContent('peer-eu-1')

    // Graph subtab shows UAL and SWM TTL countdown
    fireEvent.click(within(drawer).getByRole('button', { name: 'Graph' }))
    await within(drawer).findByTestId('drawer-swm-ttl')

    // 1-click Re-hydrate SWM, Retry Sync, Open Entity, and human-only Publish to Archive
    const actions = within(drawer).getByTestId('drawer-provenance-actions')
    fireEvent.click(within(actions).getByRole('button', { name: 'Re-hydrate SWM' }))
    await waitFor(() => {
      expect(calls.some((c) => c.url.endsWith('/api/v1/memory/rehydrate') && c.method === 'POST')).toBe(true)
    })

    fireEvent.click(within(actions).getByRole('button', { name: 'Retry Sync' }))
    await waitFor(() => {
      expect(calls.some((c) => c.url.endsWith('/api/v1/federation/sync/push') && c.method === 'POST')).toBe(true)
    })

    fireEvent.click(within(actions).getByRole('button', { name: 'Publish to Archive' }))
    await waitFor(() => {
      expect(calls.some((c) => c.url.endsWith('/api/v1/nodes/task-sync/publish') && c.method === 'POST')).toBe(true)
    })

    fireEvent.click(within(actions).getByRole('button', { name: 'Open Entity' }))
    expect(onOpenNode).toHaveBeenCalledTimes(1)

    unmount()

    // Agent principal must NOT see human-only Publish to Archive action
    render(
      <DkgGraphView
        api={api}
        workspaceId="ws-1"
        projectId="proj-1"
        moduleId={null}
        token="tok_agent"
        principalKind="agent"
        nodes={makeWorkspaceNodes()}
        members={[]}
        modules={[{ id: 'mod-1', projectId: 'proj-1', slug: 'core', name: 'Core' }]}
        onOpenNode={vi.fn()}
        onChanged={vi.fn(async () => {})}
      />
    )

    fireEvent.click(await screen.findByTestId('graph-node-task-sync'))
    const agentDrawer = await screen.findByRole('complementary', { name: 'Context inspector' })
    const agentActions = await within(agentDrawer).findByTestId('drawer-provenance-actions')
    expect(within(agentActions).queryByRole('button', { name: 'Publish to Archive' })).not.toBeInTheDocument()
  })
})
