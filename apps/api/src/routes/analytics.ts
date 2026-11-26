// SPDX-License-Identifier: GPL-3.0-or-later
import { authorize } from '@opendkg/identity'
import type { LedgerEventRow } from '@opendkg/db'
import type { NodeEnvelope } from '@opendkg/shared'
import { sendJson, sendProblem, type RouteContext } from '../http.js'

interface PrincipalMeta {
  id: string
  displayName: string
  kind: 'human' | 'agent' | 'system'
  role: string
}

type MemoryTier = 'local' | 'wm' | 'swm' | 'archive'

function eventCategory(type: string): 'creates' | 'updates' | 'reverts' | 'links' | 'github' | 'dkg' | 'other' {
  if (type === 'node.created') return 'creates'
  if (type === 'node.updated') return 'updates'
  if (type === 'node.reverted' || type === 'ledger.rollback_group') return 'reverts'
  if (type === 'node.linked') return 'links'
  if (type.startsWith('github.')) return 'github'
  if (type.startsWith('dkg.')) return 'dkg'
  return 'other'
}

function summarizeEvent(evt: LedgerEventRow, actorName: string): string {
  const target = evt.nodeTitle || evt.nodeKey || (typeof evt.payload.repoFullName === 'string' ? evt.payload.repoFullName : '')
  switch (evt.type) {
    case 'node.created':
      return `${actorName} created ${evt.nodeType ?? 'item'} "${target || 'untitled'}"`
    case 'node.updated': {
      const ver = typeof evt.payload.version === 'number' ? ` (v${evt.payload.version})` : ''
      return `${actorName} updated "${target || 'item'}"${ver}`
    }
    case 'node.reverted':
      return `${actorName} reverted "${target || 'item'}"`
    case 'node.deleted':
      return `${actorName} removed "${target || 'item'}"`
    case 'node.linked':
      return `${actorName} linked "${target || 'node'}" (${String(evt.payload.relation ?? 'references')})`
    case 'ledger.rollback_group':
      return `${actorName} ran grouped rollback`
    case 'github.webhook_received': {
      const ghEvent = typeof evt.payload.event === 'string' ? evt.payload.event : 'webhook'
      const num = typeof evt.payload.number === 'number' ? `#${evt.payload.number}` : ''
      return `${actorName} received GitHub ${ghEvent} ${target} ${num}`.trim()
    }
    case 'github.agent_assigned':
      return `${actorName} assigned agent to #${String(evt.payload.number ?? '')}`
    case 'github.decision_captured':
      return `${actorName} captured decision from #${String(evt.payload.number ?? '')}`
    case 'dkg.program_executed':
      return `${actorName} ran WASM Graph Computer (${String(evt.payload.verdict ?? 'checked')})`
    case 'dkg.projection_ingested':
      return `${actorName} projected ${String(evt.payload.mountPath ?? target)}`
    default:
      return `${actorName} · ${evt.type}${target ? ` · ${target}` : ''}`
  }
}

function buildDayList(days: number, now = new Date()): string[] {
  const list: string[] = []
  const baseUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  for (let i = days - 1; i >= 0; i -= 1) {
    list.push(new Date(baseUtc - i * 86_400_000).toISOString().slice(0, 10))
  }
  return list
}

function clampDays(raw: string | null): number {
  if (!raw) return 30
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return 30
  return Math.max(1, Math.min(90, Math.floor(parsed)))
}

/**
 * Handles `GET /api/v1/analytics/workspace`: aggregates contributor timelines,
 * daily activity breakdowns, DKG memory tier distribution, and the visual
 * actor-to-knowledge graph for the workspace.
 */
export async function handleAnalyticsRoutes(ctx: RouteContext): Promise<boolean> {
  const { request, response, url, segments, principal, options, denied } = ctx
  const isV1 = segments[0] === 'api' && segments[1] === 'v1'
  if (
    !isV1 ||
    segments[2] !== 'analytics' ||
    segments[3] !== 'workspace' ||
    segments.length !== 4 ||
    request.method !== 'GET'
  ) {
    return false
  }

  const workspaceId = url.searchParams.get('workspaceId')
  if (!workspaceId) {
    sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
    return true
  }

  const requestedModuleId = url.searchParams.get('moduleId') || undefined
  let allowedModuleIds: string[] | undefined
  if (requestedModuleId) {
    if (await denied('read', workspaceId, requestedModuleId)) return true
  } else {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }
    const workspaceWide = await authorize(options.identity, principal.id, 'read', {
      workspaceId,
      moduleId: null
    })
    if (!workspaceWide) {
      const mods = await options.teams.listModulesForWorkspace(workspaceId)
      const allowed: string[] = []
      for (const mod of mods) {
        if (await authorize(options.identity, principal.id, 'read', { workspaceId, moduleId: mod.id })) {
          allowed.push(mod.id)
        }
      }
      if (allowed.length === 0) {
        sendProblem(response, 403, 'forbidden', 'Requires read in this workspace')
        return true
      }
      allowedModuleIds = allowed
    }
  }

  const days = clampDays(url.searchParams.get('days'))
  const [nodes, links, rawEvents, members, modules, receipts, manifests, chain] = await Promise.all([
    options.store.list({
      workspaceId,
      moduleId: requestedModuleId,
      allowedModuleIds,
      limit: 300
    }),
    options.store.workspaceLinks(workspaceId, 500),
    options.ledger.events({
      workspaceId,
      moduleId: requestedModuleId,
      limit: 300
    }),
    options.teams.listMembers(workspaceId),
    options.teams.listModulesForWorkspace(workspaceId),
    options.memoryStore ? options.memoryStore.listReceipts(workspaceId, 300) : Promise.resolve([]),
    options.memoryStore ? options.memoryStore.listManifests(workspaceId, undefined, 300) : Promise.resolve([]),
    options.ledger.verifyChain(workspaceId)
  ])

  const visibleNodeIds = new Set(nodes.map((n) => n.id))
  const allowedModuleSet = allowedModuleIds ? new Set(allowedModuleIds) : null
  const events = allowedModuleSet
    ? rawEvents.filter(
        (evt) =>
          (evt.nodeId !== null && visibleNodeIds.has(evt.nodeId)) ||
          (evt.moduleId !== null && allowedModuleSet.has(evt.moduleId))
      )
    : rawEvents

  const visibleLinks = links.filter((link) => visibleNodeIds.has(link.fromNodeId) && visibleNodeIds.has(link.toNodeId))

  const principalMap = new Map<string, PrincipalMeta>()
  for (const m of members) {
    if (!principalMap.has(m.principalId)) {
      principalMap.set(m.principalId, {
        id: m.principalId,
        displayName: m.displayName,
        kind: m.kind,
        role: m.role
      })
    }
  }

  const missingPrincipalIds = new Set<string>()
  for (const evt of events) {
    if (!principalMap.has(evt.principalId)) missingPrincipalIds.add(evt.principalId)
  }
  for (const node of nodes) {
    if (!principalMap.has(node.createdBy)) missingPrincipalIds.add(node.createdBy)
    if (!principalMap.has(node.updatedBy)) missingPrincipalIds.add(node.updatedBy)
  }
  for (const pid of missingPrincipalIds) {
    const found = await options.identity.getPrincipal(pid)
    principalMap.set(pid, {
      id: pid,
      displayName: found?.displayName ?? pid.slice(0, 10),
      kind: found?.kind ?? 'system',
      role: found?.kind === 'system' ? 'system' : 'member'
    })
  }

  // Memory tier resolution per node
  const nodeTier = new Map<string, MemoryTier>()
  const confirmedManifestNodes = new Set(
    manifests.filter((m) => m.state === 'CONFIRMED').map((m) => m.nodeId)
  )
  const failedReceiptNodes = new Set(
    receipts.filter((r) => r.localState === 'failed' || r.deliveryState === 'FAILED_RETRY').map((r) => r.nodeId)
  )
  const tierRank: Record<MemoryTier, number> = { local: 0, wm: 1, swm: 2, archive: 3 }
  for (const r of receipts) {
    const prev = nodeTier.get(r.nodeId) ?? 'local'
    const candidate: MemoryTier = r.tier === 'archive' ? 'archive' : r.tier === 'swm' ? 'swm' : 'wm'
    if (tierRank[candidate] > tierRank[prev]) {
      nodeTier.set(r.nodeId, candidate)
    }
  }
  for (const node of nodes) {
    if (node.dkgRef || confirmedManifestNodes.has(node.id)) {
      nodeTier.set(node.id, 'archive')
    } else if (!nodeTier.has(node.id)) {
      nodeTier.set(node.id, 'local')
    }
  }

  const memoryTiers = { localOnly: 0, wm: 0, swm: 0, archiveConfirmed: 0, failed: 0 }
  for (const node of nodes) {
    const tier = nodeTier.get(node.id) ?? 'local'
    if (tier === 'archive') memoryTiers.archiveConfirmed += 1
    else if (tier === 'swm') memoryTiers.swm += 1
    else if (tier === 'wm') memoryTiers.wm += 1
    else memoryTiers.localOnly += 1
    if (failedReceiptNodes.has(node.id)) memoryTiers.failed += 1
  }

  // Daily activity series
  const dayKeys = buildDayList(days)
  const dailyMap = new Map(
    dayKeys.map((date) => [
      date,
      {
        date,
        total: 0,
        human: 0,
        agent: 0,
        system: 0,
        creates: 0,
        updates: 0,
        reverts: 0,
        links: 0,
        github: 0,
        dkg: 0
      }
    ])
  )

  const eventTypeCounts = new Map<string, number>()
  const contributorAcc = new Map<
    string,
    {
      principalId: string
      displayName: string
      kind: 'human' | 'agent' | 'system'
      role: string
      totalEvents: number
      creates: number
      updates: number
      reverts: number
      githubEvents: number
      dkgEvents: number
      firstActiveAt: string
      lastActiveAt: string
      actions: {
        seq: number
        id: string
        type: string
        nodeId: string | null
        nodeTitle: string | null
        nodeType: string | null
        createdAt: string
      }[]
    }
  >()

  for (const [pid, meta] of principalMap.entries()) {
    contributorAcc.set(pid, {
      principalId: pid,
      displayName: meta.displayName,
      kind: meta.kind,
      role: meta.role,
      totalEvents: 0,
      creates: 0,
      updates: 0,
      reverts: 0,
      githubEvents: 0,
      dkgEvents: 0,
      firstActiveAt: '',
      lastActiveAt: '',
      actions: []
    })
  }

  const eventsAsc = [...events].sort((a, b) => a.seq - b.seq)
  const nodeActivityCounts = new Map<string, number>()

  for (const evt of eventsAsc) {
    eventTypeCounts.set(evt.type, (eventTypeCounts.get(evt.type) ?? 0) + 1)
    if (evt.nodeId) {
      nodeActivityCounts.set(evt.nodeId, (nodeActivityCounts.get(evt.nodeId) ?? 0) + 1)
    }

    const actor = principalMap.get(evt.principalId) ?? {
      id: evt.principalId,
      displayName: evt.principalId.slice(0, 10),
      kind: 'system' as const,
      role: 'member'
    }
    const cat = eventCategory(evt.type)
    const dayKey = evt.createdAt.slice(0, 10)
    const dayBucket = dailyMap.get(dayKey)
    if (dayBucket) {
      dayBucket.total += 1
      dayBucket[actor.kind] += 1
      if (cat !== 'other') dayBucket[cat] += 1
    }

    const contrib = contributorAcc.get(evt.principalId)
    if (contrib) {
      contrib.totalEvents += 1
      if (cat === 'creates') contrib.creates += 1
      if (cat === 'updates') contrib.updates += 1
      if (cat === 'reverts') contrib.reverts += 1
      if (cat === 'github') contrib.githubEvents += 1
      if (cat === 'dkg') contrib.dkgEvents += 1
      if (!contrib.firstActiveAt || evt.createdAt < contrib.firstActiveAt) {
        contrib.firstActiveAt = evt.createdAt
      }
      if (!contrib.lastActiveAt || evt.createdAt > contrib.lastActiveAt) {
        contrib.lastActiveAt = evt.createdAt
      }
      contrib.actions.push({
        seq: evt.seq,
        id: evt.id,
        type: evt.type,
        nodeId: evt.nodeId,
        nodeTitle: evt.nodeTitle,
        nodeType: evt.nodeType,
        createdAt: evt.createdAt
      })
    }
  }

  const contributors = [...contributorAcc.values()]
    .map((c) => ({ ...c, actions: c.actions.slice(-40).reverse() }))
    .sort((a, b) => b.totalEvents - a.totalEvents || a.displayName.localeCompare(b.displayName))

  // Node type breakdown
  const nodeTypeMap = new Map<string, { type: string; count: number; verified: number }>()
  for (const node of nodes) {
    const entry = nodeTypeMap.get(node.type) ?? { type: node.type, count: 0, verified: 0 }
    entry.count += 1
    if ((nodeTier.get(node.id) ?? 'local') === 'archive') entry.verified += 1
    nodeTypeMap.set(node.type, entry)
  }

  // Module breakdown
  const moduleBreakdown = modules.map((mod) => ({
    moduleId: mod.id,
    moduleName: mod.name,
    nodeCount: nodes.filter((n) => n.moduleId === mod.id).length,
    eventCount: eventsAsc.filter((e) => e.moduleId === mod.id).length
  }))

  // Graph nodes & edges
  const nodeById = new Map<string, NodeEnvelope>(nodes.map((n) => [n.id, n]))
  const actorGraphNodes = contributors
    .filter((c) => c.totalEvents > 0 || nodes.some((n) => n.createdBy === c.principalId))
    .map((c) => ({
      id: `actor:${c.principalId}`,
      rawId: c.principalId,
      category: 'actor' as const,
      kind: 'actor',
      actorKind: c.kind,
      label: c.displayName,
      subtitle: `${c.kind} · ${c.role}`,
      activityCount: c.totalEvents,
      firstSeenAt: c.firstActiveAt,
      lastActiveAt: c.lastActiveAt
    }))

  const entityGraphNodes = nodes.map((n) => ({
    id: n.id,
    rawId: n.id,
    category: 'entity' as const,
    kind: n.type,
    label: n.title || n.key,
    subtitle: n.key,
    status: n.status,
    version: n.version,
    moduleId: n.moduleId,
    memoryTier: nodeTier.get(n.id) ?? 'local',
    dkgRef: n.dkgRef,
    activityCount: Math.max(1, nodeActivityCounts.get(n.id) ?? 1),
    firstSeenAt: n.createdAt,
    lastActiveAt: n.updatedAt
  }))

  const activityEdgeMap = new Map<
    string,
    {
      id: string
      source: string
      target: string
      relation: string
      kind: 'activity'
      principalId: string
      seq: number
      timestamp: string
    }
  >()

  for (const node of nodes) {
    const creatorKey = `${node.createdBy}->${node.id}`
    activityEdgeMap.set(creatorKey, {
      id: `act:${creatorKey}`,
      source: `actor:${node.createdBy}`,
      target: node.id,
      relation: 'created',
      kind: 'activity',
      principalId: node.createdBy,
      seq: 0,
      timestamp: node.createdAt
    })
  }

  for (const evt of eventsAsc) {
    if (!evt.nodeId || !nodeById.has(evt.nodeId)) continue
    const key = `${evt.principalId}->${evt.nodeId}`
    const existing = activityEdgeMap.get(key)
    const rel =
      evt.type === 'node.created'
        ? 'created'
        : evt.type === 'node.reverted'
          ? 'reverted'
          : evt.type === 'dkg.program_executed'
            ? 'verified'
            : evt.type === 'dkg.projection_ingested'
              ? 'projected'
              : 'updated'
    if (!existing) {
      activityEdgeMap.set(key, {
        id: `act:${key}`,
        source: `actor:${evt.principalId}`,
        target: evt.nodeId,
        relation: rel,
        kind: 'activity',
        principalId: evt.principalId,
        seq: evt.seq,
        timestamp: evt.createdAt
      })
    } else {
      existing.seq = evt.seq
      existing.timestamp = evt.createdAt
      if (existing.relation !== 'created') existing.relation = rel
    }
  }

  const knowledgeEdges = visibleLinks.map((l) => ({
    id: `link:${l.id}`,
    source: l.fromNodeId,
    target: l.toNodeId,
    relation: l.relation,
    kind: 'knowledge' as const,
    principalId: l.createdBy,
    timestamp: l.createdAt
  }))

  const timeline = eventsAsc.map((evt) => {
    const actor = principalMap.get(evt.principalId) ?? {
      id: evt.principalId,
      displayName: evt.principalId.slice(0, 10),
      kind: 'system' as const,
      role: 'member'
    }
    return {
      seq: evt.seq,
      id: evt.id,
      type: evt.type,
      principalId: evt.principalId,
      principalName: actor.displayName,
      principalKind: actor.kind,
      nodeId: evt.nodeId,
      nodeTitle: evt.nodeTitle,
      nodeType: evt.nodeType,
      moduleId: evt.moduleId,
      createdAt: evt.createdAt,
      summary: summarizeEvent(evt, actor.displayName)
    }
  })

  const tasks = nodes.filter((n) => n.type === 'task')

  sendJson(response, 200, {
    workspaceId,
    windowDays: days,
    generatedAt: new Date().toISOString(),
    summary: {
      totalNodes: nodes.length,
      totalLinks: visibleLinks.length,
      totalEvents: eventsAsc.length,
      totalContributors: contributors.filter((c) => c.totalEvents > 0).length,
      humanCount: contributors.filter((c) => c.kind === 'human').length,
      agentCount: contributors.filter((c) => c.kind === 'agent').length,
      systemCount: contributors.filter((c) => c.kind === 'system').length,
      verifiedNodes: memoryTiers.archiveConfirmed,
      openTasks: tasks.filter((t) => t.status !== 'done' && t.status !== 'blocked').length,
      doneTasks: tasks.filter((t) => t.status === 'done').length,
      blockedTasks: tasks.filter((t) => t.status === 'blocked').length,
      chainValid: chain.valid,
      chainCheckedCount: chain.checkedCount
    },
    dailyActivity: [...dailyMap.values()],
    contributors,
    byNodeType: [...nodeTypeMap.values()].sort((a, b) => b.count - a.count),
    byEventType: [...eventTypeCounts.entries()]
      .map(([type, count]) => ({ type, count }))
      .sort((a, b) => b.count - a.count),
    memoryTiers,
    moduleBreakdown,
    graph: {
      nodes: [...actorGraphNodes, ...entityGraphNodes],
      edges: [...knowledgeEdges, ...activityEdgeMap.values()],
      timeline
    }
  })
  return true
}
