import type { Server } from 'node:http'
import { WebSocketServer } from 'ws'
import type { AuditEvent, NodeStore } from '@opendkg/db'

export interface EventBus {
  publish(event: AuditEvent): void
  subscribe(listener: (event: AuditEvent) => void): () => void
}

/** In-process fan-out. Every event it carries is already durable in `events`. */
export function createEventBus(): EventBus {
  const listeners = new Set<(event: AuditEvent) => void>()
  return {
    publish(event) {
      for (const listener of listeners) listener(event)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
}

interface Subscriber {
  workspaceId: string
  send: (payload: unknown) => void
}

/**
 * One endpoint, `/api/v1/ws?workspaceId=&since=`.
 *
 * A client that reconnects with the last `seq` it saw receives the missed
 * events from the durable log before live ones resume. That is the whole point
 * of keeping the sequence: a gap is detectable, not silent.
 */
export function attachWebSocket(input: {
  server: Server
  store: NodeStore
  bus: EventBus
  path?: string
}): { close: () => Promise<void> } {
  const wss = new WebSocketServer({ server: input.server, path: input.path ?? '/api/v1/ws' })

  wss.on('connection', (socket, request) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://localhost')
      const workspaceId = url.searchParams.get('workspaceId')
      if (!workspaceId) {
        socket.close(1008, 'workspaceId is required')
        return
      }

      const since = Number(url.searchParams.get('since') ?? 0)
      const subscriber: Subscriber = { workspaceId, send: (payload) => socket.send(JSON.stringify(payload)) }

      // Replay first: the client learns exactly what it missed.
      const replay = await input.store.events(workspaceId, 200)
      for (const event of replay) {
        if (event.seq > since) subscriber.send({ type: 'event', seq: event.seq, event })
      }
      subscriber.send({ type: 'ready', seq: replay.at(-1)?.seq ?? since })

      const unsubscribe = input.bus.subscribe((event) => {
        if (event.workspaceId !== workspaceId) return
        if (event.seq <= since) return
        subscriber.send({ type: 'event', seq: event.seq, event })
      })

      socket.on('close', unsubscribe)
      socket.on('error', unsubscribe)
    })().catch(() => socket.close(1011, 'internal error'))
  })

  return {
    async close() {
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    }
  }
}
