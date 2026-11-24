import { DkgClient, DkgError, type DkgQuad } from '../adapters/dkg/client.js'
import { parseRdfTermValue, RDF_TYPE, WJD_NS } from '../adapters/dkg/quads.js'
import { WikiJsClient, WikiJsError, type WikiPage } from '../adapters/wikijs/client.js'
import { assertBridgeTokenScope } from '../adapters/wikijs/scope.js'
import { sha256Hex } from '../canonical/chunker.js'
import type { Config, WorkspaceConfig } from '../config/index.js'
import { computeContentHash } from '../domain/revisions/envelope.js'
import {
  classifyMountedPath,
  isDraftPromotion,
  isSubgraphMounted,
  mountAssetPath,
  mountIndexPath,
  mountRootPath,
  sanitizeMountSlug,
  type DkgMountPolicy,
  type MountCategory
} from '../domain/workspaces/mount.js'
import { isDkgMountAllowed, normalizePath } from '../domain/workspaces/policy.js'
import {
  attachProvenanceHeader,
  categoryForKind,
  detectAssetKind,
  markdownToQuads,
  parseMarkdownStatus,
  parseProvenanceHeader,
  renderAssetMarkdown,
  renderGraphIndex,
  renderOrchestrationBoard,
  stripProvenanceHeader,
  type GraphIndexSubgraphSummary,
  type OrchestrationBoardItem,
  type ProjectedKind,
  type ProjectedLayer,
  type ProjectedStatus,
  type SimpleQuad
} from '../projection/markdown.js'
import type { Store } from '../storage/store.js'
import { renderMarkdown } from './inbound.js'
import { assertCurrentMembership } from './membership.js'

const MOUNT_CURSOR_PREFIX = 'mount:asset:'
const BOARD_CURSOR_PREFIX = 'mount:board:'
const INDEX_CURSOR_PREFIX = 'mount:index:'

export interface TrackedMountAsset {
  wikiPageId: string
  path: string
  subGraph: string
  kaName: string
  category: MountCategory
  kind: ProjectedKind
  layer: ProjectedLayer
  status: ProjectedStatus
  publishState: string
  bodyHash: string
  lastSwmSeenAt?: string
  updatedAt: string
}

export interface CollaborativeSyncReport {
  enabled: boolean
  dryRun: boolean
  subgraphs: string[]
  planned: number
  wmSynced: number
  swmSynced: number
  promoted: number
  projectedToWiki: number
  rehydrated: number
  archived: number
  boardsUpdated: number
  locked: string[]
  errors: Array<{ path: string; message: string }>
}

export interface RehydrateReport {
  dryRun: boolean
  rehydrated: string[]
  skipped: string[]
  localShared: number
  errors: Array<{ path: string; message: string }>
}

function assetCursorKey(contextGraphId: string, subGraph: string, kaName: string): string {
  return `${MOUNT_CURSOR_PREFIX}${contextGraphId}:${subGraph}:${kaName}`
}

function boardCursorKey(contextGraphId: string, subGraph: string): string {
  return `${BOARD_CURSOR_PREFIX}${contextGraphId}:${subGraph}`
}

function indexCursorKey(contextGraphId: string): string {
  return `${INDEX_CURSOR_PREFIX}${contextGraphId}`
}

function parseTrackedAsset(raw: string): TrackedMountAsset | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return undefined
    const obj = parsed as Record<string, unknown>
    if (
      typeof obj.wikiPageId !== 'string' ||
      typeof obj.path !== 'string' ||
      typeof obj.subGraph !== 'string' ||
      typeof obj.kaName !== 'string' ||
      typeof obj.category !== 'string' ||
      typeof obj.kind !== 'string' ||
      typeof obj.layer !== 'string' ||
      typeof obj.status !== 'string' ||
      typeof obj.publishState !== 'string' ||
      typeof obj.bodyHash !== 'string' ||
      typeof obj.updatedAt !== 'string'
    ) {
      return undefined
    }
    return {
      wikiPageId: obj.wikiPageId,
      path: obj.path,
      subGraph: obj.subGraph,
      kaName: obj.kaName,
      category: obj.category as MountCategory,
      kind: obj.kind as ProjectedKind,
      layer: obj.layer as ProjectedLayer,
      status: obj.status as ProjectedStatus,
      publishState: obj.publishState,
      bodyHash: obj.bodyHash,
      updatedAt: obj.updatedAt,
      ...(typeof obj.lastSwmSeenAt === 'string' ? { lastSwmSeenAt: obj.lastSwmSeenAt } : {})
    }
  } catch {
    return undefined
  }
}

function loadTrackedAssets(store: Store, contextGraphId: string): Map<string, TrackedMountAsset> {
  const prefix = `${MOUNT_CURSOR_PREFIX}${contextGraphId}:`
  const out = new Map<string, TrackedMountAsset>()
  for (const row of store.listCursorsByPrefix(prefix)) {
    const parsed = parseTrackedAsset(row.value)
    if (parsed) out.set(row.id, parsed)
  }
  return out
}

function saveTrackedAsset(
  store: Store,
  contextGraphId: string,
  asset: TrackedMountAsset
): string {
  const key = assetCursorKey(contextGraphId, asset.subGraph, asset.kaName)
  store.setCursor(key, JSON.stringify(asset))
  return key
}

function bindingTerm(binding: Record<string, unknown>, key: string): string | undefined {
  const raw = binding[key] ?? binding[`?${key}`]
  if (typeof raw === 'string') return raw
  if (raw && typeof raw === 'object' && 'value' in raw) {
    const val = (raw as { value: unknown }).value
    return typeof val === 'string' ? val : undefined
  }
  return undefined
}

function queryBindings(body: Record<string, unknown>): Array<Record<string, unknown>> {
  const candidates = [
    body.bindings,
    (body.results as Record<string, unknown> | undefined)?.bindings,
    (body.result as Record<string, unknown> | undefined)?.bindings
  ]
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      return candidate.filter(
        (entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object'
      )
    }
  }
  return []
}

interface DiscoveredKaGroup {
  kaName: string
  quads: SimpleQuad[]
}

const SKIPPED_INTERNAL_TYPES = new Set([
  `${WJD_NS}Revision`,
  `${WJD_NS}PageRevision`,
  `${WJD_NS}Head`,
  `${WJD_NS}WorkspaceHead`,
  `${WJD_NS}Note`
])

function kaNameFromGraphUri(graphUri: string): string | undefined {
  if (!graphUri) return undefined
  if (graphUri.includes('/_shared_memory/')) return undefined
  const parts = graphUri.split('/').filter(Boolean)
  const last = parts.at(-1)
  if (!last || last.startsWith('_')) return undefined
  return last
}

function safeMountSlug(raw: string): string {
  try {
    return sanitizeMountSlug(raw)
  } catch {
    return `ka-${sha256Hex(raw).slice(0, 16)}`
  }
}

function kaNameFromSubject(subject: string, graphSlug: string, subGraph: string): string {
  const docPrefix = `urn:wjd:doc:${graphSlug}:${subGraph}:`
  if (subject.startsWith(docPrefix)) {
    return safeMountSlug(subject.slice(docPrefix.length))
  }
  const tail = subject.split(/[#/]/).filter(Boolean).at(-1) ?? subject
  return safeMountSlug(tail)
}

function groupBindingsIntoAssets(
  body: Record<string, unknown>,
  graphSlug: string,
  subGraph: string
): DiscoveredKaGroup[] {
  const rows: Array<{ graphUri: string; quad: SimpleQuad }> = []
  for (const binding of queryBindings(body)) {
    const s = bindingTerm(binding, 's')
    const p = bindingTerm(binding, 'p')
    const o = bindingTerm(binding, 'o')
    if (!s || !p || o === undefined) continue
    const g = bindingTerm(binding, 'g') ?? ''
    rows.push({
      graphUri: g,
      quad: { subject: parseRdfTermValue(s), predicate: parseRdfTermValue(p), object: o }
    })
  }

  const chunkToRoot = new Map<string, string>()
  for (const row of rows) {
    if (row.quad.predicate === `${WJD_NS}of`) {
      chunkToRoot.set(row.quad.subject, parseRdfTermValue(row.quad.object))
    }
  }

  const grouped = new Map<string, { kaNameHint?: string; quads: SimpleQuad[] }>()
  for (const row of rows) {
    const rootSubject = chunkToRoot.get(row.quad.subject) ?? row.quad.subject
    const graphKa = kaNameFromGraphUri(row.graphUri)
    const groupKey = graphKa ? `ka:${graphKa}` : `subj:${rootSubject}`
    let entry = grouped.get(groupKey)
    if (!entry) {
      entry = { ...(graphKa === undefined ? {} : { kaNameHint: graphKa }), quads: [] }
      grouped.set(groupKey, entry)
    }
    entry.quads.push(row.quad)
  }

  const assets: DiscoveredKaGroup[] = []
  for (const entry of grouped.values()) {
    const types = entry.quads
      .filter((q) => q.predicate === RDF_TYPE || q.predicate === 'rdf:type' || q.predicate === 'a')
      .map((q) => parseRdfTermValue(q.object))
    if (types.some((t) => SKIPPED_INTERNAL_TYPES.has(t))) continue
    // Standalone chunk quads without an owning doc are ignored.
    if (types.length > 0 && types.every((t) => t === `${WJD_NS}Chunk`)) continue

    const primarySubject =
      entry.quads.find(
        (q) => !chunkToRoot.has(q.subject) && q.predicate !== `${WJD_NS}of`
      )?.subject ?? entry.quads[0]!.subject
    const rawKaName = entry.kaNameHint ?? kaNameFromSubject(primarySubject, graphSlug, subGraph)
    assets.push({
      kaName: safeMountSlug(rawKaName),
      quads: entry.quads
    })
  }
  return assets
}

function extractOrchestrationItems(quads: readonly SimpleQuad[]): OrchestrationBoardItem[] {
  const bySubject = new Map<string, SimpleQuad[]>()
  for (const quad of quads) {
    const list = bySubject.get(quad.subject) ?? []
    list.push(quad)
    bySubject.set(quad.subject, list)
  }
  const items: OrchestrationBoardItem[] = []
  for (const [subject, list] of bySubject) {
    const val = (names: string[]): string | undefined => {
      for (const q of list) {
        const short = q.predicate.split(/[#:\/]/).at(-1) ?? q.predicate
        if (names.includes(short) || names.includes(q.predicate)) {
          return parseRdfTermValue(q.object)
        }
      }
      return undefined
    }
    const typeVal = val(['type']) ?? 'Item'
    const typeShort = typeVal.split(/[#:\/]/).at(-1) ?? typeVal
    const status = val(['status', 'state', 'outcome', 'verdict'])
    const owner = val(['worker', 'owner', 'assignedTo', 'reviewer', 'author'])
    const summary = val(['label', 'title', 'summary', 'description', 'goal'])
    const updatedAt = val(['updatedAt', 'createdAt', 'ts'])
    items.push({
      subject,
      type: typeShort,
      ...(status === undefined ? {} : { status }),
      ...(owner === undefined ? {} : { owner }),
      ...(summary === undefined ? {} : { summary }),
      ...(updatedAt === undefined ? {} : { updatedAt })
    })
  }
  return items
}

async function listAllWikiPages(wiki: WikiJsClient): Promise<Map<string, { id: string; path: string }>> {
  const byPath = new Map<string, { id: string; path: string }>()
  let offset = 0
  const limit = 100
  while (true) {
    const hits = await wiki.searchPages({ limit, offset })
    for (const hit of hits) {
      byPath.set(normalizePath(hit.path), { id: hit.id, path: hit.path })
    }
    if (hits.length < limit) break
    offset += limit
  }
  return byPath
}

function toWikiCreatePath(normalizedPath: string): string {
  return normalizedPath.replace(/^\/+/, '')
}

async function upsertWikiPage(input: {
  wiki: WikiJsClient
  pagesByPath: Map<string, { id: string; path: string }>
  existingPageId?: string
  targetPath: string
  title: string
  description: string
  markdown: string
  publishState: 'draft' | 'published'
  locale?: string
}): Promise<{ ok: true; pageId: string } | { ok: false; code: 'BLOCKED_LOCKED' | 'FAILED'; message: string }> {
  const normalizedTarget = normalizePath(input.targetPath)
  const matched =
    (input.existingPageId ? { id: input.existingPageId } : undefined) ??
    input.pagesByPath.get(normalizedTarget)

  try {
    if (matched) {
      await input.wiki.updatePage(matched.id, {
        title: input.title,
        description: input.description,
        content: input.markdown,
        publishState: input.publishState,
        render: renderMarkdown(input.markdown)
      })
      input.pagesByPath.set(normalizedTarget, { id: matched.id, path: normalizedTarget })
      return { ok: true, pageId: matched.id }
    }

    const created = await input.wiki.createPage({
      path: toWikiCreatePath(normalizedTarget),
      locale: input.locale ?? 'en',
      title: input.title,
      description: input.description,
      content: input.markdown,
      editor: 'markdown',
      publishState: input.publishState,
      render: renderMarkdown(input.markdown)
    })
    const createdId = created.page?.id
    if (createdId) {
      input.pagesByPath.set(normalizedTarget, { id: createdId, path: normalizedTarget })
      return { ok: true, pageId: createdId }
    }
    const refreshed = await listAllWikiPages(input.wiki)
    const found = refreshed.get(normalizedTarget)
    if (!found) {
      return { ok: false, code: 'FAILED', message: `Wiki.js did not return id for ${normalizedTarget}` }
    }
    input.pagesByPath.set(normalizedTarget, found)
    return { ok: true, pageId: found.id }
  } catch (error) {
    if (error instanceof WikiJsError && error.status === 423) {
      return { ok: false, code: 'BLOCKED_LOCKED', message: error.message }
    }
    return { ok: false, code: 'FAILED', message: (error as Error).message }
  }
}

async function upsertCollaborativeKa(input: {
  dkg: DkgClient
  contextGraphId: string
  subGraphName: string
  kaName: string
  quads: DkgQuad[]
  shareToSwm: boolean
}): Promise<void> {
  try {
    await input.dkg.createKnowledgeAsset({
      contextGraphId: input.contextGraphId,
      subGraphName: input.subGraphName,
      name: input.kaName,
      quads: input.quads,
      finalize: false,
      alsoShareSwm: false
    })
  } catch (error) {
    if (!(error instanceof DkgError) || error.status !== 409) throw error
    try {
      await input.dkg.discardWm(input.kaName, {
        contextGraphId: input.contextGraphId,
        subGraphName: input.subGraphName
      })
    } catch {
      // A KA without an open WM draft may reject discard; writeWm opens/appends.
    }
    await input.dkg.writeWm(input.kaName, {
      contextGraphId: input.contextGraphId,
      subGraphName: input.subGraphName,
      quads: input.quads
    })
  }

  if (input.shareToSwm) {
    await input.dkg.finalizeWm(input.kaName, {
      contextGraphId: input.contextGraphId,
      subGraphName: input.subGraphName
    })
    await input.dkg.shareSwm(input.kaName, {
      contextGraphId: input.contextGraphId,
      subGraphName: input.subGraphName
    })
  }
}

async function resolveMountedSubgraphs(
  dkg: DkgClient,
  contextGraphId: string,
  mount: DkgMountPolicy
): Promise<string[]> {
  const names = new Set<string>()
  const remote = await dkg.listSubGraphs(contextGraphId)
  for (const sg of remote) {
    if (isSubgraphMounted(sg.name, mount)) names.add(sg.name)
  }
  if (Array.isArray(mount.subgraphs)) {
    for (const sg of mount.subgraphs) {
      if (isSubgraphMounted(sg, mount)) names.add(sg)
    }
  }
  return [...names].sort()
}

function recordAudit(
  store: Store,
  input: {
    ts: string
    action: string
    contextGraphId: string
    kaName?: string
    outcome: string
    errorCode?: string
  }
): void {
  store.writeAudit({
    ts: input.ts,
    principal: 'bridge',
    action: input.action,
    context_graph_id: input.contextGraphId,
    global_page_id: null,
    revision_id: null,
    submission_id: null,
    ka_name: input.kaName ?? null,
    idempotency_key: null,
    outcome: input.outcome,
    error_code: input.errorCode ?? null
  })
}

async function queryLayerAssets(
  dkg: DkgClient,
  contextGraphId: string,
  graphSlug: string,
  subGraphName: string,
  view: 'working-memory' | 'shared-working-memory'
): Promise<DiscoveredKaGroup[]> {
  const PAGE_SIZE = 1000
  const MAX_PAGES = 50
  const allBindings: Array<Record<string, unknown>> = []
  const seenTriples = new Set<string>()

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const offset = page * PAGE_SIZE
    const offsetClause = offset > 0 ? ` OFFSET ${offset}` : ''
    const body = await dkg.querySparql({
      sparql: `SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o LIMIT ${PAGE_SIZE}${offsetClause}`,
      contextGraphId,
      subGraphName,
      view
    })
    const rows = queryBindings(body)
    let added = 0
    for (const row of rows) {
      const g = bindingTerm(row, 'g') ?? ''
      const s = bindingTerm(row, 's') ?? ''
      const p = bindingTerm(row, 'p') ?? ''
      const o = bindingTerm(row, 'o') ?? ''
      const sig = `${g}\0${s}\0${p}\0${o}`
      if (!seenTriples.has(sig)) {
        seenTriples.add(sig)
        allBindings.push(row)
        added += 1
      }
    }
    if (rows.length < PAGE_SIZE || added === 0) break
  }

  return groupBindingsIntoAssets({ bindings: allBindings }, graphSlug, subGraphName)
}

function isEligibleForAutoRefresh(
  tracked: TrackedMountAsset,
  recentHandoffKeys: ReadonlySet<string>,
  mount: DkgMountPolicy
): boolean {
  if (!mount.swmRefresh.enabled) return false
  if (!mount.swmRefresh.activeOnly) return true
  if (tracked.status === 'active') return true
  if (tracked.category === 'handoffs' && recentHandoffKeys.has(`${tracked.subGraph}:${tracked.kaName}`)) {
    return true
  }
  return false
}

/**
 * Bidirectional sync for `mode: collaborative` + `inbound.mode: dkg-mount` (ADR-0015).
 * Human edits & draft promotions (Wiki.js -> DKG) run before DKG -> Wiki.js projection
 * so human edits in Wiki.js are never overwritten by stale Working Memory drafts.
 */
export async function syncCollaborativeWorkspace(options: {
  config: Config
  workspace: WorkspaceConfig
  wiki: WikiJsClient
  dkg: DkgClient
  store: Store
  authorIdentity: string
  dryRun: boolean
  now?: () => Date
}): Promise<CollaborativeSyncReport> {
  const now = (options.now ?? (() => new Date()))().toISOString()
  const mount = options.workspace.mount
  const empty: CollaborativeSyncReport = {
    enabled: false,
    dryRun: options.dryRun,
    subgraphs: [],
    planned: 0,
    wmSynced: 0,
    swmSynced: 0,
    promoted: 0,
    projectedToWiki: 0,
    rehydrated: 0,
    archived: 0,
    boardsUpdated: 0,
    locked: [],
    errors: []
  }

  if (!isDkgMountAllowed(options.config.mode, options.config.inbound.mode) || !mount) {
    return empty
  }

  const report: CollaborativeSyncReport = { ...empty, enabled: true }
  await assertCurrentMembership(options.dkg, options.workspace)
  await assertBridgeTokenScope(options.wiki, { requireWrite: !options.dryRun })

  const subgraphs = await resolveMountedSubgraphs(
    options.dkg,
    options.workspace.contextGraphId,
    mount
  )
  report.subgraphs = subgraphs

  const trackedMap = loadTrackedAssets(options.store, options.workspace.contextGraphId)
  const trackedByWikiId = new Map<string, { key: string; asset: TrackedMountAsset }>()
  for (const [key, asset] of trackedMap) {
    trackedByWikiId.set(asset.wikiPageId, { key, asset })
  }

  const pagesByPath = await listAllWikiPages(options.wiki)
  const pathByWikiId = new Map<string, string>()
  for (const [normalizedPath, hit] of pagesByPath) {
    pathByWikiId.set(hit.id, normalizedPath)
  }

  // Drop stale tracking if a page was moved outside `/dkg/<graphSlug>` so Phase A/C
  // never PATCHes or re-uploads an out-of-mount page.
  for (const [key, tracked] of [...trackedMap.entries()]) {
    const currentPath = pathByWikiId.get(tracked.wikiPageId)
    if (currentPath !== undefined && !classifyMountedPath(currentPath, mount).inMount) {
      trackedMap.delete(key)
      trackedByWikiId.delete(tracked.wikiPageId)
      if (!options.dryRun) options.store.deleteCursor(key)
    }
  }

  // --- Phase B: Wiki.js -> DKG (human edits + dual draft promotion) ---
  for (const [normalizedPath, hit] of pagesByPath) {
    const classified = classifyMountedPath(normalizedPath, mount)
    if (!classified.inMount) continue
    if (classified.role === 'index' || classified.role === 'swm-readonly-board') continue

    let page: WikiPage
    try {
      page = await options.wiki.getPageById(hit.id)
    } catch (error) {
      report.errors.push({ path: normalizedPath, message: (error as Error).message })
      continue
    }

    // Fail closed on password-locked or body-less pages; never overwrite DKG with "".
    if (page.isLocked === true || page.content === undefined) {
      report.locked.push(normalizedPath)
      continue
    }

    const content = page.content
    const cleanBody = stripProvenanceHeader(content)
    const bodyHash = computeContentHash(cleanBody)
    const header = parseProvenanceHeader(content)
    const trackedEntry = trackedByWikiId.get(page.id)
    const tracked = trackedEntry?.asset

    const kaName = safeMountSlug(
      tracked?.kaName ?? header?.kaName ?? classified.slug.replace(/\//g, '-')
    )
    const previousPath = tracked?.path ?? normalizedPath
    const previousPublishState = tracked?.publishState ?? page.publishState
    const promotion = isDraftPromotion({
      previousPath,
      ...(previousPublishState === undefined ? {} : { previousPublishState }),
      currentPath: normalizedPath,
      ...(page.publishState === undefined ? {} : { currentPublishState: page.publishState }),
      mount
    })

    const isPublishedInDrafts =
      mount.wmDrafts.promoteOnPublish &&
      classified.role === 'wm-draft' &&
      page.publishState === 'published'
    const isDirectNewSwm =
      tracked === undefined && (isPublishedInDrafts || classified.role === 'swm-collaborative')

    const bodyChanged = tracked === undefined || tracked.bodyHash !== bodyHash
    const subgraphChanged = tracked !== undefined && tracked.subGraph !== classified.subGraphName
    const status = promotion.promoted || isDirectNewSwm || isPublishedInDrafts
      ? parseMarkdownStatus(content, 'published')
      : parseMarkdownStatus(content, page.publishState)

    if (!promotion.promoted && !isDirectNewSwm && !bodyChanged && !subgraphChanged) continue

    if (options.dryRun) {
      report.planned += 1
      continue
    }

    const shareToSwm =
      promotion.promoted ||
      isDirectNewSwm ||
      isPublishedInDrafts ||
      classified.role === 'swm-collaborative'
    if (!shareToSwm && !mount.wmDrafts.enabled) continue

    const targetCategory: MountCategory = promotion.targetCategory ?? classified.category
    const quads = markdownToQuads({
      contextGraphId: options.workspace.contextGraphId,
      graphSlug: mount.graphSlug,
      subGraphName: classified.subGraphName,
      kaName,
      category: targetCategory,
      title: page.title,
      markdown: cleanBody,
      status: shareToSwm && status === 'draft' ? 'active' : status,
      updatedAt: page.updatedAt ?? now,
      authorIdentity: options.authorIdentity,
      chunkBudgetBytes: options.config.chunkBudgetBytes
    })

    try {
      await upsertCollaborativeKa({
        dkg: options.dkg,
        contextGraphId: options.workspace.contextGraphId,
        subGraphName: classified.subGraphName,
        kaName,
        quads,
        shareToSwm
      })

      const nextLayer: ProjectedLayer = shareToSwm ? 'swm' : 'wm'
      const nextStatus: ProjectedStatus = shareToSwm && status === 'draft' ? 'active' : status
      const nextAsset: TrackedMountAsset = {
        wikiPageId: page.id,
        path: normalizedPath,
        subGraph: classified.subGraphName,
        kaName,
        category: targetCategory,
        kind: tracked?.kind ?? (targetCategory === 'handoffs' ? 'handoff' : targetCategory === 'decisions' ? 'decision' : 'plan'),
        layer: nextLayer,
        status: nextStatus,
        publishState: page.publishState ?? (shareToSwm ? 'published' : 'draft'),
        bodyHash,
        updatedAt: page.updatedAt ?? now,
        ...(shareToSwm ? { lastSwmSeenAt: now } : {})
      }
      const key = saveTrackedAsset(options.store, options.workspace.contextGraphId, nextAsset)
      if (trackedEntry && trackedEntry.key !== key) {
        trackedMap.delete(trackedEntry.key)
        options.store.deleteCursor(trackedEntry.key)
      }
      trackedMap.set(key, nextAsset)
      trackedByWikiId.set(page.id, { key, asset: nextAsset })

      if (promotion.promoted) {
        report.promoted += 1
        recordAudit(options.store, {
          ts: now,
          action: 'promote_draft',
          contextGraphId: options.workspace.contextGraphId,
          kaName,
          outcome: promotion.reason ?? 'promoted'
        })
      } else if (shareToSwm) {
        report.swmSynced += 1
        recordAudit(options.store, {
          ts: now,
          action: 'sync_swm_edit',
          contextGraphId: options.workspace.contextGraphId,
          kaName,
          outcome: 'shared'
        })
      } else {
        report.wmSynced += 1
        recordAudit(options.store, {
          ts: now,
          action: 'sync_wm_draft',
          contextGraphId: options.workspace.contextGraphId,
          kaName,
          outcome: 'written'
        })
      }
    } catch (error) {
      report.errors.push({ path: normalizedPath, message: (error as Error).message })
    }
  }

  // --- Phase A: DKG -> Wiki.js (WM drafts + SWM collaboration + orchestration boards) ---
  const seenSwmKeys = new Set<string>()
  const indexSummaries: GraphIndexSubgraphSummary[] = []

  for (const subGraph of subgraphs) {
    const summary: GraphIndexSubgraphSummary = {
      name: subGraph,
      drafts: 0,
      activeSwm: 0,
      archived: 0,
      orchestrationItems: 0
    }

    // 1. Working Memory drafts
    if (mount.wmDrafts.enabled) {
      try {
        const wmAssets = await queryLayerAssets(
          options.dkg,
          options.workspace.contextGraphId,
          mount.graphSlug,
          subGraph,
          'working-memory'
        )
        for (const asset of wmAssets) {
          const kind = detectAssetKind(asset.quads)
          if (kind === 'orchestration') continue
          summary.drafts += 1

          const rendered = renderAssetMarkdown({
            contextGraphId: options.workspace.contextGraphId,
            graphSlug: mount.graphSlug,
            subGraph,
            kaName: asset.kaName,
            layer: 'wm',
            status: 'draft',
            quads: asset.quads
          })
          const targetPath = mountAssetPath(mount, subGraph, 'drafts', rendered.slug)
          const key = assetCursorKey(options.workspace.contextGraphId, subGraph, asset.kaName)
          const tracked = trackedMap.get(key)
          if (tracked && tracked.bodyHash === rendered.contentHash && tracked.layer === 'wm') {
            continue
          }

          if (options.dryRun) {
            report.planned += 1
            continue
          }

          const existingPage = pagesByPath.get(normalizePath(targetPath))
          const write = await upsertWikiPage({
            wiki: options.wiki,
            pagesByPath,
            ...(tracked?.wikiPageId
              ? { existingPageId: tracked.wikiPageId }
              : existingPage
                ? { existingPageId: existingPage.id }
                : {}),
            targetPath,
            title: rendered.title,
            description: rendered.description,
            markdown: rendered.markdown,
            publishState: 'draft'
          })
          if (!write.ok) {
            if (write.code === 'BLOCKED_LOCKED') report.locked.push(targetPath)
            else report.errors.push({ path: targetPath, message: write.message })
            continue
          }

          const nextAsset: TrackedMountAsset = {
            wikiPageId: write.pageId,
            path: normalizePath(targetPath),
            subGraph,
            kaName: asset.kaName,
            category: 'drafts',
            kind: rendered.kind,
            layer: 'wm',
            status: 'draft',
            publishState: 'draft',
            bodyHash: rendered.contentHash,
            updatedAt: now
          }
          saveTrackedAsset(options.store, options.workspace.contextGraphId, nextAsset)
          trackedMap.set(key, nextAsset)
          report.projectedToWiki += 1
        }
      } catch (error) {
        report.errors.push({
          path: mountAssetPath(mount, subGraph, 'drafts', '*'),
          message: (error as Error).message
        })
      }
    }

    // 2. Shared Working Memory (collaborative docs + read-only orchestration board)
    const orchestrationItems: OrchestrationBoardItem[] = []
    try {
      const swmAssets = await queryLayerAssets(
        options.dkg,
        options.workspace.contextGraphId,
        mount.graphSlug,
        subGraph,
        'shared-working-memory'
      )
      for (const asset of swmAssets) {
        const kind = detectAssetKind(asset.quads)
        if (kind === 'orchestration') {
          orchestrationItems.push(...extractOrchestrationItems(asset.quads))
          continue
        }

        const key = assetCursorKey(options.workspace.contextGraphId, subGraph, asset.kaName)
        seenSwmKeys.add(key)
        summary.activeSwm += 1

        const rendered = renderAssetMarkdown({
          contextGraphId: options.workspace.contextGraphId,
          graphSlug: mount.graphSlug,
          subGraph,
          kaName: asset.kaName,
          layer: 'swm',
          lastSwmSeenAt: now,
          quads: asset.quads
        })
        const category = categoryForKind(rendered.kind, 'swm')
        const defaultPath = mountAssetPath(mount, subGraph, category, rendered.slug)
        const tracked = trackedMap.get(key)
        const trackedLivePath = tracked ? pathByWikiId.get(tracked.wikiPageId) : undefined
        const trackedClassification =
          trackedLivePath !== undefined ? classifyMountedPath(trackedLivePath, mount) : undefined
        const targetPath =
          trackedLivePath !== undefined &&
          trackedClassification?.inMount &&
          trackedClassification.role !== 'index' &&
          trackedClassification.role !== 'swm-readonly-board'
            ? trackedLivePath
            : defaultPath

        if (
          tracked &&
          tracked.bodyHash === rendered.contentHash &&
          tracked.layer === 'swm' &&
          tracked.path === normalizePath(targetPath)
        ) {
          // Refresh lastSwmSeenAt silently in SQLite without rewriting Wiki.js.
          if (!options.dryRun) {
            saveTrackedAsset(options.store, options.workspace.contextGraphId, {
              ...tracked,
              lastSwmSeenAt: now
            })
          }
          continue
        }

        if (options.dryRun) {
          report.planned += 1
          continue
        }

        const existingPage = pagesByPath.get(normalizePath(targetPath))
        const existingPageId =
          trackedLivePath !== undefined
            ? tracked?.wikiPageId
            : existingPage?.id
        const write = await upsertWikiPage({
          wiki: options.wiki,
          pagesByPath,
          ...(existingPageId === undefined ? {} : { existingPageId }),
          targetPath,
          title: rendered.title,
          description: rendered.description,
          markdown: rendered.markdown,
          publishState: 'published'
        })
        if (!write.ok) {
          if (write.code === 'BLOCKED_LOCKED') report.locked.push(targetPath)
          else report.errors.push({ path: targetPath, message: write.message })
          continue
        }

        const nextAsset: TrackedMountAsset = {
          wikiPageId: write.pageId,
          path: normalizePath(targetPath),
          subGraph,
          kaName: asset.kaName,
          category:
            trackedClassification?.inMount && trackedClassification.category !== undefined
              ? trackedClassification.category
              : category,
          kind: rendered.kind,
          layer: 'swm',
          status: rendered.status,
          publishState: 'published',
          bodyHash: rendered.contentHash,
          lastSwmSeenAt: now,
          updatedAt: now
        }
        saveTrackedAsset(options.store, options.workspace.contextGraphId, nextAsset)
        trackedMap.set(key, nextAsset)
        report.projectedToWiki += 1
      }
    } catch (error) {
      report.errors.push({
        path: mountAssetPath(mount, subGraph, 'plans', '*'),
        message: (error as Error).message
      })
    }

    summary.orchestrationItems = orchestrationItems.length
    if (orchestrationItems.length > 0 || pagesByPath.has(normalizePath(mountAssetPath(mount, subGraph, 'orchestration', '_board')))) {
      const board = renderOrchestrationBoard({
        contextGraphId: options.workspace.contextGraphId,
        graphSlug: mount.graphSlug,
        subGraph,
        items: orchestrationItems,
        generatedAt: now
      })
      const boardPath = mountAssetPath(mount, subGraph, 'orchestration', '_board')
      const boardDigest = computeContentHash(
        board.markdown.replace(/^Updated: `[^`]+`/m, 'Updated: ``')
      )
      const prevBoardDigest = options.store.getCursor(
        boardCursorKey(options.workspace.contextGraphId, subGraph)
      )
      if (prevBoardDigest !== boardDigest) {
        if (options.dryRun) {
          report.planned += 1
        } else {
          const write = await upsertWikiPage({
            wiki: options.wiki,
            pagesByPath,
            targetPath: boardPath,
            title: board.title,
            description: `Read-only orchestration board for ${subGraph}`,
            markdown: board.markdown,
            publishState: 'published'
          })
          if (write.ok) {
            options.store.setCursor(
              boardCursorKey(options.workspace.contextGraphId, subGraph),
              boardDigest
            )
            report.boardsUpdated += 1
          } else if (write.code === 'BLOCKED_LOCKED') {
            report.locked.push(boardPath)
          } else {
            report.errors.push({ path: boardPath, message: write.message })
          }
        }
      }
    }

    indexSummaries.push(summary)
  }

  // --- Phase C: SWM Expiry Survival & Active-Only Re-Hydration (H4) ---
  const missingSwm = [...trackedMap.entries()].filter(
    ([key, asset]) => asset.layer === 'swm' && !seenSwmKeys.has(key)
  )
  const handoffsSorted = [...trackedMap.values()]
    .filter((asset) => asset.category === 'handoffs')
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const recentHandoffKeys = new Set(
    handoffsSorted
      .slice(0, mount.swmRefresh.recentHandoffsLimit)
      .map((asset) => `${asset.subGraph}:${asset.kaName}`)
  )

  for (const [key, tracked] of missingSwm) {
    let page: WikiPage
    try {
      page = await options.wiki.getPageById(tracked.wikiPageId)
    } catch {
      continue
    }
    const currentPath = normalizePath(page.path)
    const currentClassified = classifyMountedPath(currentPath, mount)
    if (!currentClassified.inMount || currentClassified.subGraphName !== tracked.subGraph) {
      trackedMap.delete(key)
      if (!options.dryRun) options.store.deleteCursor(key)
      continue
    }
    if (page.isLocked === true || page.content === undefined) {
      report.locked.push(currentPath)
      continue
    }
    const cleanBody = stripProvenanceHeader(page.content)
    const refresh = isEligibleForAutoRefresh(tracked, recentHandoffKeys, mount)

    if (options.dryRun) {
      report.planned += 1
      continue
    }

    if (refresh) {
      try {
        const quads = markdownToQuads({
          contextGraphId: options.workspace.contextGraphId,
          graphSlug: mount.graphSlug,
          subGraphName: tracked.subGraph,
          kaName: tracked.kaName,
          category: tracked.category,
          title: page.title,
          markdown: cleanBody,
          status: tracked.status,
          updatedAt: page.updatedAt ?? now,
          authorIdentity: options.authorIdentity,
          chunkBudgetBytes: options.config.chunkBudgetBytes
        })
        await upsertCollaborativeKa({
          dkg: options.dkg,
          contextGraphId: options.workspace.contextGraphId,
          subGraphName: tracked.subGraph,
          kaName: tracked.kaName,
          quads,
          shareToSwm: true
        })
        const updated: TrackedMountAsset = {
          ...tracked,
          layer: 'swm',
          lastSwmSeenAt: now
        }
        saveTrackedAsset(options.store, options.workspace.contextGraphId, updated)
        trackedMap.set(key, updated)
        report.rehydrated += 1
        recordAudit(options.store, {
          ts: now,
          action: 'rehydrate_swm',
          contextGraphId: options.workspace.contextGraphId,
          kaName: tracked.kaName,
          outcome: 'refreshed'
        })
      } catch (error) {
        report.errors.push({ path: tracked.path, message: (error as Error).message })
      }
      continue
    }

    // Completed/historical asset: NEVER delete from Wiki.js; mark archived-in-wiki.
    const archivedStatus: ProjectedStatus =
      tracked.status === 'completed' ? 'completed' : 'archived'
    const archivedMarkdown = attachProvenanceHeader(cleanBody, {
      contextGraphId: options.workspace.contextGraphId,
      subGraph: tracked.subGraph,
      kaName: tracked.kaName,
      kind: tracked.kind,
      layer: 'archived-in-wiki',
      status: archivedStatus,
      contentHash: computeContentHash(cleanBody),
      ...(tracked.lastSwmSeenAt === undefined ? {} : { lastSwmSeenAt: tracked.lastSwmSeenAt })
    })
    const write = await upsertWikiPage({
      wiki: options.wiki,
      pagesByPath,
      existingPageId: tracked.wikiPageId,
      targetPath: tracked.path,
      title: page.title,
      description: page.description ?? `Archived DKG ${tracked.kind}`,
      markdown: archivedMarkdown,
      publishState: 'published'
    })
    if (!write.ok) {
      if (write.code === 'BLOCKED_LOCKED') report.locked.push(tracked.path)
      else report.errors.push({ path: tracked.path, message: write.message })
      continue
    }
    const updated: TrackedMountAsset = {
      ...tracked,
      layer: 'archived-in-wiki',
      status: archivedStatus,
      updatedAt: now
    }
    saveTrackedAsset(options.store, options.workspace.contextGraphId, updated)
    trackedMap.set(key, updated)
    report.archived += 1
    recordAudit(options.store, {
      ts: now,
      action: 'archive_swm_expired',
      contextGraphId: options.workspace.contextGraphId,
      kaName: tracked.kaName,
      outcome: 'archived-in-wiki'
    })
  }

  for (const summary of indexSummaries) {
    summary.archived = [...trackedMap.values()].filter(
      (asset) => asset.subGraph === summary.name && asset.layer === 'archived-in-wiki'
    ).length
  }

  // --- Phase D: Update /dkg/<graphSlug>/_index ---
  if (subgraphs.length > 0 || indexSummaries.length > 0) {
    const indexDoc = renderGraphIndex({
      contextGraphId: options.workspace.contextGraphId,
      graphSlug: mount.graphSlug,
      subgraphs: indexSummaries,
      updatedAt: now
    })
    const stableIndexDigest = computeContentHash(
      indexDoc.markdown.replace(/^- \*\*Last Synced:\*\* `[^`]+`/m, '- **Last Synced:** ``')
    )
    const idxKey = indexCursorKey(options.workspace.contextGraphId)
    if (options.store.getCursor(idxKey) !== stableIndexDigest && !options.dryRun) {
      const idxPath = mountIndexPath(mount)
      const write = await upsertWikiPage({
        wiki: options.wiki,
        pagesByPath,
        targetPath: idxPath,
        title: indexDoc.title,
        description: `Context graph overview for ${options.workspace.contextGraphId}`,
        markdown: indexDoc.markdown,
        publishState: 'published'
      })
      if (write.ok) {
        options.store.setCursor(idxKey, stableIndexDigest)
      } else if (write.code === 'BLOCKED_LOCKED') {
        report.locked.push(idxPath)
      } else {
        report.errors.push({ path: idxPath, message: write.message })
      }
    }
  }

  return report
}

/**
 * Re-hydrate Wiki.js pages under `/dkg/<graphSlug>` back into the local DKG Edge Node's SWM.
 * Ideal for new teammates joining a project or restoring active context after SWM TTL expiry.
 */
export async function rehydrateMountToSwm(options: {
  config: Config
  workspace: WorkspaceConfig
  wiki: WikiJsClient
  dkg: DkgClient
  store: Store
  authorIdentity: string
  dryRun: boolean
  all?: boolean
  paths?: readonly string[]
  now?: () => Date
}): Promise<RehydrateReport> {
  const now = (options.now ?? (() => new Date()))().toISOString()
  const mount = options.workspace.mount
  if (!isDkgMountAllowed(options.config.mode, options.config.inbound.mode) || !mount) {
    throw new Error('rehydrate requires mode "collaborative" with inbound.mode "dkg-mount" and mount config')
  }

  await assertCurrentMembership(options.dkg, options.workspace)

  const pagesByPath = await listAllWikiPages(options.wiki)
  const targetPathSet = options.paths ? new Set(options.paths.map(normalizePath)) : undefined

  const candidates: Array<{
    path: string
    page: WikiPage
    subGraphName: string
    category: MountCategory
    kaName: string
    status: ProjectedStatus
  }> = []

  for (const [normalizedPath, hit] of pagesByPath) {
    if (targetPathSet && !targetPathSet.has(normalizedPath)) continue
    const classified = classifyMountedPath(normalizedPath, mount)
    if (!classified.inMount || classified.role !== 'swm-collaborative') continue

    const page = await options.wiki.getPageById(hit.id)
    if (page.isLocked === true || page.content === undefined) {
      continue
    }
    const content = page.content
    const header = parseProvenanceHeader(content)
    const kaName = safeMountSlug(header?.kaName ?? classified.slug.replace(/\//g, '-'))
    const status = parseMarkdownStatus(content, page.publishState)
    candidates.push({
      path: normalizedPath,
      page,
      subGraphName: classified.subGraphName,
      category: classified.category,
      kaName,
      status
    })
  }

  const handoffs = candidates
    .filter((c) => c.category === 'handoffs')
    .sort((a, b) => (b.page.updatedAt ?? '').localeCompare(a.page.updatedAt ?? ''))
  const recentHandoffPaths = new Set(
    handoffs.slice(0, mount.swmRefresh.recentHandoffsLimit).map((c) => c.path)
  )

  const report: RehydrateReport = {
    dryRun: options.dryRun,
    rehydrated: [],
    skipped: [],
    localShared: 0,
    errors: []
  }

  const ensuredSubgraphs = new Set<string>()
  for (const item of candidates) {
    const include =
      targetPathSet !== undefined ||
      options.all === true ||
      !mount.swmRefresh.activeOnly ||
      item.status === 'active' ||
      recentHandoffPaths.has(item.path)

    if (!include) {
      report.skipped.push(item.path)
      continue
    }

    if (options.dryRun) {
      report.rehydrated.push(item.path)
      continue
    }

    try {
      if (!ensuredSubgraphs.has(item.subGraphName)) {
        try {
          await options.dkg.createSubGraph(options.workspace.contextGraphId, item.subGraphName)
        } catch {
          // Ignore if subgraph already exists on the node.
        }
        ensuredSubgraphs.add(item.subGraphName)
      }

      const cleanBody = stripProvenanceHeader(item.page.content!)
      const quads = markdownToQuads({
        contextGraphId: options.workspace.contextGraphId,
        graphSlug: mount.graphSlug,
        subGraphName: item.subGraphName,
        kaName: item.kaName,
        category: item.category,
        title: item.page.title,
        markdown: cleanBody,
        status: item.status === 'draft' ? 'active' : item.status,
        updatedAt: item.page.updatedAt ?? now,
        authorIdentity: options.authorIdentity,
        chunkBudgetBytes: options.config.chunkBudgetBytes
      })

      await upsertCollaborativeKa({
        dkg: options.dkg,
        contextGraphId: options.workspace.contextGraphId,
        subGraphName: item.subGraphName,
        kaName: item.kaName,
        quads,
        shareToSwm: true
      })

      saveTrackedAsset(options.store, options.workspace.contextGraphId, {
        wikiPageId: item.page.id,
        path: item.path,
        subGraph: item.subGraphName,
        kaName: item.kaName,
        category: item.category,
        kind:
          item.category === 'handoffs'
            ? 'handoff'
            : item.category === 'decisions'
              ? 'decision'
              : 'plan',
        layer: 'swm',
        status: item.status === 'draft' ? 'active' : item.status,
        publishState: item.page.publishState ?? 'published',
        bodyHash: computeContentHash(cleanBody),
        lastSwmSeenAt: now,
        updatedAt: item.page.updatedAt ?? now
      })

      recordAudit(options.store, {
        ts: now,
        action: 'rehydrate_swm',
        contextGraphId: options.workspace.contextGraphId,
        kaName: item.kaName,
        outcome: 'local-shared'
      })
      report.rehydrated.push(item.path)
      report.localShared += 1
    } catch (error) {
      report.errors.push({ path: item.path, message: (error as Error).message })
    }
  }

  return report
}
