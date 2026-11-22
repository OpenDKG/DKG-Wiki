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
