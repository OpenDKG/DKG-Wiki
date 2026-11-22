import type { PageStateRow, Store } from '../storage/store.js'

/**
 * Echo suppression keyed by `(siteId, wikiPageId)` and persisted in SQLite, so a
 * restart or a reordered webhook cannot amplify the bridge's own write
 * (SYNC_PROTOCOL §6).
 */
export interface EchoEntry {
  contentHash: string
  revisionId: string
}

const ECHO_PREFIX = 'echo:'
const METRIC_KEY = 'metric:echo_suppressed_total'

export function echoCursorKey(siteId: string, wikiPageId: string): string {
  return `${ECHO_PREFIX}${siteId}\u0000${wikiPageId}`
}

export function recordEcho(
  store: Store,
  siteId: string,
  wikiPageId: string,
  entry: EchoEntry
): void {
  store.setCursor(echoCursorKey(siteId, wikiPageId), JSON.stringify(entry))
}

export function readEcho(
  store: Store,
  siteId: string,
  wikiPageId: string
): EchoEntry | undefined {
  const raw = store.getCursor(echoCursorKey(siteId, wikiPageId))
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as Partial<EchoEntry>
    if (typeof parsed.contentHash !== 'string' || typeof parsed.revisionId !== 'string') {
      return undefined
    }
    return { contentHash: parsed.contentHash, revisionId: parsed.revisionId }
  } catch {
    return undefined
  }
}

export function clearEcho(store: Store, siteId: string, wikiPageId: string): void {
  store.deleteCursor(echoCursorKey(siteId, wikiPageId))
}

/**
 * Content equality is the only reliable authorship signal on a wiki write. The
 * echo entry must also name the revision currently applied: a later local revert
 * to older content is a genuine edit, not the bridge reading back its own write.
 */
export function isEchoSuppressed(
  store: Store,
  state: PageStateRow | undefined,
  siteId: string,
  wikiPageId: string,
  contentHash: string
): boolean {
  const appliedId = state?.last_applied_rev_id
  if (!appliedId) return false
  const entry = readEcho(store, siteId, wikiPageId)
  if (!entry) return false
  if (entry.revisionId !== appliedId || entry.contentHash !== contentHash) return false
  return store.getRevision(appliedId)?.content_hash === contentHash
}

export function recordEchoSuppressed(store: Store): number {
  const total = echoSuppressedTotal(store) + 1
  store.setCursor(METRIC_KEY, String(total))
  return total
}

export function echoSuppressedTotal(store: Store): number {
  const stored = Number.parseInt(store.getCursor(METRIC_KEY) ?? '0', 10)
  return Number.isFinite(stored) && stored > 0 ? stored : 0
}
