import { chunkRevision, createRevisionEnvelope, REVISION_SCHEMA_VERSION, type RevisionEnvelope } from '../domain/revisions/envelope.js'
import { mergeParentIds, sortedRevisionIds } from '../domain/revisions/dag.js'
import type { Chunk } from '../canonical/chunker.js'
import { pageKeyFor, revisionKaName, revisionShort } from '../adapters/dkg/quads.js'
import { WikiJsClient, WikiJsError } from '../adapters/wikijs/client.js'
import type { RevisionRow, Store } from '../storage/store.js'
import { enqueueRevisionExport } from './outbox.js'
import { recordEcho } from './echo.js'

/**
 * Tips that must be cited by a resolution: this workspace's acceptance set plus
 * every unmerged `proposed` leaf (SYNC_PROTOCOL §5, DATA_MODEL §4).
 */
export function collectActiveTips(
  store: Store,
  contextGraphId: string,
  pageId: string
): string[] {
  const state = store.getPageState(contextGraphId, pageId)
  const rows = store.listRevisionsByPage(pageId)
  const ids = new Set<string>(
    state === undefined ? [] : (JSON.parse(state.accepted_head_ids_json) as string[])
  )
  const cited = new Set(rows.flatMap((row) => JSON.parse(row.parents_json) as string[]))
  for (const row of rows) {
    if (row.acceptance === 'proposed' && !cited.has(row.revision_id)) ids.add(row.revision_id)
  }
  return sortedRevisionIds(ids)
}

/** Deterministic order `(parentRevisionIds, revisionId)`, never wall-clock. */
export function listPendingProposals(store: Store, pageId: string): RevisionRow[] {
  return store
    .listRevisionsByPage(pageId)
    .filter((row) => row.acceptance === 'proposed')
    .sort((left, right) => {
      const byParents = left.parents_json.localeCompare(right.parents_json)
      return byParents !== 0 ? byParents : left.revision_id.localeCompare(right.revision_id)
    })
}

export interface MergeRevisionInput {
  workspaceId: string
  contextGraphId: string
  pageId: string
  content: string
  path: string
  locale: string
  title: string
  authorIdentity: string
  originNodeIdentity: string
  createdAt: string
  /** Every current tip; a missing one is refused with `MERGE_MISSING_TIP`. */
  tipIds: readonly string[]
  extraParentIds?: readonly string[]
  description?: string
  tags?: readonly string[]
}

/** A merge revision whose parents cite every tip in sorted order. */
export function buildMergeRevision(input: MergeRevisionInput): RevisionEnvelope {
  const parentRevisionIds = mergeParentIds(input.tipIds, input.extraParentIds ?? [])
  return createRevisionEnvelope({
    schemaVersion: REVISION_SCHEMA_VERSION,
    workspaceId: input.workspaceId,
    contextGraphId: input.contextGraphId,
    pageId: input.pageId,
    parentRevisionIds,
    operation: 'merge',
    path: input.path,
    locale: input.locale,
    title: input.title,
    description: input.description ?? '',
    format: 'markdown',
    content: input.content,
    authorIdentity: input.authorIdentity,
    authorType: 'agent',
    originNodeIdentity: input.originNodeIdentity,
    createdAt: input.createdAt,
    tags: [...(input.tags ?? [])],
    links: [],
    sources: [],
    policyVersion: 1
  })
}

export interface EnqueuedMerge {
  revision: RevisionEnvelope
  chunks: Chunk[]
  outboxId: string
  parentRevisionIds: string[]
}

/** Build, chunk and enqueue a merge export; the outbox drain shares and heads it. */
export function enqueueMergeRevision(
  store: Store,
  args: {
    input: MergeRevisionInput
    chunkBudgetBytes: number
    now?: string
  }
): EnqueuedMerge {
  const revision = buildMergeRevision(args.input)
  const chunks = chunkRevision(revision, args.chunkBudgetBytes)
  const pageKey = pageKeyFor(revision.pageId)
  const short = revisionShort(revision.revisionId)
  const queued = enqueueRevisionExport(store, {
    workspaceId: args.input.workspaceId,
    contextGraphId: args.input.contextGraphId,
    pageId: revision.pageId,
    pageKey,
    revShort: short,
    kaName: revisionKaName(pageKey, short),
    envelope: revision,
    chunks,
    ...(args.now === undefined ? {} : { now: args.now })
  })
  return {
    revision,
    chunks,
    outboxId: queued.row.id,
    parentRevisionIds: [...revision.parentRevisionIds]
  }
}

export type BranchResolution =
  | { ok: true; revision: RevisionEnvelope }
  | { ok: false; code: 'BRANCH_MISSING' | 'BLOCKED_LOCKED' | 'PATH_CONFLICT' | 'APPLY_FAILED' }

export interface BranchResolutionOptions {
  store: Store
  wiki: WikiJsClient
  workspace: { workspaceId: string; contextGraphId: string; wikijs: { siteId: string } }
  branchRevisionId: string
  authorIdentity: string
  nodeIdentity: string
  chunkBudgetBytes: number
  render: (markdown: string) => string
  now?: () => Date
}

/**
 * Explicit "accept this branch" resolution: write the chosen branch's text and
 * queue one merge revision citing every tip. Never triggered by a page save.
 */
export async function acceptBranchResolution(
  options: BranchResolutionOptions
): Promise<BranchResolution> {
  const { store, workspace } = options
  const branch = store.getRevision(options.branchRevisionId)
  if (!branch || branch.deleted === 1) return { ok: false, code: 'BRANCH_MISSING' }
  const tips = collectActiveTips(store, workspace.contextGraphId, branch.global_page_id)
  const content = branch.body === null ? '' : branch.body.toString('utf8')
  const timestamp = (options.now?.() ?? new Date()).toISOString()
  const revision = buildMergeRevision({
    workspaceId: workspace.workspaceId,
    contextGraphId: workspace.contextGraphId,
    pageId: branch.global_page_id,
    content,
    path: branch.path,
    locale: branch.locale,
    title: branch.title,
    authorIdentity: options.authorIdentity,
    originNodeIdentity: options.nodeIdentity,
    createdAt: timestamp,
    tipIds: tips
  })

  const state = store.getPageState(workspace.contextGraphId, branch.global_page_id)
  let wikiPageId = state?.wiki_page_id ?? null
  try {
    if (wikiPageId) {
      await options.wiki.updatePage(wikiPageId, {
        content,
        title: branch.title,
        render: options.render(content)
      })
    } else {
      const created = await options.wiki.createPage({
        path: branch.path,
        locale: branch.locale,
        title: branch.title,
        content,
        editor: 'markdown',
        publishState: 'published',
        render: options.render(content)
      })
      wikiPageId = created.page?.id ?? null
    }
  } catch (error) {
    return { ok: false, code: classifyApplyError(error) }
  }
  if (wikiPageId === null) return { ok: false, code: 'APPLY_FAILED' }

  store.appendRevision({
    revision_id: revision.revisionId,
    global_page_id: revision.pageId,
    parents_json: JSON.stringify(revision.parentRevisionIds),
    author_identity: revision.authorIdentity,
    origin_workspace_id: revision.workspaceId,
    schema_version: revision.schemaVersion,
    path: revision.path,
    locale: revision.locale,
    title: revision.title,
    deleted: 0,
    content_hash: revision.contentHash,
    body: Buffer.from(content, 'utf8'),
    chunk_hashes_json: JSON.stringify(
      chunkRevision(revision, options.chunkBudgetBytes).map((chunk) => chunk.sha256)
    ),
    ka_name: null,
    acceptance: 'accepted',
    received_at: timestamp,
    applied_at: timestamp
  })
  store.upsertPageState({
    context_graph_id: workspace.contextGraphId,
    global_page_id: revision.pageId,
    wiki_site_id: workspace.wikijs.siteId,
    wiki_page_id: wikiPageId,
    path: revision.path,
    locale: revision.locale,
    is_private_flag: state?.is_private_flag ?? 0,
    accepted_head_ids_json: JSON.stringify([revision.revisionId]),
    last_applied_rev_id: revision.revisionId,
    last_exported_rev_id: state?.last_exported_rev_id ?? null,
    wiki_version_id: null,
    state: 'synced',
    last_error: null,
    updated_at: timestamp
  })
  recordEcho(store, workspace.wikijs.siteId, wikiPageId, {
    contentHash: revision.contentHash,
    revisionId: revision.revisionId
  })
  enqueueMergeRevision(store, {
    input: {
      workspaceId: workspace.workspaceId,
      contextGraphId: workspace.contextGraphId,
      pageId: revision.pageId,
      content,
      path: revision.path,
      locale: revision.locale,
      title: revision.title,
      authorIdentity: revision.authorIdentity,
      originNodeIdentity: revision.originNodeIdentity,
      createdAt: timestamp,
      tipIds: tips
    },
    chunkBudgetBytes: options.chunkBudgetBytes,
    ...(options.now === undefined ? {} : { now: timestamp })
  })
  return { ok: true, revision }
}

function classifyApplyError(
  error: unknown
): 'BLOCKED_LOCKED' | 'PATH_CONFLICT' | 'APPLY_FAILED' {
  if (error instanceof WikiJsError && error.status === 423) return 'BLOCKED_LOCKED'
  if (
    (error instanceof WikiJsError && error.status === 409) ||
    (error instanceof Error && /unique|constraint|path/i.test(error.message))
  ) {
    return 'PATH_CONFLICT'
  }
  return 'APPLY_FAILED'
}
