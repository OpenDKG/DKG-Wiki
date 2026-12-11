// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { formatErrorSentence, type ApiClient } from '../api/client'
import type {
  GraphComputerExecutionRecord,
  GraphComputerProgramInfo,
  GraphDeliveryState,
  GraphEntityType,
  GraphMemoryTier,
  HeatmapCell,
  MemberRow,
  ModuleRow,
  NodeEnvelope,
  NodeSyncTelemetry,
  PublicationBoundaryDecision,
  PublicationBoundaryPolicy,
  RevisionVerificationReport,
  WasmKernelMetadata,
  WorkspaceAnalytics,
  WorkspaceGraphNode,
  WorkspaceGraphResponse,
  WorkspaceProgramVerifyResponse
} from '../api/types'
import { connectGraphStream } from '../api/ws'
import { ContextDrawer, type DrawerTab } from '../components/ContextDrawer'
import { ActivityAreaChart } from '../components/charts/ActivityAreaChart'
import { ContributionHeatmapChart } from '../components/charts/ContributionHeatmapChart'
import { ContributorSwimlane } from '../components/charts/ContributorSwimlane'
import { DkgActivityGraph } from '../components/charts/DkgActivityGraph'
import { DonutBreakdownChart } from '../components/charts/DonutBreakdownChart'

interface DkgGraphViewProps {
  api: ApiClient
  simpleMode?: boolean
  workspaceId: string
  projectId: string
  moduleId: string | null
  token?: string
  principalKind?: 'human' | 'agent' | 'system'
  initialRootNodeId?: string | null
  initialDepth?: 1 | 2 | 3
  nodes: NodeEnvelope[]
  members: MemberRow[]
  modules: ModuleRow[]
  onOpenNode: (node: NodeEnvelope) => void
  onOpenDrawer?: (node: NodeEnvelope, tab: DrawerTab, telemetry?: NodeSyncTelemetry) => void
  onChanged: () => Promise<void>
}

type GraphSubTab = 'graph' | 'analytics' | 'compute'

const SAMPLE_SPARK_NQUADS = [
  '<urn:graphspark:clip:demo-1> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <urn:graphspark:SparkClip> .',
  '<urn:graphspark:clip:demo-1> <http://www.w3.org/ns/oa#hasTarget> <https://opendkg.org> .',
  '<urn:graphspark:clip:demo-1> <https://schema.org/name> "OpenDKG Architecture Note" .',
  '<urn:graphspark:clip:demo-1> <urn:graphspark:intent> "architecture-evidence" .',
  '<urn:graphspark:clip:demo-1> <urn:graphspark:quote> "Deterministic WASM checks run against Working Memory." .',
  '<urn:graphspark:clip:demo-1> <urn:graphspark:tag> "wasm" .'
].join('\n')

const SAMPLE_ALERT_NQUADS = [
  '<urn:source-watch:alert:demo-1> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <urn:source-watch:CitationAlert> .',
  '<urn:source-watch:alert:demo-1> <urn:source-watch:canonicalSourceUrl> <https://docs.origintrail.io> .',
  '<urn:source-watch:alert:demo-1> <urn:source-watch:sourceId> "src-ot-docs" .',
  '<urn:source-watch:alert:demo-1> <urn:source-watch:status> "drifted" .',
  '<urn:source-watch:alert:demo-1> <urn:source-watch:reviewAction> "review_citation" .',
  '<urn:source-watch:alert:demo-1> <urn:source-watch:passageDigest> "sha256:4a9c0000000000000000000000000001" .'
].join('\n')

function nodeTypeColor(type: string): string {
  switch (type) {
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
    default:
      return 'var(--accent)'
  }
}

function envelopeForGraphNode(gNode: WorkspaceGraphNode, existingNodes: NodeEnvelope[]): NodeEnvelope {
  const existing = existingNodes.find((n) => n.id === gNode.id)
  if (existing) return existing
  const mappedType =
    gNode.entityType === 'document'
      ? 'file'
      : gNode.entityType === 'page' ||
          gNode.entityType === 'note' ||
          gNode.entityType === 'task' ||
          gNode.entityType === 'handoff' ||
          gNode.entityType === 'decision' ||
          gNode.entityType === 'github_issue' ||
          gNode.entityType === 'github_pull_request' ||
          gNode.entityType === 'whiteboard'
        ? gNode.entityType
        : 'page'
  return {
    id: gNode.id,
    type: mappedType,
    workspaceId: gNode.workspaceId,
    projectId: gNode.projectId ?? '',
    moduleId: gNode.moduleId,
    key: gNode.key,
    title: gNode.title,
    body: '',
    status: gNode.status,
    version: typeof gNode.meta.version === 'number' ? gNode.meta.version : 1,
    createdBy: gNode.authorId ?? 'system',
    updatedBy: gNode.updatedBy ?? gNode.authorId ?? 'system',
    createdAt: gNode.createdAt ?? new Date().toISOString(),
    updatedAt: gNode.updatedAt ?? gNode.createdAt ?? new Date().toISOString(),
    deletedAt: null,
    dkgRef: gNode.dkgRef,
    leaseOwner: null,
    leaseExpiresAt: null,
    meta: gNode.meta
  }
}

export function DkgGraphView(props: DkgGraphViewProps) {
  const [tab, setTab] = useState<GraphSubTab>('graph')
  const [days, setDays] = useState<7 | 14 | 30>(30)
  const [analytics, setAnalytics] = useState<WorkspaceAnalytics | null>(null)
  const [graphResponse, setGraphResponse] = useState<WorkspaceGraphResponse | null>(null)
  const [heatmap, setHeatmap] = useState<HeatmapCell[]>([])
  const [programs, setPrograms] = useState<GraphComputerProgramInfo[]>([])
  const [kernel, setKernel] = useState<WasmKernelMetadata | null>(null)
  const [executions, setExecutions] = useState<GraphComputerExecutionRecord[]>([])
  const [policy, setPolicy] = useState<PublicationBoundaryPolicy | null>(null)
  const [selectedPrincipalId, setSelectedPrincipalId] = useState<string | null>(null)

  // Interactive graph filter & overlay state
  const [rootNodeId, setRootNodeId] = useState<string | null>(props.initialRootNodeId ?? null)
  const [depth, setDepth] = useState<1 | 2 | 3>(props.initialDepth ?? 2)
  const [telemetryOverlay, setTelemetryOverlay] = useState(false)
  const [entityTypeFilter, setEntityTypeFilter] = useState<string>('all')
  const [memoryTierFilter, setMemoryTierFilter] = useState<string>('all')
  const [deliveryStateFilter, setDeliveryStateFilter] = useState<string>('all')
  const [searchQuery, setSearchQuery] = useState('')

  // Live WS pulse & standalone fallback drawer
  const [pulsingNodeIds, setPulsingNodeIds] = useState<Set<string>>(new Set())
  const [liveSyncNotice, setLiveSyncNotice] = useState<string | null>(null)
  const [localDrawerNode, setLocalDrawerNode] = useState<NodeEnvelope | null>(null)
  const [localDrawerTab, setLocalDrawerTab] = useState<DrawerTab>('provenance')
  const [localDrawerTelemetry, setLocalDrawerTelemetry] = useState<NodeSyncTelemetry | null>(null)

  const [wsVerify, setWsVerify] = useState<WorkspaceProgramVerifyResponse | null>(null)
  const [nodeReport, setNodeReport] = useState<RevisionVerificationReport | null>(null)
  const [busyVerify, setBusyVerify] = useState(false)

  // Boundary tester
  const [testPath, setTestPath] = useState('handbook/strategy/private-draft.md')
  const [testContent, setTestContent] = useState('')
  const [boundaryDecision, setBoundaryDecision] = useState<PublicationBoundaryDecision | null>(null)

  // Projection tester
  const [graphSlug, setGraphSlug] = useState('core-team')
  const [kaName, setKaName] = useState('demo-spark-1')
  const [nquadsText, setNquadsText] = useState(SAMPLE_SPARK_NQUADS)
  const [projectionNotice, setProjectionNotice] = useState<string | null>(null)

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const pulseTimersRef = useRef<Map<string, number>>(new Map())

  useEffect(() => {
    setRootNodeId(props.initialRootNodeId ?? null)
  }, [props.initialRootNodeId])

  useEffect(() => {
    if (props.initialDepth) setDepth(props.initialDepth)
  }, [props.initialDepth])

  useEffect(() => {
    return () => {
      for (const t of pulseTimersRef.current.values()) window.clearTimeout(t)
      pulseTimersRef.current.clear()
    }
  }, [])

  const triggerPulse = useCallback((ids: Array<string | null | undefined>) => {
    const valid = ids.filter((id): id is string => Boolean(id))
    if (valid.length === 0) return
    setPulsingNodeIds((prev) => {
      const next = new Set(prev)
      for (const id of valid) next.add(id)
      return next
    })
    for (const id of valid) {
      const prevTimer = pulseTimersRef.current.get(id)
      if (prevTimer) window.clearTimeout(prevTimer)
      const timer = window.setTimeout(() => {
        setPulsingNodeIds((prev) => {
          if (!prev.has(id)) return prev
          const next = new Set(prev)
          next.delete(id)
          return next
        })
        pulseTimersRef.current.delete(id)
      }, 2500)
      pulseTimersRef.current.set(id, timer)
    }
  }, [])

  const fetchGraphOnly = useCallback(async () => {
    const res = await props.api
      .getWorkspaceGraph(props.workspaceId, {
        moduleId: props.moduleId,
        projectId: props.projectId || undefined,
        rootNodeId,
        depth: rootNodeId ? depth : undefined,
        entityTypes: entityTypeFilter !== 'all' ? [entityTypeFilter as GraphEntityType] : undefined,
        memoryTier: memoryTierFilter !== 'all' ? [memoryTierFilter as GraphMemoryTier] : undefined,
        deliveryState: deliveryStateFilter !== 'all' ? [deliveryStateFilter as GraphDeliveryState] : undefined,
        q: searchQuery.trim() || undefined,
        limit: 200
      })
      .catch(() => null)
    if (res && Array.isArray(res.nodes)) {
      setGraphResponse(res)
    } else {
      setGraphResponse(null)
    }
  }, [
    props.api,
    props.workspaceId,
    props.moduleId,
    props.projectId,
    rootNodeId,
    depth,
    entityTypeFilter,
    memoryTierFilter,
    deliveryStateFilter,
    searchQuery
  ])

  const loadAll = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [analyticsRes, heatRes, programsRes, policyRes] = await Promise.all([
        props.api.getWorkspaceAnalytics(props.workspaceId, days, props.moduleId),
        props.api.getHeatmap(props.workspaceId, 'principal').catch(() => ({ items: [] as HeatmapCell[] })),
        props.api.listPrograms(props.workspaceId).catch(() => null),
        props.api.getPrivacyPolicy().catch(() => null),
        fetchGraphOnly()
      ])
      setAnalytics(analyticsRes)
      setHeatmap(Array.isArray(heatRes?.items) ? heatRes.items : [])
      if (programsRes) {
        setPrograms(Array.isArray(programsRes.programs) ? programsRes.programs : [])
        setKernel(programsRes.kernel ?? null)
        setExecutions(Array.isArray(programsRes.executions) ? programsRes.executions : [])
      }
      if (policyRes) setPolicy(policyRes)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setLoading(false)
    }
  }, [props.api, props.workspaceId, props.moduleId, days, fetchGraphOnly])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  // Refresh graph smoothly when subgraph root/depth or server filters change
  useEffect(() => {
    if (!analytics && !graphResponse) return
    void fetchGraphOnly()
  }, [fetchGraphOnly])

  // Real-time /api/v1/ws subscription for node events & sync telemetry pulses
  useEffect(() => {
    const authToken = props.token ?? (typeof props.api.getToken === 'function' ? props.api.getToken() : '')
    if (!authToken || !props.workspaceId) return
    return connectGraphStream({
      workspaceId: props.workspaceId,
      moduleId: props.moduleId,
      token: authToken,
      onEvent: (frame) => {
        triggerPulse([frame.event.nodeId, frame.event.principalId])
        setLiveSyncNotice(`Live event: ${frame.event.type}${frame.event.nodeId ? ` (${frame.event.nodeId.slice(0, 10)})` : ''}`)
        void fetchGraphOnly()
      },
      onTelemetry: (frame) => {
        const t = frame.telemetry
        const targetIds = [t.nodeId, ...(t.nodeIds ?? []), t.peerId ? `peer:${t.peerId}` : null]
        triggerPulse(targetIds)
        setLiveSyncNotice(`Sync telemetry: ${t.kind}${t.deliveryState ? ` · ${t.deliveryState}` : ''}`)
        setGraphResponse((prev) => {
          if (!prev) return prev
          const matchedSet = new Set(targetIds.filter((id): id is string => Boolean(id)))
          return {
            ...prev,
            nodes: prev.nodes.map((node) => {
              if (!matchedSet.has(node.id)) return node
              return {
                ...node,
                dkgRef: t.dkgRef !== undefined ? t.dkgRef : node.dkgRef,
                telemetry: {
                  ...node.telemetry,
                  memoryTier: t.tier ?? node.telemetry.memoryTier,
                  deliveryState: (t.deliveryState as GraphDeliveryState | undefined) ?? node.telemetry.deliveryState,
                  dkgRef: t.dkgRef !== undefined ? t.dkgRef : node.telemetry.dkgRef,
                  archiveState: t.archiveState !== undefined ? t.archiveState : node.telemetry.archiveState,
                  lastError: t.lastError !== undefined ? t.lastError : node.telemetry.lastError,
                  verifiedAckCount: t.verifiedAckCount ?? node.telemetry.verifiedAckCount,
                  expectedPeerCount: t.expectedPeerCount ?? node.telemetry.expectedPeerCount
                }
              }
            })
          }
        })
      }
    })
  }, [props.token, props.api, props.workspaceId, props.moduleId, triggerPulse, fetchGraphOnly])

  const openNodeById = (nodeId: string) => {
    const found = props.nodes.find((n) => n.id === nodeId)
    if (found) {
      props.onOpenNode(found)
      return
    }
    const gNode = graphResponse?.nodes.find((n) => n.id === nodeId)
    if (gNode) {
      props.onOpenNode(envelopeForGraphNode(gNode, props.nodes))
    }
  }

  const handleSelectGraphNode = (gNode: WorkspaceGraphNode) => {
    const envelope = envelopeForGraphNode(gNode, props.nodes)
    if (props.onOpenDrawer) {
      props.onOpenDrawer(envelope, 'provenance', gNode.telemetry)
    } else {
      setLocalDrawerNode(envelope)
      setLocalDrawerTab('provenance')
      setLocalDrawerTelemetry(gNode.telemetry)
    }
  }

  const handleRehydrateNode = async (nodeId: string) => {
    setError(null)
    try {
      const gNode = graphResponse?.nodes.find((n) => n.id === nodeId)
      let revId = gNode?.telemetry.peerAcks[0]?.revisionId ?? null
      if (!revId) {
        const revRes = await props.api.getRevisions(nodeId)
        revId = revRes.items[0]?.id ?? null
      }
      if (!revId) {
        setError('No revision found to re-hydrate into SWM.')
        return
      }
      await props.api.rehydrateMemory(revId)
      setLiveSyncNotice(`Re-hydrated ${nodeId.slice(0, 10)} into Shared Working Memory.`)
      await fetchGraphOnly()
    } catch (err) {
      setError(formatErrorSentence(err))
    }
  }

  const handleRetrySyncNode = async (nodeId: string) => {
    setError(null)
    try {
      const gNode = graphResponse?.nodes.find((n) => n.id === nodeId)
      const status = await props.api.getFederationStatus(props.workspaceId)
      const peerIds = Array.from(
        new Set([
          ...(gNode?.telemetry.peerAcks.map((a) => a.peerId) ?? []),
          ...status.peers.map((p) => p.peerId)
        ])
      ).filter(Boolean)
      if (peerIds.length === 0) {
        setError(
          'Saved locally on this computer (Local Mode). No external team servers or DKG peers are connected yet — you can connect them anytime in Settings.'
        )
        return
      }
      await Promise.all(
        peerIds.map((peerId) =>
          props.api.pushFederationSync({
            workspaceId: props.workspaceId,
            peerId,
            nodeIds: [nodeId],
            deliver: true
          })
        )
      )
      setLiveSyncNotice(`Retried replication sync for ${nodeId.slice(0, 10)} to ${peerIds.length} peer(s).`)
      await fetchGraphOnly()
    } catch (err) {
      setError(formatErrorSentence(err))
    }
  }

  const handlePublishNode = async (nodeId: string) => {
    if (props.principalKind !== 'human') return
    setError(null)
    try {
      const res = await props.api.publishNodeToArchive(nodeId)
      setLiveSyncNotice(`Published ${res.node.key} to DKG Archive (${res.node.dkgRef ?? 'confirmed'}).`)
      await props.onChanged()
      await fetchGraphOnly()
    } catch (err) {
      setError(formatErrorSentence(err))
    }
  }

  const runVerifyNode = async (nodeId: string) => {
    setBusyVerify(true)
    setError(null)
    try {
      const res = await props.api.verifyNodeProgram(nodeId)
      setNodeReport(res.report)
      setExecutions((prev) => [res.execution, ...prev.slice(0, 19)])
      await loadAll()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusyVerify(false)
    }
  }

  const runVerifyWorkspace = async () => {
    setBusyVerify(true)
    setError(null)
    try {
      const res = await props.api.verifyWorkspacePrograms(props.workspaceId)
      setWsVerify(res)
      setExecutions((prev) => [res.execution, ...prev.slice(0, 19)])
      await loadAll()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusyVerify(false)
    }
  }

  const runBoundaryCheck = async () => {
    setError(null)
    try {
      const decision = await props.api.checkPrivacyPolicy(testPath, testContent || undefined)
      setBoundaryDecision(decision)
    } catch (err) {
      setError(formatErrorSentence(err))
    }
  }

  const runProjectionIngest = async () => {
    if (!props.projectId) return
    setError(null)
    setProjectionNotice(null)
    try {
      const res = await props.api.ingestProjection({
        workspaceId: props.workspaceId,
        projectId: props.projectId,
        moduleId: props.moduleId,
        graphSlug,
        kaName,
        nquads: nquadsText,
        layer: 'swm'
      })
      setProjectionNotice(
        `Projected ${res.kind} to ${res.mountPath} (${res.boundary.decision}).`
      )
      await props.onChanged()
      await loadAll()
    } catch (err) {
      setError(formatErrorSentence(err))
    }
  }

  const filteredContributors = useMemo(() => {
    if (!analytics) return []
    if (!selectedPrincipalId) return analytics.contributors
    return analytics.contributors.filter((c) => c.principalId === selectedPrincipalId)
  }, [analytics, selectedPrincipalId])

  const typeDonutSlices = useMemo(
    () =>
      (analytics?.byNodeType ?? []).map((item) => ({
        key: item.type,
        label: item.type.replace('_', ' '),
        value: item.count,
        color: nodeTypeColor(item.type)
      })),
    [analytics]
  )

  const memoryDonutSlices = useMemo(() => {
    if (!analytics) return []
    return [
      { key: 'archive', label: 'Verified Archive', value: analytics.memoryTiers.archiveConfirmed, color: 'var(--chart-dkg-archive)' },
      { key: 'swm', label: 'Shared Memory (SWM)', value: analytics.memoryTiers.swm, color: 'var(--chart-dkg-swm)' },
      { key: 'wm', label: 'Working Memory (WM)', value: analytics.memoryTiers.wm, color: 'var(--chart-dkg-wm)' },
      { key: 'local', label: 'Local Drafts', value: analytics.memoryTiers.localOnly, color: 'var(--text-disabled)' }
    ]
  }, [analytics])

  return (
    <section className="w-full px-5 py-3 space-y-3">
      {/* Compact Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-semibold leading-tight">
            {props.simpleMode ? 'Idea Map — See How Everything Connects' : 'DKG Visual Graph & Activity Analytics'}
          </h1>
          <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
            {props.simpleMode
              ? 'Click any card to see what it connects to, who worked on it, and jump right in.'
              : 'Interactive knowledge graph, contributor timelines, live sync telemetry, and WASM verification. Hover any metric or node for details.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          {liveSyncNotice && (
            <span
              data-testid="live-sync-notice"
              className="px-2.5 py-1 rounded-[6px] border font-mono text-[11px]"
              style={{
                backgroundColor: 'var(--surface-1)',
                borderColor: 'var(--chart-dkg-swm)',
                color: 'var(--chart-dkg-swm)'
              }}
            >
              {liveSyncNotice}
            </span>
          )}

          {analytics && (
            <span
              className="px-2.5 py-1 rounded-[6px] border font-medium"
              style={{
                backgroundColor: 'var(--surface-1)',
                borderColor: analytics.summary.chainValid ? 'var(--success)' : 'var(--danger)',
                color: analytics.summary.chainValid ? 'var(--success)' : 'var(--danger)'
              }}
            >
              {analytics.summary.chainValid
                ? `Ledger valid · ${analytics.summary.chainCheckedCount} events`
                : 'Ledger integrity warning'}
            </span>
          )}

          <select
            value={days}
            onChange={(e) => setDays(Number(e.target.value) as 7 | 14 | 30)}
            aria-label="Analytics time window"
            className="rounded-[6px] border px-2.5 py-1"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value={7}>Last 7 days</option>
            <option value={14}>Last 14 days</option>
            <option value={30}>Last 30 days</option>
          </select>

          <button
            type="button"
            disabled={busyVerify}
            onClick={() => void runVerifyWorkspace()}
            className="px-3 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            {busyVerify ? 'Verifying WASM…' : 'Verify workspace (WASM)'}
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-[6px] border px-3 py-2 text-xs" style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}>
          {error}
        </div>
      )}

      {(nodeReport || wsVerify) && (
        <div
          role="status"
          className="rounded-[8px] border px-3.5 py-2.5 text-xs flex flex-wrap items-center justify-between gap-2"
          style={{
            backgroundColor: 'var(--surface-1)',
            borderColor:
              (nodeReport ? nodeReport.verdict === 'PASS' : wsVerify?.summary.failed === 0)
                ? 'var(--success)'
                : 'var(--warning)'
          }}
        >
          {nodeReport ? (
            <span>
              <strong>WASM Verifier ({nodeReport.nodeKey}):</strong> {nodeReport.verdict} — {nodeReport.detail}{' '}
              <span className="font-mono" style={{ color: 'var(--text-disabled)' }}>
                witness={nodeReport.wasm.witnessHex}
              </span>
            </span>
          ) : wsVerify ? (
            <span>
              <strong>WASM Workspace Gate:</strong> {wsVerify.summary.passed}/{wsVerify.summary.totalChecked} passed ·{' '}
              chain {wsVerify.chain.valid ? 'valid' : 'broken'} ·{' '}
              <span className="font-mono" style={{ color: 'var(--text-disabled)' }}>
                {wsVerify.execution.executionMode} · witness={wsVerify.execution.witnessHex}
              </span>
            </span>
          ) : null}
          <button
            type="button"
            onClick={() => {
              setNodeReport(null)
              setWsVerify(null)
            }}
            className="text-[11px] cursor-pointer"
            style={{ color: 'var(--text-secondary)' }}
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Compact 1-Row KPI Strip (maximizes vertical space for the Visual Graph) */}
      {analytics && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
          {[
            {
              label: 'Knowledge Nodes',
              value: graphResponse?.totalNodes ?? analytics.summary.totalNodes,
              detail: `${graphResponse?.totalEdges ?? analytics.summary.totalLinks} links · ${analytics.summary.openTasks} open / ${analytics.summary.doneTasks} done`,
              tip: 'Total pages, notes, tasks, decisions, and whiteboards in this workspace graph.',
              accent: 'var(--chart-page)'
            },
            {
              label: 'Contributors',
              value: analytics.summary.totalContributors,
              detail: `${analytics.summary.humanCount} human · ${analytics.summary.agentCount} AI · ${analytics.summary.systemCount} sys`,
              tip: 'Active humans, AI agents, and system processes contributing to workspace knowledge.',
              accent: 'var(--chart-agent)'
            },
            {
              label: 'DKG Verified',
              value: analytics.summary.verifiedNodes,
              detail: `${analytics.memoryTiers.swm} SWM · ${analytics.memoryTiers.wm} WM · ${analytics.memoryTiers.localOnly} local`,
              tip: 'Nodes anchored to DKG Verified Archive, Shared Working Memory (SWM), Working Memory (WM), or local drafts.',
              accent: 'var(--chart-dkg-archive)'
            },
            {
              label: 'Recorded Events',
              value: analytics.summary.totalEvents,
              detail: `${analytics.windowDays}d · ${executions.length} WASM run(s)`,
              tip: 'Tamper-evident activity ledger events and deterministic WASM verifier runs.',
              accent: 'var(--accent)'
            }
          ].map((card) => (
            <div
              key={card.label}
              title={card.tip}
              className="rounded-[8px] border px-3 py-2 flex items-center justify-between gap-2"
              style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: card.accent }} />
                  <span className="text-[10px] uppercase tracking-wider font-semibold truncate" style={{ color: 'var(--text-secondary)' }}>
                    {card.label}
                  </span>
                </div>
                <div className="text-[10px] truncate mt-0.5" style={{ color: 'var(--text-disabled)' }}>
                  {card.detail}
                </div>
              </div>
              <div className="text-lg font-semibold tabular-nums shrink-0">{card.value}</div>
            </div>
          ))}
        </div>
      )}

      {/* Sub-navigation tabs */}
      <div className="flex flex-wrap border-b gap-1" role="tablist" style={{ borderColor: 'var(--border)' }}>
        {(
          [
            ['graph', 'Visual DKG Graph & Replay'],
            ['analytics', 'Analytics & Who Did What When'],
            ['compute', 'WASM Graph Computer & Projections']
          ] as [GraphSubTab, string][]
        ).map(([id, label]) => {
          const active = tab === id
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setTab(id)}
              className="px-3.5 py-2 text-xs font-medium rounded-t-[6px] cursor-pointer"
              style={{
                backgroundColor: active ? 'var(--surface-1)' : 'transparent',
                color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                borderBottom: active ? '2px solid var(--accent)' : '2px solid transparent'
              }}
            >
              {label}
            </button>
          )
        })}
      </div>

      {loading && !analytics && !graphResponse ? (
        <div className="py-12 text-center text-xs" style={{ color: 'var(--text-secondary)' }}>
          Loading DKG graph and workspace analytics…
        </div>
      ) : !analytics && !graphResponse ? null : (
        <>
          {tab === 'graph' && (
            <div className="flex gap-4 items-start">
              <div className="flex-1 min-w-0">
                <DkgActivityGraph
                  graphNodes={graphResponse?.nodes}
                  graphEdges={graphResponse?.edges}
                  nodes={analytics?.graph.nodes}
                  edges={analytics?.graph.edges}
                  timeline={analytics?.graph.timeline ?? []}
                  rootNodeId={rootNodeId}
                  depth={depth}
                  telemetryOverlay={telemetryOverlay}
                  onToggleTelemetryOverlay={setTelemetryOverlay}
                  pulsingNodeIds={pulsingNodeIds}
                  entityTypeFilter={entityTypeFilter}
                  onEntityTypeFilterChange={setEntityTypeFilter}
                  memoryTierFilter={memoryTierFilter}
                  onMemoryTierFilterChange={setMemoryTierFilter}
                  deliveryStateFilter={deliveryStateFilter}
                  onDeliveryStateFilterChange={setDeliveryStateFilter}
                  searchQuery={searchQuery}
                  onSearchQueryChange={setSearchQuery}
                  onSelectGraphNode={handleSelectGraphNode}
                  onFocusSubgraph={(nextRoot, nextDepth) => {
                    setRootNodeId(nextRoot)
                    setDepth(nextDepth)
                  }}
                  onOpenNodeId={openNodeById}
                  onDeleteNode={(nodeId) => {
                    const existing = props.nodes.find((n) => n.id === nodeId)
                    const gNode = graphResponse?.nodes.find((n) => n.id === nodeId)
                    const version =
                      existing?.version ??
                      (typeof gNode?.meta?.version === 'number' ? gNode.meta.version : 1)
                    void props.api
                      .deleteNode(nodeId, version)
                      .then(async () => {
                        setLiveSyncNotice('Deleted node from workspace graph.')
                        await props.onChanged()
                        await loadAll()
                      })
                      .catch((err) => setError(formatErrorSentence(err)))
                  }}
                  onVerifyNode={(nodeId) => void runVerifyNode(nodeId)}
                  onRehydrateNode={(nodeId) => void handleRehydrateNode(nodeId)}
                  onRetrySyncNode={(nodeId) => void handleRetrySyncNode(nodeId)}
                  onPublishNode={(nodeId) => void handlePublishNode(nodeId)}
                  principalKind={props.principalKind}
                />
              </div>

              {/* Standalone ContextDrawer fallback when DkgGraphView is mounted directly without App shell */}
              {!props.onOpenDrawer && localDrawerNode && (
                <ContextDrawer
                  open={true}
                  tab={localDrawerTab}
                  node={localDrawerNode}
                  api={props.api}
                  allNodes={props.nodes}
                  principalKind={props.principalKind}
                  telemetry={localDrawerTelemetry}
                  onSelectTab={setLocalDrawerTab}
                  onClose={() => setLocalDrawerNode(null)}
                  onNodeUpdated={(updated) => {
                    setLocalDrawerNode(updated)
                    void props.onChanged()
                  }}
                  onOpenNode={props.onOpenNode}
                  onExploreSubgraph={(nodeId) => setRootNodeId(nodeId)}
                  onRefreshGraph={fetchGraphOnly}
                />
              )}
            </div>
          )}

          {tab === 'analytics' && analytics && (
            <div className="space-y-4">
              <ActivityAreaChart
                data={analytics.dailyActivity}
                title={`Activity Velocity (${analytics.windowDays} days)`}
                subtitle="Daily actions split by Human, AI Agent, and System actors."
              />

              <ContributorSwimlane
                contributors={filteredContributors}
                selectedPrincipalId={selectedPrincipalId}
                onSelectPrincipal={setSelectedPrincipalId}
                onOpenNodeId={openNodeById}
              />

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <DonutBreakdownChart
                  title="Knowledge Graph Composition"
                  subtitle="Entities grouped by Unified Node type."
                  items={typeDonutSlices}
                  centerLabel="Nodes"
                />
                <DonutBreakdownChart
                  title="DKG Memory Layer Distribution"
                  subtitle="Provenance tier from local draft to Verified Archive."
                  items={memoryDonutSlices}
                  centerLabel="Items"
                />
              </div>

              <ContributionHeatmapChart
                cells={heatmap}
                groupBy="principal"
                members={props.members}
                modules={props.modules}
                contributors={analytics.contributors}
                title="Contributor Activity Matrix (30 days)"
              />

              {analytics.moduleBreakdown.length > 0 && (
                <div
                  className="rounded-[10px] border p-4 space-y-3"
                  style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
                >
                  <h3 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
                    Module Breakdown
                  </h3>
                  <div className="space-y-2">
                    {analytics.moduleBreakdown.map((mod) => {
                      const maxVal = Math.max(
                        1,
                        ...analytics.moduleBreakdown.map((m) => Math.max(m.nodeCount, m.eventCount))
                      )
                      const nodePct = Math.round((mod.nodeCount / maxVal) * 100)
                      const evtPct = Math.round((mod.eventCount / maxVal) * 100)
                      return (
                        <div key={mod.moduleId} className="space-y-1 text-xs">
                          <div className="flex items-center justify-between">
                            <span className="font-medium">{mod.moduleName}</span>
                            <span className="font-mono" style={{ color: 'var(--text-secondary)' }}>
                              {mod.nodeCount} nodes · {mod.eventCount} events
                            </span>
                          </div>
                          <div className="h-2 rounded-full overflow-hidden flex gap-1" style={{ backgroundColor: 'var(--surface-2)' }}>
                            <div
                              className="h-full rounded-full"
                              style={{ width: `${nodePct}%`, backgroundColor: 'var(--chart-page)' }}
                            />
                            <div
                              className="h-full rounded-full"
                              style={{ width: `${evtPct}%`, backgroundColor: 'var(--chart-agent)', opacity: 0.7 }}
                            />
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {tab === 'compute' && (
            <div className="space-y-4">
              {/* Registered WASM Programs & Kernel */}
              <div
                className="rounded-[10px] border p-4 space-y-3"
                style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
                      DKG v10.1.2 Graph Computer &amp; WASM Verification Kernel
                    </h3>
                    <p className="text-[11px] mt-0.5" style={{ color: 'var(--text-disabled)' }}>
                      Deterministic JCS revision digest, chunk SHA-256, DAG version monotonicity, and publication boundaries.
                    </p>
                  </div>
                  {kernel && (
                    <span
                      className="px-2 py-0.5 rounded-[6px] border text-[11px] font-mono"
                      style={{
                        borderColor: kernel.validated ? 'var(--success)' : 'var(--danger)',
                        color: kernel.validated ? 'var(--success)' : 'var(--danger)'
                      }}
                    >
                      WASM {kernel.byteLength}B · {kernel.validated ? 'VALIDATED' : 'INVALID'}
                    </span>
                  )}
                </div>

                {programs.map((prog) => (
                  <div
                    key={prog.operationIri}
                    className="rounded-[8px] border p-3 text-xs space-y-1.5"
                    style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold">
                        {prog.name} <span className="font-mono font-normal">v{prog.version}</span>
                      </span>
                      <span
                        className="px-2 py-0.5 rounded font-mono text-[11px]"
                        style={{
                          backgroundColor: 'var(--surface-1)',
                          color: prog.executionMode === 'dkg-daemon-wasm' ? 'var(--success)' : 'var(--chart-dkg-swm)'
                        }}
                      >
                        {prog.executionMode}
                      </span>
                    </div>
                    <p style={{ color: 'var(--text-secondary)' }}>{prog.description}</p>
                    <div className="font-mono text-[11px] flex flex-wrap gap-4" style={{ color: 'var(--text-disabled)' }}>
                      <span>op: {prog.operationIri}</span>
                      <span>sourceHash: {prog.sourceHash.slice(0, 16)}…</span>
                      <span>wasmSha256: {prog.wasmModuleSha256.slice(0, 16)}…</span>
                    </div>
                  </div>
                ))}

                {executions.length > 0 && (
                  <div className="space-y-1.5">
                    <h4 className="text-[11px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
                      Recent WASM Executions ({executions.length})
                    </h4>
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs border-collapse">
                        <thead>
                          <tr className="text-left border-b" style={{ borderColor: 'var(--border)', color: 'var(--text-disabled)' }}>
                            <th className="py-1.5 pr-3">Invocation</th>
                            <th className="py-1.5 pr-3">Target</th>
                            <th className="py-1.5 pr-3">Verdict</th>
                            <th className="py-1.5 pr-3">Checked</th>
                            <th className="py-1.5 pr-3">Witness</th>
                            <th className="py-1.5">Duration</th>
                          </tr>
                        </thead>
                        <tbody>
                          {executions.slice(0, 8).map((ex) => (
                            <tr key={ex.invocationId} className="border-b" style={{ borderColor: 'var(--border)' }}>
                              <td className="py-1.5 pr-3 font-mono">{ex.invocationId}</td>
                              <td className="py-1.5 pr-3 truncate max-w-[200px]">{ex.target}</td>
                              <td className="py-1.5 pr-3 font-semibold" style={{ color: ex.verdict === 'PASS' ? 'var(--success)' : 'var(--danger)' }}>
                                {ex.verdict}
                              </td>
                              <td className="py-1.5 pr-3 font-mono">
                                {ex.passedCount}/{ex.checkedCount}
                              </td>
                              <td className="py-1.5 pr-3 font-mono">{ex.witnessHex}</td>
                              <td className="py-1.5 font-mono">{ex.durationMs.toFixed(2)}ms</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>

              {/* Projections + Privacy Boundary */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div
                  className="rounded-[10px] border p-4 space-y-3"
                  style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
                      GraphSpark &amp; Source-Watch Projections
                    </h3>
                    <div className="flex gap-1.5 text-[11px]">
                      <button
                        type="button"
                        onClick={() => {
                          setKaName('demo-spark-1')
                          setNquadsText(SAMPLE_SPARK_NQUADS)
                        }}
                        className="px-2 py-0.5 rounded border cursor-pointer"
                        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}
                      >
                        Load GraphSpark
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setKaName('citation-alert-1')
                          setNquadsText(SAMPLE_ALERT_NQUADS)
                        }}
                        className="px-2 py-0.5 rounded border cursor-pointer"
                        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}
                      >
                        Load Source-Watch
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <div>
                      <label className="block text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>
                        Graph slug (/dkg/&lt;slug&gt;/...)
                      </label>
                      <input
                        type="text"
                        value={graphSlug}
                        onChange={(e) => setGraphSlug(e.target.value)}
                        className="w-full rounded-[6px] border px-2.5 py-1 font-mono"
                        style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>
                        Asset key
                      </label>
                      <input
                        type="text"
                        value={kaName}
                        onChange={(e) => setKaName(e.target.value)}
                        className="w-full rounded-[6px] border px-2.5 py-1 font-mono"
                        style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                      />
                    </div>
                  </div>

                  <textarea
                    rows={5}
                    aria-label="Projection N-Quads input"
                    value={nquadsText}
                    onChange={(e) => setNquadsText(e.target.value)}
                    className="w-full rounded-[6px] border p-2 text-[11px] font-mono"
                    style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  />

                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      disabled={!props.projectId}
                      onClick={() => void runProjectionIngest()}
                      className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-40"
                      style={{ backgroundColor: 'var(--accent)' }}
                    >
                      Project into /dkg/{graphSlug}/
                    </button>
                    {projectionNotice && (
                      <span className="text-xs" style={{ color: 'var(--success)' }}>
                        {projectionNotice}
                      </span>
                    )}
                  </div>
                </div>

                <div
                  className="rounded-[10px] border p-4 space-y-3"
                  style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
                >
                  <h3 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
                    Publication Boundary Policy (OpenDKG/handbook)
                  </h3>
                  {policy && (
                    <div className="text-[11px] space-y-1" style={{ color: 'var(--text-secondary)' }}>
                      <div>
                        Source: <code className="font-mono">{policy.sourceDoc}</code>
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {policy.private.deny.map((rule) => (
                          <span
                            key={rule}
                            className="px-1.5 py-0.5 rounded border font-mono text-[10px]"
                            style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}
                          >
                            {rule}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="space-y-2 text-xs">
                    <input
                      type="text"
                      aria-label="Boundary path to test"
                      value={testPath}
                      onChange={(e) => setTestPath(e.target.value)}
                      placeholder="handbook/strategy/plan.md"
                      className="w-full rounded-[6px] border px-2.5 py-1.5 font-mono"
                      style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    />
                    <input
                      type="text"
                      aria-label="Optional content snippet to test"
                      value={testContent}
                      onChange={(e) => setTestContent(e.target.value)}
                      placeholder="Optional content body to scan for secrets…"
                      className="w-full rounded-[6px] border px-2.5 py-1.5"
                      style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    />
                    <button
                      type="button"
                      onClick={() => void runBoundaryCheck()}
                      className="px-3 py-1.5 rounded-[6px] border text-xs font-medium cursor-pointer"
                      style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--surface-2)' }}
                    >
                      Check boundary
                    </button>
                  </div>

                  {boundaryDecision && (
                    <div
                      className="rounded-[6px] border p-2.5 text-xs space-y-0.5"
                      style={{
                        backgroundColor: 'var(--surface-2)',
                        borderColor: boundaryDecision.allowed ? 'var(--success)' : 'var(--danger)',
                        color: boundaryDecision.allowed ? 'var(--success)' : 'var(--danger)'
                      }}
                    >
                      <div className="font-semibold">
                        {boundaryDecision.allowed ? 'ALLOWED' : `DENIED (${boundaryDecision.decision})`}
                      </div>
                      <div style={{ color: 'var(--text-primary)' }}>{boundaryDecision.reason}</div>
                      {boundaryDecision.matchedRule && (
                        <div className="font-mono text-[11px]">Rule: {boundaryDecision.matchedRule}</div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  )
}
