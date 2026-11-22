import { randomUUID } from 'node:crypto'
import { isForbiddenWikiJsScope, type Config, type WorkspaceConfig } from '../config/index.js'
import { DkgClient } from '../adapters/dkg/client.js'
import {
  WikiJsClient,
  type PageSearchResult,
  type WikiPage
} from '../adapters/wikijs/client.js'
import {
  REVISION_SCHEMA_VERSION,
  chunkRevision,
  createRevisionEnvelope,
  type RevisionOperation
} from '../domain/revisions/envelope.js'
import {
  detectCrossGraphMove,
  evaluatePageForExport,
  isExcludedPath,
  matchPagePath,
  matchWorkspace,
  normalizePath,
  type PolicyReason,
  type WorkspacePolicy
} from '../domain/workspaces/policy.js'
import { openStore } from '../storage/store.js'
import { workspaceStoreFilename } from './paths.js'
import { table, type CliIo } from './io.js'

export interface SyncArgs {
  dryRun: boolean
  json: boolean
}

interface PlannedPage {
  workspaceId: string
  contextGraphId: string
  pageId: string
  wikiPageId: string
  path: string
  locale: string
  title: string
  operation: RevisionOperation
  revisionId: string
  contentHash: string
  chunks: number
  contentBytes: number
  exceedsMaxKa: boolean
}

interface SkippedPage {
  workspaceId: string
  path: string
  reason: PolicyReason | 'CROSS_GRAPH_MOVE_BLOCKED'
  fromContextGraphId?: string
  toContextGraphId?: string
}

interface WorkspacePlan {
  workspaceId: string
  contextGraphId: string
  pages: PlannedPage[]
  skipped: SkippedPage[]
  errors: Array<{ path: string; message: string }>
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

export async function runSync(config: Config, args: SyncArgs, io: CliIo): Promise<number> {
  if (!args.dryRun) {
    throw new Error('P1 is read-only: sync requires --dry-run')
  }

  const policies: WorkspacePolicy[] = config.workspaces.map((workspace) => ({
    workspaceId: workspace.workspaceId,
    contextGraphId: workspace.contextGraphId,
    namespaces: workspace.namespaces,
    excludePaths: workspace.excludePaths,
    allowCrossGraphMove: workspace.allowCrossGraphMove
  }))

  const plans: WorkspacePlan[] = []
  const identities = new Map<string, { authorIdentity: string; nodeIdentity: string }>()
  const knownPages = collectKnownPages(config)

  for (const workspace of config.workspaces) {
    const plan = await scanWorkspace(workspace, config, policies, identities, knownPages)
    plans.push(plan)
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

  if (args.json) {
    io.out(JSON.stringify(report, null, 2))
  } else {
    io.out('wikijs-dkg sync --dry-run (no DKG writes)')
    const rows: string[][] = [['CONTEXT GRAPH', 'PAGE', 'OP', 'REVISION', 'CHUNKS']]
    for (const plan of report.workspaces) {
      for (const page of plan.pages) {
        rows.push([
          plan.contextGraphId,
          page.path,
          page.operation,
          page.revisionId.slice(7, 23),
          String(page.chunks)
        ])
      }
    }
    if (rows.length > 1) {
      for (const line of table(rows)) io.out(line)
    } else {
      io.out('no pages matched the configured namespaces')
    }
    for (const plan of report.workspaces) {
      for (const skipped of plan.skipped) {
        io.out(`skip ${skipped.path} (${skipped.reason})`)
      }
      for (const error of plan.errors) {
        io.out(`error ${error.path}: ${error.message}`)
      }
    }
    io.out(
      `\nplanned ${report.totals.planned}, skipped ${report.totals.skipped}, errors ${report.totals.errors}, chunks ${report.totals.chunks}`
    )
  }

  return report.totals.errors > 0 ? 1 : 0
}

interface KnownPage {
  globalPageId: string
  path: string
}

function pageKey(siteId: string, wikiPageId: string): string {
  return `${siteId}\u0000${wikiPageId}`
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
        pages.set(pageKey(row.wiki_site_id, row.wiki_page_id), {
          globalPageId: row.global_page_id,
          path: row.path
        })
      }
    } finally {
      store.close()
    }
  }
  return pages
}

async function scanWorkspace(
  workspace: WorkspaceConfig,
  config: Config,
  policies: WorkspacePolicy[],
  identities: Map<string, { authorIdentity: string; nodeIdentity: string }>,
  knownPages: Map<string, KnownPage>
): Promise<WorkspacePlan> {
  const plan: WorkspacePlan = {
    workspaceId: workspace.workspaceId,
    contextGraphId: workspace.contextGraphId,
    pages: [],
    skipped: [],
    errors: []
  }
  const wiki = new WikiJsClient({
    baseUrl: workspace.wikijs.baseUrl,
    siteId: workspace.wikijs.siteId,
    token: workspace.wikijs.token
  })

  const bootstrap = await wiki.getBootstrap()
  const forbidden = (bootstrap.user?.permissions ?? []).filter(isForbiddenWikiJsScope)
  if (forbidden.length > 0) {
    throw new Error(
      `Wiki.js token for workspace ${workspace.workspaceId} holds forbidden permission(s): ${forbidden.join(', ')}`
    )
  }

  const identityKey = `${workspace.dkg.baseUrl}\u0000${workspace.dkg.token}`
  const cachedIdentity = identities.get(identityKey)
  const identity = cachedIdentity ?? {
    authorIdentity: 'did:dkg:agent:pending',
    nodeIdentity: 'pending'
  }
  if (!cachedIdentity) {
    const dkg = new DkgClient({ baseUrl: workspace.dkg.baseUrl, token: workspace.dkg.token })
    const agent = await dkg.getAgentIdentity()
    identity.authorIdentity = agent.agentDid ?? `did:dkg:agent:${agent.agentAddress}`
    identity.nodeIdentity = agent.peerId ?? agent.agentAddress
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

    const seen = new Set<string>()
    const limit = 50
    const scanCursorKey = `scan:${workspace.workspaceId}`
    const savedOffset = Number.parseInt(store.getCursor(scanCursorKey) ?? '0', 10)
    let offset = Number.isFinite(savedOffset) && savedOffset >= 0 ? savedOffset : 0

    while (true) {
      const batch = await wiki.searchPages({
        limit,
        offset,
        orderBy: 'updatedAt',
        orderByDirection: 'desc'
      })
      if (batch.length === 0) {
        store.setCursor(scanCursorKey, '0')
        break
      }
      offset += batch.length
      store.setCursor(scanCursorKey, String(offset))

      for (const result of batch) {
        if (seen.has(result.id)) continue
        seen.add(result.id)
        await planPage(result)
      }
      if (batch.length < limit) {
        store.setCursor(scanCursorKey, '0')
        break
      }
    }

    async function planPage(result: PageSearchResult): Promise<void> {
      const prefilter = matchPagePath(result.path, policies)
      if (!prefilter.allowed) {
        if (prefilter.reason === 'EXCLUDED_PATH') {
          const owner = matchWorkspace(result.path, policies)
          if (
            owner?.workspaceId === workspace.workspaceId &&
            isExcludedPath(result.path, owner)
          ) {
            plan.skipped.push({
              workspaceId: workspace.workspaceId,
              path: result.path,
              reason: prefilter.reason
            })
          }
        }
        return
      }
      if (prefilter.workspace.workspaceId !== workspace.workspaceId) return

      const known = knownPages.get(pageKey(workspace.wikijs.siteId, result.id))
      if (known) {
        const move = detectCrossGraphMove(known.path, result.path, policies)
        if (!move.allowed) {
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
          plan.skipped.push({
            workspaceId: workspace.workspaceId,
            path: result.path,
            reason: move.code,
            fromContextGraphId: move.fromContextGraphId,
            toContextGraphId: move.toContextGraphId
          })
          return
        }
      }

      let page: WikiPage
      try {
        page = await wiki.getPageById(result.id, { locale: result.locale })
      } catch (error) {
        plan.errors.push({ path: result.path, message: (error as Error).message })
        return
      }

      const decision = evaluatePageForExport(
        {
          path: page.path,
          locale: page.locale,
          ...(page.isLocked === undefined ? {} : { isLocked: page.isLocked }),
          ...(page.isEditLocked === undefined ? {} : { isEditLocked: page.isEditLocked }),
          ...(page.publishState === undefined ? {} : { publishState: page.publishState })
        },
        policies
      )
      if (!decision.allowed) {
        if (matchWorkspace(page.path, policies)?.workspaceId === workspace.workspaceId) {
          plan.skipped.push({
            workspaceId: workspace.workspaceId,
            path: page.path,
            reason: decision.reason
          })
        }
        return
      }
      if (decision.workspace.workspaceId !== workspace.workspaceId) return
      if (page.content === undefined) {
        plan.skipped.push({
          workspaceId: workspace.workspaceId,
          path: page.path,
          reason: 'PRIVATE_PAGE'
        })
        return
      }

      const existing = store.getPageStateByWikiPage(
        workspace.contextGraphId,
        workspace.wikijs.siteId,
        page.id
      )
      if (existing) {
        const move = detectCrossGraphMove(existing.path, page.path, policies)
        if (!move.allowed) {
          store.writeAudit({
            ts: new Date().toISOString(),
            principal: 'bridge',
            action: 'capture',
            context_graph_id: move.fromContextGraphId,
            target_context_graph_id: move.toContextGraphId,
            global_page_id: existing.global_page_id,
            revision_id: null,
            submission_id: null,
            ka_name: null,
            idempotency_key: null,
            outcome: 'blocked',
            error_code: move.code
          })
          plan.skipped.push({
            workspaceId: workspace.workspaceId,
            path: page.path,
            reason: move.code,
            fromContextGraphId: move.fromContextGraphId,
            toContextGraphId: move.toContextGraphId
          })
          return
        }
      }

      const path = normalizePath(page.path)
      const pathConflict = store.getPageStateByPath(
        workspace.wikijs.siteId,
        path,
        page.locale
      )
      if (pathConflict && pathConflict.wiki_page_id !== page.id) {
        store.writeAudit({
          ts: new Date().toISOString(),
          principal: 'bridge',
          action: 'capture',
          context_graph_id: workspace.contextGraphId,
          global_page_id: pathConflict.global_page_id,
          revision_id: null,
          submission_id: null,
          ka_name: null,
          idempotency_key: null,
          outcome: 'blocked',
          error_code: 'PATH_CONFLICT'
        })
        plan.skipped.push({
          workspaceId: workspace.workspaceId,
          path,
          reason: 'PATH_CONFLICT'
        })
        return
      }

      const now = new Date().toISOString()
      const globalPageId = existing?.global_page_id ?? `urn:uuid:${randomUUID()}`
      const parents = existing
        ? (JSON.parse(existing.accepted_head_ids_json) as string[])
        : []
      const operation: RevisionOperation = existing?.last_exported_rev_id
        ? normalizePath(existing.path) === path
          ? 'update'
          : 'rename'
        : 'create'

      const revision = createRevisionEnvelope({
        schemaVersion: REVISION_SCHEMA_VERSION,
        workspaceId: workspace.workspaceId,
        contextGraphId: workspace.contextGraphId,
        pageId: globalPageId,
        parentRevisionIds: parents,
        operation,
        path,
        locale: page.locale,
        title: page.title,
        description: page.description ?? '',
        format: 'markdown',
        content: page.content,
        authorIdentity: identity.authorIdentity,
        authorType: 'agent',
        originNodeIdentity: identity.nodeIdentity,
        createdAt: now,
        tags: page.tags ?? [],
        links: [],
        sources: [],
        policyVersion: 1
      })

      const chunks = chunkRevision(revision, config.chunkBudgetBytes)
      const contentBytes = Buffer.byteLength(revision.content, 'utf8')

      store.upsertPageState({
        context_graph_id: workspace.contextGraphId,
        global_page_id: globalPageId,
        wiki_site_id: workspace.wikijs.siteId,
        wiki_page_id: page.id,
        path,
        locale: page.locale,
        is_private_flag: 0,
        accepted_head_ids_json: existing?.accepted_head_ids_json ?? '[]',
        last_applied_rev_id: existing?.last_applied_rev_id ?? null,
        last_exported_rev_id: existing?.last_exported_rev_id ?? null,
        wiki_version_id: null,
        state: existing?.state ?? 'pending',
        last_error: null,
        updated_at: now
      })

      plan.pages.push({
        workspaceId: workspace.workspaceId,
        contextGraphId: workspace.contextGraphId,
        pageId: globalPageId,
        wikiPageId: page.id,
        path: revision.path,
        locale: revision.locale,
        title: revision.title,
        operation,
        revisionId: revision.revisionId,
        contentHash: revision.contentHash,
        chunks: chunks.length,
        contentBytes,
        exceedsMaxKa: contentBytes > config.maxKaBytes
      })
    }
  } finally {
    store.close()
  }

  return plan
}
