// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import { WebSocketServer } from 'ws'
import type {
  AuditEvent,
  DocumentStore,
  IdentityStore,
  NodeStore,
  NotebookStore,
  WhiteboardStore
} from '@opendkg/db'
import { authorize, hashToken, principalForToken } from '@opendkg/identity'
import { getOrCreateWhiteboardHub, type WhiteboardAwarenessPayload, type WhiteboardHub } from './whiteboard-hub.js'

export interface SyncTelemetryEvent {
  workspaceId: string
  nodeId?: string | null
  moduleId?: string | null
  kind: string
  revisionId?: string
  peerId?: string
  bundleId?: string
  tier?: 'local' | 'wm' | 'swm' | 'archive'
  deliveryState?: string
  dkgRef?: string | null
  archiveState?: 'PENDING' | 'CONFIRMED' | 'FAILED' | null
  lastError?: string | null
  verifiedAckCount?: number
  expectedPeerCount?: number
  peerSet?: string[]
  nodeIds?: string[]
  timestamp: string
}

export interface EventBus {
  publish(event: AuditEvent): void
  subscribe(listener: (event: AuditEvent) => void): () => void
  publishTelemetry?(telemetry: SyncTelemetryEvent): void
  subscribeTelemetry?(listener: (telemetry: SyncTelemetryEvent) => void): () => void
}

/** In-process fan-out. Every event it carries is already durable in `events`. */
export function createEventBus(): EventBus {
  const listeners = new Set<(event: AuditEvent) => void>()
  const telemetryListeners = new Set<(telemetry: SyncTelemetryEvent) => void>()
  return {
    publish(event) {
      for (const listener of listeners) listener(event)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    publishTelemetry(telemetry) {
      for (const listener of telemetryListeners) listener(telemetry)
    },
    subscribeTelemetry(listener) {
      telemetryListeners.add(listener)
      return () => telemetryListeners.delete(listener)
    }
  }
}

const MAX_REPLAY_PAGES = 5
const REPLAY_PAGE_SIZE = 200

function extractToken(request: IncomingMessage): string | null {
  const header = request.headers.authorization
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    const token = header.slice('Bearer '.length).trim()
    if (token.length > 0) return token
  }
  const protocols = request.headers['sec-websocket-protocol']
  if (typeof protocols === 'string') {
    for (const part of protocols.split(',')) {
      const trimmed = part.trim()
      if (trimmed.startsWith('bearer.')) {
        const token = trimmed.slice('bearer.'.length).trim()
        if (token.length > 0) return token
      }
    }
  }
  return null
}

/**
 * One endpoint, `/api/v1/ws?workspaceId=&since=` (with optional `&nodeId=` or
 * `&topic=whiteboard:<id>` / `&topic=node:<id>`).
 *
 * Callers must authenticate with a bearer token (Authorization header or
 * `['opendkg-v1', 'bearer.<token>']` WebSocket subprotocol) and hold `read`
 * permission on the target workspace/module/whiteboard.
 */
export function attachWebSocket(input: {
  server: Server
  store: NodeStore
  identity: IdentityStore
  bus: EventBus
  whiteboards?: WhiteboardStore
  documents?: DocumentStore
  notebooks?: NotebookStore
  hub?: WhiteboardHub
  path?: string
}): { close: () => Promise<void> } {
  const hub = input.hub ?? getOrCreateWhiteboardHub(input.server)
  const wss = new WebSocketServer({
    server: input.server,
    path: input.path ?? '/api/v1/ws',
    handleProtocols(protocols) {
      if (protocols.has('opendkg-v1')) return 'opendkg-v1'
      for (const protocol of protocols) {
        if (!protocol.startsWith('bearer.')) return protocol
      }
      return false
    }
  })

  wss.on('connection', (socket, request) => {
    void (async () => {
      const token = extractToken(request)
      if (!token) {
        socket.close(1008, 'unauthenticated')
        return
      }

      const principal = await principalForToken(input.identity, hashToken(token))
      if (!principal) {
        socket.close(1008, 'unauthenticated')
        return
      }

      const url = new URL(request.url ?? '/', 'http://localhost')
      const workspaceId = url.searchParams.get('workspaceId')
      if (!workspaceId) {
        socket.close(1008, 'workspaceId is required')
        return
      }

      const topic = url.searchParams.get('topic')
      const rawNodeId =
        url.searchParams.get('nodeId') ??
        (topic && topic.startsWith('node:') ? topic.slice('node:'.length) : null)
      if (rawNodeId === '') {
        socket.close(1008, 'nodeId must not be empty')
        return
      }
      const nodeId = rawNodeId

      const whiteboardId =
        topic && topic.startsWith('whiteboard:') ? topic.slice('whiteboard:'.length) : null
      if (whiteboardId === '') {
        socket.close(1008, 'whiteboardId must not be empty')
        return
      }

      const rawModuleId = url.searchParams.get('moduleId')
      if (rawModuleId === '') {
        socket.close(1008, 'moduleId must not be empty')
        return
      }
      const moduleIdParam = rawModuleId

      const sinceRaw = url.searchParams.get('since')
      const since = sinceRaw === null ? 0 : Number(sinceRaw)
      if (!Number.isInteger(since) || since < 0) {
        socket.close(1008, 'since must be a non-negative integer')
        return
      }

      let whiteboardModuleId: string | null = null
      if (whiteboardId) {
        if (!input.whiteboards) {
          socket.close(1008, 'whiteboards_unavailable')
          return
        }
        const wb = await input.whiteboards.getWhiteboard(whiteboardId)
        if (!wb || wb.workspaceId !== workspaceId) {
          const wsAllowed = await authorize(input.identity, principal.id, 'read', { workspaceId })
          socket.close(1008, wsAllowed && !wb ? 'whiteboard_not_found' : 'forbidden')
          return
        }
        const wbAllowed = await authorize(input.identity, principal.id, 'read', {
          workspaceId,
          moduleId: wb.moduleId
        })
        if (!wbAllowed) {
          socket.close(1008, 'forbidden')
          return
        }
        whiteboardModuleId = wb.moduleId
      } else if (nodeId) {
        const node = await input.store.get(nodeId)
        if (!node || node.workspaceId !== workspaceId) {
          const wsAllowed = await authorize(input.identity, principal.id, 'read', { workspaceId })
          socket.close(1008, wsAllowed && !node ? 'node_not_found' : 'forbidden')
          return
        }
        const nodeAllowed = await authorize(input.identity, principal.id, 'read', {
          workspaceId,
          moduleId: node.moduleId
        })
        if (!nodeAllowed) {
          socket.close(1008, 'forbidden')
          return
        }
      } else if (moduleIdParam) {
        const allowed = await authorize(input.identity, principal.id, 'read', {
          workspaceId,
          moduleId: moduleIdParam
        })
        if (!allowed) {
          socket.close(1008, 'forbidden')
          return
        }
      } else {
        const allowed = await authorize(input.identity, principal.id, 'read', { workspaceId })
        if (!allowed) {
          socket.close(1008, 'forbidden')
          return
        }
      }

      const subscribedNodeIds = new Set<string>(nodeId ? [nodeId] : [])
      const hasTopicNodeFilter = Boolean(nodeId)

      const resolveEntityModuleId = async (
        entityId: string
      ): Promise<{ found: boolean; moduleId: string | null }> => {
        if (typeof input.store.get === 'function') {
          const targetNode = await input.store.get(entityId)
          if (targetNode) {
            return { found: targetNode.workspaceId === workspaceId, moduleId: targetNode.moduleId }
          }
        }
        if (input.documents) {
          const doc = await input.documents.getDocument(entityId)
          if (doc) {
            return { found: doc.workspaceId === workspaceId, moduleId: doc.moduleId }
          }
        }
        if (input.notebooks) {
          const nb = await input.notebooks.getNotebook(entityId)
          if (nb) {
            return { found: nb.workspaceId === workspaceId, moduleId: nb.moduleId }
          }
        }
        if (input.whiteboards) {
          const wb = await input.whiteboards.getWhiteboard(entityId)
          if (wb) {
            return { found: wb.workspaceId === workspaceId, moduleId: wb.moduleId }
          }
        }
        return { found: false, moduleId: null }
      }

      const matchesTopicScope = (event: AuditEvent): boolean => {
        if (event.workspaceId !== workspaceId) return false
        if (subscribedNodeIds.size === 0) return !whiteboardId && !hasTopicNodeFilter
        return (
          (event.nodeId !== null && subscribedNodeIds.has(event.nodeId)) ||
          (typeof event.payload?.threadNodeId === 'string' && subscribedNodeIds.has(event.payload.threadNodeId))
        )
      }

      const auditEventAllowed = async (event: AuditEvent): Promise<boolean> => {
        if (!matchesTopicScope(event)) return false
        if (!moduleIdParam) return true

        let evtModuleId: string | null
        if (typeof event.payload?.moduleId === 'string') {
          evtModuleId = event.payload.moduleId
        } else {
          const lookupNodeId =
            event.nodeId ?? (typeof event.payload?.threadNodeId === 'string' ? event.payload.threadNodeId : null)
          if (!lookupNodeId) return false
          const resolved = await resolveEntityModuleId(lookupNodeId)
          if (!resolved.found) return false
          evtModuleId = resolved.moduleId
        }

        if (evtModuleId !== moduleIdParam) {
          return false
        }
        return authorize(input.identity, principal.id, 'read', {
          workspaceId,
          moduleId: evtModuleId
        })
      }

      const telemetryMatchesAndAuthorized = async (telemetry: SyncTelemetryEvent): Promise<boolean> => {
        if (whiteboardId || telemetry.workspaceId !== workspaceId) return false
        if (subscribedNodeIds.size > 0 || hasTopicNodeFilter) {
          const hitsPrimary = Boolean(telemetry.nodeId && subscribedNodeIds.has(telemetry.nodeId))
          const hitsList = Boolean(telemetry.nodeIds?.some((id) => subscribedNodeIds.has(id)))
          if (!hitsPrimary && !hitsList) return false
        }
        let targetModuleId: string | null = telemetry.moduleId ?? null
        if (targetModuleId === null && telemetry.nodeId) {
          const resolved = await resolveEntityModuleId(telemetry.nodeId)
          if (!resolved.found) return false
          targetModuleId = resolved.moduleId
        }
        if (moduleIdParam && targetModuleId !== moduleIdParam) {
          return false
        }
        return authorize(input.identity, principal.id, 'read', {
          workspaceId,
          moduleId: targetModuleId
        })
      }

      let closed = false
      let replaying = !whiteboardId
      let lastSeq = since
      let eventChain: Promise<void> = Promise.resolve()
      const buffered: AuditEvent[] = []
      const bufferedTelemetry: SyncTelemetryEvent[] = []
      const send = (payload: unknown) => {
        if (!closed && socket.readyState === socket.OPEN) {
          socket.send(JSON.stringify(payload))
        }
      }

      const unsubscribe = input.bus.subscribe((event) => {
        if (closed || !matchesTopicScope(event)) return
        if (replaying) {
          buffered.push(event)
          return
        }
        eventChain = eventChain
          .then(async () => {
            if (closed || event.seq <= lastSeq) return
            if (!(await auditEventAllowed(event))) return
            if (closed || event.seq <= lastSeq) return
            lastSeq = event.seq
            send({ type: 'event', seq: event.seq, event })
          })
          .catch(() => {})
      })

      const unsubscribeTelemetry = input.bus.subscribeTelemetry?.((telemetry) => {
        void (async () => {
          if (closed) return
          const ok = await telemetryMatchesAndAuthorized(telemetry)
          if (!ok || closed) return
          if (replaying) {
            bufferedTelemetry.push(telemetry)
            return
          }
          send({ type: 'sync.telemetry', telemetry })
        })()
      })

      const clientId = randomUUID()
      let leaveWhiteboard: (() => void) | null = null

      const cleanup = () => {
        closed = true
        unsubscribe()
        unsubscribeTelemetry?.()
        leaveWhiteboard?.()
        leaveWhiteboard = null
      }
      socket.on('close', cleanup)
      socket.on('error', cleanup)

      socket.on('message', (raw) => {
        void (async () => {
          let msg: Record<string, unknown>
          try {
            msg = JSON.parse(String(raw)) as Record<string, unknown>
          } catch {
            return
          }

          if (msg.type === 'subscribe' && Array.isArray(msg.topics)) {
            const added: string[] = []
            for (const entry of msg.topics) {
              if (typeof entry !== 'string' || !entry.startsWith('node:')) continue
              const targetNodeId = entry.slice('node:'.length)
              if (!targetNodeId) continue
              const target = typeof input.store.get === 'function' ? await input.store.get(targetNodeId) : null
              if (!target || target.workspaceId !== workspaceId) continue
              if (moduleIdParam && target.moduleId !== moduleIdParam) continue
              const canRead = await authorize(input.identity, principal.id, 'read', {
                workspaceId,
                moduleId: target.moduleId
              })
              if (canRead) {
                subscribedNodeIds.add(targetNodeId)
                added.push(entry)
              }
            }
            send({ type: 'subscribed', topics: added })
            return
          }

          if (msg.type === 'unsubscribe' && Array.isArray(msg.topics)) {
            for (const entry of msg.topics) {
              if (typeof entry === 'string' && entry.startsWith('node:')) {
                subscribedNodeIds.delete(entry.slice('node:'.length))
              }
            }
            return
          }

          if (!whiteboardId || !input.whiteboards) return

          if (msg.type === 'yjs.update' && typeof msg.updateBase64 === 'string') {
            const canWrite = await authorize(input.identity, principal.id, 'write', {
              workspaceId,
              moduleId: whiteboardModuleId
            })
            if (!canWrite) {
              send({ type: 'error', code: 'forbidden', message: 'Requires write permission' })
              return
            }
            try {
              const result = await input.whiteboards.appendUpdate({
                whiteboardId,
                updateBase64: msg.updateBase64,
                authorPrincipalId: principal.id
              })
              hub.broadcastUpdate(
                whiteboardId,
                {
                  updateBase64: msg.updateBase64,
                  authorPrincipalId: principal.id,
                  seq: result.update.seq
                },
                clientId
              )
              if (result.snapshotCreated) {
                hub.broadcastSnapshot(whiteboardId, result.snapshotCreated.revision)
              }
              send({
                type: 'yjs.ack',
                whiteboardId,
                seq: result.update.seq,
                snapshotRevision: result.whiteboard.snapshotRevision
              })
            } catch (error) {
              send({
                type: 'error',
                code: 'invalid_yjs_update',
                message: error instanceof Error ? error.message : 'Invalid Yjs update'
              })
            }
            return
          }

          if (msg.type === 'yjs.awareness' && typeof msg.state === 'object' && msg.state !== null) {
            hub.updateAwareness(whiteboardId, clientId, msg.state as WhiteboardAwarenessPayload)
          }
        })()
      })

      if (whiteboardId && input.whiteboards) {
        const state = await input.whiteboards.getState(whiteboardId)
        if (closed || !state) return
        const canWrite = await authorize(input.identity, principal.id, 'write', {
          workspaceId,
          moduleId: whiteboardModuleId
        })
        leaveWhiteboard = hub.join(whiteboardId, {
          clientId,
          principalId: principal.id,
          displayName: principal.displayName,
          send,
          awareness: null
        })
        send({
          type: 'yjs.sync',
          whiteboardId,
          clientId,
          stateBase64: state.stateBase64,
          snapshotRevision: state.whiteboard.snapshotRevision,
          canWrite,
          awareness: hub.listAwareness(whiteboardId, clientId)
        })
        send({ type: 'ready', seq: lastSeq })
        return
      }

      let cursor = since
      let firstSeq: number | null = null
      let hitPageCap = false

      for (let page = 0; page < MAX_REPLAY_PAGES; page += 1) {
        const batch = await input.store.eventsAfter(workspaceId, cursor, REPLAY_PAGE_SIZE)
        if (closed) return
        if (batch.length === 0) break
        if (firstSeq === null) firstSeq = batch[0]!.seq
        for (const event of batch) {
          if (await auditEventAllowed(event)) {
            if (closed) return
            send({ type: 'event', seq: event.seq, event })
          }
          cursor = event.seq
        }
        if (batch.length < REPLAY_PAGE_SIZE) break
        if (page === MAX_REPLAY_PAGES - 1) {
          const more = await input.store.eventsAfter(workspaceId, cursor, 1)
          if (closed) return
          if (more.length > 0) hitPageCap = true
        }
      }

      if (firstSeq !== null && firstSeq > since + 1) {
        send({
          type: 'gap',
          expectedSeq: since + 1,
          resumeSeq: firstSeq,
          reason: 'missed_events_unavailable'
        })
      }
      if (hitPageCap) {
        send({
          type: 'gap',
          expectedSeq: cursor + 1,
          resumeSeq: cursor,
          reason: 'replay_limit_exceeded'
        })
      }

      lastSeq = cursor
      send({ type: 'ready', seq: lastSeq })

      while (buffered.length > 0) {
        const event = buffered.shift()!
        if (event.seq <= lastSeq) continue
        if (await auditEventAllowed(event)) {
          if (closed) return
          if (event.seq > lastSeq) {
            lastSeq = event.seq
            send({ type: 'event', seq: event.seq, event })
          }
        }
      }
      replaying = false
      while (bufferedTelemetry.length > 0) {
        const telemetry = bufferedTelemetry.shift()!
        send({ type: 'sync.telemetry', telemetry })
      }
    })().catch(() => {
      if (socket.readyState === socket.OPEN) socket.close(1011, 'internal error')
    })
  })

  return {
    async close() {
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    }
  }
}
