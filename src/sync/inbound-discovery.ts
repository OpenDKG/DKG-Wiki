import type { DkgClient, DkgEvent } from '../adapters/dkg/client.js'
import {
  parseRdfTermValue,
  parseRevisionIri,
  pageKeyFor,
  revisionKaName,
  revisionShort,
  WJD_NS
} from '../adapters/dkg/quads.js'
import type { Store } from '../storage/store.js'

/** SYNC_PROTOCOL §4.1: a scan looks back this far to absorb clock skew. */
export const INBOUND_OVERLAP_MS = 10 * 60_000
export const DEFAULT_RECONNECT_MS = 1_000
const MAX_RECONNECT_MS = 15 * 60_000

export interface InboundCandidate {
  revisionId: string
  pageId: string
  createdAt: string
  parentRevisionIds: string[]
  kaName: string
}

export function inboundCursorKey(contextGraphId: string): string {
  return `inbound:${contextGraphId}`
}

function cursorDate(store: Store, contextGraphId: string): Date | undefined {
  const raw = store.getCursor(inboundCursorKey(contextGraphId))
  if (!raw) return undefined
  const value = Date.parse(raw)
  return Number.isFinite(value) ? new Date(value) : undefined
}

/** Public so a scan can resume from the newest row it processed. */
export function advanceInboundCursor(
  store: Store,
  contextGraphId: string,
  createdAt: string
): void {
  const previous = cursorDate(store, contextGraphId)
  const next = Date.parse(createdAt)
  if (!Number.isFinite(next)) return
  if (previous && previous.getTime() >= next) return
  store.setCursor(inboundCursorKey(contextGraphId), new Date(next).toISOString())
}

function bindingValue(binding: Record<string, unknown>, key: string): string | undefined {
  const raw = binding[key] ?? binding[`?${key}`]
  if (typeof raw === 'string') return parseRdfTermValue(raw)
  if (raw && typeof raw === 'object' && 'value' in raw) {
    const value = (raw as { value: unknown }).value
    return typeof value === 'string' ? value : undefined
  }
  return undefined
}

function bindingsOf(body: Record<string, unknown>): Array<Record<string, unknown>> {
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

/**
 * Discovery is a SPARQL read; the SSE stream only says "look". The query names
 * the revision IRI, from which the KA name follows, so no name is guessed.
 */
export async function discoverInboundRevisions(options: {
  dkg: DkgClient
  store: Store
  contextGraphId: string
  now?: Date
  overlapMs?: number
  /** Explicit lower bound, mainly for a first scan or a repair. */
  since?: string
}): Promise<InboundCandidate[]> {
  const { dkg, store, contextGraphId } = options
  const overlapMs = options.overlapMs ?? INBOUND_OVERLAP_MS
  const cursor = cursorDate(store, contextGraphId)
  const now = options.now ?? new Date()
  const rawSince =
    options.since ??
    (cursor ? new Date(cursor.getTime() - overlapMs) : new Date(now.getTime() - overlapMs)).toISOString()
  const sinceMs = Date.parse(rawSince)
  if (!Number.isFinite(sinceMs) || /["\\<>\s]/.test(rawSince)) {
    throw new Error(`Invalid inbound discovery "since" timestamp: ${rawSince}`)
  }
  const since = new Date(sinceMs).toISOString()

  const query = `SELECT ?ka ?revisionId ?pageId ?createdAt ?parentRevisionId WHERE {
  ?ka <${WJD_NS}revisionId> ?revisionId ;
      <${WJD_NS}pageId> ?pageId ;
      <${WJD_NS}createdAt> ?createdAt .
  OPTIONAL { ?ka <${WJD_NS}parentRevisionId> ?parentRevisionId }
  FILTER (?createdAt >= "${since}"^^<http://www.w3.org/2001/XMLSchema#dateTime>)
}`

  const body = await dkg.querySparql({
    sparql: query,
    contextGraphId,
    view: 'shared-working-memory'
  })
  const byRevision = new Map<string, InboundCandidate>()
  for (const binding of bindingsOf(body)) {
    const revisionId = bindingValue(binding, 'revisionId')
    const pageId = bindingValue(binding, 'pageId')
    const createdAt = bindingValue(binding, 'createdAt')
    if (!revisionId || !pageId || !createdAt) continue
    const createdMs = Date.parse(createdAt)
    if (Number.isFinite(sinceMs) && Number.isFinite(createdMs) && createdMs < sinceMs) continue

    const iriValue = bindingValue(binding, 'ka')
    const parsedIri = iriValue === undefined ? undefined : parseRevisionIri(iriValue)
    const kaName =
      parsedIri === undefined
        ? revisionKaName(pageKeyFor(pageId), revisionShort(revisionId))
        : revisionKaName(parsedIri.pageKey, parsedIri.revShort)

    const existing = byRevision.get(revisionId)
    const parent = bindingValue(binding, 'parentRevisionId')
    if (existing) {
      if (parent && !existing.parentRevisionIds.includes(parent)) {
        existing.parentRevisionIds.push(parent)
      }
      continue
    }
    byRevision.set(revisionId, {
      revisionId,
      pageId,
      createdAt,
      parentRevisionIds: parent === undefined ? [] : [parent],
      kaName
    })
  }

  // Stable sort: equal timestamps keep discovery order, which parents come before children.
  return [...byRevision.values()].sort(
    (left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt)
  )
}

export interface InboundTrigger {
  contextGraphId: string
  overlapMs: number
  reason: 'sse' | 'project-synced' | 'reconnect'
}

/**
 * SSE payloads are untrusted wake-up hints: only the Context Graph id and the
 * layer list are read, and nothing in them names a revision.
 */
export function classifySseEvent(
  event: DkgEvent,
  contextGraphId: string
): InboundTrigger | undefined {
  const data = event.data
  if (!data || typeof data !== 'object') return undefined
  const raw = data as Record<string, unknown>
  if (raw.contextGraphId !== contextGraphId) return undefined

  if (event.event === 'memory_graph_changed') {
    const layers = Array.isArray(raw.layers) ? raw.layers : []
    if (!layers.includes('swm')) return undefined
    return { contextGraphId, overlapMs: INBOUND_OVERLAP_MS, reason: 'sse' }
  }
  if (event.event === 'project_synced') {
    return { contextGraphId, overlapMs: INBOUND_OVERLAP_MS, reason: 'project-synced' }
  }
  return undefined
}

export interface SseSubscriberOptions {
  dkg: DkgClient
  contextGraphId: string
  signal?: AbortSignal
  reconnectDelayMs?: (attempt: number) => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

/**
 * One trigger per relevant event plus one gap scan after every disconnect.
 * Reconnection is exponential and capped, never a tight loop.
 */
export async function* inboundTriggers(
  options: SseSubscriberOptions
): AsyncGenerator<InboundTrigger> {
  const sleep =
    options.sleep ??
    ((ms: number, signal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve()
          return
        }
        const timer = setTimeout(done, ms)
        function done(): void {
          clearTimeout(timer)
          signal?.removeEventListener('abort', done)
          resolve()
        }
        signal?.addEventListener('abort', done, { once: true })
      }))
  const delay =
    options.reconnectDelayMs ??
    ((attempt: number) => Math.min(MAX_RECONNECT_MS, DEFAULT_RECONNECT_MS * 2 ** Math.max(0, attempt - 1)))
  let attempt = 0

  while (!options.signal?.aborted) {
    try {
      for await (const event of options.dkg.connectEventsSse(options.signal)) {
        attempt = 0
        const trigger = classifySseEvent(event, options.contextGraphId)
        if (trigger) yield trigger
      }
    } catch {
      // A dropped stream is a gap; the scan below covers it.
    }
    if (options.signal?.aborted) return
    attempt += 1
    yield {
      contextGraphId: options.contextGraphId,
      overlapMs: INBOUND_OVERLAP_MS,
      reason: 'reconnect'
    }
    await sleep(delay(attempt), options.signal)
  }
}
