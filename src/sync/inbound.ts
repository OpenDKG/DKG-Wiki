import { sha256Hex } from '../canonical/chunker.js'
import type { Config, WorkspaceConfig } from '../config/index.js'
import { URN_UUID_PATTERN, isForbiddenWikiJsScope } from '../config/index.js'
import type { DkgClient, DkgQuad } from '../adapters/dkg/client.js'
import { mergeRevisionKas, parseQuadPayload, parseRevisionQuads, type ReassembledRevision } from '../adapters/dkg/quads.js'
import { WikiJsClient, WikiJsError, type WikiPage } from '../adapters/wikijs/client.js'
import { classifyIncomingRevision, type RevisionRef } from '../domain/revisions/dag.js'
import {
  computeContentHash,
  computeRevisionId,
  REVISION_SCHEMA_VERSION,
  type RevisionEnvelope,
  type RevisionOperation
} from '../domain/revisions/envelope.js'
import { matchPagePath, normalizePath, type WorkspacePolicy } from '../domain/workspaces/policy.js'
import type { PageStateRow, RevisionRow, Store } from '../storage/store.js'
import { withPageLock } from './capture.js'
import { recordEcho } from './echo.js'
import {
  advanceInboundCursor,
  discoverInboundRevisions,
  type InboundCandidate
} from './inbound-discovery.js'

/** The wiki's Markdown editor key; `editor` is required on create. */
const WIKI_EDITOR = 'markdown'
const MEMBER_CACHE_TTL_MS = 60_000
const OPERATIONS: readonly RevisionOperation[] = [
  'create',
  'update',
  'rename',
  'delete',
  'restore',
  'merge'
]

export type InboundRejectionCode =
  | 'SCHEMA_UNSUPPORTED'
  | 'TAMPERED_REVISION'
  | 'INVALID_PAGE_ID'
  | 'PARTIAL_CHUNKS'
  | 'CHUNK_HASH_MISMATCH'
  | 'CONTENT_HASH_MISMATCH'
  | 'CHUNK_COUNT_MISMATCH'
  | 'UNAUTHORIZED_SENDER'
  | 'MEMBERSHIP_UNAVAILABLE'
  | 'OUT_OF_SCOPE'
  | 'OWN_REVISION'

export class InboundError extends Error {
  readonly code: InboundRejectionCode | 'TOKEN_SCOPE' | 'FETCH_FAILED'
  readonly missingIndices: number[] | undefined

  constructor(code: InboundError['code'], message: string, missingIndices?: number[]) {
    super(message)
    this.name = 'InboundError'
    this.code = code
    this.missingIndices = missingIndices
  }
}

export interface InboundContext {
  config: Config
  workspace: WorkspaceConfig
  policies: readonly WorkspacePolicy[]
  wiki: WikiJsClient
  dkg: DkgClient
  store: Store
  now?: () => Date
  memberCacheTtlMs?: number
}

export interface VerifiedRevision {
  envelope: RevisionEnvelope
  chunkHashes: string[]
  kaName: string
}

export type VerifyResult =
  | { ok: true; revision: VerifiedRevision }
  | { ok: false; code: InboundRejectionCode; detail: string; missingIndices?: number[] }

async function fetchKaQuads(
  dkg: DkgClient,
  name: string,
  contextGraphId: string
): Promise<DkgQuad[]> {
  try {
    const layer = await dkg.getKnowledgeAssetLayer(name, 'swm', contextGraphId)
    if (layer.quads !== undefined) return parseQuadPayload(layer.quads)
  } catch (error) {
    if (!isMissingLayer(error)) throw error
  }
  const asset = await dkg.getKnowledgeAsset(name, contextGraphId)
  return parseQuadPayload((asset as { quads?: unknown }).quads)
}

function isMissingLayer(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { code?: unknown }).code
  return code === 'LAYER_NOT_FOUND' || code === 'NOT_FOUND'
}

/** Base KA followed by every `wjd:partName`, then global chunk reassembly. */
async function readRevisionKas(
  dkg: DkgClient,
  baseName: string,
  contextGraphId: string
): Promise<ReassembledRevision> {
  const queue = [baseName]
  const seen = new Set<string>()
  const parts = []
  while (queue.length > 0) {
    const name = queue.shift()!
    if (seen.has(name)) continue
    if (seen.size >= 64) throw new InboundError('TAMPERED_REVISION', 'too many revision parts')
    seen.add(name)
    const parsed = parseRevisionQuads(await fetchKaQuads(dkg, name, contextGraphId))
    parts.push(parsed)
    queue.push(...parsed.partNames)
  }
  return mergeRevisionKas(parts)
}

function envelopeFromParsed(
  reassembled: ReassembledRevision,
  contextGraphId: string
): RevisionEnvelope {
  const parsed = reassembled.parsed
  const operation = parsed.operation
  if (
    parsed.schemaVersion !== REVISION_SCHEMA_VERSION ||
    !parsed.revisionId ||
    !parsed.pageId ||
    !parsed.authorIdentity ||
    !parsed.path ||
    !parsed.locale ||
    !parsed.title ||
    !parsed.contentHash ||
    !parsed.originWorkspace ||
    operation === undefined ||
    !OPERATIONS.includes(operation as RevisionOperation)
  ) {
    throw new InboundError('SCHEMA_UNSUPPORTED', 'revision envelope is incomplete')
  }
  return {
    schemaVersion: REVISION_SCHEMA_VERSION,
    workspaceId: parsed.originWorkspace,
    contextGraphId,
    pageId: parsed.pageId,
    revisionId: parsed.revisionId,
    parentRevisionIds: parsed.parentRevisionIds,
    operation: operation as RevisionOperation,
    path: parsed.path,
    locale: parsed.locale,
    title: parsed.title,
    description: parsed.description,
    format: 'markdown',
    contentHash: parsed.contentHash,
    content: reassembled.body,
    authorIdentity: parsed.authorIdentity,
    authorType:
      parsed.authorType === 'human' || parsed.authorType === 'service'
        ? parsed.authorType
        : 'agent',
    originNodeIdentity: parsed.originNodeIdentity ?? '',
    createdAt: parsed.createdAt ?? new Date(0).toISOString(),
    tags: parsed.tags,
    links: parsed.links,
    sources: parsed.sources,
    policyVersion: parsed.policyVersion ?? 1
  }
}

const memberCache = new WeakMap<DkgClient, Map<string, { expires: number; members: Set<string> }>>()

function normalizeIdentity(value: string): string {
  const lower = value.trim().toLowerCase()
  return lower.startsWith('did:dkg:agent:') ? lower.slice('did:dkg:agent:'.length) : lower
}

async function activeMembers(
  context: InboundContext,
  nowMs: number
): Promise<Set<string>> {
  const ttl = context.memberCacheTtlMs ?? MEMBER_CACHE_TTL_MS
  let cache = memberCache.get(context.dkg)
  if (!cache) {
    cache = new Map()
    memberCache.set(context.dkg, cache)
  }
  const key = context.workspace.contextGraphId
  const hit = cache.get(key)
  if (hit && hit.expires > nowMs) return hit.members

  let participants
  try {
    participants = await context.dkg.listParticipants(key)
  } catch (error) {
    throw new InboundError(
      'MEMBERSHIP_UNAVAILABLE',
      `context graph membership unavailable: ${(error as Error).message}`
    )
  }
  const members = new Set(participants.allowedAgents.map(normalizeIdentity))
  cache.set(key, { expires: nowMs + ttl, members })
  return members
}

/**
 * Verify in the order SYNC_PROTOCOL §4.2 states, so a tampered or unverified
 * revision never reaches SQLite and a non-member never reaches the wiki.
 */
export async function verifyInboundRevision(
  context: InboundContext,
  candidate: Pick<InboundCandidate, 'kaName' | 'revisionId'>
): Promise<VerifyResult> {
  let reassembled: ReassembledRevision
  try {
    reassembled = await readRevisionKas(context.dkg, candidate.kaName, context.workspace.contextGraphId)
  } catch (error) {
    if (error instanceof InboundError && error.code === 'TAMPERED_REVISION') {
      return { ok: false, code: 'TAMPERED_REVISION', detail: error.message }
    }
    return {
      ok: false,
      code: 'SCHEMA_UNSUPPORTED',
      detail: `cannot read ${candidate.kaName}: ${(error as Error).message}`
    }
  }

  if (reassembled.parsed.schemaVersion !== REVISION_SCHEMA_VERSION) {
    return {
      ok: false,
      code: 'SCHEMA_UNSUPPORTED',
      detail: `schemaVersion ${reassembled.parsed.schemaVersion ?? 'missing'} is not ${REVISION_SCHEMA_VERSION}`
    }
  }

  let envelope: RevisionEnvelope
  try {
    envelope = envelopeFromParsed(reassembled, context.workspace.contextGraphId)
  } catch (error) {
    return {
      ok: false,
      code: 'SCHEMA_UNSUPPORTED',
      detail: (error as Error).message
    }
  }

  const recomputed = computeRevisionId(envelope)
  if (recomputed !== envelope.revisionId) {
    return {
      ok: false,
      code: 'TAMPERED_REVISION',
      detail: `recomputed ${recomputed} does not match ${envelope.revisionId}`
    }
  }
  if (candidate.revisionId !== envelope.revisionId) {
    return {
      ok: false,
      code: 'TAMPERED_REVISION',
      detail: `KA carries ${envelope.revisionId}, discovery row named ${candidate.revisionId}`
    }
  }
  if (!URN_UUID_PATTERN.test(envelope.pageId)) {
    return { ok: false, code: 'INVALID_PAGE_ID', detail: `${envelope.pageId} is not a urn:uuid` }
  }

  if (reassembled.missingIndices.length > 0) {
    return {
      ok: false,
      code: 'PARTIAL_CHUNKS',
      detail: `missing chunk ${reassembled.missingIndices.join(', ')}`,
      missingIndices: reassembled.missingIndices
    }
  }
  if (reassembled.parsed.chunkCount !== reassembled.chunks.length) {
    return {
      ok: false,
      code: 'CHUNK_COUNT_MISMATCH',
      detail: `chunkCount ${reassembled.parsed.chunkCount ?? 'missing'} but ${reassembled.chunks.length} chunks`
    }
  }
  for (const chunk of reassembled.chunks) {
    if (chunk.sha256 !== sha256Hex(chunk.text)) {
      return {
        ok: false,
        code: 'CHUNK_HASH_MISMATCH',
        detail: `chunk ${chunk.index} sha256 does not match its body`
      }
    }
  }
  if (computeContentHash(reassembled.body) !== envelope.contentHash) {
    return {
      ok: false,
      code: 'CONTENT_HASH_MISMATCH',
      detail: 'reassembled body does not hash to contentHash'
    }
  }

  const members = await activeMembers(context, (context.now?.() ?? new Date()).getTime())
  if (!members.has(normalizeIdentity(envelope.authorIdentity))) {
    return {
      ok: false,
      code: 'UNAUTHORIZED_SENDER',
      detail: 'author is not an active member of the Context Graph'
    }
  }

  const decision = matchPagePath(envelope.path, context.policies)
  if (!decision.allowed || decision.workspace.workspaceId !== context.workspace.workspaceId) {
    return { ok: false, code: 'OUT_OF_SCOPE', detail: `${envelope.path} is outside the allowlist` }
  }
  if (envelope.workspaceId === context.workspace.workspaceId) {
    return { ok: false, code: 'OWN_REVISION', detail: 'revision was exported by this workspace' }
  }

  return {
    ok: true,
    revision: {
      envelope,
      chunkHashes: reassembled.chunks.map((chunk) => chunk.sha256),
      kaName: candidate.kaName
    }
  }
}

function revisionRowFor(verified: VerifiedRevision, now: string): RevisionRow {
  const { envelope } = verified
  return {
    revision_id: envelope.revisionId,
    global_page_id: envelope.pageId,
    parents_json: JSON.stringify(envelope.parentRevisionIds),
    author_identity: envelope.authorIdentity,
    origin_workspace_id: envelope.workspaceId,
    schema_version: envelope.schemaVersion,
    path: envelope.path,
    locale: envelope.locale,
    title: envelope.title,
    deleted: envelope.operation === 'delete' ? 1 : 0,
    content_hash: envelope.contentHash,
    body: envelope.operation === 'delete' ? null : Buffer.from(envelope.content, 'utf8'),
    chunk_hashes_json: JSON.stringify(verified.chunkHashes),
    ka_name: verified.kaName,
    acceptance: 'proposed',
    received_at: now,
    applied_at: null
  }
}

/** Retain before apply: the durable copy is written before any wiki write. */
export function retainRevision(
  context: InboundContext,
  verified: VerifiedRevision
): boolean {
  return context.store.appendRevision(revisionRowFor(verified, nowIso(context)))
}

const scopeChecks = new WeakMap<WikiJsClient, Promise<void>>()

async function assertApplyScope(wiki: WikiJsClient): Promise<void> {
  let check = scopeChecks.get(wiki)
  if (!check) {
    check = (async () => {
      const bootstrap = await wiki.getBootstrap()
      const permissions = bootstrap.user?.permissions ?? []
      const forbidden = permissions.filter(isForbiddenWikiJsScope)
      if (forbidden.length > 0) {
        throw new InboundError('TOKEN_SCOPE', `token holds forbidden permission(s): ${forbidden.join(', ')}`)
      }
      const canWrite =
        permissions.includes('pages') ||
        permissions.includes('write:pages') ||
        permissions.includes('pages:write')
      if (!canWrite) {
        throw new InboundError('TOKEN_SCOPE', 'inbound apply needs the `pages` scope, not `pages:read` alone')
      }
    })()
    scopeChecks.set(wiki, check)
  }
  return check
}

/** Minimal, escaped HTML so a create never stores an empty render. */
export function renderMarkdown(markdown: string): string {
  const escaped = markdown
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
  const out: string[] = []
  let paragraph: string[] = []
  const flush = (): void => {
    if (paragraph.length === 0) return
    out.push(`<p>${paragraph.join('<br>')}</p>`)
    paragraph = []
  }
  for (const line of escaped.split(/\r?\n/)) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      flush()
      const level = heading[1]!.length
      out.push(`<h${level}>${heading[2]}</h${level}>`)
      continue
    }
    if (line.trim() === '') {
      flush()
      continue
    }
    paragraph.push(line)
  }
  flush()
  return out.length > 0 ? out.join('\n') : '<p></p>'
}

export type ApplyAction = 'applied' | 'planned' | 'retained' | 'skipped' | 'rejected'

export interface InboundItem {
  revisionId: string
  pageId: string
  path?: string
  action: ApplyAction
  code?: string
  detail?: string
}

export interface InboundScanReport {
  scanned: number
  planned: number
  applied: number
  retained: number
  skipped: number
  rejected: number
  items: InboundItem[]
  cursor: string | undefined
}

export interface InboundScanOptions {
  dryRun?: boolean
  since?: string
  candidates?: InboundCandidate[]
}

export async function scanInbound(
  context: InboundContext,
  options: InboundScanOptions = {}
): Promise<InboundScanReport> {
  const dryRun = options.dryRun === true
  const candidates =
    options.candidates ??
    (await discoverInboundRevisions({
      dkg: context.dkg,
      store: context.store,
      contextGraphId: context.workspace.contextGraphId,
      ...(options.since === undefined ? {} : { since: options.since }),
      ...(context.now === undefined ? {} : { now: context.now() })
    }))

  const report: InboundScanReport = {
    scanned: candidates.length,
    planned: 0,
    applied: 0,
    retained: 0,
    skipped: 0,
    rejected: 0,
    items: [],
    cursor: context.store.getCursor(`inbound:${context.workspace.contextGraphId}`)
  }
  const newest = candidates.reduce(
    (max, candidate) => (candidate.createdAt > max ? candidate.createdAt : max),
    ''
  )

  for (const candidate of candidates) {
    const existing = context.store.getRevision(candidate.revisionId)
    let item: InboundItem
    try {
      if (existing?.acceptance === 'accepted') {
        item = skip(candidate, 'ALREADY_ACCEPTED')
      } else if (existing?.acceptance === 'proposed') {
        const state = context.store.getPageState(
          context.workspace.contextGraphId,
          existing.global_page_id
        )
        if (state?.state === 'blocked_locked' || state?.state === 'path_conflict') {
          item = skip(candidate, state.state === 'blocked_locked' ? 'BLOCKED_LOCKED' : 'PATH_CONFLICT')
        } else {
          item = dryRun
            ? { revisionId: candidate.revisionId, pageId: candidate.pageId, action: 'planned' }
            : await applyStoredRevision(context, existing)
        }
      } else {
        const result = await verifyInboundRevision(context, candidate)
        if (!result.ok) {
          if (result.code === 'OUT_OF_SCOPE' || result.code === 'OWN_REVISION') {
            item = {
              revisionId: candidate.revisionId,
              pageId: candidate.pageId,
              action: 'skipped',
              code: result.code,
              detail: result.detail
            }
          } else {
            auditRejection(context, candidate, result.code)
            item = {
              revisionId: candidate.revisionId,
              pageId: candidate.pageId,
              action: 'rejected',
              code: result.code,
              detail: result.detail
            }
          }
        } else if (dryRun) {
          item = {
            revisionId: result.revision.envelope.revisionId,
            pageId: result.revision.envelope.pageId,
            path: result.revision.envelope.path,
            action: 'planned'
          }
        } else {
          const created = retainRevision(context, result.revision)
          if (created) report.retained += 1
          item = await applyRetainedRevision(context, result.revision)
        }
      }
    } catch (error) {
      const code = error instanceof InboundError ? error.code : 'FETCH_FAILED'
      auditRejection(context, candidate, code)
      item = {
        revisionId: candidate.revisionId,
        pageId: candidate.pageId,
        action: 'rejected',
        code,
        detail: (error as Error).message
      }
    }

    report.items.push(item)
    if (item.action === 'applied') report.applied += 1
    else if (item.action === 'planned') report.planned += 1
    else if (item.action === 'skipped') report.skipped += 1
    else if (item.action === 'rejected') report.rejected += 1
  }

  if (!dryRun && newest !== '') {
    advanceInboundCursor(context.store, context.workspace.contextGraphId, newest)
    report.cursor = context.store.getCursor(`inbound:${context.workspace.contextGraphId}`)
  }
  return report
}

function skip(candidate: InboundCandidate, code: string): InboundItem {
  return {
    revisionId: candidate.revisionId,
    pageId: candidate.pageId,
    action: 'skipped',
    code
  }
}

function auditRejection(
  context: InboundContext,
  candidate: Pick<InboundCandidate, 'revisionId' | 'pageId' | 'kaName'>,
  code: string
): void {
  context.store.writeAudit({
    ts: nowIso(context),
    principal: 'bridge',
    action: 'inbound',
    context_graph_id: context.workspace.contextGraphId,
    global_page_id: candidate.pageId,
    revision_id: candidate.revisionId,
    submission_id: null,
    ka_name: candidate.kaName,
    idempotency_key: null,
    outcome: 'rejected',
    error_code: code
  })
}

export async function applyRetainedRevision(
  context: InboundContext,
  verified: VerifiedRevision
): Promise<InboundItem> {
  const key = `${context.workspace.contextGraphId}\u0000${verified.envelope.pageId}`
  return withPageLock(key, () => applyLocked(context, verified))
}

async function applyStoredRevision(
  context: InboundContext,
  row: RevisionRow
): Promise<InboundItem> {
  return applyRetainedRevision(context, verifiedFromRow(row, context))
}

function verifiedFromRow(row: RevisionRow, context: InboundContext): VerifiedRevision {
  const parents = JSON.parse(row.parents_json) as string[]
  const content = row.body === null ? '' : row.body.toString('utf8')
  const envelope: RevisionEnvelope = {
    schemaVersion: REVISION_SCHEMA_VERSION,
    workspaceId: row.origin_workspace_id,
    contextGraphId: context.workspace.contextGraphId,
    pageId: row.global_page_id,
    revisionId: row.revision_id,
    parentRevisionIds: parents,
    operation: row.deleted === 1 ? 'delete' : 'update',
    path: row.path,
    locale: row.locale,
    title: row.title,
    description: '',
    format: 'markdown',
    contentHash: row.content_hash,
    content,
    authorIdentity: row.author_identity,
    authorType: 'agent',
    originNodeIdentity: '',
    createdAt: row.received_at,
    tags: [],
    links: [],
    sources: [],
    policyVersion: 1
  }
  return {
    envelope,
    chunkHashes: JSON.parse(row.chunk_hashes_json) as string[],
    kaName: row.ka_name ?? ''
  }
}

async function applyLocked(
  context: InboundContext,
  verified: VerifiedRevision
): Promise<InboundItem> {
  const { envelope } = verified
  const base = {
    revisionId: envelope.revisionId,
    pageId: envelope.pageId,
    path: normalizePath(envelope.path)
  }
  const state = context.store.getPageState(
    context.workspace.contextGraphId,
    envelope.pageId
  )

  const pathConflict = context.store.getPageStateByPath(
    context.workspace.wikijs.siteId,
    base.path,
    envelope.locale
  )
  if (pathConflict && pathConflict.global_page_id !== envelope.pageId) {
    // Two global ids may never share a path; the unique index forbids storing it,
    // so the refusal is reported and audited rather than overwritten.
    context.store.writeAudit({
      ts: nowIso(context),
      principal: 'bridge',
      action: 'inbound',
      context_graph_id: context.workspace.contextGraphId,
      global_page_id: envelope.pageId,
      revision_id: envelope.revisionId,
      submission_id: null,
      ka_name: verified.kaName,
      idempotency_key: null,
      outcome: 'blocked',
      error_code: 'PATH_CONFLICT'
    })
    return { ...base, action: 'retained', code: 'PATH_CONFLICT' }
  }

  if (
    state?.last_applied_rev_id === envelope.revisionId &&
    context.store.getRevision(envelope.revisionId)?.acceptance === 'accepted'
  ) {
    return { ...base, action: 'applied', code: 'ALREADY_APPLIED' }
  }

  const rows = context.store.listRevisionsByPage(envelope.pageId)
  const knownIds = new Set(rows.map((row) => row.revision_id))
  const tips = acceptedTips(context, state, rows)
  const classification = classifyIncomingRevision(
    {
      revisionId: envelope.revisionId,
      parentRevisionIds: envelope.parentRevisionIds,
      contentHash: envelope.contentHash
    },
    tips,
    knownIds
  )

  if (classification.kind === 'missing-parent') {
    markState(context, envelope, state, 'pending', 'MISSING_PARENT')
    return {
      ...base,
      action: 'retained',
      code: 'MISSING_PARENT',
      detail: classification.missingParentIds.join(', ')
    }
  }
  if (classification.kind === 'divergent') {
    markState(context, envelope, state, 'divergent', 'DIVERGENT')
    return { ...base, action: 'retained', code: 'DIVERGENT' }
  }
  if (classification.kind === 'content-equal') {
    context.store.markAccepted(envelope.revisionId, nowIso(context))
    markState(context, envelope, state, state?.state === 'tombstoned' ? 'tombstoned' : 'synced', null, {
      last_applied_rev_id: classification.revisionId,
      accepted_head_ids_json: JSON.stringify([classification.revisionId])
    })
    return { ...base, action: 'applied', code: 'CONTENT_EQUAL' }
  }

  try {
    await assertApplyScope(context.wiki)
  } catch (error) {
    const code = error instanceof InboundError ? error.code : 'TOKEN_SCOPE'
    markState(context, envelope, state, 'error', code)
    return { ...base, action: 'retained', code }
  }

  if (envelope.operation === 'delete') {
    return applyTombstone(context, verified, state)
  }

  try {
    if (!state?.wiki_page_id) {
      const created = await context.wiki.createPage({
        path: base.path,
        locale: envelope.locale,
        title: envelope.title,
        content: envelope.content,
        editor: WIKI_EDITOR,
        publishState: 'published',
        render: renderMarkdown(envelope.content)
      })
      return finishApply(context, verified, state, created.page?.id ?? undefined)
    }

    await context.wiki.updatePage(state.wiki_page_id, {
      content: envelope.content,
      title: envelope.title,
      render: renderMarkdown(envelope.content)
    })
    return finishApply(context, verified, state, state.wiki_page_id)
  } catch (error) {
    return handleApplyError(context, verified, state, error)
  }
}

async function applyTombstone(
  context: InboundContext,
  verified: VerifiedRevision,
  state: PageStateRow | undefined
): Promise<InboundItem> {
  const { envelope } = verified
  const base = {
    revisionId: envelope.revisionId,
    pageId: envelope.pageId,
    path: normalizePath(envelope.path)
  }
  const wikiPageId = state?.wiki_page_id ?? null

  if (wikiPageId) {
    try {
      await context.wiki.deletePage(wikiPageId)
    } catch (error) {
      if (!(error instanceof WikiJsError && error.status === 404)) {
        return handleApplyError(context, verified, state, error)
      }
    }
  }

  context.store.markAccepted(envelope.revisionId, nowIso(context))
  upsertState(context, envelope, state, {
    wiki_page_id: wikiPageId,
    state: 'tombstoned',
    last_error: null,
    last_applied_rev_id: envelope.revisionId,
    accepted_head_ids_json: JSON.stringify([envelope.revisionId])
  })
  if (wikiPageId) {
    recordEcho(context.store, context.workspace.wikijs.siteId, wikiPageId, {
      contentHash: envelope.contentHash,
      revisionId: envelope.revisionId
    })
  }
  return { ...base, action: 'applied' }
}

async function finishApply(
  context: InboundContext,
  verified: VerifiedRevision,
  state: PageStateRow | undefined,
  wikiPageId: string | undefined
): Promise<InboundItem> {
  const { envelope } = verified
  const base = {
    revisionId: envelope.revisionId,
    pageId: envelope.pageId,
    path: normalizePath(envelope.path)
  }
  if (!wikiPageId) {
    markState(context, envelope, state, 'error', 'READ_BACK_MISMATCH')
    return { ...base, action: 'retained', code: 'READ_BACK_MISMATCH' }
  }

  const readBack = await readBackPage(context.wiki, wikiPageId, envelope.contentHash)
  if (!readBack.ok) {
    markState(context, envelope, state, 'error', 'READ_BACK_MISMATCH')
    return { ...base, action: 'retained', code: 'READ_BACK_MISMATCH' }
  }

  context.store.markAccepted(envelope.revisionId, nowIso(context))
  upsertState(context, envelope, state, {
    wiki_page_id: readBack.page.id,
    state: 'synced',
    last_error: null,
    last_applied_rev_id: envelope.revisionId,
    accepted_head_ids_json: JSON.stringify([envelope.revisionId])
  })
  recordEcho(context.store, context.workspace.wikijs.siteId, readBack.page.id, {
    contentHash: envelope.contentHash,
    revisionId: envelope.revisionId
  })
  return { ...base, action: 'applied' }
}

async function readBackPage(
  wiki: WikiJsClient,
  wikiPageId: string,
  expectedHash: string
): Promise<{ ok: true; page: WikiPage } | { ok: false }> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const page = await wiki.getPageById(wikiPageId)
      if (computeContentHash(page.content ?? '') === expectedHash) return { ok: true, page }
    } catch {
      // One retry; a persistent mismatch is reported, never applied blind.
    }
  }
  return { ok: false }
}

function handleApplyError(
  context: InboundContext,
  verified: VerifiedRevision,
  state: PageStateRow | undefined,
  error: unknown
): InboundItem {
  const base = {
    revisionId: verified.envelope.revisionId,
    pageId: verified.envelope.pageId,
    path: normalizePath(verified.envelope.path)
  }
  if (error instanceof WikiJsError && error.status === 423) {
    markState(context, verified.envelope, state, 'blocked_locked', 'PAGE_EDIT_LOCKED')
    return { ...base, action: 'retained', code: 'BLOCKED_LOCKED' }
  }
  if (
    (error instanceof WikiJsError && error.status === 409) ||
    (error instanceof Error && /unique|constraint|path/i.test(error.message))
  ) {
    markState(context, verified.envelope, state, 'path_conflict', 'PATH_CONFLICT')
    return { ...base, action: 'retained', code: 'PATH_CONFLICT' }
  }
  markState(context, verified.envelope, state, 'error', 'APPLY_FAILED')
  return {
    ...base,
    action: 'retained',
    code: 'APPLY_FAILED',
    detail: (error as Error).message
  }
}

function acceptedTips(
  context: InboundContext,
  state: PageStateRow | undefined,
  rows: readonly RevisionRow[]
): RevisionRef[] {
  if (!state) return []
  const ids = JSON.parse(state.accepted_head_ids_json) as string[]
  const byId = new Map(rows.map((row) => [row.revision_id, row]))
  return ids.flatMap((id) => {
    const row = byId.get(id)
    if (!row) return []
    return [
      {
        revisionId: row.revision_id,
        parentRevisionIds: JSON.parse(row.parents_json) as string[],
        contentHash: row.content_hash
      }
    ]
  })
}

interface StatePatch {
  wiki_page_id?: string | null
  state: string
  last_error: string | null
  last_applied_rev_id?: string | null
  accepted_head_ids_json?: string
}

function markState(
  context: InboundContext,
  envelope: RevisionEnvelope,
  state: PageStateRow | undefined,
  nextState: string,
  errorCode: string | null,
  patch: Partial<StatePatch> = {}
): void {
  upsertState(context, envelope, state, {
    state: nextState,
    last_error: errorCode,
    ...patch
  })
}

function upsertState(
  context: InboundContext,
  envelope: RevisionEnvelope,
  state: PageStateRow | undefined,
  patch: StatePatch
): void {
  context.store.upsertPageState({
    context_graph_id: context.workspace.contextGraphId,
    global_page_id: envelope.pageId,
    wiki_site_id: context.workspace.wikijs.siteId,
    wiki_page_id: patch.wiki_page_id ?? state?.wiki_page_id ?? null,
    path: normalizePath(envelope.path),
    locale: envelope.locale,
    is_private_flag: state?.is_private_flag ?? 0,
    accepted_head_ids_json:
      patch.accepted_head_ids_json ?? state?.accepted_head_ids_json ?? '[]',
    last_applied_rev_id: patch.last_applied_rev_id ?? state?.last_applied_rev_id ?? null,
    last_exported_rev_id: state?.last_exported_rev_id ?? null,
    wiki_version_id: null,
    state: patch.state,
    last_error: patch.last_error,
    updated_at: nowIso(context)
  })
}

function nowIso(context: { now?: () => Date }): string {
  return (context.now?.() ?? new Date()).toISOString()
}
