import { isForbiddenWikiJsScope, type Config, type WorkspaceConfig } from '../config/index.js'
import { DkgClient } from '../adapters/dkg/client.js'
import { WikiJsClient } from '../adapters/wikijs/client.js'
import {
  detectCrossGraphMove,
  isDkgMountAllowed,
  isExcludedPath,
  matchPagePath,
  matchWorkspace,
  type BridgeMode,
  type WorkspacePolicy
} from '../domain/workspaces/policy.js'
import { openStore, type DeliverySummary, type Store } from '../storage/store.js'
import {
  syncCollaborativeWorkspace,
  type CollaborativeSyncReport
} from '../sync/collaborative.js'
import {
  captureDeletedPages,
  capturePage,
  type CaptureContext,
  type CaptureResult,
  type CaptureSkipReason,
  type KnownPage
} from '../sync/capture.js'
import { drainOutbox, repairHeads, type DrainReport } from '../sync/outbox.js'
import { scanInbound, type InboundContext, type InboundScanReport } from '../sync/inbound.js'
import { flushChat, pollChat } from '../sync/chat.js'
import { mapWithConcurrency } from '../sync/locks.js'
import { workspaceStoreFilename } from './paths.js'
import { table, type CliIo } from './io.js'

export type SyncDirection = 'inbound' | 'outbound' | 'both'

export interface SyncArgs {
  dryRun: boolean
  json: boolean
  direction: SyncDirection
  /** Rebuild advisory DKG heads outside Mode C; off by default in Mode A/B. */
  repairHeads?: boolean
  /** Internal service selection; policy/known-page context still comes from all workspaces. */
  workspaceIds?: readonly string[]
  /** Cooperative shutdown between work items; never cancels an issued request. */
  shouldStop?: () => boolean
}

interface PlannedPage {
  workspaceId: string
  contextGraphId: string
  pageId: string
  wikiPageId: string
  path: string
  locale: string
  title: string
  operation: string
  revisionId: string
  contentHash: string
  chunks: number
  contentBytes: number
  parts: number
  kaNames: string[]
  quads: number
  quadDigest: string
  changed: boolean
  exceedsMaxKa: boolean
}

interface SkippedPage {
  workspaceId: string
  path: string
  reason: CaptureSkipReason
  fromContextGraphId?: string
  toContextGraphId?: string
}

interface WorkspaceDiff {
  added: string[]
  changed: string[]
  removed: string[]
}

interface WorkspacePlan {
  workspaceId: string
  contextGraphId: string
  pages: PlannedPage[]
  skipped: SkippedPage[]
  errors: Array<{ path: string; message: string }>
  diff: WorkspaceDiff
  delivery?: DeliverySummary
  inbound?: InboundScanReport
  collaborative?: CollaborativeSyncReport
}

export interface SyncPlan {
  dryRun: true
  generatedAt: string
  totals: {
    workspaces: number
    planned: number
    skipped: number
    errors: number
    chunks: number
  }
  workspaces: WorkspacePlan[]
}

interface ChatReport {
  received: number
  handled: number
  acks: number
  gaps: number
  available: number
  requests: number
  pollFailed: number
  sent: number
  sendFailed: number
}

interface LiveWorkspaceReport {
  workspaceId: string
  contextGraphId: string
  captured: Array<{
    pageId: string
    path: string
    revisionId: string
    operation: string
    parts: number
    kaNames: string[]
  }>
  unchanged: number
  skipped: SkippedPage[]
  errors: Array<{ path: string; message: string }>
  outbox: Record<string, number>
  drain: DrainReport
  headsRepaired: number
  peerAcks: number
  divergent: number
  delivery: DeliverySummary
  chat?: ChatReport
  inbound?: InboundScanReport
  collaborative?: CollaborativeSyncReport
}

interface LiveReport {
  dryRun: false
  generatedAt: string
  totals: {
    workspaces: number
    captured: number
    unchanged: number
    skipped: number
    errors: number
    exported: number
    failed: number
    awaitingRecovery: number
    heads: number
    headsRepaired: number
    peerAcks: number
    divergent: number
  }
  workspaces: LiveWorkspaceReport[]
}

export async function runSync(config: Config, args: SyncArgs, io: CliIo): Promise<number> {
  const policies: WorkspacePolicy[] = config.workspaces.map((workspace) => ({
    workspaceId: workspace.workspaceId,
    contextGraphId: workspace.contextGraphId,
    namespaces: workspace.namespaces,
    excludePaths: workspace.excludePaths,
    privateDeny: config.private.deny,
    allowCrossGraphMove: workspace.allowCrossGraphMove
  }))
  const identities = new Map<string, { authorIdentity: string; nodeIdentity: string }>()
  const knownPages = collectKnownPages(config)
  // Planning is the safe default: config.dryRun defaults true and no CLI flag can
  // turn it into a live run. It still records local bookkeeping (workspace
  // registration, scan cursor, dry-run diff) in SQLite; only upstream mutations
  // (DKG shares, outbox drain, chat, head repair, Wiki.js apply/proposal) are
  // suppressed.
  const dryRun = config.dryRun || args.dryRun
  const selected =
    args.workspaceIds === undefined
      ? config.workspaces
      : config.workspaces.filter((workspace) => args.workspaceIds!.includes(workspace.workspaceId))

  if (dryRun) {
    const plans: WorkspacePlan[] = []
    for (const workspace of selected) {
      if (args.shouldStop?.() === true) break
      plans.push(await planWorkspace(workspace, config, policies, identities, knownPages, args))
    }
    const report: SyncPlan = {
      dryRun: true,
      generatedAt: new Date().toISOString(),
      totals: {
        workspaces: plans.length,
        planned: plans.reduce((sum, plan) => sum + plan.pages.length, 0),
        skipped: plans.reduce((sum, plan) => sum + plan.skipped.length, 0),
        errors: plans.reduce((sum, plan) => sum + plan.errors.length, 0),
        chunks: plans.reduce(
          (sum, plan) => sum + plan.pages.reduce((pageSum, page) => pageSum + page.chunks, 0),
          0
        )
      },
      workspaces: plans
    }
    printPlan(report, io, args.json, config.mode)
    return report.totals.errors > 0 ? 1 : 0
  }

  const reports: LiveWorkspaceReport[] = []
  for (const workspace of selected) {
    if (args.shouldStop?.() === true) break
    reports.push(await liveWorkspace(workspace, config, policies, identities, knownPages, args))
  }
  const report: LiveReport = {
    dryRun: false,
    generatedAt: new Date().toISOString(),
    totals: {
      workspaces: reports.length,
      captured: reports.reduce((sum, entry) => sum + entry.captured.length, 0),
      unchanged: reports.reduce((sum, entry) => sum + entry.unchanged, 0),
      skipped: reports.reduce((sum, entry) => sum + entry.skipped.length, 0),
      errors: reports.reduce((sum, entry) => sum + entry.errors.length, 0),
      exported: reports.reduce((sum, entry) => sum + entry.drain.exported, 0),
      failed: reports.reduce((sum, entry) => sum + entry.drain.failed, 0),
      awaitingRecovery: reports.reduce((sum, entry) => sum + entry.drain.awaitingRecovery, 0),
      heads: reports.reduce((sum, entry) => sum + entry.drain.heads, 0),
      headsRepaired: reports.reduce((sum, entry) => sum + entry.headsRepaired, 0),
      peerAcks: reports.reduce((sum, entry) => sum + entry.peerAcks, 0),
      divergent: reports.reduce((sum, entry) => sum + entry.divergent, 0)
    },
    workspaces: reports
  }
  printLive(report, io, args.json, args.direction, config.mode)
  return report.totals.errors > 0 || report.totals.failed > 0 ? 1 : 0
}

function printPlan(report: SyncPlan, io: CliIo, json: boolean, mode: BridgeMode): void {
  if (json) {
    io.out(JSON.stringify(report, null, 2))
    return
  }
  io.out(`wikijs-dkg sync --dry-run (no DKG writes; mode ${mode})`)
  const rows: string[][] = [['CONTEXT GRAPH', 'PAGE', 'OP', 'REVISION', 'CHUNKS', 'PARTS']]
  for (const plan of report.workspaces) {
    for (const page of plan.pages) {
      rows.push([
        plan.contextGraphId,
        page.path,
        page.operation,
        page.revisionId.slice(7, 23),
        String(page.chunks),
        String(page.parts)
      ])
    }
  }
  if (rows.length > 1) {
    for (const line of table(rows)) io.out(line)
  } else {
    io.out('no pages matched the configured namespaces')
  }
  for (const plan of report.workspaces) {
    for (const skipped of plan.skipped) io.out(`skip ${skipped.path} (${skipped.reason})`)
    for (const error of plan.errors) io.out(`error ${error.path}: ${error.message}`)
    if (plan.delivery) {
      io.out(
        `delivery ${plan.contextGraphId}: local-shared ${plan.delivery.localShared}, peer-delivered ${plan.delivery.peerStatus}, outbox pending ${plan.delivery.pendingOutbox}`
      )
    }
    if (plan.inbound) {
      io.out(
        `inbound ${plan.contextGraphId}: planned ${plan.inbound.planned}, proposed ${plan.inbound.proposed}, skipped ${plan.inbound.skipped}, rejected ${plan.inbound.rejected}`
      )
      for (const item of plan.inbound.items) {
        if (
          item.action !== 'planned' &&
          item.action !== 'rejected' &&
          item.code !== 'SHARED_MODE_PROPOSAL_REQUIRED'
        ) {
          continue
        }
        const code = item.code === undefined ? '' : ` (${item.code})`
        io.out(`  ${item.action} ${item.path ?? item.pageId}${code}`)
      }
    }
    if (plan.collaborative?.enabled) {
      io.out(
        `collaborative ${plan.contextGraphId}: subgraphs ${plan.collaborative.subgraphs.length}, planned ${plan.collaborative.planned}`
      )
    }
    const diff = plan.diff
    if (diff.added.length + diff.changed.length + diff.removed.length > 0) {
      io.out(
        `diff ${plan.contextGraphId}: +${diff.added.length} ~${diff.changed.length} -${diff.removed.length}`
      )
    }
  }
  io.out(
    `\nplanned ${report.totals.planned}, skipped ${report.totals.skipped}, errors ${report.totals.errors}, chunks ${report.totals.chunks}`
  )
}

function printLive(
  report: LiveReport,
  io: CliIo,
  json: boolean,
  direction: SyncDirection,
  mode: BridgeMode
): void {
  if (json) {
    io.out(JSON.stringify(report, null, 2))
    return
  }
  io.out(`wikijs-dkg sync (live: ${direction}, mode ${mode})`)
  for (const workspace of report.workspaces) {
    for (const page of workspace.captured) {
      io.out(
        `captured ${page.path} ${page.operation} ${page.revisionId.slice(7, 23)} (${page.parts} KA)`
      )
    }
    for (const skipped of workspace.skipped) io.out(`skip ${skipped.path} (${skipped.reason})`)
    for (const error of workspace.errors) io.out(`error ${error.path}: ${error.message}`)
    const counts = Object.entries(workspace.outbox)
      .map(([state, count]) => `${state}=${count}`)
      .join(', ')
    io.out(
      `outbox ${workspace.contextGraphId}: ${counts || 'empty'}; heads repaired ${workspace.headsRepaired}`
    )
    io.out(
      `revisions ${workspace.contextGraphId}: divergent ${workspace.divergent}, peer acks ${workspace.peerAcks}`
    )
    io.out(
      `delivery ${workspace.contextGraphId}: local-shared ${workspace.delivery.localShared}, peer-delivered ${workspace.delivery.peerStatus}, outbox pending ${workspace.delivery.pendingOutbox}, awaiting recovery ${workspace.delivery.awaitingRecovery}`
    )
    if (workspace.chat) {
      io.out(
        `chat ${workspace.contextGraphId}: received ${workspace.chat.received}, acks ${workspace.chat.acks}, gaps ${workspace.chat.gaps}, available ${workspace.chat.available}, requests ${workspace.chat.requests}, sent ${workspace.chat.sent}, failed ${workspace.chat.pollFailed + workspace.chat.sendFailed}`
      )
    }
    if (workspace.inbound) {
      io.out(
        `inbound ${workspace.contextGraphId}: applied ${workspace.inbound.applied}, proposed ${workspace.inbound.proposed}, retained ${workspace.inbound.retained}, skipped ${workspace.inbound.skipped}, rejected ${workspace.inbound.rejected}`
      )
      for (const item of workspace.inbound.items) {
        if (
          item.action === 'rejected' ||
          item.action === 'proposed' ||
          item.code === 'SHARED_MODE_PROPOSAL_REQUIRED'
        ) {
          io.out(`  ${item.action} ${item.path ?? item.pageId} (${item.code ?? 'ERROR'})`)
        }
      }
    }
    if (workspace.collaborative?.enabled) {
      const c = workspace.collaborative
      io.out(
        `collaborative ${workspace.contextGraphId}: subgraphs ${c.subgraphs.length}, projected ${c.projectedToWiki}, wm ${c.wmSynced}, swm ${c.swmSynced}, promoted ${c.promoted}, rehydrated ${c.rehydrated}, archived ${c.archived}, boards ${c.boardsUpdated}`
      )
    }
  }
  io.out(
    `\ncaptured ${report.totals.captured}, unchanged ${report.totals.unchanged}, exported ${report.totals.exported}, failed ${report.totals.failed}, awaiting recovery ${report.totals.awaitingRecovery}, divergent ${report.totals.divergent}, peer acks ${report.totals.peerAcks}`
  )
}

async function planWorkspace(
  workspace: WorkspaceConfig,
  config: Config,
  policies: WorkspacePolicy[],
  identities: Map<string, { authorIdentity: string; nodeIdentity: string }>,
  knownPages: Map<string, KnownPage>,
  args: SyncArgs
): Promise<WorkspacePlan> {
  const { direction } = args
  const context = await openCaptureContext(workspace, config, policies, identities, knownPages, args)
  try {
    const results = direction === 'inbound' ? [] : await scanWorkspacePages(context, 'plan')
    if (direction !== 'inbound') results.push(...(await captureDeletedPages(context, 'plan')))
    const plan = aggregatePlan(workspace, results)
    if (direction !== 'outbound') {
      plan.inbound = await scanInbound(inboundContext(workspace, config, policies, context), {
        dryRun: true,
        ...(args.shouldStop === undefined ? {} : { shouldStop: args.shouldStop })
      })
    }
    plan.diff = recordDryRunDiff(context.store, workspace.workspaceId, plan.pages)
    plan.delivery = context.store.getWorkspaceDeliverySummary(
      workspace.contextGraphId,
      config.recovery.peers.length > 0
    )
    if (isDkgMountAllowed(config.mode, config.inbound.mode) && workspace.mount !== undefined) {
      const dkg = new DkgClient({ baseUrl: workspace.dkg.baseUrl, token: workspace.dkg.token })
      plan.collaborative = await syncCollaborativeWorkspace({
        config,
        workspace,
        wiki: context.wiki,
        dkg,
        store: context.store,
        authorIdentity: context.authorIdentity,
        dryRun: true
      })
      for (const error of plan.collaborative.errors) {
        plan.errors.push(error)
      }
    }
    return plan
  } finally {
    context.store.close()
  }
}

async function liveWorkspace(
  workspace: WorkspaceConfig,
  config: Config,
  policies: WorkspacePolicy[],
  identities: Map<string, { authorIdentity: string; nodeIdentity: string }>,
  knownPages: Map<string, KnownPage>,
  args: SyncArgs
): Promise<LiveWorkspaceReport> {
  const { direction } = args
  const context = await openCaptureContext(workspace, config, policies, identities, knownPages, args)
  const dkg = new DkgClient({ baseUrl: workspace.dkg.baseUrl, token: workspace.dkg.token })

  const captured: LiveWorkspaceReport['captured'] = []
  const skipped: SkippedPage[] = []
  const errors: Array<{ path: string; message: string }> = []
  let unchanged = 0

  try {
    // Recover inflight rows only once the store is owned by this cleanup-protected block.
    context.store.recoverInflightOutbox(new Date().toISOString())
    if (direction !== 'inbound' && args.shouldStop?.() !== true) {
      const results = await scanWorkspacePages(context, 'enqueue')
      results.push(...(await captureDeletedPages(context, 'enqueue')))
      for (const result of results) {
        if (result.status === 'queued') {
          captured.push({
            pageId: result.capture.globalPageId,
            path: result.capture.revision.path,
            revisionId: result.capture.revision.revisionId,
            operation: result.capture.revision.operation,
            parts: result.capture.parts.length,
            kaNames: result.capture.parts.map((part) => part.name)
          })
        } else if (result.status === 'unchanged') {
          unchanged += 1
        } else if (result.status === 'skipped') {
          skipped.push(toSkipped(workspace, result))
        } else if (result.status === 'error') {
          errors.push({ path: result.path ?? '(unknown)', message: result.message })
        }
      }
    }

    const worker = {
      dkg,
      store: context.store,
      workspace: {
        workspaceId: workspace.workspaceId,
        contextGraphId: workspace.contextGraphId
      },
      concurrency: config.outboxConcurrency,
      maxKaBytes: config.maxKaBytes,
      ...(config.recovery.peers.length === 0 ? {} : { peers: config.recovery.peers }),
      ...(args.shouldStop === undefined ? {} : { shouldStop: args.shouldStop })
    }
    // Advisory heads are a Mode C repair tool; Mode A writes them only on export.
    const repair =
      direction !== 'inbound' &&
      args.shouldStop?.() !== true &&
      (config.mode === 'federated' || args.repairHeads === true)
    const headsRepaired = repair ? repairHeads(worker) : 0
    const drain = direction === 'inbound' || args.shouldStop?.() === true
      ? emptyDrain()
      : await drainOutbox(worker)
    const inbound = direction !== 'outbound' && args.shouldStop?.() !== true
      ? await scanInbound(inboundContext(workspace, config, policies, context), {
          ...(args.shouldStop === undefined ? {} : { shouldStop: args.shouldStop })
        })
      : undefined
    let chat: ChatReport | undefined
    if (
      direction !== 'outbound' &&
      args.shouldStop?.() !== true &&
      config.recovery.peers.length > 0
    ) {
      try {
        const poll = await pollChat({
          store: context.store,
          dkg,
          workspace: { workspaceId: workspace.workspaceId, contextGraphId: workspace.contextGraphId },
          peers: config.recovery.peers
        })
        const flush = await flushChat({
          store: context.store,
          dkg,
          workspace: { workspaceId: workspace.workspaceId, contextGraphId: workspace.contextGraphId },
          peers: config.recovery.peers
        })
        chat = {
          received: poll.received,
          handled: poll.handled,
          acks: poll.acks,
          gaps: poll.gaps,
          available: poll.available,
          requests: poll.requests,
          pollFailed: poll.failed,
          sent: flush.sent,
          sendFailed: flush.failed
        }
      } catch {
        // Coordination is advisory; capture and inbound apply already succeeded.
      }
    }

    let collaborative: CollaborativeSyncReport | undefined
    if (
      args.shouldStop?.() !== true &&
      isDkgMountAllowed(config.mode, config.inbound.mode) &&
      workspace.mount !== undefined
    ) {
      collaborative = await syncCollaborativeWorkspace({
        config,
        workspace,
        wiki: context.wiki,
        dkg,
        store: context.store,
        authorIdentity: context.authorIdentity,
        dryRun: false
      })
      for (const error of collaborative.errors) {
        errors.push(error)
      }
    }

    return {
      workspaceId: workspace.workspaceId,
      contextGraphId: workspace.contextGraphId,
      captured,
      unchanged,
      skipped,
      errors,
      outbox: context.store.countOutboxByState(),
      drain,
      headsRepaired,
      peerAcks: context.store.countPeerAcks(),
      delivery: context.store.getWorkspaceDeliverySummary(
        workspace.contextGraphId,
        config.recovery.peers.length > 0
      ),
      divergent: context.store
        .listPageStates()
        .filter(
          (state) =>
            state.context_graph_id === workspace.contextGraphId && state.state === 'divergent'
        ).length,
      ...(chat === undefined ? {} : { chat }),
      ...(inbound === undefined ? {} : { inbound }),
      ...(collaborative === undefined ? {} : { collaborative })
    }
  } finally {
    context.store.close()
  }
}

function inboundContext(
  workspace: WorkspaceConfig,
  config: Config,
  policies: WorkspacePolicy[],
  context: CaptureContext
): InboundContext {
  return {
    config,
    workspace,
    policies,
    mode: config.mode,
    inboundMode: config.inbound.mode,
    wiki: context.wiki,
    store: context.store,
    dkg: new DkgClient({ baseUrl: workspace.dkg.baseUrl, token: workspace.dkg.token })
  }
}

function emptyDrain(): DrainReport {
  return {
    processed: 0,
    exported: 0,
    heads: 0,
    failed: 0,
    retried: 0,
    awaitingRecovery: 0,
    polls: 0
  }
}

async function openCaptureContext(
  workspace: WorkspaceConfig,
  config: Config,
  policies: WorkspacePolicy[],
  identities: Map<string, { authorIdentity: string; nodeIdentity: string }>,
  knownPages: Map<string, KnownPage>,
  args: SyncArgs
): Promise<CaptureContext> {
  const wiki = new WikiJsClient({
    baseUrl: workspace.wikijs.baseUrl,
    siteId: workspace.wikijs.siteId,
    token: workspace.wikijs.token
  })
  const bootstrap = await wiki.getBootstrap()
  if (bootstrap.user?.authenticated !== true) {
    throw new Error(
      `Wiki.js token for workspace ${workspace.workspaceId} is not authenticated`
    )
  }
  const forbidden = (bootstrap.user.permissions ?? []).filter(isForbiddenWikiJsScope)
  if (forbidden.length > 0) {
    throw new Error(
      `Wiki.js token for workspace ${workspace.workspaceId} holds forbidden permission(s): ${forbidden.join(', ')}`
    )
  }

  const identityKey = `${workspace.dkg.baseUrl}\u0000${workspace.dkg.token}`
  let identity = identities.get(identityKey)
  if (!identity) {
    const dkg = new DkgClient({ baseUrl: workspace.dkg.baseUrl, token: workspace.dkg.token })
    const agent = await dkg.getAgentIdentity()
    identity = {
      authorIdentity: agent.agentDid ?? `did:dkg:agent:${agent.agentAddress}`,
      nodeIdentity: agent.peerId ?? agent.agentAddress
    }
    identities.set(identityKey, identity)
  }

  const store = openStore({
    dataDir: config.dataDir,
    filename: workspaceStoreFilename(workspace.workspaceId)
  })
  try {
    store.upsertWorkspace({
      workspace_id: workspace.workspaceId,
      site_id: workspace.wikijs.siteId,
      context_graph_id: workspace.contextGraphId,
      namespaces_json: JSON.stringify(workspace.namespaces),
      role: 'primary',
      created_at: new Date().toISOString()
    })
  } catch (error) {
    store.close()
    throw error
  }

  return {
    config,
    workspace,
    policies,
    wiki,
    store,
    authorIdentity: identity.authorIdentity,
    nodeIdentity: identity.nodeIdentity,
    knownPages,
    ...(args.shouldStop === undefined ? {} : { shouldStop: args.shouldStop })
  }
}

async function scanWorkspacePages(
  context: CaptureContext,
  mode: 'plan' | 'enqueue'
): Promise<CaptureResult[]> {
  const { wiki, store, workspace, config } = context
  const results: CaptureResult[] = []
  const seen = new Set<string>()
  const limit = 50
  const cursorKey = `scan:${workspace.workspaceId}`
  const savedOffset = Number.parseInt(store.getCursor(cursorKey) ?? '0', 10)
  let offset = Number.isFinite(savedOffset) && savedOffset >= 0 ? savedOffset : 0
  let processed = 0

  while (processed < config.maxScanPages) {
    if (context.shouldStop?.() === true) break
    const batch = await wiki.searchPages({
      limit,
      offset,
      orderBy: 'updatedAt',
      orderByDirection: 'desc'
    })
    if (batch.length === 0) {
      store.setCursor(cursorKey, '0')
      break
    }

    let consumed = 0
    const tasks: Array<() => Promise<CaptureResult>> = []
    for (const result of batch) {
      if (context.shouldStop?.() === true) break
      consumed += 1
      processed += 1
      const knownKey = `${workspace.wikijs.siteId}\u0000${result.id}`
      const known = context.knownPages.get(knownKey)
      const prefilter = matchPagePath(result.path, context.policies)
      if (!prefilter.allowed) {
        if (known?.contextGraphId === workspace.contextGraphId) {
          // The immutable site/page id names this workspace's mapping; route it
          // through capture so the shared restriction invalidation runs even
          // though the new path is outside policy.
          if (!seen.has(result.id)) {
            seen.add(result.id)
            tasks.push(() => capturePage(context, result.id, { mode, locale: result.locale }))
          }
        } else if (prefilter.reason === 'EXCLUDED_PATH') {
          const owner = matchWorkspace(result.path, context.policies)
          if (owner?.workspaceId === workspace.workspaceId && isExcludedPath(result.path, owner)) {
            tasks.push(async () => ({ status: 'skipped', reason: prefilter.reason, path: result.path }))
          }
        }
        if (processed >= config.maxScanPages) break
        continue
      }
      if (prefilter.workspace.workspaceId !== workspace.workspaceId) {
        if (known?.contextGraphId === workspace.contextGraphId && !seen.has(result.id)) {
          seen.add(result.id)
          tasks.push(() => capturePage(context, result.id, { mode, locale: result.locale }))
        }
        if (processed >= config.maxScanPages) break
        continue
      }
      if (seen.has(result.id)) {
        if (processed >= config.maxScanPages) break
        continue
      }
      seen.add(result.id)

      if (known) {
        const move = detectCrossGraphMove(known.path, result.path, context.policies)
        if (!move.allowed) {
          if (known.contextGraphId === workspace.contextGraphId) {
            // Same shared path: capture restricts the source mapping under locks.
            tasks.push(() => capturePage(context, result.id, { mode, locale: result.locale }))
          } else {
            // A mapping owned by another graph is not mutated here.
            if (mode === 'enqueue') {
              store.writeAudit({
                ts: new Date().toISOString(),
                principal: 'bridge',
                action: 'capture',
                context_graph_id: move.fromContextGraphId,
                target_context_graph_id: move.toContextGraphId,
                global_page_id: known.globalPageId,
                revision_id: null,
                submission_id: null,
                ka_name: null,
                idempotency_key: null,
                outcome: 'blocked',
                error_code: move.code
              })
            }
            tasks.push(async () => ({
              status: 'skipped',
              reason: move.code,
              path: result.path,
              fromContextGraphId: move.fromContextGraphId,
              toContextGraphId: move.toContextGraphId
            }))
          }
          if (processed >= config.maxScanPages) break
          continue
        }
      }

      tasks.push(() => capturePage(context, result.id, { mode, locale: result.locale }))
      if (processed >= config.maxScanPages) break
    }
    // Independent pages run up to the global cap; per-page locks stay ordered.
    results.push(
      ...(await mapWithConcurrency(tasks, config.outboxConcurrency, (run) => run()))
    )

    offset += consumed
    store.setCursor(cursorKey, String(offset))
    if (processed >= config.maxScanPages) break
    if (batch.length < limit || consumed < batch.length) {
      store.setCursor(cursorKey, '0')
      break
    }
  }

  return results
}

function aggregatePlan(workspace: WorkspaceConfig, results: CaptureResult[]): WorkspacePlan {
  const plan: WorkspacePlan = {
    workspaceId: workspace.workspaceId,
    contextGraphId: workspace.contextGraphId,
    pages: [],
    skipped: [],
    errors: [],
    diff: { added: [], changed: [], removed: [] }
  }

  for (const result of results) {
    if (result.status === 'planned') {
      const { capture } = result
      plan.pages.push({
        workspaceId: workspace.workspaceId,
        contextGraphId: workspace.contextGraphId,
        pageId: capture.globalPageId,
        wikiPageId: capture.page?.id ?? '',
        path: capture.revision.path,
        locale: capture.revision.locale,
        title: capture.revision.title,
        operation: capture.revision.operation,
        revisionId: capture.revision.revisionId,
        contentHash: capture.revision.contentHash,
        chunks: capture.chunks.length,
        contentBytes: Buffer.byteLength(capture.revision.content, 'utf8'),
        parts: capture.parts.length,
        kaNames: capture.parts.map((part) => part.name),
        quads: capture.quadCount,
        quadDigest: capture.quadDigest,
        changed: capture.changed,
        exceedsMaxKa: capture.parts.length > 1
      })
    } else if (result.status === 'skipped') {
      plan.skipped.push(toSkipped(workspace, result))
    } else if (result.status === 'error') {
      plan.errors.push({ path: result.path ?? '(unknown)', message: result.message })
    }
  }
  return plan
}

function toSkipped(
  workspace: WorkspaceConfig,
  result: Extract<CaptureResult, { status: 'skipped' }>
): SkippedPage {
  return {
    workspaceId: workspace.workspaceId,
    path: result.path ?? '',
    reason: result.reason,
    ...(result.fromContextGraphId === undefined
      ? {}
      : { fromContextGraphId: result.fromContextGraphId }),
    ...(result.toContextGraphId === undefined ? {} : { toContextGraphId: result.toContextGraphId })
  }
}

function recordDryRunDiff(
  store: Store,
  workspaceId: string,
  pages: readonly PlannedPage[]
): WorkspaceDiff {
  const key = `dryrun:${workspaceId}`
  const previous = parseDigests(store.getCursor(key))
  const next: Record<string, string> = {}
  for (const page of pages) next[page.path] = page.quadDigest

  const added = Object.keys(next).filter((path) => previous[path] === undefined)
  const removed = Object.keys(previous).filter((path) => next[path] === undefined)
  const changed = Object.keys(next).filter(
    (path) => previous[path] !== undefined && previous[path] !== next[path]
  )
  store.setCursor(key, JSON.stringify(next))
  return { added, changed, removed }
}

function parseDigests(raw: string | undefined): Record<string, string> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string'
      )
    )
  } catch {
    return {}
  }
}

/** Existing local identities across every workspace, for cross-graph move refusal. */
function collectKnownPages(config: Config): Map<string, KnownPage> {
  const pages = new Map<string, KnownPage>()
  for (const workspace of config.workspaces) {
    const store = openStore({
      dataDir: config.dataDir,
      filename: workspaceStoreFilename(workspace.workspaceId)
    })
    try {
      for (const row of store.listPageStates()) {
        if (!row.wiki_page_id) continue
        pages.set(`${row.wiki_site_id}\u0000${row.wiki_page_id}`, {
          globalPageId: row.global_page_id,
          path: row.path,
          workspaceId: workspace.workspaceId,
          contextGraphId: workspace.contextGraphId
        })
      }
    } finally {
      store.close()
    }
  }
  return pages
}
