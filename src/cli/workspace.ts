import type { Config } from '../config/index.js'
import { DkgClient } from '../adapters/dkg/client.js'
import { isFederatedApplyAllowed } from '../domain/workspaces/policy.js'
import { openStore } from '../storage/store.js'
import { workspaceStoreFilename } from './paths.js'
import { table, type CliIo } from './io.js'

export interface WorkspaceListEntry {
  workspaceId: string
  siteId: string
  contextGraphId: string
  contextGraphName: string | null
  namespaces: number
  excludePaths: number
  subscribed: boolean | null
  member: 'yes' | 'no' | 'unknown'
}

export interface WorkspaceListReport {
  mode: string
  inboundMode: string
  workspaces: WorkspaceListEntry[]
  contextGraphs: Array<{ id: string; name: string; subscribed: boolean | null }>
  errors: string[]
}

export interface WorkspaceStatusEntry {
  workspaceId: string
  contextGraphId: string
  mode: string
  inboundMode: string
  apply: 'enabled' | 'disabled'
  localShared: number
  peerDelivered: number | 'not-configured'
  peerStatus: 'not-configured' | 'acked' | 'pending'
  unackedRevisions: number
  outboxPending: number
  awaitingRecovery: number
  openProposals: number
  writeEnabled: boolean
}

/**
 * Content-free delivery status: counts and states only. An empty peer list is
 * reported as `not-configured`, never as a delivery success.
 */
export function collectWorkspaceStatuses(config: Config): WorkspaceStatusEntry[] {
  const hasPeers = config.recovery.peers.length > 0
  const statuses: WorkspaceStatusEntry[] = []
  for (const workspace of config.workspaces) {
    const store = openStore({
      dataDir: config.dataDir,
      filename: workspaceStoreFilename(workspace.workspaceId)
    })
    try {
      const delivery = store.getWorkspaceDeliverySummary(workspace.contextGraphId, hasPeers)
      statuses.push({
        workspaceId: workspace.workspaceId,
        contextGraphId: workspace.contextGraphId,
        mode: config.mode,
        inboundMode: config.inbound.mode,
        apply: isFederatedApplyAllowed(config.mode, config.inbound.mode)
          ? 'enabled'
          : 'disabled',
        localShared: delivery.localShared,
        peerDelivered:
          delivery.peerStatus === 'not-configured' ? 'not-configured' : delivery.peerDelivered,
        peerStatus: delivery.peerStatus,
        unackedRevisions: delivery.unackedRevisions,
        outboxPending: delivery.pendingOutbox,
        awaitingRecovery: delivery.awaitingRecovery,
        openProposals: store
          .listProposalSubmissions(workspace.contextGraphId)
          .filter((row) => row.status === 'pending').length,
        writeEnabled: config.write.enabled
      })
    } finally {
      store.close()
    }
  }
  return statuses
}

export async function runWorkspaceStatus(
  config: Config,
  io: CliIo,
  json: boolean
): Promise<number> {
  const statuses = collectWorkspaceStatuses(config)

  if (json) {
    io.out(JSON.stringify({ mode: config.mode, inboundMode: config.inbound.mode, workspaces: statuses }, null, 2))
    return 0
  }
  for (const status of statuses) {
    io.out(
      `${status.contextGraphId}: mode ${status.mode}, inbound ${status.inboundMode} (apply: ${status.apply})`
    )
    io.out(
      `  outbox pending ${status.outboxPending}, awaiting recovery ${status.awaitingRecovery}, open proposals ${status.openProposals}`
    )
    io.out(
      `  local-shared ${status.localShared}, peer-delivered ${status.peerDelivered}, unacked ${status.unackedRevisions}, write ${status.writeEnabled ? 'enabled' : 'disabled'}`
    )
  }
  return 0
}

export async function runWorkspaceList(
  config: Config,
  io: CliIo,
  json: boolean
): Promise<number> {
  const report: WorkspaceListReport = {
    mode: config.mode,
    inboundMode: config.inbound.mode,
    workspaces: [],
    contextGraphs: [],
    errors: []
  }
  const clients = new Map<string, DkgClient>()
  const contexts = new Map<
    string,
    {
      identity: string | undefined
      graphs: Awaited<ReturnType<DkgClient['listContextGraphs']>>
      participants: Map<string, string[]>
      error: string | undefined
    }
  >()

  for (const workspace of config.workspaces) {
    const key = `${workspace.dkg.baseUrl}\u0000${workspace.dkg.token}`
    let client = clients.get(key)
    if (!client) {
      client = new DkgClient({ baseUrl: workspace.dkg.baseUrl, token: workspace.dkg.token })
      clients.set(key, client)
    }

    let context = contexts.get(key)
    if (!context) {
      try {
        const identity = await client.getAgentIdentity()
        const graphs = await client.listContextGraphs()
        context = {
          identity: identity.agentAddress,
          graphs,
          participants: new Map(),
          error: undefined
        }
      } catch (error) {
        context = {
          identity: undefined,
          graphs: [],
          participants: new Map(),
          error: (error as Error).message
        }
        report.errors.push(`${workspace.dkg.baseUrl}: ${(error as Error).message}`)
      }
      contexts.set(key, context)
    }

    const graph = context.graphs.find((entry) => entry.id === workspace.contextGraphId)
    let member: WorkspaceListEntry['member'] = 'unknown'
    if (graph) {
      if (graph.callerInvolved === true) {
        member = 'yes'
      } else {
        let participants = context.participants.get(workspace.contextGraphId)
        if (!participants) {
          try {
            participants = (await client.listParticipants(workspace.contextGraphId)).allowedAgents
            context.participants.set(workspace.contextGraphId, participants)
          } catch {
            participants = []
          }
        }
        member =
          context.identity !== undefined &&
          participants.some(
            (address) => address.toLowerCase() === context.identity!.toLowerCase()
          )
            ? 'yes'
            : 'no'
      }
    }

    report.workspaces.push({
      workspaceId: workspace.workspaceId,
      siteId: workspace.wikijs.siteId,
      contextGraphId: workspace.contextGraphId,
      contextGraphName: graph?.name ?? null,
      namespaces: workspace.namespaces.length,
      excludePaths: workspace.excludePaths.length,
      subscribed: graph?.subscribed ?? null,
      member
    })
  }

  for (const context of contexts.values()) {
    for (const graph of context.graphs) {
      report.contextGraphs.push({
        id: graph.id,
        name: graph.name,
        subscribed: graph.subscribed ?? null
      })
    }
  }

  if (json) {
    io.out(JSON.stringify(report, null, 2))
  } else {
    io.out(`mode: ${report.mode} (inbound ${report.inboundMode})`)
    io.out('workspaces')
    for (const line of table([
      ['WORKSPACE', 'SITE', 'CONTEXT GRAPH', 'MEMBER', 'NAMESPACES'],
      ...report.workspaces.map((entry) => [
        entry.workspaceId.replace(/^urn:uuid:/, ''),
        entry.siteId,
        entry.contextGraphId,
        entry.member,
        String(entry.namespaces)
      ])
    ])) {
      io.out(line)
    }
    if (report.contextGraphs.length > 0) {
      io.out('\ncontext graphs on the DKG node')
      for (const line of table([
        ['ID', 'NAME', 'SUBSCRIBED'],
        ...report.contextGraphs.map((graph) => [
          graph.id,
          graph.name,
          graph.subscribed === null ? 'unknown' : graph.subscribed ? 'yes' : 'no'
        ])
      ])) {
        io.out(line)
      }
    }
    for (const error of report.errors) io.out(`\nwarning: ${error}`)
  }

  return 0
}
