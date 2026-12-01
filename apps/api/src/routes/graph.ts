// SPDX-License-Identifier: GPL-3.0-or-later
import type { Server } from 'node:http'
import type {
  ArchiveManifestRow,
  FederationPeerRow,
  MemoryReceipt,
  PeerAckRow,
  PeerRow
} from '@opendkg/db'
import {
  DEFAULT_SWM_TTL_SECONDS,
  type ApplyBundleResult,
  type FederationSyncEngine,
  type MemoryTelemetryEvent,
  type ReplayQueueSummary
} from '@opendkg/dkg-memory'
import { authorize } from '@opendkg/identity'
import type { NodeEnvelope } from '@opendkg/shared'
import { sendJson, sendProblem, type ApiOptions, type RouteContext } from '../http.js'
import { ValidationError } from '../validation.js'
import type { SyncTelemetryEvent } from '../ws.js'

export const GRAPH_ENTITY_TYPES = [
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
] as const

export type GraphEntityType = (typeof GRAPH_ENTITY_TYPES)[number]

export const GRAPH_MEMORY_TIERS = ['local', 'wm', 'swm', 'archive'] as const
export type GraphMemoryTier = (typeof GRAPH_MEMORY_TIERS)[number]

export const GRAPH_DELIVERY_STATES = [
  'LOCAL_ONLY',
  'QUEUED_FOR_PEER',
  'DELIVERED_ACKED',
  'FAILED_RETRY'
] as const
export type GraphDeliveryState = (typeof GRAPH_DELIVERY_STATES)[number]

export interface PeerAckSummary {
  peerId: string
  revisionId: string
  verified: boolean
  receivedAt: string
}

export interface NodeSyncTelemetry {
  memoryTier: GraphMemoryTier
  deliveryState: GraphDeliveryState
  dkgRef: string | null
  archiveState: 'PENDING' | 'CONFIRMED' | 'FAILED' | null
  swmExpiresAt: string | null
  swmTtlSecondsRemaining: number | null
  ttlWarning: boolean
  verifiedAckCount: number
  expectedPeerCount: number
  peerAcks: PeerAckSummary[]
  lastError: string | null
}

export interface GraphNode {
  id: string
  entityType: GraphEntityType
  workspaceId: string
  projectId: string | null
  moduleId: string | null
  key: string
  title: string
  status: string
  authorId: string | null
  updatedBy: string | null
  createdAt: string | null
  updatedAt: string | null
  dkgRef: string | null
  meta: Record<string, unknown>
  telemetry: NodeSyncTelemetry
}

export interface GraphEdge {
  id: string
  source: string
  target: string
  relation: string
  meta?: Record<string, unknown>
}

export interface WorkspaceGraphResponse {
  workspaceId: string
  rootNodeId: string | null
  depth: number | null
  nodes: GraphNode[]
  edges: GraphEdge[]
  totalNodes: number
  totalEdges: number
  limit: number
  cursor: string | null
  nextCursor: string | null
  hasMore: boolean
  counts: {
    byEntityType: Record<string, number>
    byMemoryTier: Record<GraphMemoryTier, number>
    byDeliveryState: Record<GraphDeliveryState, number>
    ttlWarnings: number
  }
}

export interface SyncTelemetryAttachment {
  federationEngine?: FederationSyncEngine
  dispose: () => void
}

const VALID_ENTITY_TYPE_SET = new Set<string>(GRAPH_ENTITY_TYPES)
const VALID_MEMORY_TIER_SET = new Set<string>(GRAPH_MEMORY_TIERS)
const VALID_DELIVERY_STATE_SET = new Set<string>(GRAPH_DELIVERY_STATES)
const ENTITY_TYPE_ALIAS: Record<string, GraphEntityType> = {
  file: 'document',
  source: 'notebook_source'
}

/**
 * Subscribe live memory-tier transitions and federation bundle replication/ACKs to `bus.publishTelemetry`
 * without mutating the caller's `FederationSyncEngine` instance.
 */
export function attachSyncTelemetry(input: {
  server: Server
  store: ApiOptions['store']
  memory?: ApiOptions['memory']
  federationEngine?: FederationSyncEngine
  bus?: ApiOptions['bus']
  documents?: ApiOptions['documents']
  notebooks?: ApiOptions['notebooks']
  whiteboards?: ApiOptions['whiteboards']
}): SyncTelemetryAttachment {
  const publishTelemetry = input.bus?.publishTelemetry?.bind(input.bus)
  if (!publishTelemetry) {
    return {
      federationEngine: input.federationEngine,
      dispose: () => {}
    }
  }

  let closed = false

  const unsubMemory = input.memory?.addTelemetryListener((evt: MemoryTelemetryEvent) => {
    if (closed) return
    void (async () => {
      let moduleId: string | null = null
      try {
        if (typeof input.store.get === 'function') {
          moduleId = (await input.store.get(evt.nodeId))?.moduleId ?? null
        }
        if (moduleId === null && input.documents) {
          moduleId = (await input.documents.getDocument(evt.nodeId))?.moduleId ?? null
        }
        if (moduleId === null && input.notebooks) {
          moduleId = (await input.notebooks.getNotebook(evt.nodeId))?.moduleId ?? null
        }
        if (moduleId === null && input.whiteboards) {
          moduleId = (await input.whiteboards.getWhiteboard(evt.nodeId))?.moduleId ?? null
        }
      } catch {
        moduleId = null
      }
      if (closed) return
      const frame: SyncTelemetryEvent = {
        workspaceId: evt.workspaceId,
        nodeId: evt.nodeId,
        moduleId,
        kind: evt.kind,
        revisionId: evt.revisionId,
        tier: evt.tier,
        deliveryState: evt.deliveryState,
        dkgRef: evt.dkgRef,
        archiveState: evt.archiveState ?? null,
        lastError: evt.lastError,
        verifiedAckCount: evt.verifiedAckCount,
        expectedPeerCount: evt.expectedPeerCount,
        peerSet: evt.peerSet,
        timestamp: evt.timestamp
      }
      publishTelemetry(frame)
    })()
  })

  const emitReplayAcks = (summary: ReplayQueueSummary | undefined) => {
    if (closed || !summary || summary.acks.length === 0) return
    for (const ack of summary.acks) {
      publishTelemetry({
        workspaceId: ack.workspaceId,
        nodeId: null,
        moduleId: null,
        kind: 'federation.bundle_acked',
        peerId: ack.peerId,
        bundleId: ack.bundleId,
        deliveryState: 'DELIVERED_ACKED',
        verifiedAckCount: ack.revisionAcks?.length,
        timestamp: ack.receivedAt
      })
    }
  }

  let applyEmitCount = 0
  let wrappedEngine = input.federationEngine
  if (input.federationEngine) {
    wrappedEngine = new Proxy(input.federationEngine, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, target)
        if (typeof value !== 'function') return value

        if (prop === 'applyDeltaBundle') {
          return async (...args: unknown[]) => {
            const result = (await Reflect.apply(value, target, args)) as ApplyBundleResult
            const callArg = args[0] as
              | { bundle?: { workspaceId: string; sourcePeerId: string; bundleId: string; createdAt: string; nodes?: Array<{ node: NodeEnvelope }> } }
              | undefined
            const bundle = callArg?.bundle
            if (!closed && bundle && (result.appliedCount > 0 || result.status === 'applied')) {
              applyEmitCount += 1
              const timestamp = result.ack?.receivedAt ?? new Date().toISOString()
              const nodeIds: string[] = []
              for (const item of bundle.nodes ?? []) {
                nodeIds.push(item.node.id)
                publishTelemetry({
                  workspaceId: bundle.workspaceId,
                  nodeId: item.node.id,
                  moduleId: item.node.moduleId ?? null,
                  kind: 'federation.bundle_replicated',
                  peerId: bundle.sourcePeerId,
                  bundleId: bundle.bundleId,
                  deliveryState: 'DELIVERED_ACKED',
                  timestamp
                })
              }
              publishTelemetry({
                workspaceId: bundle.workspaceId,
                nodeId: null,
                moduleId: null,
                kind: 'federation.bundle_replicated',
                peerId: bundle.sourcePeerId,
                bundleId: bundle.bundleId,
                deliveryState: 'DELIVERED_ACKED',
                nodeIds,
                timestamp
              })
            }
            return result
          }
        }

        if (prop === 'receiveRelayEnvelope') {
          return async (...args: unknown[]) => {
            const before = applyEmitCount
            const result = (await Reflect.apply(value, receiver, args)) as ApplyBundleResult
            const envelope = args[0] as
              | { workspaceId: string; senderPeerId: string; bundleId: string; createdAt: string }
              | undefined
            if (
              applyEmitCount === before &&
              !closed &&
              envelope &&
              (result.appliedCount > 0 || result.status === 'applied')
            ) {
              publishTelemetry({
                workspaceId: envelope.workspaceId,
                nodeId: null,
                moduleId: null,
                kind: 'federation.bundle_replicated',
                peerId: envelope.senderPeerId,
                bundleId: envelope.bundleId,
                deliveryState: 'DELIVERED_ACKED',
                timestamp: result.ack?.receivedAt ?? envelope.createdAt
              })
            }
            return result
          }
        }

        if (prop === 'replayQueue') {
          return async (...args: unknown[]) => {
            const summary = (await Reflect.apply(value, target, args)) as ReplayQueueSummary
            emitReplayAcks(summary)
            return summary
          }
        }

        if (prop === 'recoverPeerFromArchive') {
          return async (...args: unknown[]) => {
            const recovered = (await Reflect.apply(value, target, args)) as {
              replay?: ReplayQueueSummary
            }
            emitReplayAcks(recovered?.replay)
            return recovered
          }
        }

        return (...args: unknown[]) => Reflect.apply(value, target, args)
      }
    })
  }

  const dispose = () => {
    closed = true
    unsubMemory?.()
  }
  input.server.on('close', dispose)

  return { federationEngine: wrappedEngine, dispose }
}

function parseOptionalParam(url: URL, name: string): string | undefined {
  if (!url.searchParams.has(name)) return undefined
  const raw = url.searchParams.get(name)!
  if (raw.trim().length === 0) {
    throw new ValidationError(`${name} must not be empty`)
  }
  return raw.trim()
}

function parseMultiEnumParam<T extends string>(
  url: URL,
  name: string,
  allowed: Set<string>
): Set<T> | undefined {
  const values = url.searchParams.getAll(name)
  if (values.length === 0) return undefined
  const out = new Set<T>()
  for (const rawEntry of values) {
    const parts = rawEntry.split(',').map((item) => item.trim()).filter(Boolean)
    if (parts.length === 0) {
      throw new ValidationError(`${name} must not be empty`)
    }
    for (const part of parts) {
      if (!allowed.has(part)) {
        throw new ValidationError(`${name} contains unsupported value "${part}"`)
      }
      out.add(part as T)
    }
  }
  return out
}

function parseDepthParam(url: URL): number | null {
  if (!url.searchParams.has('depth')) return null
  const raw = url.searchParams.get('depth')!
  if (raw.trim().length === 0 || !/^-?\d+$/.test(raw.trim())) {
    throw new ValidationError('depth must be an integer between 1 and 3')
  }
  const num = Number(raw.trim())
  if (!Number.isInteger(num) || num < 1 || num > 3) {
    throw new ValidationError('depth must be an integer between 1 and 3')
  }
  return num
}

function parseLimitParam(url: URL): number {
  if (!url.searchParams.has('limit')) return 150
  const raw = url.searchParams.get('limit')!
  if (raw.trim().length === 0 || !/^\d+$/.test(raw.trim())) {
    throw new ValidationError('limit must be an integer between 1 and 500')
  }
  const num = Number(raw.trim())
  if (!Number.isInteger(num) || num < 1 || num > 500) {
    throw new ValidationError('limit must be an integer between 1 and 500')
  }
  return num
}

function parseCursorParam(raw: string | undefined): number {
  if (!raw) return 0
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { offset?: unknown }
    if (typeof parsed.offset !== 'number' || !Number.isInteger(parsed.offset) || parsed.offset < 0) {
      throw new ValidationError('invalid cursor')
    }
    return parsed.offset
  } catch {
    throw new ValidationError('invalid cursor')
  }
}

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url')
}

function parseIsoParam(url: URL, name: string): { raw: string; ms: number } | undefined {
  const raw = parseOptionalParam(url, name)
  if (!raw) return undefined
  const ms = Date.parse(raw)
  if (Number.isNaN(ms)) {
    throw new ValidationError(`${name} must be a valid ISO-8601 timestamp`)
  }
  return { raw, ms }
}

function getSwmTtlSeconds(): number {
  const parsed = Number(process.env.SWM_TTL_SECONDS)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SWM_TTL_SECONDS
}

function buildNodeTelemetry(input: {
  candidateIds: string[]
  fallbackDkgRef: string | null
  receiptByNodeId: Map<string, MemoryReceipt>
  manifestByNodeId: Map<string, ArchiveManifestRow>
  acksByRevisionId: Map<string, PeerAckRow[]>
  swmTtlSeconds: number
  nowMs: number
  explicitManifest?: ArchiveManifestRow
  explicitReceipt?: MemoryReceipt | null
}): NodeSyncTelemetry {
  let receipt: MemoryReceipt | undefined
  let manifest: ArchiveManifestRow | undefined
  if (input.explicitReceipt !== undefined) {
    receipt = input.explicitReceipt ?? undefined
  } else {
    for (const id of input.candidateIds) {
      receipt ??= input.receiptByNodeId.get(id)
    }
  }
  if (input.explicitManifest) {
    manifest = input.explicitManifest
  } else {
    for (const id of input.candidateIds) {
      manifest ??= input.manifestByNodeId.get(id)
    }
  }

  const targetRevisionId = receipt?.revisionId ?? manifest?.revisionId ?? null
  const acks = targetRevisionId ? (input.acksByRevisionId.get(targetRevisionId) ?? []) : []
  const peerAcks: PeerAckSummary[] = acks.map((ack) => ({
    peerId: ack.peerId,
    revisionId: ack.revisionId,
    verified: ack.verified,
    receivedAt: ack.receivedAt
  }))
  const verifiedAckCount = peerAcks.filter((ack) => ack.verified).length

  const memoryTier: GraphMemoryTier = receipt?.tier
    ? receipt.tier
    : manifest?.state === 'CONFIRMED' || input.fallbackDkgRef
      ? 'archive'
      : 'local'

  const deliveryState: GraphDeliveryState = receipt?.deliveryState ?? 'LOCAL_ONLY'

  let swmExpiresAt: string | null = null
  let swmTtlSecondsRemaining: number | null = null
  let ttlWarning = false
  if (receipt && receipt.tier === 'swm') {
    const updatedMs = Date.parse(receipt.updatedAt)
    if (!Number.isNaN(updatedMs)) {
      const expiresMs = updatedMs + input.swmTtlSeconds * 1000
      swmExpiresAt = new Date(expiresMs).toISOString()
      swmTtlSecondsRemaining = Math.max(0, Math.floor((expiresMs - input.nowMs) / 1000))
      const warnWindowSeconds = Math.min(3600, Math.floor(input.swmTtlSeconds * 0.2))
      ttlWarning = swmTtlSecondsRemaining <= warnWindowSeconds
    }
  }

  return {
    memoryTier,
    deliveryState,
    dkgRef: manifest?.dkgRef ?? receipt?.dkgRef ?? input.fallbackDkgRef,
    archiveState: manifest?.state ?? null,
    swmExpiresAt,
    swmTtlSecondsRemaining,
    ttlWarning,
    verifiedAckCount,
    expectedPeerCount: receipt?.peerSet.length ?? 0,
    peerAcks,
    lastError: receipt?.lastError ?? null
  }
}

function defaultTelemetry(dkgRef: string | null = null): NodeSyncTelemetry {
  return {
    memoryTier: dkgRef ? 'archive' : 'local',
    deliveryState: 'LOCAL_ONLY',
    dkgRef,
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

function collectStringRefs(value: unknown): string[] {
  if (typeof value === 'string' && value.trim().length > 0) return [value.trim()]
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((s) => s.trim())
  }
  return []
}

function runBfsSubgraph(
  rootId: string,
  maxDepth: number,
  edges: GraphEdge[]
): Map<string, number> {
  const adjacency = new Map<string, Set<string>>()
  const link = (a: string, b: string) => {
    let set = adjacency.get(a)
    if (!set) {
      set = new Set()
      adjacency.set(a, set)
    }
    set.add(b)
  }
  for (const edge of edges) {
    link(edge.source, edge.target)
    link(edge.target, edge.source)
  }

  const distances = new Map<string, number>([[rootId, 0]])
  const queue: Array<{ id: string; depth: number }> = [{ id: rootId, depth: 0 }]
  for (let i = 0; i < queue.length; i += 1) {
    const current = queue[i]!
    if (current.depth >= maxDepth) continue
    for (const neighbor of adjacency.get(current.id) ?? []) {
      if (!distances.has(neighbor)) {
        distances.set(neighbor, current.depth + 1)
        queue.push({ id: neighbor, depth: current.depth + 1 })
      }
    }
  }
  return distances
}

/**
 * Handles `GET /api/v1/workspaces/:wsId/graph`: RBAC-filtered, cursor-paginated Visual DKG
 * knowledge graph across all 15 entity types, typed relationships, and per-node sync telemetry.
 */
export async function handleWorkspaceGraphRoutes(ctx: RouteContext): Promise<boolean> {
  const { request, response, url, segments, principal, options } = ctx
  const isV1 = segments[0] === 'api' && segments[1] === 'v1'
  if (
    !isV1 ||
    segments[2] !== 'workspaces' ||
    !segments[3] ||
    segments[4] !== 'graph' ||
    segments.length !== 5 ||
    request.method !== 'GET'
  ) {
    return false
  }

  const wsId = segments[3]!
  const moduleIdParam = parseOptionalParam(url, 'moduleId')
  const projectIdParam = parseOptionalParam(url, 'projectId')
  const rawRootNodeId = parseOptionalParam(url, 'rootNodeId')
  const requestedDepth = parseDepthParam(url)
  const effectiveDepth = rawRootNodeId ? (requestedDepth ?? 2) : requestedDepth
  const entityTypesFilter = parseMultiEnumParam<GraphEntityType>(url, 'entityTypes', VALID_ENTITY_TYPE_SET)
  const memoryTierFilter = parseMultiEnumParam<GraphMemoryTier>(url, 'memoryTier', VALID_MEMORY_TIER_SET)
  const deliveryStateFilter = parseMultiEnumParam<GraphDeliveryState>(url, 'deliveryState', VALID_DELIVERY_STATE_SET)
  const authorIdFilter = parseOptionalParam(url, 'authorId')
  const fromParam = parseIsoParam(url, 'from')
  const toParam = parseIsoParam(url, 'to')
  if (fromParam && toParam && fromParam.ms > toParam.ms) {
    throw new ValidationError('from must not be after to')
  }
  const qFilter = parseOptionalParam(url, 'q')?.toLowerCase()
  const limit = parseLimitParam(url)
  const offset = parseCursorParam(parseOptionalParam(url, 'cursor'))

  const scope = ctx.resolveReadableScope
    ? await ctx.resolveReadableScope(wsId, moduleIdParam ?? null)
    : ({ ok: false } as const)
  if (!scope.ok) return true

  if (projectIdParam) {
    const project = await options.teams.getProject(projectIdParam)
    if (!project || project.workspaceId !== wsId) {
      sendProblem(response, 400, 'invalid_scope', 'Project does not belong to this workspace')
      return true
    }
    if (moduleIdParam) {
      const mod = await options.teams.getModule(moduleIdParam)
      if (!mod || mod.projectId !== projectIdParam) {
        sendProblem(response, 400, 'invalid_scope', 'Module does not belong to this project')
        return true
      }
    }
  }

  const allModules = await options.teams.listModulesForWorkspace(wsId)
  const moduleById = new Map(allModules.map((mod) => [mod.id, mod]))
  const allowedModuleSet = scope.allowedModuleIds ? new Set(scope.allowedModuleIds) : null

  const isModuleVisible = (candidateModuleId: string | null): boolean => {
    if (projectIdParam && candidateModuleId) {
      const mod = moduleById.get(candidateModuleId)
      if (!mod || mod.projectId !== projectIdParam) return false
    }
    if (scope.moduleId) {
      return candidateModuleId === scope.moduleId
    }
    if (allowedModuleSet !== null) {
      return candidateModuleId !== null && allowedModuleSet.has(candidateModuleId)
    }
    return true
  }

  const visibleModules = allModules.filter((mod) => isModuleVisible(mod.id))
  const visibleModuleSet = new Set(visibleModules.map((mod) => mod.id))
  const hasRestrictedScope = Boolean(scope.moduleId || allowedModuleSet !== null || projectIdParam)

  // Verify rootNodeId BEFORE RBAC filtering so restricted targets return 403 and missing targets return 404.
  const [
    visibleRawNodes,
    visibleDocs,
    visibleNotebooks,
    visibleWhiteboards,
    allWorkspaceLinks,
    members,
    moduleSubscriptions,
    receipts,
    manifests,
    workspaceAcks,
    memPeers,
    fedPeers,
    githubRepos,
    githubObjects
  ] = await Promise.all([
    options.store.list({
      workspaceId: wsId,
      moduleId: scope.moduleId,
      allowedModuleIds: scope.allowedModuleIds,
      limit: 5000
    }),
    options.documents
      ? options.documents.listDocuments({
          workspaceId: wsId,
          moduleId: scope.moduleId,
          allowedModuleIds: scope.allowedModuleIds,
          limit: 5000
        })
      : Promise.resolve([]),
    options.notebooks
      ? options.notebooks.listNotebooks(wsId, scope.moduleId, scope.allowedModuleIds)
      : Promise.resolve([]),
    options.whiteboards
      ? options.whiteboards.listWhiteboards(wsId, scope.moduleId, scope.allowedModuleIds)
      : Promise.resolve([]),
    options.store.workspaceLinks(wsId, 5000),
    options.teams.listMembers(wsId),
    options.teams.listModuleSubscriptions(wsId),
    options.memoryStore ? options.memoryStore.listReceipts(wsId, 5000) : Promise.resolve([]),
    options.memoryStore ? options.memoryStore.listManifests(wsId, undefined, 2000) : Promise.resolve([]),
    options.memoryStore ? options.memoryStore.listAcksForWorkspace(wsId, 5000) : Promise.resolve([]),
    options.memoryStore ? options.memoryStore.listPeers(wsId) : Promise.resolve([]),
    options.federation ? options.federation.listPeers(wsId) : Promise.resolve([]),
    options.github.listRepositories(wsId),
    options.github.listObjects(wsId)
  ])

  const receiptByNodeId = new Map<string, MemoryReceipt>()
  const receiptByRevisionId = new Map<string, MemoryReceipt>()
  for (const receipt of receipts) {
    if (!receiptByNodeId.has(receipt.nodeId)) {
      receiptByNodeId.set(receipt.nodeId, receipt)
    }
    if (receipt.revisionId && !receiptByRevisionId.has(receipt.revisionId)) {
      receiptByRevisionId.set(receipt.revisionId, receipt)
    }
  }
  const manifestByNodeId = new Map<string, ArchiveManifestRow>()
  const manifestByRevId = new Map<string, ArchiveManifestRow>()
  for (const manifest of manifests) {
    manifestByRevId.set(manifest.revisionId, manifest)
    if (!manifestByNodeId.has(manifest.nodeId)) {
      manifestByNodeId.set(manifest.nodeId, manifest)
    }
  }
  const acksByRevisionId = new Map<string, PeerAckRow[]>()
  for (const ack of workspaceAcks) {
    const existing = acksByRevisionId.get(ack.revisionId) ?? []
    existing.push(ack)
    acksByRevisionId.set(ack.revisionId, existing)
  }

  const swmTtlSeconds = getSwmTtlSeconds()
  const nowMs = Date.now()
  const rawNodeById = new Map(visibleRawNodes.map((n) => [n.id, n]))

  // Build shadow alias maps so documents/whiteboards don't duplicate underlying `nodes` rows.
  const idAlias = new Map<string, string>()
  const suppressedNodeIds = new Set<string>()
  for (const doc of visibleDocs) {
    if (projectIdParam && doc.projectId !== projectIdParam) continue
    if (!isModuleVisible(doc.moduleId)) continue
    if (doc.fileNodeId) {
      idAlias.set(doc.fileNodeId, doc.id)
      suppressedNodeIds.add(doc.fileNodeId)
    }
  }
  for (const wb of visibleWhiteboards) {
    if (projectIdParam && wb.projectId !== projectIdParam) continue
    if (!isModuleVisible(wb.moduleId)) continue
    idAlias.set(wb.id, wb.nodeId)
  }

  const canonicalId = (id: string): string => idAlias.get(id) ?? id
  const graphNodes = new Map<string, GraphNode>()
  const referencedActorIds = new Set<string>()
  const referencedPeerIds = new Set<string>()
  const ghRepoById = new Map(githubRepos.map((repo) => [repo.id, repo]))

  const addNode = (node: GraphNode) => {
    graphNodes.set(node.id, node)
    if (node.authorId) referencedActorIds.add(node.authorId)
    if (node.updatedBy) referencedActorIds.add(node.updatedBy)
    for (const peerId of receiptByNodeId.get(node.id)?.peerSet ?? []) {
      referencedPeerIds.add(peerId)
    }
    for (const ack of node.telemetry.peerAcks) {
      referencedPeerIds.add(ack.peerId)
    }
  }

  // 1. Modules
  for (const mod of visibleModules) {
    addNode({
      id: mod.id,
      entityType: 'module',
      workspaceId: wsId,
      projectId: mod.projectId,
      moduleId: mod.id,
      key: `module/${mod.slug}`,
      title: mod.name,
      status: 'active',
      authorId: null,
      updatedBy: null,
      createdAt: null,
      updatedAt: null,
      dkgRef: null,
      meta: { slug: mod.slug },
      telemetry: defaultTelemetry()
    })
  }

  // 2. Unified entity nodes (page, note, task, handoff, decision, github_issue, github_pull_request, whiteboard, fallback file/source/notebook)
  for (const node of visibleRawNodes) {
    if (projectIdParam && node.projectId !== projectIdParam) continue
    if (!isModuleVisible(node.moduleId)) continue
    if (suppressedNodeIds.has(node.id)) continue
    if (node.type === 'card' || node.type === 'message') continue

    const entityType = ENTITY_TYPE_ALIAS[node.type] ?? (VALID_ENTITY_TYPE_SET.has(node.type) ? (node.type as GraphEntityType) : null)
    if (!entityType) continue

    const telemetry = buildNodeTelemetry({
      candidateIds: [node.id],
      fallbackDkgRef: node.dkgRef,
      receiptByNodeId,
      manifestByNodeId,
      acksByRevisionId,
      swmTtlSeconds,
      nowMs
    })

    addNode({
      id: node.id,
      entityType,
      workspaceId: node.workspaceId,
      projectId: node.projectId,
      moduleId: node.moduleId,
      key: node.key,
      title: node.title || node.key,
      status: node.status,
      authorId: node.createdBy,
      updatedBy: node.updatedBy,
      createdAt: node.createdAt,
      updatedAt: node.updatedAt,
      dkgRef: telemetry.dkgRef,
      meta: { ...node.meta, version: node.version },
      telemetry
    })
    if (node.leaseOwner) referencedActorIds.add(node.leaseOwner)
    for (const assignee of collectStringRefs(node.meta.assignee ?? node.meta.assigneePrincipalId ?? node.meta.toPrincipalId)) {
      referencedActorIds.add(assignee)
    }
  }

  // 3. Unprojected GitHub objects (if any exist without an explicit nodes row)
  const projectedGhKeys = new Set(
    visibleRawNodes
      .filter((n) => n.type === 'github_issue' || n.type === 'github_pull_request')
      .map((n) => n.key)
  )
  for (const obj of githubObjects) {
    const repo = ghRepoById.get(obj.repoId)
    if (!repo || repo.workspaceId !== wsId || !isModuleVisible(repo.moduleId)) continue
    const key = `github/${repo.fullName}#${obj.number}`
    if (projectedGhKeys.has(key)) continue
    const entityType: GraphEntityType = obj.kind === 'issue' ? 'github_issue' : 'github_pull_request'
    addNode({
      id: obj.id,
      entityType,
      workspaceId: wsId,
      projectId: repo.moduleId ? (moduleById.get(repo.moduleId)?.projectId ?? null) : null,
      moduleId: repo.moduleId,
      key,
      title: obj.title || key,
      status: obj.state,
      authorId: null,
      updatedBy: null,
      createdAt: obj.createdAt,
      updatedAt: obj.updatedAt,
      dkgRef: null,
      meta: { repoId: repo.id, fullName: repo.fullName, number: obj.number, checks: obj.checks, reviewState: obj.reviewState },
      telemetry: defaultTelemetry()
    })
  }

  // 4. Documents (unified with fileNodeId)
  const visibleDocRows = visibleDocs.filter(
    (doc) => (!projectIdParam || doc.projectId === projectIdParam) && isModuleVisible(doc.moduleId)
  )
  const docExtractionsList = options.documents
    ? await Promise.all(
        visibleDocRows.map((doc) =>
          options.documents!.listExtractions({
            workspaceId: wsId,
            documentId: doc.id,
            moduleId: scope.moduleId,
            allowedModuleIds: scope.allowedModuleIds
          })
        )
      )
    : []

  for (const doc of visibleDocRows) {
    const shadowNode = doc.fileNodeId ? rawNodeById.get(doc.fileNodeId) : undefined
    const candidateIds = doc.fileNodeId ? [doc.fileNodeId, doc.id] : [doc.id]
    const telemetry = buildNodeTelemetry({
      candidateIds,
      fallbackDkgRef: shadowNode?.dkgRef ?? null,
      receiptByNodeId,
      manifestByNodeId,
      acksByRevisionId,
      swmTtlSeconds,
      nowMs
    })
    for (const candidateId of candidateIds) {
      for (const peerId of receiptByNodeId.get(candidateId)?.peerSet ?? []) {
        referencedPeerIds.add(peerId)
      }
    }
    addNode({
      id: doc.id,
      entityType: 'document',
      workspaceId: doc.workspaceId,
      projectId: doc.projectId,
      moduleId: doc.moduleId,
      key: `${doc.folderPath.replace(/\/$/, '')}/${doc.filename}`,
      title: doc.title || doc.filename,
      status: doc.extractionStatus,
      authorId: doc.createdBy,
      updatedBy: doc.updatedBy,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      dkgRef: telemetry.dkgRef,
      meta: {
        filename: doc.filename,
        mimeType: doc.mimeType,
        currentVersion: doc.currentVersion,
        fileNodeId: doc.fileNodeId
      },
      telemetry
    })
  }

  // 5. Notebooks & Notebook Sources (and notebook notes)
  const visibleNotebookRows = visibleNotebooks.filter(
    (nb) => (!projectIdParam || nb.projectId === projectIdParam) && isModuleVisible(nb.moduleId)
  )
  const notebookDetails = options.notebooks
    ? await Promise.all(
        visibleNotebookRows.map(async (nb) => ({
          notebook: nb,
          sources: await options.notebooks!.listSources(nb.id),
          notes: await options.notebooks!.listNotes(nb.id)
        }))
      )
    : []

  for (const { notebook, sources } of notebookDetails) {
    const telemetry = buildNodeTelemetry({
      candidateIds: [notebook.id],
      fallbackDkgRef: null,
      receiptByNodeId,
      manifestByNodeId,
      acksByRevisionId,
      swmTtlSeconds,
      nowMs
    })
    addNode({
      id: notebook.id,
      entityType: 'notebook',
      workspaceId: notebook.workspaceId,
      projectId: notebook.projectId,
      moduleId: notebook.moduleId,
      key: `notebook/${notebook.id}`,
      title: notebook.title,
      status: 'active',
      authorId: notebook.createdBy,
      updatedBy: notebook.createdBy,
      createdAt: notebook.createdAt,
      updatedAt: notebook.updatedAt,
      dkgRef: telemetry.dkgRef,
      meta: {},
      telemetry
    })

    for (const src of sources) {
      const telemetrySrc = buildNodeTelemetry({
        candidateIds: src.sourceNodeId ? [src.id, src.sourceNodeId] : [src.id],
        fallbackDkgRef: src.dkgUal,
        receiptByNodeId,
        manifestByNodeId,
        acksByRevisionId,
        swmTtlSeconds,
        nowMs
      })
      addNode({
        id: src.id,
        entityType: 'notebook_source',
        workspaceId: src.workspaceId,
        projectId: notebook.projectId,
        moduleId: notebook.moduleId,
        key: `notebook/${notebook.id}/source/${src.id}`,
        title: src.title,
        status: src.syncStatus,
        authorId: src.createdBy,
        updatedBy: src.createdBy,
        createdAt: src.createdAt,
        updatedAt: src.updatedAt,
        dkgRef: telemetrySrc.dkgRef,
        meta: {
          notebookId: notebook.id,
          sourceType: src.sourceType,
          sourceNodeId: src.sourceNodeId,
          isSelected: src.isSelected
        },
        telemetry: telemetrySrc
      })
    }
  }

  // 6. Whiteboards (already represented via `nodes`, load cards for edges)
  const visibleWhiteboardRows = visibleWhiteboards.filter(
    (wb) => (!projectIdParam || wb.projectId === projectIdParam) && isModuleVisible(wb.moduleId)
  )
  const whiteboardCardsList = options.whiteboards
    ? await Promise.all(
        visibleWhiteboardRows.map(async (wb) => ({
          whiteboard: wb,
          cards: await options.whiteboards!.listCards(wb.id)
        }))
      )
    : []

  // 7. Knowledge Assets (ONLY for visible backing nodes so restricted modules never leak)
  const kaEdges: Array<{ source: string; target: string; relation: string; meta?: Record<string, unknown> }> = []
  for (const manifest of manifests) {
    const ownerCanonicalId = canonicalId(manifest.nodeId)
    const ownerNode = graphNodes.get(ownerCanonicalId)
    if (!ownerNode) continue
    const kaId = `ka:${manifest.revisionId}`
    const telemetry = buildNodeTelemetry({
      candidateIds: [manifest.nodeId, ownerCanonicalId],
      fallbackDkgRef: manifest.dkgRef,
      receiptByNodeId,
      manifestByNodeId,
      acksByRevisionId,
      swmTtlSeconds,
      nowMs,
      explicitManifest: manifest,
      explicitReceipt: receiptByRevisionId.get(manifest.revisionId) ?? null
    })
    addNode({
      id: kaId,
      entityType: 'knowledge_asset',
      workspaceId: manifest.workspaceId,
      projectId: ownerNode.projectId,
      moduleId: ownerNode.moduleId,
      key: manifest.dkgRef ?? `ka/${manifest.revisionId}`,
      title: `${ownerNode.title} (${manifest.state})`,
      status: manifest.state,
      authorId: ownerNode.authorId,
      updatedBy: ownerNode.updatedBy,
      createdAt: manifest.createdAt,
      updatedAt: manifest.confirmedAt ?? manifest.createdAt,
      dkgRef: manifest.dkgRef,
      meta: {
        revisionId: manifest.revisionId,
        targetNodeId: ownerCanonicalId,
        contentHash: manifest.contentHash
      },
      telemetry
    })
    kaEdges.push({
      source: ownerCanonicalId,
      target: kaId,
      relation: 'published_as_ka',
      meta: { state: manifest.state }
    })
  }

  // 8. Actors (deduplicated members; restricted callers only see members for visible modules or referenced actors)
  const memberByPrincipal = new Map<
    string,
    { principalId: string; displayName: string; kind: 'human' | 'agent' | 'system'; roles: string[]; moduleIds: (string | null)[] }
  >()
  for (const member of members) {
    const existing = memberByPrincipal.get(member.principalId)
    if (!existing) {
      memberByPrincipal.set(member.principalId, {
        principalId: member.principalId,
        displayName: member.displayName,
        kind: member.kind,
        roles: [member.role],
        moduleIds: [member.moduleId]
      })
    } else {
      if (!existing.roles.includes(member.role)) existing.roles.push(member.role)
      existing.moduleIds.push(member.moduleId)
    }
  }
  for (const actor of memberByPrincipal.values()) {
    const scopedToVisibleMod = actor.moduleIds.some((mid) => mid !== null && visibleModuleSet.has(mid))
    const isVisibleActor = !hasRestrictedScope || scopedToVisibleMod || referencedActorIds.has(actor.principalId)
    if (!isVisibleActor) continue
    const actorModuleId = actor.moduleIds.find((mid) => mid !== null && visibleModuleSet.has(mid)) ?? null
    graphNodes.set(actor.principalId, {
      id: actor.principalId,
      entityType: 'actor',
      workspaceId: wsId,
      projectId: actorModuleId ? (moduleById.get(actorModuleId)?.projectId ?? null) : null,
      moduleId: actorModuleId,
      key: `actor/${actor.principalId}`,
      title: actor.displayName,
      status: 'active',
      authorId: null,
      updatedBy: null,
      createdAt: null,
      updatedAt: null,
      dkgRef: null,
      meta: { kind: actor.kind, roles: actor.roles },
      telemetry: defaultTelemetry()
    })
  }

  // 9. Peers (memory peers + federation peers)
  const fedPeerByPeerId = new Map<string, FederationPeerRow>(fedPeers.map((p) => [p.peerId, p]))
  const memPeerByPeerId = new Map<string, PeerRow>(memPeers.map((p) => [p.id, p]))
  const allPeerIds = new Set<string>([...fedPeerByPeerId.keys(), ...memPeerByPeerId.keys()])
  for (const peerId of allPeerIds) {
    const isVisiblePeer = !hasRestrictedScope || referencedPeerIds.has(peerId)
    if (!isVisiblePeer) continue
    const fp = fedPeerByPeerId.get(peerId)
    const mp = memPeerByPeerId.get(peerId)
    graphNodes.set(`peer:${peerId}`, {
      id: `peer:${peerId}`,
      entityType: 'peer',
      workspaceId: wsId,
      projectId: null,
      moduleId: null,
      key: `peer/${peerId}`,
      title: fp?.displayName || mp?.displayName || peerId,
      status: fp?.status ?? mp?.status ?? 'active',
      authorId: null,
      updatedBy: null,
      createdAt: fp?.createdAt ?? mp?.createdAt ?? null,
      updatedAt: fp?.lastSyncedAt ?? fp?.updatedAt ?? mp?.rotatedAt ?? mp?.createdAt ?? null,
      dkgRef: null,
      meta: {
        peerId,
        mode: fp?.mode ?? 'memory',
        syncCursor: fp?.syncCursor ?? null,
        lastBundleDigest: fp?.lastBundleDigest ?? null
      },
      telemetry: defaultTelemetry()
    })
  }

  // Validate rootNodeId BEFORE building subgraph (returns 403 on restricted existing root, 404 on missing root).
  let resolvedRootId: string | null = null
  if (rawRootNodeId) {
    const normalizedRoot = canonicalId(rawRootNodeId)
    if (graphNodes.has(normalizedRoot)) {
      resolvedRootId = normalizedRoot
    } else if (graphNodes.has(`peer:${rawRootNodeId}`)) {
      resolvedRootId = `peer:${rawRootNodeId}`
    } else if (graphNodes.has(`ka:${rawRootNodeId}`)) {
      resolvedRootId = `ka:${rawRootNodeId}`
    } else {
      let existingRestrictedModuleId: string | null | undefined
      const rawNode = await options.store.get(rawRootNodeId)
      if (rawNode && rawNode.workspaceId === wsId) {
        existingRestrictedModuleId = rawNode.moduleId
      }
      if (existingRestrictedModuleId === undefined && options.documents) {
        const doc = await options.documents.getDocument(rawRootNodeId)
        if (doc && doc.workspaceId === wsId) existingRestrictedModuleId = doc.moduleId
      }
      if (existingRestrictedModuleId === undefined && options.notebooks) {
        const nb = await options.notebooks.getNotebook(rawRootNodeId)
        if (nb && nb.workspaceId === wsId) existingRestrictedModuleId = nb.moduleId
      }
      if (existingRestrictedModuleId === undefined && options.whiteboards) {
        const wb = await options.whiteboards.getWhiteboard(rawRootNodeId)
        if (wb && wb.workspaceId === wsId) existingRestrictedModuleId = wb.moduleId
      }
      if (existingRestrictedModuleId === undefined && moduleById.has(rawRootNodeId)) {
        existingRestrictedModuleId = rawRootNodeId
      }
      if (existingRestrictedModuleId === undefined && manifestByRevId.has(rawRootNodeId.replace(/^ka:/, ''))) {
        const man = manifestByRevId.get(rawRootNodeId.replace(/^ka:/, ''))!
        const owner = await options.store.get(man.nodeId)
        if (owner && owner.workspaceId === wsId) {
          existingRestrictedModuleId = owner.moduleId
        }
      }
      if (existingRestrictedModuleId !== undefined) {
        if (!principal) {
          sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
          return true
        }
        const canReadRoot =
          isModuleVisible(existingRestrictedModuleId) &&
          (await authorize(options.identity, principal.id, 'read', {
            workspaceId: wsId,
            moduleId: existingRestrictedModuleId
          }))
        if (!canReadRoot) {
          sendProblem(response, 403, 'forbidden', 'Requires read access to rootNodeId module')
          return true
        }
      }
      sendProblem(response, 404, 'not_found', 'Root node not found')
      return true
    }
  }

  // Build deduplicated visible edges (both endpoints strictly present in `graphNodes`).
  const allEdges: GraphEdge[] = []
  const edgeKeys = new Set<string>()
  const addEdge = (sourceRaw: string, targetRaw: string, relation: string, meta?: Record<string, unknown>) => {
    const source = canonicalId(sourceRaw)
    const target = canonicalId(targetRaw)
    if (source === target) return
    if (!graphNodes.has(source) || !graphNodes.has(target)) return
    const key = `${source}|${target}|${relation}`
    if (edgeKeys.has(key)) return
    edgeKeys.add(key)
    allEdges.push({
      id: `${relation}:${source}->${target}`,
      source,
      target,
      relation,
      ...(meta ? { meta } : {})
    })
  }

  for (const node of graphNodes.values()) {
    if (node.moduleId && node.entityType !== 'module') {
      addEdge(node.id, node.moduleId, 'parent')
    }
    if (node.entityType === 'task' || node.entityType === 'handoff' || node.entityType === 'github_issue' || node.entityType === 'github_pull_request') {
      const raw = rawNodeById.get(node.id)
      if (raw?.leaseOwner) {
        addEdge(node.id, raw.leaseOwner, 'assigned_to')
      }
      for (const ref of collectStringRefs(node.meta.assignee ?? node.meta.assigneePrincipalId ?? node.meta.toPrincipalId)) {
        addEdge(node.id, ref, 'assigned_to')
      }
      for (const dep of collectStringRefs(node.meta.dependsOn ?? node.meta.blockedBy)) {
        addEdge(node.id, dep, 'depends_on')
      }
    }
    if (node.entityType === 'handoff') {
      for (const ref of collectStringRefs(node.meta.taskId ?? node.meta.fromNodeId ?? node.meta.targetNodeId)) {
        addEdge(node.id, ref, 'references')
      }
    }
    for (const peerAck of node.telemetry.peerAcks) {
      addEdge(node.id, `peer:${peerAck.peerId}`, 'replicated_to', { verified: peerAck.verified })
    }
    for (const peerId of receiptByNodeId.get(node.id)?.peerSet ?? []) {
      addEdge(node.id, `peer:${peerId}`, 'replicated_to')
    }
    if (typeof node.meta.fileNodeId === 'string') {
      for (const peerId of receiptByNodeId.get(node.meta.fileNodeId)?.peerSet ?? []) {
        addEdge(node.id, `peer:${peerId}`, 'replicated_to')
      }
    }
    const fedSourcePeer = typeof node.meta.federationSourcePeer === 'string' ? node.meta.federationSourcePeer : null
    if (fedSourcePeer) {
      addEdge(`peer:${fedSourcePeer}`, node.id, 'replicated_to')
    }
  }

  for (const sub of moduleSubscriptions) {
    addEdge(sub.downstreamModuleId, sub.upstreamModuleId, 'depends_on')
  }

  for (const link of allWorkspaceLinks) {
    addEdge(link.fromNodeId, link.toNodeId, link.relation, Object.keys(link.meta).length > 0 ? { ...link.meta } : undefined)
  }

  for (const extractionGroup of docExtractionsList) {
    for (const ext of extractionGroup) {
      if (ext.promotedNodeId) {
        addEdge(ext.promotedNodeId, ext.documentId, 'derived_from', { extractionId: ext.id })
      }
    }
  }

  for (const { notebook, sources, notes } of notebookDetails) {
    for (const src of sources) {
      addEdge(notebook.id, src.id, 'references')
      if (src.sourceNodeId) {
        addEdge(src.id, src.sourceNodeId, 'derived_from')
      }
    }
    for (const nbNote of notes) {
      if (nbNote.noteNodeId) {
        addEdge(nbNote.noteNodeId, notebook.id, 'derived_from')
        if (nbNote.promotedSourceId) {
          addEdge(nbNote.promotedSourceId, nbNote.noteNodeId, 'derived_from')
        }
      }
    }
  }

  for (const { whiteboard, cards } of whiteboardCardsList) {
    for (const card of cards) {
      addEdge(whiteboard.nodeId, card.cardNodeId, 'references')
      if (card.refNodeId) {
        addEdge(whiteboard.nodeId, card.refNodeId, 'references', { label: card.label })
      }
    }
  }

  for (const edge of kaEdges) {
    addEdge(edge.source, edge.target, edge.relation, edge.meta)
  }

  // Contextual subgraph selection when rootNodeId is requested
  const bfsDistances = resolvedRootId ? runBfsSubgraph(resolvedRootId, effectiveDepth ?? 2, allEdges) : null

  const candidateNodes: GraphNode[] = []
  for (const node of graphNodes.values()) {
    if (bfsDistances && !bfsDistances.has(node.id)) continue
    if (entityTypesFilter && !entityTypesFilter.has(node.entityType)) continue
    if (memoryTierFilter && !memoryTierFilter.has(node.telemetry.memoryTier)) continue
    if (deliveryStateFilter && !deliveryStateFilter.has(node.telemetry.deliveryState)) continue
    if (authorIdFilter && node.authorId !== authorIdFilter && node.updatedBy !== authorIdFilter) continue

    if (fromParam || toParam) {
      const tsRaw = node.updatedAt ?? node.createdAt
      if (!tsRaw) continue
      const tsMs = Date.parse(tsRaw)
      if (Number.isNaN(tsMs)) continue
      if (fromParam && tsMs < fromParam.ms) continue
      if (toParam && tsMs > toParam.ms) continue
    }

    if (qFilter) {
      const haystack = `${node.title}\n${node.key}\n${node.id}\n${node.dkgRef ?? ''}`.toLowerCase()
      if (!haystack.includes(qFilter)) continue
    }

    candidateNodes.push(node)
  }

  candidateNodes.sort((a, b) => {
    if (bfsDistances) {
      const da = bfsDistances.get(a.id) ?? Number.MAX_SAFE_INTEGER
      const db = bfsDistances.get(b.id) ?? Number.MAX_SAFE_INTEGER
      if (da !== db) return da - db
    }
    const timeCmp = (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')
    if (timeCmp !== 0) return timeCmp
    return a.id.localeCompare(b.id)
  })

  const filteredNodeIds = new Set(candidateNodes.map((n) => n.id))
  const eligibleEdges = allEdges.filter((edge) => filteredNodeIds.has(edge.source) && filteredNodeIds.has(edge.target))

  const pagedNodes = candidateNodes.slice(offset, offset + limit)
  const pagedNodeIds = new Set(pagedNodes.map((n) => n.id))
  const pagedEdges = eligibleEdges.filter((edge) => pagedNodeIds.has(edge.source) && pagedNodeIds.has(edge.target))

  const hasMore = offset + pagedNodes.length < candidateNodes.length
  const nextCursor = hasMore ? encodeCursor(offset + pagedNodes.length) : null

  const countsByType: Record<string, number> = {}
  const countsByTier: Record<GraphMemoryTier, number> = { local: 0, wm: 0, swm: 0, archive: 0 }
  const countsByDelivery: Record<GraphDeliveryState, number> = {
    LOCAL_ONLY: 0,
    QUEUED_FOR_PEER: 0,
    DELIVERED_ACKED: 0,
    FAILED_RETRY: 0
  }
  let ttlWarnings = 0

  for (const node of candidateNodes) {
    countsByType[node.entityType] = (countsByType[node.entityType] ?? 0) + 1
    countsByTier[node.telemetry.memoryTier] += 1
    countsByDelivery[node.telemetry.deliveryState] += 1
    if (node.telemetry.ttlWarning) ttlWarnings += 1
  }

  const payload: WorkspaceGraphResponse = {
    workspaceId: wsId,
    rootNodeId: resolvedRootId,
    depth: resolvedRootId ? (effectiveDepth ?? 2) : null,
    nodes: pagedNodes,
    edges: pagedEdges,
    totalNodes: candidateNodes.length,
    totalEdges: eligibleEdges.length,
    limit,
    cursor: url.searchParams.get('cursor'),
    nextCursor,
    hasMore,
    counts: {
      byEntityType: countsByType,
      byMemoryTier: countsByTier,
      byDeliveryState: countsByDelivery,
      ttlWarnings
    }
  }

  sendJson(response, 200, payload)
  return true
}
