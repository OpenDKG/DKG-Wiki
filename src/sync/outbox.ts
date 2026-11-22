import { randomUUID } from 'node:crypto'
import { sha256Hex } from '../canonical/chunker.js'
import type { Chunk } from '../canonical/chunker.js'
import type { WorkspaceConfig } from '../config/index.js'
import {
  DkgClient,
  DkgError,
  type DkgQuad
} from '../adapters/dkg/client.js'
import {
  REV_SHORT_LENGTHS,
  buildHeadQuads,
  buildRevisionParts,
  headKaName,
  pageKeyFor,
  parseQuadPayload,
  parseRdfTermValue,
  revisionIri,
  revisionShort,
  workspaceShortFor,
  WJD_NS,
  type RevisionPart
} from '../adapters/dkg/quads.js'
import type { RevisionEnvelope } from '../domain/revisions/envelope.js'
import { activeTipIds } from '../domain/revisions/dag.js'
import type { OutboxRow, PageStateRow, RevisionRow, Store } from '../storage/store.js'
import type { RevisionAvailableMessage } from './chat.js'

export type RevisionOutboxKind = 'revision' | 'tombstone'

/** `ack` and `recovery` rows belong to `chat.ts`; the outbox drain must never claim them. */
const DRAIN_KINDS = ['revision', 'tombstone', 'head'] as const

export interface RevisionOutboxPayload {
  kind: RevisionOutboxKind
  workspaceId: string
  contextGraphId: string
  pageId: string
  pageKey: string
  revShort: string
  kaName: string
  envelope: RevisionEnvelope
  chunks: Chunk[]
  /** Set when a 503 interrupted a part share; `remainingParts` still need publishing. */
  recovery?: {
    kaName: string
    revShort: string
    remainingParts: string[]
  }
}

export interface HeadOutboxPayload {
  kind: 'head'
  workspaceId: string
  contextGraphId: string
  pageId: string
  kaName: string
  acceptedHead: string[]
  proposedTip: string[]
  updatedAt: string
  generation: number
}

export type OutboxPayload = RevisionOutboxPayload | HeadOutboxPayload

export interface HeadState {
  kaName: string
  acceptedHead: string[]
  proposedTip: string[]
  generation: number
  updatedAt: string
}

export interface DrainReport {
  processed: number
  exported: number
  heads: number
  failed: number
  retried: number
  awaitingRecovery: number
  polls: number
}

export interface OutboxWorkerOptions {
  dkg: DkgClient
  store: Store
  workspace: Pick<WorkspaceConfig, 'workspaceId' | 'contextGraphId'>
  peers?: readonly string[]
  concurrency?: number
  maxAttempts?: number
  maxKaBytes?: number
  now?: () => Date
  jitter?: () => number
  maxIterations?: number
  /** Cooperative shutdown: stop between work items, never mid-request. */
  shouldStop?: () => boolean
}

/** `sha256(workspaceId|pageId|revisionId|kind)` from DATA_MODEL §5. */
export function revisionOutboxKey(
  workspaceId: string,
  pageId: string,
  revisionId: string,
  kind: RevisionOutboxKind
): string {
  return sha256Hex(`${workspaceId}|${pageId}|${revisionId}|${kind}`)
}

export function headCursorKey(contextGraphId: string, pageId: string): string {
  return `head:${contextGraphId}:${pageId}`
}

export function readHeadState(
  store: Store,
  contextGraphId: string,
  pageId: string
): HeadState | undefined {
  const raw = store.getCursor(headCursorKey(contextGraphId, pageId))
  if (!raw) return undefined
  try {
    return JSON.parse(raw) as HeadState
  } catch {
    return undefined
  }
}

/**
 * Two revisions for one page can drain in one batch before either head is
 * written. The generation must stay monotonic across those queued heads, not
 * just across the cursor, or the second head would collide and be dropped.
 */
export function nextHeadGeneration(store: Store, contextGraphId: string, pageId: string): number {
  let generation = readHeadState(store, contextGraphId, pageId)?.generation ?? 0
  const rows = store.db
    .prepare(
      `SELECT payload_json FROM outbox
       WHERE context_graph_id = ? AND global_page_id = ? AND kind = 'head'
         AND state IN ('pending', 'inflight', 'awaiting_recovery')`
    )
    .all(contextGraphId, pageId) as Array<{ payload_json: string }>
  for (const row of rows) {
    try {
      const payload = JSON.parse(row.payload_json) as { generation?: unknown }
      if (typeof payload.generation === 'number' && payload.generation > generation) {
        generation = payload.generation
      }
    } catch {
      // A malformed payload cannot raise the generation; the cursor remains the floor.
    }
  }
  return generation + 1
}

export function enqueueRevisionExport(
  store: Store,
  args: {
    workspaceId: string
    contextGraphId: string
    pageId: string
    pageKey: string
    revShort: string
    kaName: string
    envelope: RevisionEnvelope
    chunks: Chunk[]
    now?: string
  }
): { created: boolean; row: OutboxRow } {
  const kind: RevisionOutboxKind = args.envelope.operation === 'delete' ? 'tombstone' : 'revision'
  const idempotencyKey = revisionOutboxKey(
    args.workspaceId,
    args.pageId,
    args.envelope.revisionId,
    kind
  )
  const existing = store.getOutboxByKey(idempotencyKey)
  if (existing) return { created: false, row: existing }

  const timestamp = args.now ?? new Date().toISOString()
  const payload: RevisionOutboxPayload = {
    kind,
    workspaceId: args.workspaceId,
    contextGraphId: args.contextGraphId,
    pageId: args.pageId,
    pageKey: args.pageKey,
    revShort: args.revShort,
    kaName: args.kaName,
    envelope: args.envelope,
    chunks: args.chunks
  }
  const row: OutboxRow = {
    id: `out-${randomUUID()}`,
    idempotency_key: idempotencyKey,
    context_graph_id: args.contextGraphId,
    global_page_id: args.pageId,
    kind,
    payload_json: JSON.stringify(payload),
    state: 'pending',
    attempts: 0,
    next_attempt_at: null,
    recovery_job_id: null,
    last_error: null,
    created_at: timestamp,
    updated_at: timestamp
  }
  const created = store.enqueueOutbox(row)
  return { created, row: created ? row : (store.getOutboxByKey(idempotencyKey) ?? row) }
}

export function enqueueHeadUpdate(
  store: Store,
  args: {
    workspaceId: string
    contextGraphId: string
    pageId: string
    kaName: string
    acceptedHead: readonly string[]
    proposedTip: readonly string[]
    updatedAt: string
    generation: number
    force?: boolean
  }
): { created: boolean; row: OutboxRow } {
  const idempotencyKey = sha256Hex(
    `${args.workspaceId}|${args.pageId}|head|${args.generation}`
  )
  const payload: HeadOutboxPayload = {
    kind: 'head',
    workspaceId: args.workspaceId,
    contextGraphId: args.contextGraphId,
    pageId: args.pageId,
    kaName: args.kaName,
    acceptedHead: [...args.acceptedHead],
    proposedTip: [...args.proposedTip],
    updatedAt: args.updatedAt,
    generation: args.generation
  }
  const existing = store.getOutboxByKey(idempotencyKey)
  if (existing) {
    if (args.force !== true) return { created: false, row: existing }
    // A forced repair republishes the current accepted head, not the stale payload.
    const patch = {
      state: 'pending' as const,
      attempts: 0,
      next_attempt_at: null,
      recovery_job_id: null,
      last_error: null,
      updated_at: args.updatedAt,
      payloadJson: JSON.stringify(payload)
    }
    store.updateOutbox(existing.id, patch)
    return {
      created: true,
      row: { ...existing, ...patch, payload_json: patch.payloadJson }
    }
  }

  const row: OutboxRow = {
    id: `out-${randomUUID()}`,
    idempotency_key: idempotencyKey,
    context_graph_id: args.contextGraphId,
    global_page_id: args.pageId,
    kind: 'head',
    payload_json: JSON.stringify(payload),
    state: 'pending',
    attempts: 0,
    next_attempt_at: null,
    recovery_job_id: null,
    last_error: null,
    created_at: args.updatedAt,
    updated_at: args.updatedAt
  }
  const created = store.enqueueOutbox(row)
  return { created, row: created ? row : (store.getOutboxByKey(idempotencyKey) ?? row) }
}

/**
 * Advisory head snapshot for a page: the local acceptance set plus retained
 * `proposed` tips, with a generation that only moves forward (DATA_MODEL §3).
 */
export function enqueueHeadForPage(
  store: Store,
  args: {
    workspaceId: string
    contextGraphId: string
    pageId: string
    updatedAt: string
    force?: boolean
  }
): { created: boolean; row: OutboxRow } {
  const state = store.getPageState(args.contextGraphId, args.pageId)
  const acceptedHead = [
    ...(state === undefined ? [] : (JSON.parse(state.accepted_head_ids_json) as string[]))
  ].sort()
  if (acceptedHead.length === 0 && state?.last_exported_rev_id) {
    acceptedHead.push(state.last_exported_rev_id)
  }
  const proposedTip = activeTipIds(store.listRevisionsByPage(args.pageId), [])
  return enqueueHeadUpdate(store, {
    workspaceId: args.workspaceId,
    contextGraphId: args.contextGraphId,
    pageId: args.pageId,
    kaName: headKaName(pageKeyFor(args.pageId), workspaceShortFor(args.workspaceId)),
    acceptedHead,
    proposedTip,
    updatedAt: args.updatedAt,
    generation: nextHeadGeneration(store, args.contextGraphId, args.pageId),
    ...(args.force === true ? { force: true } : {})
  })
}

function parsePayload(row: OutboxRow): OutboxPayload {
  return JSON.parse(row.payload_json) as OutboxPayload
}

export function isConflict(error: DkgError): boolean {
  return (
    error.code === 'SHARE_OWNER_CONFLICT' ||
    error.code === 'KA_ALREADY_EXISTS' ||
    error.code === 'DUPLICATE_KA' ||
    (error.code === 'PROMOTE_RETRYABLE_FAILURE' && /owner/i.test(error.message))
  )
}

function nextShortLength(current: number): number | undefined {
  return REV_SHORT_LENGTHS.find((length) => length > current)
}

function backoffMs(attempts: number, jitter: () => number): number {
  const base = Math.min(15 * 60_000, 1_000 * 2 ** Math.max(0, attempts - 1))
  return Math.round(base * (0.5 + jitter() * 0.5))
}

export async function drainOutbox(options: OutboxWorkerOptions): Promise<DrainReport> {
  const report: DrainReport = {
    processed: 0,
    exported: 0,
    heads: 0,
    failed: 0,
    retried: 0,
    awaitingRecovery: 0,
    polls: 0
  }
  const concurrency = options.concurrency ?? 4
  const maxIterations = options.maxIterations ?? 1_000

  await pollRecovery(options, report)

  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    if (options.shouldStop?.() === true) break
    const rows = options.store.claimOutboxBatchForKinds(DRAIN_KINDS, concurrency, nowIso(options))
    if (rows.length === 0) break
    const groups = new Map<string, OutboxRow[]>()
    for (const row of rows) {
      const key = `${row.context_graph_id}\u0000${row.global_page_id}`
      const group = groups.get(key)
      if (group) group.push(row)
      else groups.set(key, [row])
    }
    const outcomes = await Promise.all(
      [...groups.values()].map(async (group) => {
        const groupOutcomes: Array<'done' | 'awaiting' | 'failed'> = []
        for (const row of group) {
          if (options.shouldStop?.() === true) break
          groupOutcomes.push(await processRow(options, row, report))
        }
        return groupOutcomes
      })
    )
    for (const outcome of outcomes.flat()) {
      if (outcome === 'awaiting') report.awaitingRecovery += 1
    }
  }

  return report
}

async function pollRecovery(
  options: OutboxWorkerOptions,
  report: DrainReport
): Promise<void> {
  for (const row of options.store.listAwaitingRecoveryOutbox()) {
    if (options.shouldStop?.() === true) break
    const jobId = row.recovery_job_id
    if (!jobId || row.context_graph_id !== options.workspace.contextGraphId) continue
    report.polls += 1
    try {
      const job = await options.dkg.getShareJob(jobId)
      options.store.upsertDkgJob({
        job_id: jobId,
        kind: 'swm-share',
        ka_name: job.kaName ?? null,
        state: job.state,
        last_seen_at: nowIso(options)
      })
      if (job.state === 'succeeded' || job.state === 'complete' || job.state === 'done') {
        const payload = parsePayload(row)
        const kaName = payload.kind === 'head' ? payload.kaName : sharedName(payload)
        // The job succeeded but the layer read is the proof; never re-share here.
        if (!(await swmLayerReady(options.dkg, kaName, payload.contextGraphId))) {
          options.store.updateOutbox(row.id, {
            last_error: `share job ${job.state} but the swm layer is not visible yet`,
            updated_at: nowIso(options)
          })
          continue
        }
        if (payload.kind === 'head') {
          completeHead(options, row, payload, report)
        } else {
          await publishRemainingParts(options, payload)
          await completeRevision(options, row, payload, report, kaName)
        }
      } else if (job.state === 'failed' || job.state === 'error') {
        options.store.updateOutbox(row.id, {
          state: 'pending',
          last_error: `share job ${job.state}`,
          updated_at: nowIso(options)
        })
      }
    } catch (error) {
      // A vanished job is not a permanent failure: the KA may already be sealed.
      options.store.updateOutbox(row.id, {
        state: 'pending',
        last_error: (error as Error).message,
        updated_at: nowIso(options)
      })
    }
  }
}

/** Base KA name of a revision export, widened or not. */
function sharedName(payload: RevisionOutboxPayload): string {
  return payload.recovery?.kaName ?? payload.kaName
}

/** The layer read is the proof: a KA that is only in WM answers 404 here. */
async function swmLayerReady(
  dkg: DkgClient,
  name: string,
  contextGraphId: string
): Promise<boolean> {
  try {
    await dkg.getKnowledgeAssetLayer(name, 'swm', contextGraphId)
    return true
  } catch {
    return false
  }
}

/** Parts that never reached the node because a 503 interrupted the loop. */
async function publishRemainingParts(
  options: OutboxWorkerOptions,
  payload: RevisionOutboxPayload
): Promise<void> {
  const recovery = payload.recovery
  if (!recovery) return
  const parts = revisionParts(options, payload, recovery.revShort.length)
  for (const part of parts) {
    if (!recovery.remainingParts.includes(part.name)) continue
    await ensurePart(options, payload, part, recovery.revShort)
  }
}

async function processRow(
  options: OutboxWorkerOptions,
  row: OutboxRow,
  report: DrainReport
): Promise<'done' | 'awaiting' | 'failed'> {
  report.processed += 1
  const payload = parsePayload(row)
  try {
    if (payload.kind === 'head') {
      const outcome = await processHeadPayload(options, row, payload, report)
      return outcome
    }
    const outcome = await processRevisionPayload(options, row, payload, report)
    return outcome
  } catch (error) {
    return retryOrFail(options, row, error, report)
  }
}

async function processRevisionPayload(
  options: OutboxWorkerOptions,
  row: OutboxRow,
  payload: RevisionOutboxPayload,
  report: DrainReport
): Promise<'done' | 'awaiting' | 'failed'> {
  const listed = REV_SHORT_LENGTHS.indexOf(
    payload.revShort.length as (typeof REV_SHORT_LENGTHS)[number]
  )
  let length = payload.revShort.length
  let widening = listed >= 0 ? listed : 0

  while (true) {
    let recovery: { kaName: string; revShort: string; remainingParts: string[] } | undefined
    try {
      const exported = await exportRevision(options, payload, length, (partial) => {
        recovery = partial
      })
      await completeRevision(options, row, payload, report, exported.kaName)
      return 'done'
    } catch (error) {
      if (!(error instanceof DkgError)) throw error
      if (error.status === 503 && error.recoveryJobId) {
        const kaName = recovery?.kaName ?? payload.kaName
        const stored: RevisionOutboxPayload = {
          ...payload,
          ...(recovery === undefined
            ? {}
            : {
                recovery: {
                  kaName: recovery.kaName,
                  revShort: recovery.revShort,
                  remainingParts: recovery.remainingParts
                }
              })
        }
        options.store.updateOutbox(row.id, {
          state: 'awaiting_recovery',
          recovery_job_id: error.recoveryJobId,
          last_error: error.message,
          updated_at: nowIso(options),
          payloadJson: JSON.stringify(stored)
        })
        options.store.upsertDkgJob({
          job_id: error.recoveryJobId,
          kind: 'swm-share',
          ka_name: kaName,
          state: 'queued',
          last_seen_at: nowIso(options)
        })
        return 'awaiting'
      }
      if (!isConflict(error)) throw error

      const short = revisionShort(payload.envelope.revisionId, length)
      const names = revisionParts(options, payload, length).map((part) => part.name)
      // Every part must belong to this revision; parts[0] alone proves nothing.
      const owners = await Promise.all(
        names.map((name) =>
          readKaRevisionId(options.dkg, name, payload.contextGraphId, payload.pageKey, short)
        )
      )
      if (owners.every((ownerRevisionId) => ownerRevisionId === payload.envelope.revisionId)) {
        await completeRevision(options, row, payload, report, names[0])
        return 'done'
      }
      const widened = nextShortLength(length)
      if (widened === undefined || widening >= REV_SHORT_LENGTHS.length - 1) {
        throw new DkgError({
          message: `KA name collision persisted to 64 hex characters for ${payload.envelope.revisionId}`,
          status: 409,
          code: 'SHARE_OWNER_CONFLICT'
        })
      }
      length = widened
      widening += 1
    }
  }
}

function revisionParts(
  options: OutboxWorkerOptions,
  payload: RevisionOutboxPayload,
  shortLength: number
): RevisionPart[] {
  return buildRevisionParts({
    revision: payload.envelope,
    pageKey: payload.pageKey,
    revShort: revisionShort(payload.envelope.revisionId, shortLength),
    chunks: payload.chunks,
    ...(options.maxKaBytes === undefined ? {} : { maxKaBytes: options.maxKaBytes })
  })
}

async function exportRevision(
  options: OutboxWorkerOptions,
  payload: RevisionOutboxPayload,
  shortLength: number,
  onPartial: (info: { kaName: string; revShort: string; remainingParts: string[] }) => void
): Promise<{ kaName: string }> {
  const contextGraphId = payload.contextGraphId
  const short = revisionShort(payload.envelope.revisionId, shortLength)
  const parts = revisionParts(options, payload, shortLength)
  const baseName = parts[0]!.name

  for (const [index, part] of parts.entries()) {
    try {
      await ensurePart(options, payload, part, short)
    } catch (error) {
      if (error instanceof DkgError && error.status === 503 && error.recoveryJobId) {
        onPartial({
          kaName: baseName,
          revShort: short,
          remainingParts: parts.slice(index + 1).map((rest) => rest.name)
        })
      }
      throw error
    }
  }

  return { kaName: baseName }
}

/** Create, finalize and share one part; a KA already in SWM is left alone. */
async function ensurePart(
  options: OutboxWorkerOptions,
  payload: RevisionOutboxPayload,
  part: RevisionPart,
  short: string
): Promise<void> {
  const contextGraphId = payload.contextGraphId
  const exists = await createPart(options.dkg, contextGraphId, part.name, part.quads)
  let state: string | undefined
  if (exists) {
    const ownerRevisionId = await readKaRevisionId(
      options.dkg,
      part.name,
      contextGraphId,
      payload.pageKey,
      short
    )
    if (ownerRevisionId !== payload.envelope.revisionId) {
      throw new DkgError({
        message: `KA ${part.name} belongs to a different revision`,
        status: 409,
        code: 'SHARE_OWNER_CONFLICT'
      })
    }
    try {
      state = (await options.dkg.getKnowledgeAsset(part.name, contextGraphId)).state
    } catch {
      // A KA that cannot be read is finalized below.
    }
  }
  // Only the SWM layer proves a share; `finalized` still needs `swm/share`.
  if (state === 'swm' || state === 'swm-shared') return
  if (state !== 'finalized') {
    await options.dkg.finalizeWm(part.name, { contextGraphId })
  }
  await options.dkg.shareSwm(part.name, { contextGraphId })
}

async function createPart(
  dkg: DkgClient,
  contextGraphId: string,
  name: string,
  quads: DkgQuad[]
): Promise<boolean> {
  try {
    await dkg.createKnowledgeAsset({ contextGraphId, name, quads, finalize: false })
    return false
  } catch (error) {
    if (error instanceof DkgError && (error.status === 409 || isConflict(error))) return true
    throw error
  }
}

async function readKaRevisionId(
  dkg: DkgClient,
  name: string,
  contextGraphId: string,
  pageKey: string,
  short: string
): Promise<string | undefined> {
  try {
    let ka: { revisionId?: string | undefined; quads?: unknown }
    try {
      ka = await dkg.getKnowledgeAssetLayer(name, 'swm', contextGraphId)
    } catch {
      ka = await dkg.getKnowledgeAsset(name, contextGraphId)
    }
    if (ka.revisionId) return ka.revisionId
    const quads = parseQuadPayload(ka.quads)
    const match = quads.find((entry) => entry.predicate === `${WJD_NS}revisionId`)
    const value = match?.object
    if (typeof value === 'string') return parseRdfTermValue(value)
    if (value && typeof value === 'object' && 'value' in value) return value.value
  } catch {
    // Fall through to the SPARQL read.
  }

  try {
    const result = await dkg.querySparql({
      sparql: `SELECT ?revisionId WHERE { <${revisionIri(pageKey, short)}> <${WJD_NS}revisionId> ?revisionId } LIMIT 1`,
      contextGraphId,
      view: 'shared-working-memory'
    })
    return firstBindingValue(result, 'revisionId')
  } catch {
    return undefined
  }
}

function firstBindingValue(result: Record<string, unknown>, key: string): string | undefined {
  const candidates = [
    result.bindings,
    (result.results as Record<string, unknown> | undefined)?.bindings,
    (result.result as Record<string, unknown> | undefined)?.bindings
  ]
  const bindings = candidates.find(Array.isArray)
  if (!bindings || bindings.length === 0) return undefined
  const first = bindings[0]
  if (!first || typeof first !== 'object') return undefined
  const raw = (first as Record<string, unknown>)[key] ?? (first as Record<string, unknown>)[`?${key}`]
  if (typeof raw === 'string') return parseRdfTermValue(raw)
  if (raw && typeof raw === 'object' && 'value' in raw) {
    const value = (raw as { value: unknown }).value
    return typeof value === 'string' ? value : undefined
  }
  return undefined
}

async function completeRevision(
  options: OutboxWorkerOptions,
  row: OutboxRow,
  payload: RevisionOutboxPayload,
  report: DrainReport,
  kaNameOverride?: string
): Promise<void> {
  const store = options.store
  const state = store.getPageState(payload.contextGraphId, payload.pageId)
  if (!state) throw new Error(`page_state missing for ${payload.pageId}`)

  const revision = payload.envelope
  const deleted = revision.operation === 'delete'
  const timestamp = nowIso(options)
  const revisionRow: RevisionRow = {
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
    chunk_hashes_json: JSON.stringify(payload.chunks.map((chunk) => chunk.sha256)),
    ka_name: kaNameOverride ?? payload.kaName,
    acceptance: 'accepted',
    received_at: timestamp,
    applied_at: null
  }
  const pageState: PageStateRow = {
    ...state,
    last_exported_rev_id: revision.revisionId,
    accepted_head_ids_json: JSON.stringify([revision.revisionId]),
    wiki_version_id: state.wiki_version_id,
    state: deleted ? 'tombstoned' : 'synced',
    last_error: null,
    updated_at: timestamp
  }
  store.recordRevisionExport({
    revision: revisionRow,
    kaName: kaNameOverride ?? payload.kaName,
    pageState,
    outboxId: row.id,
    updatedAt: timestamp
  })
  report.exported += 1

  const generation = nextHeadGeneration(store, payload.contextGraphId, payload.pageId)
  enqueueHeadUpdate(store, {
    workspaceId: payload.workspaceId,
    contextGraphId: payload.contextGraphId,
    pageId: payload.pageId,
    kaName: headKaName(pageKeyFor(payload.pageId), workspaceShortFor(payload.workspaceId)),
    acceptedHead: [revision.revisionId],
    proposedTip: activeTipIds(store.listRevisionsByPage(payload.pageId), []),
    updatedAt: timestamp,
    generation
  })

  await announce(
    options,
    revisionAvailableMessage({
      contextGraphId: payload.contextGraphId,
      workspaceId: payload.workspaceId,
      pageId: payload.pageId,
      revisionId: revision.revisionId,
      kaName: kaNameOverride ?? payload.kaName
    })
  )
}

async function processHeadPayload(
  options: OutboxWorkerOptions,
  row: OutboxRow,
  payload: HeadOutboxPayload,
  report: DrainReport
): Promise<'done' | 'awaiting' | 'failed'> {
  const store = options.store
  const previous = readHeadState(store, payload.contextGraphId, payload.pageId)
  if (previous && previous.generation >= payload.generation) {
    store.updateOutbox(row.id, { state: 'done', updated_at: nowIso(options) })
    return 'done'
  }

  const quads = buildHeadQuads({
    pageId: payload.pageId,
    workspace: payload.workspaceId,
    workspaceShort: workspaceShortFor(payload.workspaceId),
    acceptedHead: payload.acceptedHead,
    proposedTip: payload.proposedTip,
    updatedAt: payload.updatedAt,
    generation: payload.generation
  })

  let seeded = true
  try {
    await options.dkg.pullFromWm(payload.kaName, {
      contextGraphId: payload.contextGraphId,
      layer: 'swm',
      onConflict: 'replace'
    })
  } catch (error) {
    // DKG v10.0.27 answers 409 UNSEALED_PULL_FROM_BLOCKED when the KA has no seal yet.
    if (
      error instanceof DkgError &&
      (error.status === 404 || error.code === 'UNSEALED_PULL_FROM_BLOCKED')
    ) {
      seeded = false
    } else {
      throw error
    }
  }

  if (!seeded) {
    try {
      await options.dkg.createKnowledgeAsset({
        contextGraphId: payload.contextGraphId,
        name: payload.kaName,
        quads,
        finalize: true
      })
    } catch (error) {
      if (!(error instanceof DkgError) || !(error.status === 409 || isConflict(error))) throw error
      await options.dkg.writeWm(payload.kaName, { contextGraphId: payload.contextGraphId, quads })
      await options.dkg.finalizeWm(payload.kaName, { contextGraphId: payload.contextGraphId })
    }
  } else {
    await options.dkg.writeWm(payload.kaName, { contextGraphId: payload.contextGraphId, quads })
    await options.dkg.finalizeWm(payload.kaName, { contextGraphId: payload.contextGraphId })
  }
  try {
    await options.dkg.shareSwm(payload.kaName, { contextGraphId: payload.contextGraphId })
  } catch (error) {
    if (error instanceof DkgError && error.status === 503 && error.recoveryJobId) {
      // The head KA name and graph live in the payload; poll the job, never re-share.
      store.updateOutbox(row.id, {
        state: 'awaiting_recovery',
        recovery_job_id: error.recoveryJobId,
        last_error: error.message,
        updated_at: nowIso(options)
      })
      store.upsertDkgJob({
        job_id: error.recoveryJobId,
        kind: 'swm-share',
        ka_name: payload.kaName,
        state: 'queued',
        last_seen_at: nowIso(options)
      })
      return 'awaiting'
    }
    throw error
  }

  completeHead(options, row, payload, report)
  return 'done'
}

/** Record an accepted head once its KA is proven shared; shared by drain and recovery. */
function completeHead(
  options: OutboxWorkerOptions,
  row: OutboxRow,
  payload: HeadOutboxPayload,
  report: DrainReport
): void {
  const store = options.store
  const previous = readHeadState(store, payload.contextGraphId, payload.pageId)
  if (previous && previous.generation >= payload.generation) {
    store.updateOutbox(row.id, { state: 'done', updated_at: nowIso(options) })
    return
  }
  const state: HeadState = {
    kaName: payload.kaName,
    acceptedHead: payload.acceptedHead,
    proposedTip: payload.proposedTip,
    generation: payload.generation,
    updatedAt: payload.updatedAt
  }
  store.setCursor(headCursorKey(payload.contextGraphId, payload.pageId), JSON.stringify(state))
  store.updateOutbox(row.id, { state: 'done', updated_at: nowIso(options) })
  report.heads += 1
}

function retryOrFail(
  options: OutboxWorkerOptions,
  row: OutboxRow,
  error: unknown,
  report: DrainReport
): 'failed' {
  const timestamp = nowIso(options)
  const maxAttempts = options.maxAttempts ?? 8
  const dkgError = error instanceof DkgError ? error : undefined
  const permanent =
    dkgError !== undefined &&
    (dkgError.status === 400 ||
      dkgError.status === 401 ||
      dkgError.status === 403 ||
      dkgError.status === 422 ||
      dkgError.code === 'OVERSIZED_RDF_LITERAL')
  const exhausted = row.attempts >= maxAttempts
  const message = (error as Error).message

  if (permanent || exhausted) {
    options.store.updateOutbox(row.id, {
      state: 'failed',
      last_error: message,
      updated_at: timestamp
    })
    report.failed += 1
    return 'failed'
  }

  const next = new Date(
    Date.parse(timestamp) + backoffMs(row.attempts, options.jitter ?? Math.random)
  ).toISOString()
  options.store.updateOutbox(row.id, {
    state: 'pending',
    next_attempt_at: next,
    last_error: message,
    updated_at: timestamp
  })
  report.retried += 1
  return 'failed'
}

async function announce(
  options: OutboxWorkerOptions,
  message: object
): Promise<void> {
  const peers = options.peers ?? []
  if (peers.length === 0) return
  const text = JSON.stringify(message)
  await Promise.all(
    peers.map((peer) =>
      options.dkg
        .sendChat({
          to: peer,
          text,
          contextGraphId: options.workspace.contextGraphId
        })
        .catch(() => undefined)
    )
  )
}

function nowIso(options: { now?: () => Date }): string {
  return (options.now?.() ?? new Date()).toISOString()
}

function revisionAvailableMessage(
  message: Omit<RevisionAvailableMessage, 'kind'>
): RevisionAvailableMessage {
  return { kind: 'revision-available', ...message }
}

/**
 * Rebuild advisory heads from local `revisions` after a failed head update. Rows
 * are enqueued; the caller drains them.
 */
export function repairHeads(options: OutboxWorkerOptions): number {
  const store = options.store
  const workspaceShort = workspaceShortFor(options.workspace.workspaceId)
  let queued = 0

  for (const state of store.listPageStates()) {
    if (state.context_graph_id !== options.workspace.contextGraphId) continue
    const revisions = store.listRevisionsByPage(state.global_page_id)
    const acceptedHead =
      state.accepted_head_ids_json === '[]' && state.last_exported_rev_id
        ? [state.last_exported_rev_id]
        : [...(JSON.parse(state.accepted_head_ids_json) as string[])].sort()
    const proposedTip = activeTipIds(revisions, [])
    if (acceptedHead.length === 0 && proposedTip.length === 0) continue
    const kaName = headKaName(pageKeyFor(state.global_page_id), workspaceShort)
    const previous = readHeadState(store, state.context_graph_id, state.global_page_id)
    if (
      previous &&
      previous.kaName === kaName &&
      sameIds(previous.acceptedHead, acceptedHead) &&
      sameIds(previous.proposedTip, proposedTip)
    ) {
      continue
    }

    enqueueHeadUpdate(store, {
      workspaceId: options.workspace.workspaceId,
      contextGraphId: state.context_graph_id,
      pageId: state.global_page_id,
      kaName,
      acceptedHead,
      proposedTip,
      updatedAt: nowIso(options),
      generation: nextHeadGeneration(store, state.context_graph_id, state.global_page_id),
      force: true
    })
    queued += 1
  }
  return queued
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const set = new Set(left)
  return right.every((id) => set.has(id))
}
