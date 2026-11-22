import { randomUUID } from 'node:crypto'
import type { WikiPage } from '../adapters/wikijs/client.js'
import { WikiJsClient, WikiJsError } from '../adapters/wikijs/client.js'
import type { Chunk } from '../canonical/chunker.js'
import type { Config, WorkspaceConfig } from '../config/index.js'
import {
  REVISION_SCHEMA_VERSION,
  chunkRevision,
  computeContentHash,
  createRevisionEnvelope,
  type RevisionEnvelope
} from '../domain/revisions/envelope.js'
import {
  detectCrossGraphMove,
  evaluatePageForExport,
  matchWorkspace,
  normalizePath,
  type PolicyReason,
  type WorkspacePolicy
} from '../domain/workspaces/policy.js'
import {
  REV_SHORT_LENGTHS,
  buildRevisionParts,
  pageKeyFor,
  quadDigest,
  revisionKaName,
  revisionShort,
  type RevisionPart
} from '../adapters/dkg/quads.js'
import type { PageStateRow, Store } from '../storage/store.js'
import { enqueueRevisionExport } from './outbox.js'
import { clearEcho, isEchoSuppressed, recordEchoSuppressed } from './echo.js'
import {
  globalLockKey,
  pathLockKey,
  wikiLockKey,
  withOrderedLocks
} from './locks.js'

export interface KnownPage {
  globalPageId: string
  path: string
  /** Workspace/graph that owns the mapping; never inferred from the new path. */
  workspaceId?: string
  contextGraphId?: string
}

export type CaptureSkipReason =
  | PolicyReason
  | 'CROSS_GRAPH_MOVE_BLOCKED'
  | 'DIVERGENT'
  | 'OUTBOX_FULL'
  | 'MISSING_PAGE'
  | 'TOMBSTONED'
  | 'ECHO_SUPPRESSED'
  | 'STOPPING'

export interface CaptureContext {
  config: Config
  workspace: WorkspaceConfig
  policies: readonly WorkspacePolicy[]
  wiki: WikiJsClient
  store: Store
  authorIdentity: string
  nodeIdentity: string
  knownPages: ReadonlyMap<string, KnownPage>
  now?: () => Date
  /** Cooperative shutdown: stop before the next work item, never mid-request. */
  shouldStop?: () => boolean
}

export interface CapturedRevision {
  page: WikiPage | undefined
  globalPageId: string
  revision: RevisionEnvelope
  chunks: Chunk[]
  parts: RevisionPart[]
  quadCount: number
  quadDigest: string
  changed: boolean
  newGlobalId: boolean
}

export type CaptureResult =
  | { status: 'planned'; capture: CapturedRevision }
  | { status: 'queued'; capture: CapturedRevision; outboxId: string }
  | { status: 'unchanged'; capture: CapturedRevision }
  | {
      status: 'skipped'
      reason: CaptureSkipReason
      path?: string
      fromContextGraphId?: string
      toContextGraphId?: string
    }
  | { status: 'error'; path?: string; message: string }

export interface CaptureOptions {
  mode: 'plan' | 'enqueue'
  page?: WikiPage
  locale?: string
}

type CaptureOutcome =
  | { kind: 'done'; result: CaptureResult }
  | { kind: 'expand'; missing: string[] }

export async function capturePage(
  context: CaptureContext,
  wikiPageId: string,
  options: CaptureOptions
): Promise<CaptureResult> {
  if (context.shouldStop?.() === true) {
    return { status: 'skipped', reason: 'STOPPING' }
  }
  const held = initialLockKeys(context, wikiPageId, options)
  // A page that gains a mapping while we wait needs its global and path locks too;
  // the acquisition is released and retried as a sorted set, never nested.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const outcome = await withOrderedLocks(held, () =>
      capturePageUnderLocks(context, wikiPageId, options, new Set(held))
    )
    if (outcome.kind === 'done') return outcome.result
    held.push(...outcome.missing)
  }
  throw new Error(`capture lock set did not converge for wiki page ${wikiPageId}`)
}

function initialLockKeys(
  context: CaptureContext,
  wikiPageId: string,
  options: CaptureOptions
): string[] {
  const siteId = context.workspace.wikijs.siteId
  const keys = [wikiLockKey(siteId, wikiPageId)]
  const existing = context.store.getPageStateByWikiPage(
    context.workspace.contextGraphId,
    siteId,
    wikiPageId
  )
  if (existing) keys.push(...stateLockKeys(context, existing))
  if (options.page) keys.push(pathLockKey(siteId, options.page.locale, options.page.path))
  return keys
}

function stateLockKeys(context: CaptureContext, state: PageStateRow): string[] {
  return [
    globalLockKey(context.workspace.contextGraphId, state.global_page_id),
    pathLockKey(context.workspace.wikijs.siteId, state.locale, state.path)
  ]
}

async function capturePageUnderLocks(
  context: CaptureContext,
  wikiPageId: string,
  options: CaptureOptions,
  held: ReadonlySet<string>
): Promise<CaptureOutcome> {
  let page = options.page
  if (!page) {
    try {
      page = await context.wiki.getPageById(
        wikiPageId,
        options.locale === undefined ? {} : { locale: options.locale }
      )
    } catch (error) {
      if (!(error instanceof WikiJsError && error.status === 404)) {
        return { kind: 'done', result: { status: 'error', message: (error as Error).message } }
      }
      const existing = context.store.getPageStateByWikiPage(
        context.workspace.contextGraphId,
        context.workspace.wikijs.siteId,
        wikiPageId
      )
      const missing = (existing === undefined ? [] : stateLockKeys(context, existing)).filter(
        (key) => !held.has(key)
      )
      if (missing.length > 0) return { kind: 'expand', missing }
      return {
        kind: 'done',
        result: await handleMissingPage(context, wikiPageId, options.mode, existing)
      }
    }
  }

  if (options.mode === 'enqueue') clearMissingMarker(context, wikiPageId)
  const existing = context.store.getPageStateByWikiPage(
    context.workspace.contextGraphId,
    context.workspace.wikijs.siteId,
    page.id
  )
  const needed = [
    wikiLockKey(context.workspace.wikijs.siteId, page.id),
    pathLockKey(context.workspace.wikijs.siteId, page.locale, page.path),
    ...(existing === undefined ? [] : stateLockKeys(context, existing))
  ]
  const missing = needed.filter((key) => !held.has(key))
  if (missing.length > 0) return { kind: 'expand', missing }
  return {
    kind: 'done',
    result: await capturePageObject(context, page, existing, options.mode)
  }
}

async function capturePageObject(
  context: CaptureContext,
  page: WikiPage,
  existing: PageStateRow | undefined,
  mode: 'plan' | 'enqueue'
): Promise<CaptureResult> {
  const { workspace, store, policies } = context
  const known = context.knownPages.get(`${workspace.wikijs.siteId}\u0000${page.id}`)
  const previousPath = known?.path ?? existing?.path

  if (previousPath) {
    const move = detectCrossGraphMove(previousPath, page.path, policies)
    if (!move.allowed) {
      if (mode === 'enqueue') {
        writeAudit(
          context,
          existing?.global_page_id ?? null,
          move.code,
          move.fromContextGraphId,
          move.toContextGraphId
        )
      }
      restrictKnownMapping(context, existing, move.code, mode)
      return {
        status: 'skipped',
        reason: move.code,
        path: page.path,
        fromContextGraphId: move.fromContextGraphId,
        toContextGraphId: move.toContextGraphId
      }
    }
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
    const owner = matchWorkspace(page.path, policies)
    restrictKnownMapping(context, existing, decision.reason, mode)
    if (owner?.workspaceId === workspace.workspaceId || existing) {
      return { status: 'skipped', reason: decision.reason, path: page.path }
    }
    return { status: 'skipped', reason: decision.reason }
  }
  if (decision.workspace.workspaceId !== workspace.workspaceId) {
    restrictKnownMapping(context, existing, 'OUTSIDE_NAMESPACE', mode)
    return { status: 'skipped', reason: 'OUTSIDE_NAMESPACE', path: page.path }
  }
  if (page.content === undefined) {
    restrictKnownMapping(context, existing, 'PRIVATE_PAGE', mode)
    return { status: 'skipped', reason: 'PRIVATE_PAGE', path: page.path }
  }

  const path = normalizePath(page.path)
  // Applied content read back as a local edit is an echo, not a new revision.
  if (existing && isEchoSuppressed(store, existing, workspace.wikijs.siteId, page.id, computeContentHash(page.content))) {
    if (mode === 'enqueue') {
      recordEchoSuppressed(store)
      store.writeAudit({
        ts: nowIso(context),
        principal: 'bridge',
        action: 'capture',
        context_graph_id: workspace.contextGraphId,
        global_page_id: existing.global_page_id,
        revision_id: existing.last_applied_rev_id,
        submission_id: null,
        ka_name: null,
        idempotency_key: null,
        outcome: 'noop',
        error_code: 'ECHO_SUPPRESSED'
      })
      if (existing.state === 'restricted') {
        // Full live eligibility is established and the body is the applied echo:
        // restore access without creating a revision or changing identity.
        upsertMapping(context, page, path, existing.global_page_id, existing, nowIso(context))
      }
    }
    return { status: 'skipped', reason: 'ECHO_SUPPRESSED', path }
  }
  const pathConflict = store.getPageStateByPath(workspace.wikijs.siteId, path, page.locale)
  if (pathConflict && pathConflict.wiki_page_id !== page.id) {
    writeAudit(context, pathConflict.global_page_id, 'PATH_CONFLICT')
    return { status: 'skipped', reason: 'PATH_CONFLICT', path }
  }
  if (existing?.state === 'divergent') {
    return { status: 'skipped', reason: 'DIVERGENT', path }
  }

  const now = nowIso(context)
  const globalPageId = existing?.global_page_id ?? `urn:uuid:${randomUUID()}`
  const parents = existing ? (JSON.parse(existing.accepted_head_ids_json) as string[]) : []
  const lastExported = existing?.last_exported_rev_id
    ? store.getRevision(existing.last_exported_rev_id)
    : undefined
  // Compare against the last exported revision, not `page_state.path`, which a scan may
  // have refreshed before the rename was classified.
  const operation = !lastExported
    ? 'create'
    : lastExported.deleted === 1
      ? 'restore'
      : normalizePath(lastExported.path) === path
        ? 'update'
        : 'rename'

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
    authorIdentity: context.authorIdentity,
    authorType: 'agent',
    originNodeIdentity: context.nodeIdentity,
    createdAt: page.updatedAt ?? now,
    tags: page.tags ?? [],
    links: [],
    sources: [],
    policyVersion: 1
  })

  const chunks = chunkRevision(revision, context.config.chunkBudgetBytes)
  const pageKey = pageKeyFor(globalPageId)
  const short = chooseRevShort(store, pageKey, revision.revisionId)
  const parts = buildRevisionParts({
    revision,
    pageKey,
    revShort: short,
    chunks,
    maxKaBytes: context.config.maxKaBytes
  })
  const changed = !(
    lastExported &&
    lastExported.content_hash === revision.contentHash &&
    lastExported.deleted === 0 &&
    lastExported.path === revision.path &&
    lastExported.locale === revision.locale &&
    lastExported.title === revision.title
  )
  const capture: CapturedRevision = {
    page,
    globalPageId,
    revision,
    chunks,
    parts,
    quadCount: parts.reduce((sum, part) => sum + part.quads.length, 0),
    quadDigest: quadDigest(parts.flatMap((part) => part.quads)),
    changed,
    newGlobalId: existing === undefined
  }

  if (mode === 'plan') {
    return { status: 'planned', capture }
  }
  if (!changed) {
    // Restriction is cleared only after the page is observed eligible again.
    upsertMapping(context, page, path, globalPageId, existing, now)
    return { status: 'unchanged', capture }
  }
  if (outboxDepth(store) >= context.config.maxOutboxDepth) {
    return { status: 'skipped', reason: 'OUTBOX_FULL', path }
  }

  // A genuinely new local body supersedes whatever the bridge last applied, so the
  // old echo entry must not suppress a later revert.
  clearEcho(store, workspace.wikijs.siteId, page.id)
  upsertMapping(context, page, path, globalPageId, existing, now)
  const queued = enqueueRevisionExport(store, {
    workspaceId: workspace.workspaceId,
    contextGraphId: workspace.contextGraphId,
    pageId: globalPageId,
    pageKey,
    revShort: short,
    kaName: revisionKaName(pageKey, short),
    envelope: revision,
    chunks,
    now
  })
  return { status: 'queued', capture, outboxId: queued.row.id }
}

async function handleMissingPage(
  context: CaptureContext,
  wikiPageId: string,
  mode: 'plan' | 'enqueue',
  existing: PageStateRow | undefined
): Promise<CaptureResult> {
  if (!existing) return { status: 'skipped', reason: 'MISSING_PAGE' }
  if (existing.state === 'tombstoned') return { status: 'skipped', reason: 'TOMBSTONED' }

  const key = missingCursorKey(context, wikiPageId)
  const stored = Number.parseInt(context.store.getCursor(key) ?? '0', 10)
  // A planning run never advances sync state; it reports what a live run would do.
  const misses = (Number.isFinite(stored) && stored > 0 ? stored : 0) + 1
  if (mode === 'enqueue') context.store.setCursor(key, String(misses))
  if (misses < 2) return { status: 'skipped', reason: 'MISSING_PAGE' }

  // The caller already holds this page's global, path and wiki locks.
  return captureTombstoneLocked(context, existing, mode)
}

/** `deleted: true` revision over the empty body (DATA_MODEL §1). */
export async function captureTombstone(
  context: CaptureContext,
  state: PageStateRow,
  mode: 'plan' | 'enqueue'
): Promise<CaptureResult> {
  return withOrderedLocks(
    [globalLockKey(context.workspace.contextGraphId, state.global_page_id)],
    () => captureTombstoneLocked(context, state, mode)
  )
}

async function captureTombstoneLocked(
  context: CaptureContext,
  state: PageStateRow,
  mode: 'plan' | 'enqueue'
): Promise<CaptureResult> {
  const { store, workspace } = context
  // Re-read under the lock; another capture may have diverged the page meanwhile.
  const current = store.getPageState(state.context_graph_id, state.global_page_id) ?? state
  if (current.state === 'divergent') {
    return { status: 'skipped', reason: 'DIVERGENT', path: current.path }
  }
  if (current.state === 'tombstoned') return { status: 'skipped', reason: 'TOMBSTONED' }
  if (current.last_exported_rev_id) {
    const lastExport = store.getRevision(current.last_exported_rev_id)
    if (lastExport?.deleted === 1) return { status: 'skipped', reason: 'TOMBSTONED' }
  }

  const now = nowIso(context)
  const parents = JSON.parse(current.accepted_head_ids_json) as string[]
  const last = current.last_exported_rev_id
    ? store.getRevision(current.last_exported_rev_id)
    : undefined
  const revision = createRevisionEnvelope({
    schemaVersion: REVISION_SCHEMA_VERSION,
    workspaceId: workspace.workspaceId,
    contextGraphId: workspace.contextGraphId,
    pageId: current.global_page_id,
    parentRevisionIds: parents,
    operation: 'delete',
    path: current.path,
    locale: current.locale,
    title: last?.title ?? current.path,
    description: '',
    format: 'markdown',
    content: '',
    authorIdentity: context.authorIdentity,
    authorType: 'service',
    originNodeIdentity: context.nodeIdentity,
    createdAt: now,
    tags: [],
    links: [],
    sources: [],
    policyVersion: 1
  })

  const chunks = chunkRevision(revision, context.config.chunkBudgetBytes)
  const pageKey = pageKeyFor(current.global_page_id)
  const short = chooseRevShort(store, pageKey, revision.revisionId)
  const parts = buildRevisionParts({
    revision,
    pageKey,
    revShort: short,
    chunks,
    maxKaBytes: context.config.maxKaBytes
  })
  const capture: CapturedRevision = {
    page: undefined,
    globalPageId: current.global_page_id,
    revision,
    chunks,
    parts,
    quadCount: parts.reduce((sum, part) => sum + part.quads.length, 0),
    quadDigest: quadDigest(parts.flatMap((part) => part.quads)),
    changed: true,
    newGlobalId: false
  }

  if (mode === 'plan') return { status: 'planned', capture }
  if (outboxDepth(store) >= context.config.maxOutboxDepth) {
    return { status: 'skipped', reason: 'OUTBOX_FULL', path: current.path }
  }
  const queued = enqueueRevisionExport(store, {
    workspaceId: workspace.workspaceId,
    contextGraphId: workspace.contextGraphId,
    pageId: current.global_page_id,
    pageKey,
    revShort: short,
    kaName: revisionKaName(pageKey, short),
    envelope: revision,
    chunks,
    now
  })
  return { status: 'queued', capture, outboxId: queued.row.id }
}

/** Recycle-bin scan: every previously exported page now in the bin gets a tombstone. */
export async function captureDeletedPages(
  context: CaptureContext,
  mode: 'plan' | 'enqueue'
): Promise<CaptureResult[]> {
  const locales = new Set(
    context.store
      .listPageStates()
      .filter((state) => state.context_graph_id === context.workspace.contextGraphId)
      .map((state) => state.locale)
  )
  if (locales.size === 0) locales.add('en')

  const results: CaptureResult[] = []
  for (const locale of locales) {
    let deleted
    try {
      deleted = await context.wiki.getDeletedPages(locale)
    } catch {
      continue
    }
    for (const entry of deleted) {
      if (context.shouldStop?.() === true) return results
      const state = context.store.getPageStateByWikiPage(
        context.workspace.contextGraphId,
        context.workspace.wikijs.siteId,
        entry.pageId
      )
      if (!state) continue
      if (mode === 'enqueue') {
        context.store.setCursor(missingCursorKey(context, entry.pageId), '2')
      }
      results.push(await captureTombstone(context, state, mode))
    }
  }
  return results
}

function chooseRevShort(store: Store, pageKey: string, revisionId: string): string {
  for (const length of REV_SHORT_LENGTHS) {
    const short = revisionShort(revisionId, length)
    const existing = store.findRevisionByKaName(revisionKaName(pageKey, short))
    if (!existing || existing.revision_id === revisionId) return short
  }
  throw new Error(`revision short id collided to 64 hex characters for ${revisionId}`)
}

function restrictKnownMapping(
  context: CaptureContext,
  existing: PageStateRow | undefined,
  reason: string,
  mode: 'plan' | 'enqueue'
): void {
  if (!existing || mode === 'plan') return
  const acceptedHeads = (() => {
    try {
      const parsed = JSON.parse(existing.accepted_head_ids_json) as unknown
      return Array.isArray(parsed) ? parsed.length : 0
    } catch {
      return 0
    }
  })()
  // No body is exported: keep the global id, heads and last exported revision, but
  // stop every MCP read/search/note/proposal path from treating the page as public.
  context.store.upsertPageState({
    ...existing,
    // Leave the old path/time metadata in place: a restriction is not a rename and
    // must not create a new mapping or collide with another page's path.
    is_private_flag: 1,
    state: 'restricted',
    last_error: reason,
    updated_at: nowIso(context)
  })
  if (
    existing.is_private_flag === 0 &&
    (existing.last_exported_rev_id !== null || acceptedHeads > 0)
  ) {
    writeAudit(context, existing.global_page_id, 'RETENTION_RISK')
  }
}

function upsertMapping(
  context: CaptureContext,
  page: WikiPage,
  path: string,
  globalPageId: string,
  existing: PageStateRow | undefined,
  now: string
): void {
  const wasRestricted = existing?.state === 'restricted'
  context.store.upsertPageState({
    context_graph_id: context.workspace.contextGraphId,
    global_page_id: globalPageId,
    wiki_site_id: context.workspace.wikijs.siteId,
    wiki_page_id: page.id,
    path,
    locale: page.locale,
    is_private_flag: 0,
    accepted_head_ids_json: existing?.accepted_head_ids_json ?? '[]',
    last_applied_rev_id: existing?.last_applied_rev_id ?? null,
    last_exported_rev_id: existing?.last_exported_rev_id ?? null,
    wiki_version_id: null,
    state: wasRestricted
      ? existing?.last_applied_rev_id
        ? 'synced'
        : 'pending'
      : existing?.state ?? 'pending',
    last_error: wasRestricted ? null : existing?.last_error ?? null,
    updated_at: now
  })
}

function outboxDepth(store: Store): number {
  const counts = store.countOutboxByState()
  return (counts.pending ?? 0) + (counts.inflight ?? 0) + (counts.awaiting_recovery ?? 0)
}

function missingCursorKey(context: CaptureContext, wikiPageId: string): string {
  return `missing:${context.workspace.wikijs.siteId}:${wikiPageId}`
}

function clearMissingMarker(context: CaptureContext, wikiPageId: string): void {
  const key = missingCursorKey(context, wikiPageId)
  if (context.store.getCursor(key) !== undefined) context.store.setCursor(key, '0')
}

function writeAudit(
  context: CaptureContext,
  globalPageId: string | null,
  errorCode: string,
  contextGraphId = context.workspace.contextGraphId,
  targetContextGraphId: string | null = null
): void {
  context.store.writeAudit({
    ts: nowIso(context),
    principal: 'bridge',
    action: 'capture',
    context_graph_id: contextGraphId,
    target_context_graph_id: targetContextGraphId,
    global_page_id: globalPageId,
    revision_id: null,
    submission_id: null,
    ka_name: null,
    idempotency_key: null,
    outcome: 'blocked',
    error_code: errorCode
  })
}

function nowIso(context: { now?: () => Date }): string {
  return (context.now?.() ?? new Date()).toISOString()
}

/** Exported for tests: the empty-body hash a tombstone must carry. */
export const TOMBSTONE_CONTENT_HASH = computeContentHash('')
