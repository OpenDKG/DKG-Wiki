import { normalizePath } from '../domain/workspaces/policy.js'

const locks = new Map<string, Promise<void>>()

/** One in-flight operation per key; the same helper guards webhook bursts. */
export async function withPageLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve()
  const run = previous.then(fn, fn)
  const tail = run.then(
    () => undefined,
    () => undefined
  )
  locks.set(key, tail)
  try {
    return await run
  } finally {
    if (locks.get(key) === tail) locks.delete(key)
  }
}

/**
 * Capture and apply name the same page state three ways. Keys are sorted before
 * acquisition so two callers needing overlapping sets can never deadlock.
 */
export function globalLockKey(contextGraphId: string, globalPageId: string): string {
  return `global:${contextGraphId}:${globalPageId}`
}

export function pathLockKey(wikiSiteId: string, locale: string, path: string): string {
  return `path:${wikiSiteId}:${locale}:${normalizePath(path)}`
}

export function wikiLockKey(wikiSiteId: string, wikiPageId: string): string {
  return `wiki:${wikiSiteId}:${wikiPageId}`
}

export async function withOrderedLocks<T>(
  keys: readonly string[],
  fn: () => Promise<T>
): Promise<T> {
  const ordered = [...new Set(keys)].sort()
  const acquire = (index: number): Promise<T> =>
    index >= ordered.length ? fn() : withPageLock(ordered[index]!, () => acquire(index + 1))
  return acquire(0)
}

/**
 * Bounded parallelism for independent pages (SYNC_PROTOCOL §9, default 4).
 * Per-page serialisation still comes from `withOrderedLocks`.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  const width = Math.max(1, Math.min(Math.floor(limit) || 1, items.length))
  let next = 0
  const worker = async (): Promise<void> => {
    while (true) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await fn(items[index]!, index)
    }
  }
  await Promise.all(Array.from({ length: width }, worker))
  return results
}
