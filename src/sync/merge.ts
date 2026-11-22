import { chunkRevision, createRevisionEnvelope, computeContentHash, REVISION_SCHEMA_VERSION, type RevisionEnvelope } from '../domain/revisions/envelope.js'
import { activeTipIds, mergeParentIds } from '../domain/revisions/dag.js'
import type { Chunk } from '../canonical/chunker.js'
import { pageKeyFor, revisionKaName, revisionShort } from '../adapters/dkg/quads.js'
import { WikiJsClient, WikiJsError } from '../adapters/wikijs/client.js'
import {
  isFederatedApplyAllowed,
  normalizePath,
  type BridgeMode,
  type InboundMode
} from '../domain/workspaces/policy.js'
import type { PageStateRow, RevisionRow, Store } from '../storage/store.js'
import { enqueueRevisionExport } from './outbox.js'
import { recordEcho, clearEcho } from './echo.js'
import { globalLockKey, pathLockKey, wikiLockKey, withOrderedLocks } from './locks.js'

/**
 * Tips that must be cited by a resolution: this workspace's acceptance set plus
 * every unmerged `proposed` leaf (SYNC_PROTOCOL §5, DATA_MODEL §4). A retained
 * revision with a missing parent is a gap, not a tip.
 */
export function collectActiveTips(
  store: Store,
  contextGraphId: string,
  pageId: string
): string[] {
  const state = store.getPageState(contextGraphId, pageId)
  const head =
    state === undefined ? [] : (JSON.parse(state.accepted_head_ids_json) as string[])
  return activeTipIds(store.listRevisionsByPage(pageId), head)
}

/**
 * `proposed -> superseded` is the only transition a resolved branch may take.
 * A merge resolves the whole chain it cites: every `proposed` ancestor reachable
 * from its parents is superseded too, so an intermediate hop never lingers as a
 * branch that a later scan reads as divergent.
 */
export function markProposedSuperseded(store: Store, revisionIds: readonly string[]): number {
  let superseded = 0
  const queue = [...revisionIds]
  const visited = new Set<string>()
  while (queue.length > 0) {
    const revisionId = queue.shift()!
    if (visited.has(revisionId)) continue
    visited.add(revisionId)
    const row = store.getRevision(revisionId)
    if (row?.acceptance !== 'proposed') continue
    store.setAcceptance(revisionId, 'superseded')
    superseded += 1
    queue.push(...(JSON.parse(row.parents_json) as string[]))
  }
  return superseded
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
  /** A resolution that tombstones the page exports `delete`, not `merge`. */
  operation?: RevisionEnvelope['operation']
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
    operation: input.operation ?? 'merge',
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
  | {
      ok: false
      code:
        | 'BRANCH_MISSING'
        | 'MERGE_MISSING_TIP'
        | 'BLOCKED_LOCKED'
        | 'PATH_CONFLICT'
        | 'APPLY_FAILED'
    }

export interface BranchResolutionOptions {
  store: Store
  wiki: WikiJsClient
  workspace: { workspaceId: string; contextGraphId: string; wikijs: { siteId: string } }
  branchRevisionId: string
  authorIdentity: string
  nodeIdentity: string
  chunkBudgetBytes: number
  render: (markdown: string) => string
  /** Absent means Mode A: a merge writes to Wiki.js, which only Mode C may do. */
  mode?: BridgeMode
  inboundMode?: InboundMode
  now?: () => Date
}

export interface MergeResolutionOptions {
  store: Store
  wiki: WikiJsClient
  workspace: { workspaceId: string; contextGraphId: string; wikijs: { siteId: string } }
  pageId: string
  content: string
  path: string
  locale: string
  title: string
  authorIdentity: string
  nodeIdentity: string
  chunkBudgetBytes: number
  render: (markdown: string) => string
  /** Resolve to a tombstone: the wiki page is deleted and the merge exports `delete`. */
  deleted?: boolean
  /** Absent means Mode A: a merge writes to Wiki.js, which only Mode C may do. */
  mode?: BridgeMode
  inboundMode?: InboundMode
  now?: () => Date
}

type LockedResolution =
  | { kind: 'done'; result: BranchResolution }
  | { kind: 'expand'; missing: string[] }

/** A merge writes the resolved text to Wiki.js: refuse unless Mode C applies. */
function assertFederatedMerge(
  mode: BridgeMode | undefined,
  inboundMode: InboundMode | undefined
): void {
  if (!isFederatedApplyAllowed(mode ?? 'shared', inboundMode ?? 'proposals-only')) {
    throw new Error(
      'MERGE_REQUIRES_FEDERATED_MODE: resolving a branch writes to Wiki.js, which only mode "federated" with inbound.mode "federated-apply" allows'
    )
  }
}

/**
 * Locally resolve a divergence: write the resolved text, queue one merge
 * revision citing every tip, and leave `page_state` synced so outbound capture
 * resumes. Never triggered by an ordinary page save.
 */
export async function buildAndEnqueueMergeRevision(
  options: MergeResolutionOptions
): Promise<BranchResolution> {
  assertFederatedMerge(options.mode, options.inboundMode)
  const { store } = options
  const state = store.getPageState(options.workspace.contextGraphId, options.pageId)
  const path = normalizePath(options.path)
  const held = [
    globalLockKey(options.workspace.contextGraphId, options.pageId),
    pathLockKey(options.workspace.wikijs.siteId, options.locale, path),
    ...(state?.wiki_page_id
      ? [wikiLockKey(options.workspace.wikijs.siteId, state.wiki_page_id)]
      : [])
  ]
  // Re-read under the locks: a concurrent first apply may reveal a wiki page.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const outcome = await withOrderedLocks(held, () =>
      buildMergeLocked(options, new Set(held))
    )
    if (outcome.kind === 'done') return outcome.result
    held.push(...outcome.missing)
  }
  return { ok: false, code: 'APPLY_FAILED' }
}

async function buildMergeLocked(
  options: MergeResolutionOptions,
  held: ReadonlySet<string>
): Promise<LockedResolution> {
  const { store, workspace } = options
  const state = store.getPageState(workspace.contextGraphId, options.pageId)
  if (!state) return { kind: 'done', result: { ok: false, code: 'BRANCH_MISSING' } }
  const path = normalizePath(options.path)
  const missing = [
    globalLockKey(workspace.contextGraphId, options.pageId),
    pathLockKey(workspace.wikijs.siteId, options.locale, path),
    ...(state.wiki_page_id ? [wikiLockKey(workspace.wikijs.siteId, state.wiki_page_id)] : [])
  ].filter((key) => !held.has(key))
  if (missing.length > 0) return { kind: 'expand', missing }

  const timestamp = (options.now?.() ?? new Date()).toISOString()
  const tips = collectActiveTips(store, workspace.contextGraphId, options.pageId)
  // A head with no durable row cannot be cited safely: recover it, never drop it.
  if (tips.some((revisionId) => store.getRevision(revisionId) === undefined)) {
    return { kind: 'done', result: { ok: false, code: 'MERGE_MISSING_TIP' } }
  }
  // Two global ids may never share a path; refuse before writing the wiki.
  const pathConflict = store.getPageStateByPath(workspace.wikijs.siteId, path, options.locale)
  if (pathConflict && pathConflict.global_page_id !== options.pageId) {
    return { kind: 'done', result: { ok: false, code: 'PATH_CONFLICT' } }
  }
  const deleted = options.deleted === true
  const input: MergeRevisionInput = {
    workspaceId: workspace.workspaceId,
    contextGraphId: workspace.contextGraphId,
    pageId: options.pageId,
    content: deleted ? '' : options.content,
    path,
    locale: options.locale,
    title: options.title,
    authorIdentity: options.authorIdentity,
    originNodeIdentity: options.nodeIdentity,
    createdAt: timestamp,
    tipIds: tips,
    ...(deleted ? { operation: 'delete' as const } : {})
  }
  const revision = buildMergeRevision(input)

  let wikiPageId = state.wiki_page_id
  try {
    if (deleted) {
      if (wikiPageId) {
        try {
          await options.wiki.deletePage(wikiPageId)
        } catch (error) {
          if (!(error instanceof WikiJsError && error.status === 404)) throw error
        }
      }
      wikiPageId = null
    } else if (wikiPageId) {
      await options.wiki.updatePage(wikiPageId, {
        content: options.content,
        title: options.title,
        render: options.render(options.content)
      })
    } else {
      // `null` after a tombstone, or a page never written here: restore via create.
      const created = await options.wiki.createPage({
        path,
        locale: options.locale,
        title: options.title,
        content: options.content,
        editor: 'markdown',
        publishState: 'published',
        render: options.render(options.content)
      })
      wikiPageId = created.page?.id ?? null
    }
  } catch (error) {
    return { kind: 'done', result: { ok: false, code: classifyApplyError(error) } }
  }
  if (
    !deleted &&
    (wikiPageId === null || !(await readBackMatches(options.wiki, wikiPageId, revision)))
  ) {
    return { kind: 'done', result: { ok: false, code: 'APPLY_FAILED' } }
  }

  const queued = enqueueMergeRevision(store, {
    input,
    chunkBudgetBytes: options.chunkBudgetBytes,
    ...(options.now === undefined ? {} : { now: timestamp })
  })
  persistResolvedMerge(
    store,
    workspace.contextGraphId,
    workspace.wikijs.siteId,
    state,
    wikiPageId,
    queued,
    timestamp
  )
  if (deleted) {
    if (state.wiki_page_id) clearEcho(store, workspace.wikijs.siteId, state.wiki_page_id)
  } else if (wikiPageId !== null) {
    recordEcho(store, workspace.wikijs.siteId, wikiPageId, {
      contentHash: revision.contentHash,
      revisionId: revision.revisionId
    })
  }
  return { kind: 'done', result: { ok: true, revision } }
}

/** The merge row is durable before the state points at it, so capture can resume. */
function persistResolvedMerge(
  store: Store,
  contextGraphId: string,
  siteId: string,
  state: PageStateRow,
  wikiPageId: string | null,
  queued: EnqueuedMerge,
  timestamp: string
): void {
  const { revision, chunks } = queued
  const deleted = revision.operation === 'delete'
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
    operation: revision.operation,
    deleted: deleted ? 1 : 0,
    content_hash: revision.contentHash,
    body: deleted ? null : Buffer.from(revision.content, 'utf8'),
    chunk_hashes_json: JSON.stringify(chunks.map((chunk) => chunk.sha256)),
    ka_name: null,
    acceptance: 'accepted',
    received_at: timestamp,
    applied_at: timestamp
  })
  markProposedSuperseded(store, revision.parentRevisionIds)
  store.upsertPageState({
    context_graph_id: contextGraphId,
    global_page_id: revision.pageId,
    wiki_site_id: siteId,
    wiki_page_id: deleted ? null : wikiPageId,
    path: revision.path,
    locale: revision.locale,
    is_private_flag: state.is_private_flag,
    accepted_head_ids_json: JSON.stringify([revision.revisionId]),
    last_applied_rev_id: revision.revisionId,
    last_exported_rev_id: state.last_exported_rev_id,
    wiki_version_id: null,
    state: deleted ? 'tombstoned' : 'synced',
    last_error: null,
    updated_at: timestamp
  })
}

async function readBackMatches(
  wiki: WikiJsClient,
  wikiPageId: string,
  revision: RevisionEnvelope
): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const page = await wiki.getPageById(wikiPageId)
      if (computeContentHash(page.content ?? '') === revision.contentHash) return true
    } catch {
      // One retry; a persistent mismatch is reported, never recorded as applied.
    }
  }
  return false
}

/**
 * Explicit "accept this branch" resolution: write the chosen branch's text and
 * queue one merge revision citing every tip. Never triggered by a page save.
 */
export async function acceptBranchResolution(
  options: BranchResolutionOptions
): Promise<BranchResolution> {
  assertFederatedMerge(options.mode, options.inboundMode)
  const branch = options.store.getRevision(options.branchRevisionId)
  if (!branch) return { ok: false, code: 'BRANCH_MISSING' }
  const deleted = branch.deleted === 1
  return buildAndEnqueueMergeRevision({
    store: options.store,
    wiki: options.wiki,
    workspace: options.workspace,
    pageId: branch.global_page_id,
    content: branch.body === null ? '' : branch.body.toString('utf8'),
    path: branch.path,
    locale: branch.locale,
    title: branch.title,
    authorIdentity: options.authorIdentity,
    nodeIdentity: options.nodeIdentity,
    chunkBudgetBytes: options.chunkBudgetBytes,
    render: options.render,
    deleted,
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    ...(options.inboundMode === undefined ? {} : { inboundMode: options.inboundMode }),
    ...(options.now === undefined ? {} : { now: options.now })
  })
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
