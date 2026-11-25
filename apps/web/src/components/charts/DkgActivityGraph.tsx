import { useEffect, useId, useMemo, useState, type MouseEvent } from 'react'
import type {
  AnalyticsGraphEdge,
  AnalyticsGraphNode,
  AnalyticsTimelineEntry
} from '../../api/types'

interface DkgActivityGraphProps {
  nodes: AnalyticsGraphNode[]
  edges: AnalyticsGraphEdge[]
  timeline: AnalyticsTimelineEntry[]
  onOpenNodeId?: (nodeId: string) => void
  onVerifyNode?: (nodeId: string) => void
}

type GraphLayoutMode = 'network' | 'flow'

interface PositionedNode {
  node: AnalyticsGraphNode
  x: number
  y: number
}

function entityColor(kind: string): string {
  switch (kind) {
    case 'page':
      return 'var(--chart-page)'
    case 'decision':
      return 'var(--chart-decision)'
    case 'task':
      return 'var(--chart-task)'
    case 'note':
      return 'var(--chart-note)'
    case 'github_issue':
    case 'github_pull_request':
      return 'var(--chart-github)'
    case 'whiteboard':
      return 'var(--chart-system)'
    default:
      return 'var(--accent)'
  }
}

function actorColor(actorKind?: 'human' | 'agent' | 'system'): string {
  if (actorKind === 'agent') return 'var(--chart-agent)'
  if (actorKind === 'system') return 'var(--chart-system)'
  return 'var(--chart-human)'
}

function tierVisual(tier?: 'local' | 'wm' | 'swm' | 'archive'): { label: string; color: string } {
  switch (tier) {
    case 'archive':
      return { label: 'Verified Archive', color: 'var(--chart-dkg-archive)' }
    case 'swm':
      return { label: 'Shared Memory (SWM)', color: 'var(--chart-dkg-swm)' }
    case 'wm':
      return { label: 'Working Memory (WM)', color: 'var(--chart-dkg-wm)' }
    default:
      return { label: 'Local Storage', color: 'var(--text-disabled)' }
  }
}

function computePositions(
  nodes: AnalyticsGraphNode[],
  mode: GraphLayoutMode,
  width: number,
  height: number
): PositionedNode[] {
  const actors = nodes.filter((n) => n.category === 'actor')
  const entities = nodes.filter((n) => n.category === 'entity')
  const out: PositionedNode[] = []

  if (mode === 'flow') {
    const actorColX = 135
    const entityColX = width * 0.5
    const tierColX = width - 135

    actors.forEach((node, idx) => {
      const y = ((idx + 1) / (actors.length + 1)) * (height - 80) + 40
      out.push({ node, x: actorColX, y })
    })

    // Group entities slightly by tier order so flow lines cross minimally
    const tierOrder = { archive: 0, swm: 1, wm: 2, local: 3 }
    const sortedEntities = [...entities].sort(
      (a, b) =>
        tierOrder[a.memoryTier ?? 'local'] - tierOrder[b.memoryTier ?? 'local'] ||
        a.label.localeCompare(b.label)
    )
    sortedEntities.forEach((node, idx) => {
      const y = ((idx + 1) / (sortedEntities.length + 1)) * (height - 70) + 35
      out.push({ node, x: entityColX, y })
    })

    // Add virtual reference positions on edges via helper map separately; nodes returned here
    void tierColX
    return out
  }

  // Network layout: actors in crisp inner orbit, knowledge entities distributed in outer/grouped rings
  const cx = width / 2
  const cy = height / 2

  if (actors.length === 1) {
    out.push({ node: actors[0]!, x: cx - 180, y: cy })
  } else {
    const actorRadiusX = Math.min(200, width * 0.22)
    const actorRadiusY = Math.min(145, height * 0.28)
    actors.forEach((node, idx) => {
      const angle = (idx / Math.max(1, actors.length)) * Math.PI * 2 - Math.PI / 2
      out.push({
        node,
        x: cx + Math.cos(angle) * actorRadiusX,
        y: cy + Math.sin(angle) * actorRadiusY
      })
    })
  }

  const outerCount = entities.length
  entities.forEach((node, idx) => {
    const ring = outerCount > 12 ? (idx % 2 === 0 ? 1 : 0.72) : 1
    const angle = (idx / Math.max(1, outerCount)) * Math.PI * 2 - Math.PI / 2.4
    const rx = Math.min(width * 0.41, 380) * ring
    const ry = Math.min(height * 0.41, 225) * ring
    out.push({
      node,
      x: cx + Math.cos(angle) * rx,
      y: cy + Math.sin(angle) * ry
    })
  })

  return out
}

const TIER_HUBS: { tier: 'archive' | 'swm' | 'wm' | 'local'; label: string; color: string; yFrac: number }[] = [
  { tier: 'archive', label: 'Verified Archive', color: 'var(--chart-dkg-archive)', yFrac: 0.2 },
  { tier: 'swm', label: 'Shared Memory', color: 'var(--chart-dkg-swm)', yFrac: 0.42 },
  { tier: 'wm', label: 'Working Memory', color: 'var(--chart-dkg-wm)', yFrac: 0.65 },
  { tier: 'local', label: 'Local Drafts', color: 'var(--text-disabled)', yFrac: 0.85 }
]

export function DkgActivityGraph(props: DkgActivityGraphProps) {
  const uid = useId().replace(/:/g, '_')
  const [layout, setLayout] = useState<GraphLayoutMode>('network')
  const [search, setSearch] = useState('')
  const [filterActorId, setFilterActorId] = useState<string>('all')
  const [filterTier, setFilterTier] = useState<string>('all')
  const [showActivityEdges, setShowActivityEdges] = useState(true)
  const [showKnowledgeEdges, setShowKnowledgeEdges] = useState(true)
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState<{ startX: number; startY: number; origX: number; origY: number } | null>(null)

  // Time scrubber state ("null" = show full graph; index 0..timeline.length-1 = replay up to event k)
  const [scrubberIdx, setScrubberIdx] = useState<number | null>(null)
  const [playing, setPlaying] = useState(false)

  useEffect(() => {
    if (!playing || props.timeline.length === 0) return
    const timer = setInterval(() => {
      setScrubberIdx((prev) => {
        if (prev === null) return 0
        if (prev >= props.timeline.length - 1) {
          setPlaying(false)
          return prev
        }
        return prev + 1
      })
    }, 950)
    return () => clearInterval(timer)
  }, [playing, props.timeline.length])

  const activeTimelineEvent =
    scrubberIdx !== null ? props.timeline[scrubberIdx] ?? null : null

  const width = 920
  const height = 520

  const actors = useMemo(
    () => props.nodes.filter((n) => n.category === 'actor'),
    [props.nodes]
  )

  const filteredNodes = useMemo(() => {
    const query = search.trim().toLowerCase()
    return props.nodes.filter((n) => {
      if (n.category === 'entity') {
        if (filterTier !== 'all' && (n.memoryTier ?? 'local') !== filterTier) return false
        if (filterActorId !== 'all') {
          const touched = props.edges.some(
            (e) =>
              (e.source === filterActorId && e.target === n.id) ||
              (e.principalId === filterActorId.replace(/^actor:/, '') && (e.source === n.id || e.target === n.id))
          )
          if (!touched) return false
        }
      } else if (filterActorId !== 'all' && n.id !== filterActorId) {
        return false
      }
      if (query) {
        const hay = `${n.label} ${n.subtitle} ${n.kind}`.toLowerCase()
        if (!hay.includes(query)) return false
      }
      return true
    })
  }, [props.nodes, props.edges, search, filterActorId, filterTier])

  const visibleNodeIds = useMemo(() => new Set(filteredNodes.map((n) => n.id)), [filteredNodes])

  const filteredEdges = useMemo(
    () =>
      props.edges.filter((e) => {
        if (e.kind === 'activity' && !showActivityEdges) return false
        if (e.kind === 'knowledge' && !showKnowledgeEdges) return false
        return visibleNodeIds.has(e.source) && visibleNodeIds.has(e.target)
      }),
    [props.edges, showActivityEdges, showKnowledgeEdges, visibleNodeIds]
  )

  const positioned = useMemo(
    () => computePositions(filteredNodes, layout, width, height),
    [filteredNodes, layout]
  )

  const posMap = useMemo(() => {
    const map = new Map<string, PositionedNode>()
    for (const item of positioned) map.set(item.node.id, item)
    return map
  }, [positioned])

  // Determine nodes reached by current scrubber position
  const scrubberReachedNodes = useMemo(() => {
    if (scrubberIdx === null) return null
    const set = new Set<string>()
    for (let i = 0; i <= scrubberIdx; i += 1) {
      const evt = props.timeline[i]
      if (!evt) continue
      set.add(`actor:${evt.principalId}`)
      if (evt.nodeId) set.add(evt.nodeId)
    }
    return set
  }, [scrubberIdx, props.timeline])

  const selectedNode = useMemo(() => {
    if (selectedNodeId) return props.nodes.find((n) => n.id === selectedNodeId) ?? null
    if (activeTimelineEvent?.nodeId) return props.nodes.find((n) => n.id === activeTimelineEvent.nodeId) ?? null
    return filteredNodes.find((n) => n.category === 'entity') ?? filteredNodes[0] ?? null
  }, [selectedNodeId, activeTimelineEvent, props.nodes, filteredNodes])

  const selectedNeighborhood = useMemo(() => {
    if (!selectedNode) return null
    const set = new Set<string>([selectedNode.id])
    for (const e of filteredEdges) {
      if (e.source === selectedNode.id) set.add(e.target)
      if (e.target === selectedNode.id) set.add(e.source)
    }
    return set
  }, [selectedNode, filteredEdges])

  // Only dim non-neighbors when the user explicitly selects a node or steps through timeline replay.
  const activeNeighborhood = selectedNodeId || activeTimelineEvent?.nodeId ? selectedNeighborhood : null

  const selectedNodeTimeline = useMemo(() => {
    if (!selectedNode) return []
    if (selectedNode.category === 'actor') {
      return props.timeline
        .filter((t) => t.principalId === selectedNode.rawId)
        .slice(-15)
        .reverse()
    }
    return props.timeline
      .filter((t) => t.nodeId === selectedNode.id)
      .slice(-15)
      .reverse()
  }, [selectedNode, props.timeline])

  const selectedLinks = useMemo(() => {
    if (!selectedNode || selectedNode.category !== 'entity') return []
    return props.edges.filter(
      (e) => e.kind === 'knowledge' && (e.source === selectedNode.id || e.target === selectedNode.id)
    )
  }, [selectedNode, props.edges])

  const handleMouseDown = (e: MouseEvent<SVGSVGElement>) => {
    if ((e.target as HTMLElement).closest('[data-graph-node="1"]')) return
    setDragging({ startX: e.clientX, startY: e.clientY, origX: pan.x, origY: pan.y })
  }

  const handleMouseMove = (e: MouseEvent<SVGSVGElement>) => {
    if (!dragging) return
    setPan({
      x: dragging.origX + (e.clientX - dragging.startX),
      y: dragging.origY + (e.clientY - dragging.startY)
    })
  }

  const handleMouseUp = () => setDragging(null)

  const resetView = () => {
    setZoom(1)
    setPan({ x: 0, y: 0 })
  }

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div
        className="rounded-[10px] border p-3 flex flex-wrap items-center justify-between gap-2 text-xs"
        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-[6px] border p-0.5" style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg)' }}>
            {(
              [
                ['network', 'Network Graph'],
                ['flow', 'Provenance Flow']
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                onClick={() => setLayout(mode)}
                className="px-2.5 py-1 rounded-[5px] text-xs font-medium cursor-pointer"
                style={{
                  backgroundColor: layout === mode ? 'var(--accent)' : 'transparent',
                  color: layout === mode ? '#FFFFFF' : 'var(--text-secondary)'
                }}
              >
                {label}
              </button>
            ))}
          </div>

          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter nodes or actors…"
            aria-label="Filter graph nodes"
            className="rounded-[6px] border px-2.5 py-1 text-xs w-44"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          />

          <select
            value={filterActorId}
            onChange={(e) => setFilterActorId(e.target.value)}
            aria-label="Filter graph by contributor"
            className="rounded-[6px] border px-2 py-1 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value="all">All contributors ({actors.length})</option>
            {actors.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
              </option>
            ))}
          </select>

          <select
            value={filterTier}
            onChange={(e) => setFilterTier(e.target.value)}
            aria-label="Filter graph by memory tier"
            className="rounded-[6px] border px-2 py-1 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value="all">All memory tiers</option>
            <option value="archive">Verified Archive</option>
            <option value="swm">Shared Memory</option>
            <option value="wm">Working Memory</option>
            <option value="local">Local Storage</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowActivityEdges((v) => !v)}
            className="px-2 py-1 rounded-[6px] border cursor-pointer"
            style={{
              borderColor: showActivityEdges ? 'var(--chart-human)' : 'var(--border)',
              backgroundColor: showActivityEdges ? 'var(--surface-2)' : 'transparent',
              color: showActivityEdges ? 'var(--text-primary)' : 'var(--text-disabled)'
            }}
          >
            Actor edges
          </button>
          <button
            type="button"
            onClick={() => setShowKnowledgeEdges((v) => !v)}
            className="px-2 py-1 rounded-[6px] border cursor-pointer"
            style={{
              borderColor: showKnowledgeEdges ? 'var(--chart-decision)' : 'var(--border)',
              backgroundColor: showKnowledgeEdges ? 'var(--surface-2)' : 'transparent',
              color: showKnowledgeEdges ? 'var(--text-primary)' : 'var(--text-disabled)'
            }}
          >
            Knowledge links
          </button>

          <div className="inline-flex items-center rounded-[6px] border" style={{ borderColor: 'var(--border)' }}>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(0.55, Math.round((z - 0.15) * 100) / 100))}
              aria-label="Zoom out graph"
              className="px-2 py-1 cursor-pointer"
            >
              −
            </button>
            <button
              type="button"
              onClick={resetView}
              className="px-2 py-1 font-mono border-x cursor-pointer"
              style={{ borderColor: 'var(--border)' }}
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(2.2, Math.round((z + 0.15) * 100) / 100))}
              aria-label="Zoom in graph"
              className="px-2 py-1 cursor-pointer"
            >
              +
            </button>
          </div>
        </div>
      </div>

      {/* Main Split: Graph Canvas + Inspector */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div
          className="lg:col-span-8 rounded-[10px] border overflow-hidden flex flex-col"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
        >
          <div className="relative flex-1 min-h-[460px]" style={{ backgroundColor: 'var(--bg)' }}>
            <svg
              data-testid="dkg-graph-svg"
              viewBox={`0 0 ${width} ${height}`}
              className="w-full h-[480px] select-none cursor-grab active:cursor-grabbing"
              onMouseDown={handleMouseDown}
              onMouseMove={handleMouseMove}
              onMouseUp={handleMouseUp}
              onMouseLeave={handleMouseUp}
              role="img"
              aria-label="Interactive DKG knowledge and contributor activity graph"
            >
              <defs>
                <pattern id={`${uid}-grid`} width="28" height="28" patternUnits="userSpaceOnUse">
                  <circle cx="1" cy="1" r="1" fill="var(--border)" opacity="0.55" />
                </pattern>
                <marker
                  id={`${uid}-arrow-knowledge`}
                  viewBox="0 0 10 10"
                  refX="18"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="var(--chart-decision)" />
                </marker>
                <marker
                  id={`${uid}-arrow-activity`}
                  viewBox="0 0 10 10"
                  refX="16"
                  refY="5"
                  markerWidth="5"
                  markerHeight="5"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 2 L 7 5 L 0 8 z" fill="var(--text-disabled)" />
                </marker>
              </defs>

              <rect width={width} height={height} fill={`url(#${uid}-grid)`} />

              <g transform={`translate(${pan.x}, ${pan.y}) translate(${width / 2}, ${height / 2}) scale(${zoom}) translate(${-width / 2}, ${-height / 2})`}>
                {/* Flow mode column headers + tier hubs */}
                {layout === 'flow' && (
                  <g>
                    <text x={135} y={20} textAnchor="middle" fontSize="11" fontWeight="600" fill="var(--text-secondary)">
                      CONTRIBUTORS
                    </text>
                    <text x={width * 0.5} y={20} textAnchor="middle" fontSize="11" fontWeight="600" fill="var(--text-secondary)">
                      KNOWLEDGE NODES
                    </text>
                    <text x={width - 135} y={20} textAnchor="middle" fontSize="11" fontWeight="600" fill="var(--text-secondary)">
                      DKG MEMORY TIER
                    </text>

                    {TIER_HUBS.map((hub) => {
                      const hy = hub.yFrac * height
                      return (
                        <g key={hub.tier}>
                          <rect
                            x={width - 210}
                            y={hy - 18}
                            width={150}
                            height={36}
                            rx={8}
                            fill="var(--surface-1)"
                            stroke={hub.color}
                            strokeWidth="1.5"
                          />
                          <circle cx={width - 194} cy={hy} r="4.5" fill={hub.color} />
                          <text x={width - 183} y={hy + 4} fontSize="11" fontWeight="600" fill="var(--text-primary)">
                            {hub.label}
                          </text>
                        </g>
                      )
                    })}

                    {/* Entity -> Memory Tier lines */}
                    {positioned
                      .filter((p) => p.node.category === 'entity')
                      .map((p) => {
                        const hub = TIER_HUBS.find((h) => h.tier === (p.node.memoryTier ?? 'local')) ?? TIER_HUBS[3]!
                        const hy = hub.yFrac * height
                        const hx = width - 210
                        const dimmed = activeNeighborhood && !activeNeighborhood.has(p.node.id)
                        return (
                          <path
                            key={`tier-${p.node.id}`}
                            d={`M ${p.x + 14} ${p.y} C ${(p.x + hx) / 2} ${p.y}, ${(p.x + hx) / 2} ${hy}, ${hx} ${hy}`}
                            fill="none"
                            stroke={hub.color}
                            strokeWidth="1.3"
                            strokeDasharray={p.node.memoryTier === 'archive' ? undefined : '4 3'}
                            opacity={dimmed ? 0.14 : 0.65}
                          />
                        )
                      })}
                  </g>
                )}

                {/* Edges */}
                {filteredEdges.map((edge) => {
                  const from = posMap.get(edge.source)
                  const to = posMap.get(edge.target)
                  if (!from || !to) return null

                  const isScrubberHighlight =
                    activeTimelineEvent &&
                    edge.kind === 'activity' &&
                    edge.source === `actor:${activeTimelineEvent.principalId}` &&
                    edge.target === activeTimelineEvent.nodeId

                  const inNeighborhood =
                    !activeNeighborhood ||
                    (activeNeighborhood.has(edge.source) && activeNeighborhood.has(edge.target))

                  const reached =
                    !scrubberReachedNodes ||
                    (scrubberReachedNodes.has(edge.source) && scrubberReachedNodes.has(edge.target))

                  const mx = (from.x + to.x) / 2
                  const my = (from.y + to.y) / 2 + (edge.kind === 'knowledge' ? -18 : 12)
                  const pathD =
                    layout === 'flow'
                      ? `M ${from.x} ${from.y} C ${(from.x + to.x) / 2} ${from.y}, ${(from.x + to.x) / 2} ${to.y}, ${to.x} ${to.y}`
                      : `M ${from.x} ${from.y} Q ${mx} ${my} ${to.x} ${to.y}`

                  const strokeColor = isScrubberHighlight
                    ? 'var(--warning)'
                    : edge.kind === 'knowledge'
                      ? 'var(--chart-decision)'
                      : 'var(--border-strong)'

                  return (
                    <g
                      key={edge.id}
                      opacity={!reached ? 0.1 : isScrubberHighlight ? 1 : inNeighborhood ? (edge.kind === 'knowledge' ? 0.85 : 0.6) : 0.14}
                    >
                      <path
                        d={pathD}
                        fill="none"
                        stroke={strokeColor}
                        strokeWidth={isScrubberHighlight ? 2.8 : edge.kind === 'knowledge' ? 1.8 : 1.2}
                        strokeDasharray={edge.kind === 'activity' && !isScrubberHighlight ? '4 3' : undefined}
                        markerEnd={
                          edge.kind === 'knowledge'
                            ? `url(#${uid}-arrow-knowledge)`
                            : `url(#${uid}-arrow-activity)`
                        }
                      />
                      {(edge.kind === 'knowledge' || isScrubberHighlight) && (
                        <text
                          x={layout === 'flow' ? (from.x + to.x) / 2 : mx}
                          y={layout === 'flow' ? (from.y + to.y) / 2 - 4 : my - 3}
                          textAnchor="middle"
                          fontSize="9.5"
                          fontFamily="monospace"
                          fill={isScrubberHighlight ? 'var(--warning)' : 'var(--text-secondary)'}
                        >
                          {edge.relation}
                        </text>
                      )}
                    </g>
                  )
                })}

                {/* Nodes */}
                {positioned.map(({ node, x, y }) => {
                  const isSelected = Boolean((selectedNodeId || activeTimelineEvent) && selectedNode?.id === node.id)
                  const isScrubberActor =
                    activeTimelineEvent && node.id === `actor:${activeTimelineEvent.principalId}`
                  const isScrubberTarget =
                    activeTimelineEvent && activeTimelineEvent.nodeId && node.id === activeTimelineEvent.nodeId
                  const isHot = Boolean(isScrubberActor || isScrubberTarget)
                  const inNeighborhood = !activeNeighborhood || activeNeighborhood.has(node.id)
                  const reached = !scrubberReachedNodes || scrubberReachedNodes.has(node.id)
                  const opacity = !reached ? 0.22 : isHot || isSelected || inNeighborhood ? 1 : 0.25

                  if (node.category === 'actor') {
                    const color = actorColor(node.actorKind)
                    const initials = node.label
                      .split(/\s+/)
                      .map((p) => p[0] ?? '')
                      .join('')
                      .slice(0, 2)
                      .toUpperCase()

                    return (
                      <g
                        key={node.id}
                        data-graph-node="1"
                        transform={`translate(${x}, ${y})`}
                        className="cursor-pointer"
                        opacity={opacity}
                        onClick={() => setSelectedNodeId((prev) => (prev === node.id ? null : node.id))}
                      >
                        {(isSelected || isHot) && (
                          <circle
                            r={26}
                            fill="none"
                            stroke={isHot ? 'var(--warning)' : color}
                            strokeWidth="2"
                            strokeDasharray="4 2"
                          />
                        )}
                        {node.actorKind === 'agent' ? (
                          <polygon
                            points="0,-20 18,-10 18,10 0,20 -18,10 -18,-10"
                            fill="var(--surface-1)"
                            stroke={color}
                            strokeWidth="2.2"
                          />
                        ) : node.actorKind === 'system' ? (
                          <polygon
                            points="0,-20 20,0 0,20 -20,0"
                            fill="var(--surface-1)"
                            stroke={color}
                            strokeWidth="2.2"
                          />
                        ) : (
                          <circle r="19" fill="var(--surface-1)" stroke={color} strokeWidth="2.4" />
                        )}
                        <text textAnchor="middle" y="4" fontSize="11" fontWeight="700" fill={color}>
                          {initials || '?'}
                        </text>
                        <rect
                          x={-61}
                          y={23}
                          width={122}
                          height={17}
                          rx={4}
                          fill="var(--surface-1)"
                          stroke="var(--border)"
                          strokeWidth="0.8"
                        />
                        <text textAnchor="middle" y={34.5} fontSize="10" fontWeight="600" fill="var(--text-primary)">
                          {node.label.length > 18 ? `${node.label.slice(0, 17)}…` : node.label}
                        </text>
                      </g>
                    )
                  }

                  const color = entityColor(node.kind)
                  const tierInfo = tierVisual(node.memoryTier)
                  const radius = Math.min(20, 13 + Math.min(node.activityCount, 7))
                  const shortLabel = node.label.length > 20 ? `${node.label.slice(0, 19)}…` : node.label

                  return (
                    <g
                      key={node.id}
                      data-graph-node="1"
                      transform={`translate(${x}, ${y})`}
                      className="cursor-pointer"
                      opacity={opacity}
                      onClick={() => setSelectedNodeId((prev) => (prev === node.id ? null : node.id))}
                    >
                      {/* Verified Archive / SWM provenance halo */}
                      {node.memoryTier === 'archive' && (
                        <circle
                          r={radius + 6}
                          fill="none"
                          stroke="var(--chart-dkg-archive)"
                          strokeWidth="1.8"
                        />
                      )}
                      {node.memoryTier === 'swm' && (
                        <circle
                          r={radius + 5}
                          fill="none"
                          stroke="var(--chart-dkg-swm)"
                          strokeWidth="1.4"
                          strokeDasharray="3 3"
                        />
                      )}
                      {(isSelected || isHot) && (
                        <circle
                          r={radius + 9}
                          fill="none"
                          stroke={isHot ? 'var(--warning)' : 'var(--accent)'}
                          strokeWidth="2"
                        />
                      )}

                      <circle
                        r={radius}
                        fill="var(--surface-1)"
                        stroke={color}
                        strokeWidth="2.2"
                      />
                      <circle cx={radius - 2} cy={-(radius - 2)} r="4" fill={tierInfo.color} />
                      <text textAnchor="middle" y="3.5" fontSize="9" fontWeight="700" fontFamily="monospace" fill={color}>
                        {node.kind.slice(0, 4).toUpperCase()}
                      </text>
                      <rect
                        x={-66}
                        y={radius + 5}
                        width={132}
                        height={16}
                        rx={4}
                        fill="var(--surface-1)"
                        stroke="var(--border)"
                        strokeWidth="0.8"
                      />
                      <text textAnchor="middle" y={radius + 16} fontSize="10" fill="var(--text-primary)">
                        {shortLabel}
                      </text>
                    </g>
                  )
                })}
              </g>
            </svg>

            {/* Legend pill overlay */}
            <div
              className="absolute left-3 bottom-3 rounded-[6px] border px-2.5 py-1.5 text-[10px] flex flex-wrap items-center gap-3 pointer-events-none"
              style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', opacity: 0.94 }}
            >
              <span className="inline-flex items-center gap-1">
                <span className="w-2 h-2 rounded-full" style={{ backgroundColor: 'var(--chart-human)' }} /> Human
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="w-2 h-2 rounded-full" style={{ backgroundColor: 'var(--chart-agent)' }} /> Agent
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="w-2 h-2 rounded-full" style={{ backgroundColor: 'var(--chart-dkg-archive)' }} /> Verified Archive
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="w-2 h-2 rounded-full" style={{ backgroundColor: 'var(--chart-dkg-swm)' }} /> SWM
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="w-2 h-2 rounded-full" style={{ backgroundColor: 'var(--chart-dkg-wm)' }} /> WM
              </span>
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
                Press <strong>Play history</strong> or drag the slider to replay who created, edited, and verified each node over time.
              </div>
            )}
          </div>
        </div>

        {/* Right Inspector Panel */}
        <aside
          className="lg:col-span-4 rounded-[10px] border p-4 space-y-4"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
        >
          {!selectedNode ? (
            <p className="text-xs" style={{ color: 'var(--text-disabled)' }}>
              Click any actor or knowledge node on the graph to inspect its activity history and DKG provenance.
            </p>
          ) : (
            <>
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span
                    className="px-2 py-0.5 rounded text-[10px] font-mono uppercase"
                    style={{
                      backgroundColor: 'var(--surface-2)',
                      color:
                        selectedNode.category === 'actor'
                          ? actorColor(selectedNode.actorKind)
                          : entityColor(selectedNode.kind)
                    }}
                  >
                    {selectedNode.category === 'actor'
                      ? `${selectedNode.actorKind ?? 'actor'} actor`
                      : selectedNode.kind}
                  </span>
                  <div className="flex items-center gap-2">
                    {selectedNode.version !== undefined && (
                      <span className="text-xs font-mono" style={{ color: 'var(--text-disabled)' }}>
                        v{selectedNode.version}
                      </span>
                    )}
                    {selectedNodeId && (
                      <button
                        type="button"
                        onClick={() => setSelectedNodeId(null)}
                        className="text-[11px] px-1.5 py-0.5 rounded border cursor-pointer"
                        style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                      >
                        Unfocus
                      </button>
                    )}
                  </div>
                </div>
                <h3 className="text-sm font-semibold break-words">{selectedNode.label}</h3>
                <div className="text-[11px] font-mono break-all" style={{ color: 'var(--text-secondary)' }}>
                  {selectedNode.subtitle}
                </div>
              </div>

              {selectedNode.category === 'entity' && (
                <div
                  className="rounded-[8px] border p-2.5 space-y-1.5 text-xs"
                  style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                >
                  <div className="flex items-center justify-between">
                    <span style={{ color: 'var(--text-secondary)' }}>DKG Memory Tier</span>
                    <span
                      className="font-medium"
                      style={{ color: tierVisual(selectedNode.memoryTier).color }}
                    >
                      {tierVisual(selectedNode.memoryTier).label}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span style={{ color: 'var(--text-secondary)' }}>Status</span>
                    <span className="font-mono">{selectedNode.status ?? '—'}</span>
                  </div>
                  {selectedNode.dkgRef && (
                    <div className="text-[11px] font-mono break-all" style={{ color: 'var(--chart-dkg-archive)' }}>
                      {selectedNode.dkgRef}
                    </div>
                  )}
                  <div className="flex flex-wrap gap-2 pt-1.5">
                    {props.onOpenNodeId && (
                      <button
                        type="button"
                        onClick={() => props.onOpenNodeId!(selectedNode.id)}
                        className="px-2.5 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                        style={{ backgroundColor: 'var(--accent)' }}
                      >
                        Open item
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
                  </div>
                </div>
              )}

              {selectedLinks.length > 0 && (
                <div className="space-y-1.5">
                  <h4 className="text-[11px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
                    Knowledge Links ({selectedLinks.length})
                  </h4>
                  <ul className="space-y-1 text-xs">
                    {selectedLinks.slice(0, 6).map((link) => {
                      const otherId = link.source === selectedNode.id ? link.target : link.source
                      const other = props.nodes.find((n) => n.id === otherId)
                      const dir = link.source === selectedNode.id ? '→' : '←'
                      return (
                        <li
                          key={link.id}
                          className="rounded-[6px] border px-2 py-1 flex items-center justify-between gap-2"
                          style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                        >
                          <span className="truncate">
                            <span className="font-mono">{dir} {link.relation}</span> · {other?.label ?? otherId}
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
                  <ul className="space-y-1.5 max-h-60 overflow-y-auto text-xs">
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
