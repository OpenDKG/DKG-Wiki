// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest'
import type { NodeStore, OutboxClaim } from '@opendkg/db'
import { drainOutbox } from '../src/worker.js'

function stubStore(claims: OutboxClaim[]) {
  const completed: string[] = []
  const failed: { id: string; error: string }[] = []

  const store = {
    async claimOutbox() {
      return claims
    },
    async completeOutbox(id: string) {
      completed.push(id)
    },
    async failOutbox(input: { id: string; error: string }) {
      failed.push({ id: input.id, error: input.error })
      return 'retried' as const
    }
  } as unknown as NodeStore

  return { store, completed, failed }
}

const claim = (id: string, consumer: string): OutboxClaim => ({
  id,
  eventId: `event-${id}`,
  consumer,
  attempts: 0
})

describe('outbox worker', () => {
  it('runs registered consumers and completes their claims', async () => {
    const { store, completed } = stubStore([claim('1', 'search.index'), claim('2', 'memory.publish')])
    const handled: string[] = []

    const result = await drainOutbox({
      store,
      leaseOwner: 'test',
      handlers: {
        'search.index': async (item) => {
          handled.push(item.id)
        }
      }
    })

    expect(result).toEqual({ completed: 2, retried: 0, failed: 0 })
    expect(handled).toEqual(['1'])
    expect(completed).toEqual(['1', '2'])
  })

  it('returns a failing claim to the queue with the error recorded', async () => {
    const { store, failed } = stubStore([claim('1', 'memory.publish')])

    const result = await drainOutbox({
      store,
      leaseOwner: 'test',
      handlers: {
        'memory.publish': async () => {
          throw new Error('node unreachable')
        }
      }
    })

    expect(result).toEqual({ completed: 0, retried: 1, failed: 0 })
    expect(failed).toEqual([{ id: '1', error: 'node unreachable' }])
  })

  it('refuses to mark strict consumers done when no handler is registered', async () => {
    const { store, completed, failed } = stubStore([claim('1', 'memory.publish')])

    const result = await drainOutbox({
      store,
      leaseOwner: 'test',
      strictConsumers: ['memory.publish']
    })

    expect(result).toEqual({ completed: 0, retried: 1, failed: 0 })
    expect(completed).toEqual([])
    expect(failed).toEqual([{ id: '1', error: 'missing outbox handler for strict consumer: memory.publish' }])
  })
})
