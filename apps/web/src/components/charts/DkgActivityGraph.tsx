// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import type {
  AnalyticsGraphEdge,
  AnalyticsGraphNode,
  AnalyticsTimelineEntry,
  GraphDeliveryState,
  GraphEntityType,
  GraphMemoryTier,
  NodeSyncTelemetry,
  WorkspaceGraphEdge,
  WorkspaceGraphNode
} from '../../api/types'

export type DkgGraphLayoutMode = 'force' | 'hierarchical' | 'radial' | 'cluster'

interface DkgActivityGraphProps {
  graphNodes?: WorkspaceGraphNode[]
  graphEdges?: WorkspaceGraphEdge[]
  /** Backward-compatible analytics graph inputs when `graphNodes`/`graphEdges` are not supplied. */
  nodes?: AnalyticsGraphNode[]
  edges?: AnalyticsGraphEdge[]
  timeline: AnalyticsTimelineEntry[]
  rootNodeId?: string | null
  depth?: 1 | 2 | 3
  telemetryOverlay?: boolean
  onToggleTelemetryOverlay?: (next: boolean) => void
  pulsingNodeIds?: Set<string>
  pulsingEdgeIds?: Set<string>
  entityTypeFilter?: string
  onEntityTypeFilterChange?: (value: string) => void
  memoryTierFilter?: string
  onMemoryTierFilterChange?: (value: string) => void
  deliveryStateFilter?: string
  onDeliveryStateFilterChange?: (value: string) => void
  searchQuery?: string
  onSearchQueryChange?: (value: string) => void
  onSelectGraphNode?: (node: WorkspaceGraphNode) => void
  onFocusSubgraph?: (nodeId: string | null, depth: 1 | 2 | 3) => void
  onOpenNodeId?: (nodeId: string) => void
  onVerifyNode?: (nodeId: string) => void
  onRehydrateNode?: (nodeId: string) => void
  onRetrySyncNode?: (nodeId: string) => void
  onPublishNode?: (nodeId: string) => void
  onDeleteNode?: (nodeId: string) => void
  principalKind?: 'human' | 'agent' | 'system'
}

interface EntityVisualMeta {
  label: string
  glyph: string
  color: string
}

const ENTITY_META: Record<GraphEntityType, EntityVisualMeta> = {
  module: { label: 'Module', glyph: '◆', color: 'var(--accent)' },
  page: { label: 'Wiki Page', glyph: '◈', color: 'var(--chart-page)' },
  note: { label: 'Note', glyph: '▣', color: 'var(--chart-note)' },
  notebook: { label: 'Notebook', glyph: '▤', color: 'var(--accent)' },
  notebook_source: { label: 'Source', glyph: '◎', color: 'var(--chart-dkg-swm)' },
  task: { label: 'Task', glyph: '✦', color: 'var(--chart-task)' },
  handoff: { label: 'Handoff', glyph: '⇄', color: 'var(--chart-agent)' },
  decision: { label: 'Decision', glyph: '✓', color: 'var(--chart-decision)' },
  github_issue: { label: 'GH Issue', glyph: '●', color: 'var(--chart-github)' },
  github_pull_request: { label: 'GH PR', glyph: '⑂', color: 'var(--chart-github)' },
  document: { label: 'Document', glyph: '▤', color: 'var(--chart-page)' },
  whiteboard: { label: 'Whiteboard', glyph: '◫', color: 'var(--chart-system)' },
  actor: { label: 'Actor', glyph: '◉', color: 'var(--chart-human)' },
  knowledge_asset: { label: 'Knowledge Asset', glyph: '⬢', color: 'var(--chart-dkg-archive)' },
  peer: { label: 'Peer Node', glyph: '⬡', color: 'var(--chart-dkg-swm)' }
}

const ALL_ENTITY_TYPES: GraphEntityType[] = [
  'module',
  'page',
  'note',
  'notebook',
  'notebook_source',
  'task',
  'handoff',
  'decision',
  'github_issue',
  'github_pull_request',
  'document',
  'whiteboard',
  'actor',
  'knowledge_asset',
  'peer'
]

function tierLabel(tier: GraphMemoryTier): { short: string; full: string; color: string } {
  switch (tier) {
    case 'archive':
      return { short: 'Archive', full: 'Persistent Archive', color: 'var(--chart-dkg-archive)' }
    case 'swm':
      return { short: 'SWM', full: 'Shared Memory (SWM)', color: 'var(--chart-dkg-swm)' }
    case 'wm':
      return { short: 'WM', full: 'Working Memory (WM)', color: 'var(--chart-dkg-wm)' }
    default:
      return { short: 'Local', full: 'Local Storage', color: 'var(--text-disabled)' }
  }
}

function deliveryColor(state: GraphDeliveryState): string {
  switch (state) {
    case 'DELIVERED_ACKED':
      return 'var(--success)'
    case 'QUEUED_FOR_PEER':
      return 'var(--warning)'
    case 'FAILED_RETRY':
      return 'var(--danger)'
    default:
      return 'var(--text-disabled)'
  }
}

function formatTtlCompact(expiresAt: string | null, fallbackSeconds: number | null, nowMs: number): {
  label: string
  expired: boolean
} | null {
  let sec: number | null = null
  if (expiresAt) {
    const ms = Date.parse(expiresAt)
    if (!Number.isNaN(ms)) {
      sec = Math.max(0, Math.floor((ms - nowMs) / 1000))
    }
  } else if (typeof fallbackSeconds === 'number') {
    sec = Math.max(0, fallbackSeconds)
  }
  if (sec === null) return null
  if (sec <= 0) return { label: '0s', expired: true }
  const mins = Math.floor(sec / 60)
  const hrs = Math.floor(mins / 60)
  if (hrs > 0) return { label: `${hrs}h ${mins % 60}m`, expired: false }
  if (mins > 0) return { label: `${mins}m ${sec % 60}s`, expired: false }
  return { label: `${sec}s`, expired: false }
}

function defaultTelemetry(tier: GraphMemoryTier = 'local', dkgRef: string | null = null): NodeSyncTelemetry {
  return {
    memoryTier: tier,
    deliveryState: 'LOCAL_ONLY',
    dkgRef,
    archiveState: dkgRef ? 'CONFIRMED' : null,
    swmExpiresAt: null,
    swmTtlSecondsRemaining: null,
    ttlWarning: false,
    verifiedAckCount: 0,
    expectedPeerCount: 0,
    peerAcks: [],
    lastError: null
  }
}

function normalizeLegacyGraph(
  legacyNodes: AnalyticsGraphNode[],
  legacyEdges: AnalyticsGraphEdge[]
): { nodes: WorkspaceGraphNode[]; edges: WorkspaceGraphEdge[] } {
  const nodes: WorkspaceGraphNode[] = legacyNodes.map((n) => {
    const entityType: GraphEntityType =
      n.category === 'actor'
        ? 'actor'
        : n.kind in ENTITY_META
          ? (n.kind as GraphEntityType)
          : 'page'
    const tier: GraphMemoryTier = n.memoryTier ?? (n.dkgRef ? 'archive' : 'local')
    return {
      id: n.id,
      entityType,
      workspaceId: 'workspace',
      projectId: null,
      moduleId: n.moduleId ?? null,
      key: n.subtitle || n.id,
      title: n.label,
      status: n.status ?? 'active',
      authorId: n.category === 'actor' ? n.rawId : null,
      updatedBy: null,
      createdAt: n.firstSeenAt,
      updatedAt: n.lastActiveAt,
      dkgRef: n.dkgRef ?? null,
      meta: {
        actorKind: n.actorKind,
        activityCount: n.activityCount,
        version: n.version
      },
      telemetry: defaultTelemetry(tier, n.dkgRef ?? null)
    }
  })

  const edges: WorkspaceGraphEdge[] = legacyEdges.map((e) => ({
    id: e.id,
    source: e.source,
    target: e.target,
    relation: e.relation,
    meta: { legacyKind: e.kind, principalId: e.principalId, seq: e.seq }
  }))

  return { nodes, edges }
}

function deoverlapPositions(positions: Map<string, { x: number; y: number }>): Map<string, { x: number; y: number }> {
  const arr = Array.from(positions.entries()).map(([id, p]) => ({ id, x: p.x, y: p.y }))
  const minW = 248
  const minH = 112
  for (let pass = 0; pass < 36; pass += 1) {
    let moved = false
    for (let i = 0; i < arr.length; i += 1) {
      for (let j = i + 1; j < arr.length; j += 1) {
        const a = arr[i]!
        const b = arr[j]!
        const dx = b.x - a.x
        const dy = b.y - a.y
        const overlapX = minW - Math.abs(dx)
        const overlapY = minH - Math.abs(dy)
        if (overlapX > 0 && overlapY > 0) {
          moved = true
          if (overlapX < overlapY) {
            const push = overlapX / 2 + 6
            const sign = dx >= 0 ? 1 : -1
            a.x -= sign * push
            b.x += sign * push
          } else {
            const push = overlapY / 2 + 6
            const sign = dy >= 0 ? 1 : -1
            a.y -= sign * push
            b.y += sign * push
          }
        }
      }
    }
    if (!moved) break
  }
  const out = new Map<string, { x: number; y: number }>()
  for (const item of arr) {
    out.set(item.id, { x: Math.round(item.x), y: Math.round(item.y) })
  }
  return out
}

function computePositions(
  nodes: WorkspaceGraphNode[],
  edges: WorkspaceGraphEdge[],
  layout: DkgGraphLayoutMode,
  rootNodeId?: string | null
): Map<string, { x: number; y: number }> {
  const positions = new Map<string, { x: number; y: number }>()
  if (nodes.length === 0) return positions

  if (layout === 'hierarchical') {
    const layers = new Map<string, number>()
    if (rootNodeId && nodes.some((n) => n.id === rootNodeId)) {
      const adj = new Map<string, string[]>()
      for (const e of edges) {
        adj.set(e.source, [...(adj.get(e.source) ?? []), e.target])
        adj.set(e.target, [...(adj.get(e.target) ?? []), e.source])
      }
      const q: string[] = [rootNodeId]
      layers.set(rootNodeId, 0)
      for (let i = 0; i < q.length; i += 1) {
        const cur = q[i]!
        const d = layers.get(cur)!
        for (const nxt of adj.get(cur) ?? []) {
          if (!layers.has(nxt)) {
            layers.set(nxt, Math.min(4, d + 1))
            q.push(nxt)
          }
        }
      }
    }
    const buckets: WorkspaceGraphNode[][] = [[], [], [], [], []]
    for (const node of nodes) {
      let layer = layers.get(node.id)
      if (layer === undefined) {
        if (node.entityType === 'module') layer = 0
        else if (node.entityType === 'actor') layer = 1
        else if (node.entityType === 'knowledge_asset') layer = 3
        else if (node.entityType === 'peer') layer = 4
        else layer = 2
      }
      buckets[layer]!.push(node)
    }
    let col = 0
    for (const bucket of buckets) {
      if (bucket.length === 0) continue
      const x = col * 270
      bucket.forEach((node, idx) => {
        const y = (idx - (bucket.length - 1) / 2) * 118
        positions.set(node.id, { x, y })
      })
      col += 1
    }
    return deoverlapPositions(positions)
  }

  if (layout === 'radial') {
    const center = (rootNodeId ? nodes.find((n) => n.id === rootNodeId) : undefined) ?? nodes[0]!
    positions.set(center.id, { x: 0, y: 0 })
    const remaining = nodes.filter((n) => n.id !== center.id)
    remaining.forEach((node, idx) => {
      const ring = node.entityType === 'peer' || node.entityType === 'knowledge_asset' ? 2 : idx % 2 === 0 ? 1 : 1.55
      const angle = (idx / Math.max(1, remaining.length)) * Math.PI * 2 - Math.PI / 2
      positions.set(node.id, {
        x: Math.round(Math.cos(angle) * 260 * ring),
        y: Math.round(Math.sin(angle) * 190 * ring)
      })
    })
    return deoverlapPositions(positions)
  }

  if (layout === 'cluster') {
    const groups = new Map<string, WorkspaceGraphNode[]>()
    for (const node of nodes) {
      const groupKey =
        node.entityType === 'peer'
          ? 'cluster:peers'
          : node.entityType === 'actor'
            ? 'cluster:actors'
            : node.moduleId
              ? `cluster:mod:${node.moduleId}`
              : 'cluster:workspace'
      const list = groups.get(groupKey) ?? []
      list.push(node)
      groups.set(groupKey, list)
    }
    const groupEntries = Array.from(groups.entries())
    let cursorY = 0
    groupEntries.forEach(([, groupNodes]) => {
      const innerCols = Math.max(1, Math.min(5, Math.ceil(Math.sqrt(groupNodes.length))))
      const innerRows = Math.ceil(groupNodes.length / innerCols)
      groupNodes.forEach((node, nIdx) => {
        const ix = (nIdx % innerCols) * 265
        const iy = Math.floor(nIdx / innerCols) * 124
        positions.set(node.id, { x: ix, y: cursorY + iy })
      })
      cursorY += innerRows * 124 + 90
    })
    return deoverlapPositions(positions)
  }

  // Deterministic bounded force-directed layout with gentle module clustering
  const cols = Math.max(1, Math.ceil(Math.sqrt(nodes.length)))
  const coords = nodes.map((node, idx) => ({
    id: node.id,
    moduleId: node.moduleId ?? (node.entityType === 'peer' ? 'peer' : 'root'),
    x: (idx % cols) * 240,
    y: Math.floor(idx / cols) * 145
  }))
  const indexById = new Map(coords.map((c, idx) => [c.id, idx]))

  if (coords.length <= 80) {
    for (let iter = 0; iter < 24; iter += 1) {
      const fx = new Array<number>(coords.length).fill(0)
      const fy = new Array<number>(coords.length).fill(0)

      for (let i = 0; i < coords.length; i += 1) {
        for (let j = i + 1; j < coords.length; j += 1) {
          const dx = coords[j]!.x - coords[i]!.x
          const dy = coords[j]!.y - coords[i]!.y
          const dist2 = Math.max(1600, dx * dx + dy * dy)
          const dist = Math.sqrt(dist2)
          const repulse = 12000 / dist2
          const rx = (dx / dist) * repulse
          const ry = (dy / dist) * repulse
          fx[i]! -= rx
          fy[i]! -= ry
          fx[j]! += rx
          fy[j]! += ry
        }
      }

      for (const e of edges) {
        const si = indexById.get(e.source)
        const ti = indexById.get(e.target)
        if (si === undefined || ti === undefined || si === ti) continue
        const dx = coords[ti]!.x - coords[si]!.x
        const dy = coords[ti]!.y - coords[si]!.y
        const dist = Math.max(1, Math.hypot(dx, dy))
        const pull = (dist - 230) * 0.06
        const ax = (dx / dist) * pull
        const ay = (dy / dist) * pull
        fx[si]! += ax
        fy[si]! += ay
        fx[ti]! -= ax
        fy[ti]! -= ay
      }

      for (let i = 0; i < coords.length; i += 1) {
        coords[i]!.x += Math.max(-28, Math.min(28, fx[i]!))
        coords[i]!.y += Math.max(-28, Math.min(28, fy[i]!))
      }
    }
  }

  for (const c of coords) {
    positions.set(c.id, { x: Math.round(c.x), y: Math.round(c.y) })
  }
  return deoverlapPositions(positions)
}

interface FlowNodeData extends Record<string, unknown> {
  item: WorkspaceGraphNode
  telemetryOverlay: boolean
  isSelected: boolean
  isRoot: boolean
  isPulsing: boolean
  dimmed: boolean
  nowMs: number
}

function DkgFlowNode(props: NodeProps<Node<FlowNodeData>>) {
  const { item, telemetryOverlay, isSelected, isRoot, isPulsing, dimmed, nowMs } = props.data
  const meta = ENTITY_META[item.entityType] ?? ENTITY_META.page
  const tier = tierLabel(item.telemetry.memoryTier)
  const ttl = item.telemetry.memoryTier === 'swm'
    ? formatTtlCompact(item.telemetry.swmExpiresAt, item.telemetry.swmTtlSecondsRemaining, nowMs)
    : null

  return (
    <div
      data-testid={`graph-node-${item.id}`}
      data-entity-type={item.entityType}
      data-pulsing={isPulsing ? 'true' : 'false'}
      className={`rounded-[10px] border px-2.5 py-2 text-xs shadow-sm transition-all min-w-[186px] max-w-[214px] ${
        isPulsing ? 'animate-pulse' : ''
      }`}
      style={{
        backgroundColor: 'var(--surface-1)',
        borderColor: isPulsing
          ? 'var(--success)'
          : isSelected || isRoot
            ? 'var(--accent)'
            : meta.color,
        borderWidth: isSelected || isRoot || isPulsing ? 2 : 1.5,
        boxShadow: isPulsing
          ? '0 0 0 3px rgba(63, 185, 80, 0.28)'
          : isSelected
            ? '0 0 0 2px rgba(91, 141, 239, 0.28)'
            : undefined,
        opacity: dimmed ? 0.35 : 1,
        color: 'var(--text-primary)'
      }}
    >
      <Handle type="target" position={Position.Left} className="!w-2 !h-2 !bg-[var(--border-strong)]" />
      <Handle type="source" position={Position.Right} className="!w-2 !h-2 !bg-[var(--border-strong)]" />

      <div className="flex items-center justify-between gap-1.5 text-[10px]">
        <span className="inline-flex items-center gap-1 font-semibold uppercase tracking-wide" style={{ color: meta.color }}>
          <span aria-hidden="true">{meta.glyph}</span>
          <span>{meta.label}</span>
        </span>
        <span className="px-1.5 py-0.2 rounded border text-[9px] truncate max-w-[78px]" style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}>
          {item.status}
        </span>
      </div>

      <div className="font-semibold text-[12px] truncate mt-1" title={item.title}>
        {item.title}
      </div>

      {!telemetryOverlay ? (
        <div className="text-[10px] truncate mt-0.5" style={{ color: 'var(--text-secondary)' }}>
          {item.key}
        </div>
      ) : (
        <div className="mt-1.5 pt-1 border-t space-y-1 text-[10px]" style={{ borderColor: 'var(--border)' }}>
          <div className="flex items-center justify-between gap-1">
            <span
              className="px-1.5 py-0.2 rounded font-semibold"
              style={{ backgroundColor: 'var(--surface-2)', color: tier.color }}
            >
              {tier.short}
            </span>
            <span
              className="font-mono font-semibold"
              style={{ color: deliveryColor(item.telemetry.deliveryState) }}
            >
              {item.telemetry.deliveryState}
            </span>
          </div>

          {(item.telemetry.expectedPeerCount > 0 || item.telemetry.verifiedAckCount > 0) && (
            <div className="flex items-center justify-between text-[10px]" style={{ color: 'var(--text-secondary)' }}>
              <span>Signed ACKs</span>
              <span className="font-mono">
                {item.telemetry.verifiedAckCount}/{Math.max(item.telemetry.expectedPeerCount, item.telemetry.verifiedAckCount)}
              </span>
            </div>
          )}

          {ttl && (
            <div className="flex items-center justify-between text-[10px]">
              <span style={{ color: 'var(--text-secondary)' }}>SWM TTL</span>
              <span
                className="font-mono font-semibold"
                style={{ color: item.telemetry.ttlWarning || ttl.expired ? 'var(--warning)' : 'var(--chart-dkg-swm)' }}
              >
                {ttl.expired ? 'Expired' : ttl.label}
                {item.telemetry.ttlWarning ? ' ⚠' : ''}
              </span>
            </div>
          )}

          {item.telemetry.dkgRef && (
            <div className="font-mono text-[9px] truncate" style={{ color: 'var(--chart-dkg-archive)' }}>
              {item.telemetry.dkgRef}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

const NODE_TYPES = { dkgNode: DkgFlowNode }

function FitHelper({
  fitNonce,
  focusNodeId
}: {
  fitNonce: number
  focusNodeId: string | null
}) {
  const { fitView } = useReactFlow()
  useEffect(() => {
    if (fitNonce === 0) return
    try {
      if (focusNodeId) {
        void fitView({ nodes: [{ id: focusNodeId }], padding: 0.45, duration: 200 })
      } else {
        void fitView({ padding: 0.2, duration: 200 })
      }
    } catch {
      // ignore in headless/unmeasured environments
    }
  }, [fitNonce, focusNodeId, fitView])
  return null
}

function DkgActivityGraphInner(props: DkgActivityGraphProps) {
  const [layout, setLayout] = useState<DkgGraphLayoutMode>('cluster')
  const [hideIslands, setHideIslands] = useState(false)
  const [hiddenNodeIds, setHiddenNodeIds] = useState<Set<string>>(() => new Set())
  const [internalOverlay, setInternalOverlay] = useState(false)
  const [internalSearch, setInternalSearch] = useState('')
  const [internalEntityType, setInternalEntityType] = useState('all')
  const [internalTier, setInternalTier] = useState('all')
  const [internalDelivery, setInternalDelivery] = useState('all')
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(props.rootNodeId ?? null)
  const [depth, setDepth] = useState<1 | 2 | 3>(props.depth ?? 2)
  const [fitNonce, setFitNonce] = useState(0)
  const [focusTargetId, setFocusTargetId] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())

  // Timeline replay scrubber state
  const [scrubberIdx, setScrubberIdx] = useState<number | null>(null)
  const [playing, setPlaying] = useState(false)

  const telemetryOverlay = props.telemetryOverlay ?? internalOverlay
  const setTelemetryOverlay = (next: boolean) => {
    if (props.onToggleTelemetryOverlay) props.onToggleTelemetryOverlay(next)
    else setInternalOverlay(next)
  }

  const search = props.searchQuery ?? internalSearch
  const setSearch = (val: string) => {
    if (props.onSearchQueryChange) props.onSearchQueryChange(val)
    else setInternalSearch(val)
  }

  const entityTypeFilter = props.entityTypeFilter ?? internalEntityType
  const setEntityTypeFilter = (val: string) => {
    if (props.onEntityTypeFilterChange) props.onEntityTypeFilterChange(val)
    else setInternalEntityType(val)
  }

  const memoryTierFilter = props.memoryTierFilter ?? internalTier
  const setMemoryTierFilter = (val: string) => {
    if (props.onMemoryTierFilterChange) props.onMemoryTierFilterChange(val)
    else setInternalTier(val)
  }

  const deliveryStateFilter = props.deliveryStateFilter ?? internalDelivery
  const setDeliveryStateFilter = (val: string) => {
    if (props.onDeliveryStateFilterChange) props.onDeliveryStateFilterChange(val)
    else setInternalDelivery(val)
  }

  useEffect(() => {
    if (props.depth) setDepth(props.depth)
  }, [props.depth])

  useEffect(() => {
    if (!telemetryOverlay) return
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [telemetryOverlay])

  useEffect(() => {
    if (!playing || props.timeline.length === 0) return
    const timer = window.setInterval(() => {
      setScrubberIdx((prev) => {
        if (prev === null) return 0
        if (prev >= props.timeline.length - 1) {
          setPlaying(false)
          return prev
        }
        return prev + 1
      })
    }, 950)
    return () => window.clearInterval(timer)
  }, [playing, props.timeline.length])

  const activeTimelineEvent =
    scrubberIdx !== null ? props.timeline[scrubberIdx] ?? null : null

  const normalized = useMemo(() => {
    if (props.graphNodes) {
      return { nodes: props.graphNodes, edges: props.graphEdges ?? [] }
    }
    return normalizeLegacyGraph(props.nodes ?? [], props.edges ?? [])
  }, [props.graphNodes, props.graphEdges, props.nodes, props.edges])

  const connectedIdSet = useMemo(() => {
    const s = new Set<string>()
    for (const e of normalized.edges) {
      s.add(e.source)
      s.add(e.target)
    }
    return s
  }, [normalized.edges])

  const filteredNodes = useMemo(() => {
    const q = search.trim().toLowerCase()
    return normalized.nodes.filter((n) => {
      if (hiddenNodeIds.has(n.id)) return false
      if (hideIslands && connectedIdSet.size > 0 && !connectedIdSet.has(n.id)) return false
      if (!telemetryOverlay && (n.entityType === 'peer' || n.entityType === 'knowledge_asset')) {
        if (entityTypeFilter !== n.entityType) return false
      }
      if (entityTypeFilter !== 'all' && n.entityType !== entityTypeFilter) return false
      if (memoryTierFilter !== 'all' && n.telemetry.memoryTier !== memoryTierFilter) return false
      if (deliveryStateFilter !== 'all' && n.telemetry.deliveryState !== deliveryStateFilter) return false
      if (q) {
        const hay = `${n.title} ${n.key} ${n.id} ${n.entityType} ${n.dkgRef ?? ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [normalized.nodes, hiddenNodeIds, hideIslands, connectedIdSet, telemetryOverlay, entityTypeFilter, memoryTierFilter, deliveryStateFilter, search])

  const visibleIdSet = useMemo(() => new Set(filteredNodes.map((n) => n.id)), [filteredNodes])

  const filteredEdges = useMemo(
    () =>
      normalized.edges.filter((e) => {
        if (!telemetryOverlay && (e.relation === 'replicated_to' || e.relation === 'published_as_ka')) {
          return false
        }
        return visibleIdSet.has(e.source) && visibleIdSet.has(e.target)
      }),
    [normalized.edges, telemetryOverlay, visibleIdSet]
  )

  const positions = useMemo(
    () => computePositions(filteredNodes, filteredEdges, layout, props.rootNodeId),
    [filteredNodes, filteredEdges, layout, props.rootNodeId]
  )

  const scrubberReachedNodes = useMemo(() => {
    if (scrubberIdx === null) return null
    const set = new Set<string>()
    for (let i = 0; i <= scrubberIdx; i += 1) {
      const evt = props.timeline[i]
      if (!evt) continue
      set.add(`actor:${evt.principalId}`)
      set.add(evt.principalId)
      if (evt.nodeId) set.add(evt.nodeId)
    }
    return set
  }, [scrubberIdx, props.timeline])

  const selectedNode = useMemo(() => {
    if (selectedNodeId) {
      const hit = normalized.nodes.find((n) => n.id === selectedNodeId)
      if (hit) return hit
    }
    if (activeTimelineEvent?.nodeId) {
      const hit = normalized.nodes.find((n) => n.id === activeTimelineEvent.nodeId)
      if (hit) return hit
    }
    return filteredNodes[0] ?? null
  }, [selectedNodeId, activeTimelineEvent, normalized.nodes, filteredNodes])

  const flowNodes: Node<FlowNodeData>[] = useMemo(
    () =>
      filteredNodes.map((item) => {
        const pos = positions.get(item.id) ?? { x: 0, y: 0 }
        const isScrubberTarget =
          Boolean(activeTimelineEvent?.nodeId && item.id === activeTimelineEvent.nodeId) ||
          Boolean(activeTimelineEvent && (item.id === activeTimelineEvent.principalId || item.id === `actor:${activeTimelineEvent.principalId}`))
        const isPulsing = Boolean(props.pulsingNodeIds?.has(item.id) || isScrubberTarget)
        const dimmed = Boolean(scrubberReachedNodes && !scrubberReachedNodes.has(item.id))

        return {
          id: item.id,
          type: 'dkgNode',
          position: pos,
          width: 200,
          height: telemetryOverlay ? 116 : 68,
          data: {
            item,
            telemetryOverlay,
            isSelected: selectedNode?.id === item.id,
            isRoot: props.rootNodeId === item.id,
            isPulsing,
            dimmed,
            nowMs
          }
        }
      }),
    [
      filteredNodes,
      positions,
      activeTimelineEvent,
      props.pulsingNodeIds,
      props.rootNodeId,
      scrubberReachedNodes,
      telemetryOverlay,
      selectedNode?.id,
      nowMs
    ]
  )

  const flowEdges: Edge[] = useMemo(
    () =>
      filteredEdges.map((edge) => {
        const isHot = Boolean(
          props.pulsingEdgeIds?.has(edge.id) ||
            props.pulsingNodeIds?.has(edge.source) ||
            props.pulsingNodeIds?.has(edge.target)
        )
        const isProtocolEdge = edge.relation === 'replicated_to' || edge.relation === 'published_as_ka'
        const strokeColor = isHot
          ? 'var(--success)'
          : isProtocolEdge
            ? 'var(--chart-dkg-swm)'
            : 'var(--border-strong)'
        return {
          id: edge.id,
          source: edge.source,
          target: edge.target,
          label: edge.relation,
          animated: isHot,
          style: {
            stroke: strokeColor,
            strokeWidth: isHot ? 2.4 : 1.5,
            strokeDasharray: edge.relation === 'replicated_to' ? '5 3' : undefined
          },
          labelStyle: {
            fill: 'var(--text-secondary)',
            fontSize: 10,
            fontFamily: 'monospace'
          },
          markerEnd: {
            type: MarkerType.ArrowClosed,
            color: strokeColor
          }
        }
      }),
    [filteredEdges, props.pulsingEdgeIds, props.pulsingNodeIds]
  )

  const handleNodeClick = useCallback(
    (_: unknown, rfNode: Node) => {
      setSelectedNodeId(rfNode.id)
      const target = normalized.nodes.find((n) => n.id === rfNode.id)
      if (target) {
        props.onSelectGraphNode?.(target)
      }
    },
    [normalized.nodes, props]
  )

  const handleFocusSearchMatch = () => {
    const first = filteredNodes[0]
    if (!first) return
    setSelectedNodeId(first.id)
    setFocusTargetId(first.id)
    setFitNonce((n) => n + 1)
  }

  const selectedLinks = useMemo(() => {
    if (!selectedNode) return []
    return normalized.edges.filter((e) => e.source === selectedNode.id || e.target === selectedNode.id)
  }, [selectedNode, normalized.edges])

  const selectedNodeTimeline = useMemo(() => {
    if (!selectedNode) return []
    if (selectedNode.entityType === 'actor') {
      return props.timeline.filter((t) => t.principalId === selectedNode.id || `actor:${t.principalId}` === selectedNode.id).slice(-12).reverse()
    }
    return props.timeline.filter((t) => t.nodeId === selectedNode.id).slice(-12).reverse()
  }, [selectedNode, props.timeline])

  const selectedTtl = selectedNode?.telemetry.memoryTier === 'swm'
    ? formatTtlCompact(selectedNode.telemetry.swmExpiresAt, selectedNode.telemetry.swmTtlSecondsRemaining, nowMs)
    : null

  return (
    <div className="space-y-4" data-testid="dkg-graph-canvas">
      {/* Interactive Controls Toolbar */}
      <div
        className="rounded-[10px] border p-3 flex flex-wrap items-center justify-between gap-2 text-xs"
        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
      >
        <div className="flex flex-wrap items-center gap-2">
          {/* Progressive Disclosure Mode Switch */}
          <button
            type="button"
            data-testid="toggle-telemetry-overlay"
            aria-pressed={telemetryOverlay}
            onClick={() => setTelemetryOverlay(!telemetryOverlay)}
            className="px-2.5 py-1 rounded-[6px] border font-medium cursor-pointer"
            style={{
              backgroundColor: telemetryOverlay ? 'var(--accent)' : 'var(--surface-2)',
              borderColor: telemetryOverlay ? 'var(--accent)' : 'var(--border)',
              color: telemetryOverlay ? '#ffffff' : 'var(--text-primary)'
            }}
          >
            {telemetryOverlay ? 'DKG & Sync Telemetry: ON' : 'Knowledge Map (Show DKG Telemetry)'}
          </button>

          <select
            data-testid="graph-layout-select"
            aria-label="Graph layout"
            value={layout}
            onChange={(e) => {
              setLayout(e.target.value as DkgGraphLayoutMode)
              setFocusTargetId(null)
              setFitNonce((n) => n + 1)
            }}
            className="rounded-[6px] border px-2 py-1 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value="cluster">Cluster by module</option>
            <option value="hierarchical">Hierarchical</option>
            <option value="force">Force-directed</option>
            <option value="radial">Radial</option>
          </select>

          <button
            type="button"
            aria-pressed={hideIslands}
            onClick={() => {
              setHideIslands((v) => !v)
              setFitNonce((n) => n + 1)
            }}
            title="Hide unconnected orphan nodes to focus on linked knowledge clusters"
            className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
            style={{
              backgroundColor: hideIslands ? 'var(--accent)' : 'var(--surface-2)',
              borderColor: hideIslands ? 'var(--accent)' : 'var(--border)',
              color: hideIslands ? '#fff' : 'var(--text-primary)'
            }}
          >
            {hideIslands ? 'Connected only: ON' : 'Hide unconnected'}
          </button>

          {hiddenNodeIds.size > 0 && (
            <button
              type="button"
              onClick={() => setHiddenNodeIds(new Set())}
              className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer"
              style={{ borderColor: 'var(--warning)', color: 'var(--warning)', backgroundColor: 'var(--surface-2)' }}
            >
              Restore hidden ({hiddenNodeIds.size})
            </button>
          )}

          <div className="flex items-center gap-1">
            <input
              data-testid="graph-search-input"
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search & focus nodes…"
              aria-label="Filter graph nodes"
              className="rounded-[6px] border px-2.5 py-1 text-xs w-44"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
            <button
              type="button"
              onClick={handleFocusSearchMatch}
              disabled={filteredNodes.length === 0}
              className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer disabled:opacity-40"
              style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            >
              Focus
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            data-testid="filter-entity-type"
            aria-label="Filter graph by entity type"
            value={entityTypeFilter}
            onChange={(e) => setEntityTypeFilter(e.target.value)}
            className="rounded-[6px] border px-2 py-1 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value="all">All entity types</option>
            {ALL_ENTITY_TYPES.map((t) => (
              <option key={t} value={t}>
                {ENTITY_META[t].label}
              </option>
            ))}
          </select>

          <select
            data-testid="filter-memory-tier"
            aria-label="Filter graph by memory tier"
            value={memoryTierFilter}
            onChange={(e) => setMemoryTierFilter(e.target.value)}
            className="rounded-[6px] border px-2 py-1 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value="all">All memory tiers</option>
            <option value="archive">Persistent Archive</option>
            <option value="swm">Shared Memory (SWM)</option>
            <option value="wm">Working Memory (WM)</option>
            <option value="local">Local Storage</option>
          </select>

          {telemetryOverlay && (
            <select
              data-testid="filter-delivery-state"
              aria-label="Filter graph by delivery state"
              value={deliveryStateFilter}
              onChange={(e) => setDeliveryStateFilter(e.target.value)}
              className="rounded-[6px] border px-2 py-1 text-xs"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            >
              <option value="all">All delivery states</option>
              <option value="LOCAL_ONLY">LOCAL_ONLY</option>
              <option value="QUEUED_FOR_PEER">QUEUED_FOR_PEER</option>
              <option value="DELIVERED_ACKED">DELIVERED_ACKED</option>
              <option value="FAILED_RETRY">FAILED_RETRY</option>
            </select>
          )}

          {/* Contextual Subgraph Controls */}
          <div className="inline-flex items-center gap-1">
            <select
              data-testid="graph-depth-select"
              aria-label="Subgraph depth"
              value={depth}
              onChange={(e) => {
                const nextDepth = Number(e.target.value) as 1 | 2 | 3
                setDepth(nextDepth)
                if (props.rootNodeId && props.onFocusSubgraph) {
                  props.onFocusSubgraph(props.rootNodeId, nextDepth)
                }
              }}
              className="rounded-[6px] border px-2 py-1 text-xs"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            >
              <option value={1}>Depth 1</option>
              <option value={2}>Depth 2</option>
              <option value={3}>Depth 3</option>
            </select>
            {props.onFocusSubgraph && selectedNode && (
              <button
                type="button"
                onClick={() => props.onFocusSubgraph!(selectedNode.id, depth)}
                className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer"
                style={{ borderColor: 'var(--border)', color: 'var(--accent)' }}
              >
                Subgraph
              </button>
            )}
            {props.rootNodeId && props.onFocusSubgraph && (
              <button
                type="button"
                onClick={() => props.onFocusSubgraph!(null, depth)}
                className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer"
                style={{ borderColor: 'var(--warning)', color: 'var(--warning)' }}
              >
                Reset subgraph
              </button>
            )}
          </div>

          <button
            type="button"
            aria-label="Fit graph to view"
            onClick={() => {
              setFocusTargetId(null)
              setFitNonce((n) => n + 1)
            }}
            className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer"
            style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            Fit
          </button>
        </div>
      </div>

      {/* Main Split: Interactive ReactFlow Canvas + Quick Inspector */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div
          className="lg:col-span-8 rounded-[10px] border overflow-hidden flex flex-col"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
        >
          <div
            data-testid="dkg-graph-svg"
            className="relative w-full h-[68vh] min-h-[600px]"
            style={{ backgroundColor: 'var(--bg)' }}
          >
            <ReactFlow
              nodes={flowNodes}
              edges={flowEdges}
              nodeTypes={NODE_TYPES}
              onNodeClick={handleNodeClick}
              defaultViewport={{ x: 40, y: 40, zoom: 0.9 }}
              fitView
              minZoom={0.2}
              maxZoom={2.5}
              proOptions={{ hideAttribution: true }}
            >
              <FitHelper fitNonce={fitNonce} focusNodeId={focusTargetId} />
              <Background color="var(--border)" gap={24} size={1} />
              <Controls showInteractive={false} />
              <MiniMap
                pannable
                zoomable
                nodeColor={(n) => {
                  const item = (n.data as FlowNodeData | undefined)?.item
                  return item ? ENTITY_META[item.entityType]?.color ?? '#5B8DEF' : '#5B8DEF'
                }}
              />
            </ReactFlow>

            <div
              className="absolute right-3 top-3 z-10 rounded-[6px] border px-2.5 py-1 text-[10px] flex flex-wrap items-center gap-3 pointer-events-none"
              style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', opacity: 0.94 }}
            >
              <span>{filteredNodes.length} nodes · {filteredEdges.length} edges</span>
              {telemetryOverlay ? (
                <>
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2 h-2 rounded-full" style={{ backgroundColor: 'var(--chart-dkg-archive)' }} /> Persistent Archive
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2 h-2 rounded-full" style={{ backgroundColor: 'var(--chart-dkg-swm)' }} /> SWM
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2 h-2 rounded-full" style={{ backgroundColor: 'var(--chart-dkg-wm)' }} /> WM
                  </span>
                </>
              ) : (
                <span style={{ color: 'var(--text-secondary)' }}>Knowledge Map mode</span>
              )}
            </div>
          </div>

          {/* Interactive Timeline Replay Scrubber */}
          <div
            className="border-t p-3 space-y-2"
            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={props.timeline.length === 0}
                  onClick={() => {
                    if (playing) {
                      setPlaying(false)
                      return
                    }
                    if (scrubberIdx === null || scrubberIdx >= props.timeline.length - 1) {
                      setScrubberIdx(0)
                    }
                    setPlaying(true)
                  }}
                  className="px-2.5 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-40"
                  style={{ backgroundColor: 'var(--accent)' }}
                >
                  {playing ? 'Pause' : 'Play history'}
                </button>
                <button
                  type="button"
                  disabled={props.timeline.length === 0}
                  onClick={() => {
                    setPlaying(false)
                    setScrubberIdx((prev) =>
                      prev === null ? props.timeline.length - 1 : Math.max(0, prev - 1)
                    )
                  }}
                  aria-label="Previous event"
                  className="px-2 py-1 rounded-[6px] border cursor-pointer disabled:opacity-40"
                  style={{ borderColor: 'var(--border)' }}
                >
                  ◀
                </button>
                <button
                  type="button"
                  disabled={props.timeline.length === 0}
                  onClick={() => {
                    setPlaying(false)
                    setScrubberIdx((prev) =>
                      prev === null ? 0 : Math.min(props.timeline.length - 1, prev + 1)
                    )
                  }}
                  aria-label="Next event"
                  className="px-2 py-1 rounded-[6px] border cursor-pointer disabled:opacity-40"
                  style={{ borderColor: 'var(--border)' }}
                >
                  ▶
                </button>
                {scrubberIdx !== null && (
                  <button
                    type="button"
                    onClick={() => {
                      setPlaying(false)
                      setScrubberIdx(null)
                    }}
                    className="px-2 py-1 rounded-[6px] border cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                  >
                    Show all
                  </button>
                )}
              </div>

              <div className="font-mono text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                {scrubberIdx === null
                  ? `Showing all ${props.timeline.length} events`
                  : `Step ${scrubberIdx + 1} / ${props.timeline.length}`}
              </div>
            </div>

            {props.timeline.length > 0 && (
              <input
                type="range"
                min={0}
                max={Math.max(0, props.timeline.length - 1)}
                value={scrubberIdx ?? props.timeline.length - 1}
                aria-label="Timeline replay scrubber"
                onChange={(e) => {
                  setPlaying(false)
                  setScrubberIdx(Number(e.target.value))
                }}
                className="w-full accent-[var(--accent)] cursor-pointer"
              />
            )}

            {activeTimelineEvent ? (
              <div
                className="rounded-[6px] border px-3 py-1.5 text-xs flex flex-wrap items-center justify-between gap-2"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--warning)' }}
              >
                <span>
                  <span className="font-mono font-semibold" style={{ color: 'var(--warning)' }}>
                    #{activeTimelineEvent.seq}
                  </span>{' '}
                  · {activeTimelineEvent.summary}
                </span>
                <span className="font-mono text-[11px]" style={{ color: 'var(--text-disabled)' }}>
                  {new Date(activeTimelineEvent.createdAt).toLocaleString()}
                </span>
              </div>
            ) : (
              <div className="text-[11px]" style={{ color: 'var(--text-disabled)' }}>
                Click any node to inspect provenance &amp; actions, or scrub the timeline to replay workspace activity.
              </div>
            )}
          </div>
        </div>

        {/* Side Summary Panel */}
        <aside
          className="lg:col-span-4 rounded-[10px] border p-4 space-y-4"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
        >
          {!selectedNode ? (
            <p className="text-xs" style={{ color: 'var(--text-disabled)' }}>
              Click any node on the graph to inspect relationships, provenance, and sync actions.
            </p>
          ) : (
            <>
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span
                    className="px-2 py-0.5 rounded text-[10px] font-mono uppercase"
                    style={{
                      backgroundColor: 'var(--surface-2)',
                      color: ENTITY_META[selectedNode.entityType]?.color ?? 'var(--accent)'
                    }}
                  >
                    {ENTITY_META[selectedNode.entityType]?.label ?? selectedNode.entityType}
                  </span>
                  <span className="text-xs font-mono" style={{ color: 'var(--text-disabled)' }}>
                    {selectedNode.status}
                  </span>
                </div>
                <h3 className="text-sm font-semibold break-words">{selectedNode.title}</h3>
                <div className="text-[11px] font-mono break-all" style={{ color: 'var(--text-secondary)' }}>
                  {selectedNode.key}
                </div>
              </div>

              <div
                className="rounded-[8px] border p-2.5 space-y-1.5 text-xs"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
              >
                {telemetryOverlay && (
                  <>
                    <div className="flex items-center justify-between">
                      <span style={{ color: 'var(--text-secondary)' }}>Memory Tier</span>
                      <span className="font-medium" style={{ color: tierLabel(selectedNode.telemetry.memoryTier).color }}>
                        {tierLabel(selectedNode.telemetry.memoryTier).full}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span style={{ color: 'var(--text-secondary)' }}>Delivery State</span>
                      <span className="font-mono" style={{ color: deliveryColor(selectedNode.telemetry.deliveryState) }}>
                        {selectedNode.telemetry.deliveryState}
                      </span>
                    </div>
                    {selectedTtl && (
                      <div className="flex items-center justify-between">
                        <span style={{ color: 'var(--text-secondary)' }}>SWM TTL</span>
                        <span className="font-mono" style={{ color: selectedNode.telemetry.ttlWarning || selectedTtl.expired ? 'var(--warning)' : 'var(--chart-dkg-swm)' }}>
                          {selectedTtl.expired ? 'Expired' : selectedTtl.label}
                        </span>
                      </div>
                    )}
                    {selectedNode.dkgRef && (
                      <div className="text-[11px] font-mono break-all" style={{ color: 'var(--chart-dkg-archive)' }}>
                        {selectedNode.dkgRef}
                      </div>
                    )}
                  </>
                )}

                <div className="flex flex-wrap gap-1.5 pt-1">
                  {props.onOpenNodeId && (
                    <button
                      type="button"
                      onClick={() => props.onOpenNodeId!(selectedNode.id)}
                      className="px-2.5 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                      style={{ backgroundColor: 'var(--accent)' }}
                    >
                      Open entity
                    </button>
                  )}
                  {props.onFocusSubgraph && (
                    <button
                      type="button"
                      onClick={() => props.onFocusSubgraph!(selectedNode.id, depth)}
                      className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                      style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--surface-1)' }}
                    >
                      Focus subgraph
                    </button>
                  )}
                  {props.onVerifyNode && (
                    <button
                      type="button"
                      onClick={() => props.onVerifyNode!(selectedNode.id)}
                      className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                      style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--surface-1)' }}
                    >
                      Verify with WASM
                    </button>
                  )}
                  {props.onRehydrateNode && (
                    <button
                      type="button"
                      onClick={() => props.onRehydrateNode!(selectedNode.id)}
                      className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                      style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--surface-1)' }}
                    >
                      Re-hydrate SWM
                    </button>
                  )}
                  {props.onRetrySyncNode && (
                    <button
                      type="button"
                      onClick={() => props.onRetrySyncNode!(selectedNode.id)}
                      className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                      style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--surface-1)' }}
                    >
                      Retry Sync
                    </button>
                  )}
                  {props.principalKind === 'human' && props.onPublishNode && (
                    <button
                      type="button"
                      onClick={() => props.onPublishNode!(selectedNode.id)}
                      className="px-2.5 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                      style={{ backgroundColor: 'var(--success)' }}
                    >
                      Publish to Archive
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setHiddenNodeIds((prev) => new Set(prev).add(selectedNode.id))
                      setSelectedNodeId(null)
                    }}
                    title="Temporarily hide this node from the graph view"
                    className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                    style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--surface-1)', color: 'var(--text-secondary)' }}
                  >
                    Hide from graph
                  </button>
                  {props.onDeleteNode && selectedNode.entityType !== 'actor' && selectedNode.entityType !== 'module' && selectedNode.entityType !== 'peer' && (
                    <button
                      type="button"
                      onClick={() => {
                        props.onDeleteNode!(selectedNode.id)
                        setSelectedNodeId(null)
                      }}
                      title="Delete / archive this node from the workspace"
                      className="px-2.5 py-1 rounded-[6px] border text-xs font-medium cursor-pointer"
                      style={{ borderColor: 'var(--danger)', color: 'var(--danger)', backgroundColor: 'var(--surface-1)' }}
                    >
                      Delete node
                    </button>
                  )}
                </div>
              </div>

              {selectedLinks.length > 0 && (
                <div className="space-y-1.5">
                  <h4 className="text-[11px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
                    Connected Links ({selectedLinks.length})
                  </h4>
                  <ul className="space-y-1 text-xs">
                    {selectedLinks.slice(0, 6).map((link) => {
                      const otherId = link.source === selectedNode.id ? link.target : link.source
                      const other = normalized.nodes.find((n) => n.id === otherId)
                      const dir = link.source === selectedNode.id ? '→' : '←'
                      return (
                        <li
                          key={link.id}
                          className="rounded-[6px] border px-2 py-1 flex items-center justify-between gap-2"
                          style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                        >
                          <span className="truncate">
                            <span className="font-mono">{dir} {link.relation}</span> · {other?.title ?? otherId}
                          </span>
                          {other && (
                            <button
                              type="button"
                              onClick={() => setSelectedNodeId(other.id)}
                              className="text-[11px] cursor-pointer shrink-0"
                              style={{ color: 'var(--accent)' }}
                            >
                              Focus
                            </button>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )}

              <div className="space-y-1.5">
                <h4 className="text-[11px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
                  Activity Log ({selectedNodeTimeline.length})
                </h4>
                {selectedNodeTimeline.length === 0 ? (
                  <p className="text-xs" style={{ color: 'var(--text-disabled)' }}>
                    No direct events recorded for this item.
                  </p>
                ) : (
                  <ul className="space-y-1.5 max-h-52 overflow-y-auto text-xs">
                    {selectedNodeTimeline.map((evt) => (
                      <li
                        key={evt.id}
                        className="rounded-[6px] border p-2 space-y-0.5"
                        style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                      >
                        <div className="font-medium">{evt.summary}</div>
                        <div className="flex items-center justify-between text-[10px] font-mono" style={{ color: 'var(--text-disabled)' }}>
                          <span>#{evt.seq} · {evt.type}</span>
                          <span>{new Date(evt.createdAt).toLocaleTimeString()}</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          )}
        </aside>
      </div>
    </div>
  )
}

export function DkgActivityGraph(props: DkgActivityGraphProps) {
  return (
    <ReactFlowProvider>
      <DkgActivityGraphInner {...props} />
    </ReactFlowProvider>
  )
}
