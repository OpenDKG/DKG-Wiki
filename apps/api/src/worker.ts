// SPDX-License-Identifier: GPL-3.0-or-later
import type { NodeStore, OutboxClaim } from '@opendkg/db'

export type OutboxHandler = (claim: OutboxClaim) => Promise<void>

export interface DrainResult {
  completed: number
  retried: number
  failed: number
}

/**
 * One pass over the outbox: claim under a lease, run the consumer, then either
 * complete it or hand it back with backoff. Consumers listed in
 * `strictConsumers` fail if no handler is registered instead of being
 * silently marked done.
 */
export async function drainOutbox(input: {
  store: NodeStore
  leaseOwner: string
  handlers?: Record<string, OutboxHandler>
  strictConsumers?: readonly string[]
  limit?: number
}): Promise<DrainResult> {
  const result: DrainResult = { completed: 0, retried: 0, failed: 0 }
  const claims = await input.store.claimOutbox({
    leaseOwner: input.leaseOwner,
    limit: input.limit ?? 20
  })

  for (const claim of claims) {
    try {
      const handler = input.handlers?.[claim.consumer]
      if (!handler) {
        if (input.strictConsumers?.includes(claim.consumer)) {
          throw new Error(`missing outbox handler for strict consumer: ${claim.consumer}`)
        }
        await input.store.completeOutbox(claim.id)
        result.completed += 1
        continue
      }
      await handler(claim)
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
  strictConsumers?: readonly string[]
  onTick?: () => Promise<void>
}): { stop: () => void; whenIdle: () => Promise<void> } {
  let stopped = false
  let timer: NodeJS.Timeout | undefined
  let activeTick: Promise<void> | null = null
  const leaseOwner = options.leaseOwner ?? `api-${process.pid}`

  const tick = async (): Promise<void> => {
    if (stopped) return
    try {
      await drainOutbox({
        store: options.store,
        leaseOwner,
        handlers: options.handlers,
        strictConsumers: options.strictConsumers
      })
      await options.onTick?.()
    } catch {
      // The next tick retries; a thrown claim (database down) must not kill the loop.
    } finally {
      if (!stopped) timer = setTimeout(() => scheduleTick(), options.intervalMs ?? 2_000)
    }
  }

  const scheduleTick = (): void => {
    if (stopped) return
    activeTick = tick().finally(() => {
      activeTick = null
    })
  }

  scheduleTick()

  return {
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
    },
    async whenIdle() {
      await activeTick
    }
  }
}
