import type { NodeStore, OutboxClaim } from '@opendkg/db'

export type OutboxHandler = (claim: OutboxClaim) => Promise<void>

export interface DrainResult {
  completed: number
  retried: number
  failed: number
}

/**
 * One pass over the outbox: claim under a lease, run the consumer, then either
 * complete it or hand it back with backoff. A consumer that is not registered
 * yet is a no-op, not an error — the event stays durable.
 */
export async function drainOutbox(input: {
  store: NodeStore
  leaseOwner: string
  handlers?: Record<string, OutboxHandler>
  limit?: number
}): Promise<DrainResult> {
  const result: DrainResult = { completed: 0, retried: 0, failed: 0 }
  const claims = await input.store.claimOutbox({
    leaseOwner: input.leaseOwner,
    limit: input.limit ?? 20
  })

  for (const claim of claims) {
    try {
      await input.handlers?.[claim.consumer]?.(claim)
      await input.store.completeOutbox(claim.id)
      result.completed += 1
    } catch (error) {
      const outcome = await input.store.failOutbox({
        id: claim.id,
        error: error instanceof Error ? error.message : String(error)
      })
      if (outcome === 'failed') result.failed += 1
      else result.retried += 1
    }
  }

  return result
}

/** In-process worker for Release 1; the table is the contract if it later moves out. */
export function startOutboxWorker(options: {
  store: NodeStore
  leaseOwner?: string
  intervalMs?: number
  handlers?: Record<string, OutboxHandler>
}): { stop: () => void } {
  let stopped = false
  let timer: NodeJS.Timeout | undefined
  const leaseOwner = options.leaseOwner ?? `api-${process.pid}`

  const tick = async (): Promise<void> => {
    if (stopped) return
    try {
      await drainOutbox({ store: options.store, leaseOwner, handlers: options.handlers })
    } catch {
      // The next tick retries; a thrown claim (database down) must not kill the loop.
    } finally {
      if (!stopped) timer = setTimeout(() => void tick(), options.intervalMs ?? 2_000)
    }
  }

  void tick()

  return {
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
    }
  }
}
