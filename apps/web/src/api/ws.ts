// SPDX-License-Identifier: GPL-3.0-or-later
import type { SyncTelemetryEvent } from './types'

export type StreamStatus = 'connecting' | 'connected' | 'disconnected' | 'unauthorized'

export interface StreamEventFrame {
  type: 'event'
  seq: number
  event: {
    id: string
    seq: number
    type: string
    workspaceId: string
    principalId: string
    nodeId: string | null
    payload?: Record<string, unknown>
    createdAt: string
  }
}

export interface SyncTelemetryFrame {
  type: 'sync.telemetry'
  telemetry: SyncTelemetryEvent
}

export interface StreamGapFrame {
  type: 'gap'
  expectedSeq: number
  resumeSeq: number
  reason: string
}

let serverlessModePromise: Promise<boolean> | null = null

function isServerlessCloudHost(): Promise<boolean> {
  if (serverlessModePromise) return serverlessModePromise
  if (typeof window === 'undefined' || typeof fetch !== 'function') {
    serverlessModePromise = Promise.resolve(false)
    return serverlessModePromise
  }
  const host = window.location.hostname.toLowerCase()
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
    serverlessModePromise = Promise.resolve(false)
    return serverlessModePromise
  }
  serverlessModePromise = fetch('/healthz', { headers: { accept: 'application/json' } })
    .then(async (res) => {
      if (!res.ok) return false
      const data = (await res.json().catch(() => null)) as { runtime?: string } | null
      return data?.runtime === 'cloudflare-d1'
    })
    .catch(() => false)
  return serverlessModePromise
}

function connectEventStream(input: {
  buildUrl: (proto: string, host: string, seq: number) => string
  token: string
  initialSeq?: number
  onEvent: (frame: StreamEventFrame) => void
  onTelemetry?: (frame: SyncTelemetryFrame) => void
  onGap?: (gap: StreamGapFrame) => void
  onStatus?: (status: StreamStatus) => void
}): () => void {
  let closed = false
  let seq = input.initialSeq ?? 0
  let socket: WebSocket | null = null
  let timer: number | undefined
  let everOpened = false
  let failures = 0

  const connect = () => {
    if (closed || typeof WebSocket === 'undefined') return
    input.onStatus?.('connecting')
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const url = input.buildUrl(proto, window.location.host, seq)

    try {
      socket = new WebSocket(url, ['opendkg-v1', `bearer.${input.token}`])
    } catch {
      input.onStatus?.('disconnected')
      return
    }

    socket.addEventListener('open', () => {
      everOpened = true
      failures = 0
      if (!closed) input.onStatus?.('connected')
    })

    socket.addEventListener('message', (msg) => {
      try {
        const frame = JSON.parse(String(msg.data)) as
          | StreamEventFrame
          | SyncTelemetryFrame
          | StreamGapFrame
          | { type: 'ready'; seq: number }
        if (frame.type === 'event') {
          seq = Math.max(seq, frame.seq)
          input.onEvent(frame)
        } else if (frame.type === 'sync.telemetry') {
          input.onTelemetry?.(frame)
        } else if (frame.type === 'ready') {
          seq = Math.max(seq, frame.seq)
        } else if (frame.type === 'gap') {
          seq = Math.max(seq, frame.resumeSeq)
          input.onGap?.(frame)
        }
      } catch {
        // ignore malformed frame
      }
    })

    socket.addEventListener('close', (evt) => {
      if (closed) return
      if (evt.code === 1008) {
        input.onStatus?.('unauthorized')
        return
      }
      failures += 1
      if (!everOpened && failures >= 2) {
        // Avoid hammering serverless/non-WS hosts and burning free-tier quota.
        input.onStatus?.('connected')
        return
      }
      input.onStatus?.('disconnected')
      const backoffMs = Math.min(60_000, 2_500 * Math.pow(2, Math.min(failures - 1, 5)))
      timer = window.setTimeout(connect, backoffMs)
    })

    socket.addEventListener('error', () => {
      if (!closed) input.onStatus?.('disconnected')
    })
  }

  void isServerlessCloudHost().then((serverless) => {
    if (closed) return
    if (serverless) {
      // Cloudflare D1 + WebRTC P2P mode: zero background WS reconnects (0 Worker quota).
      input.onStatus?.('connected')
      return
    }
    connect()
  })

  return () => {
    closed = true
    if (timer !== undefined) window.clearTimeout(timer)
    socket?.close()
  }
}

export function connectWorkspaceStream(input: {
  workspaceId: string
  token: string
  initialSeq?: number
  onEvent: (frame: StreamEventFrame) => void
  onTelemetry?: (frame: SyncTelemetryFrame) => void
  onGap?: (gap: StreamGapFrame) => void
  onStatus?: (status: StreamStatus) => void
}): () => void {
  return connectEventStream({
    ...input,
    buildUrl: (proto, host, seq) =>
      `${proto}//${host}/api/v1/ws?workspaceId=${encodeURIComponent(input.workspaceId)}&since=${seq}`
  })
}

export function connectGraphStream(input: {
  workspaceId: string
  moduleId?: string | null
  token: string
  initialSeq?: number
  onEvent: (frame: StreamEventFrame) => void
  onTelemetry?: (frame: SyncTelemetryFrame) => void
  onGap?: (gap: StreamGapFrame) => void
  onStatus?: (status: StreamStatus) => void
}): () => void {
  return connectEventStream({
    ...input,
    buildUrl: (proto, host, seq) => {
      const mod = input.moduleId ? `&moduleId=${encodeURIComponent(input.moduleId)}` : ''
      return `${proto}//${host}/api/v1/ws?workspaceId=${encodeURIComponent(input.workspaceId)}&since=${seq}${mod}`
    }
  })
}

export function connectNodeStream(input: {
  workspaceId: string
  nodeId: string
  token: string
  initialSeq?: number
  onEvent: (frame: StreamEventFrame) => void
  onGap?: (gap: StreamGapFrame) => void
  onStatus?: (status: StreamStatus) => void
}): () => void {
  return connectEventStream({
    ...input,
    buildUrl: (proto, host, seq) =>
      `${proto}//${host}/api/v1/ws?workspaceId=${encodeURIComponent(input.workspaceId)}&nodeId=${encodeURIComponent(input.nodeId)}&since=${seq}`
  })
}

export interface WhiteboardAwarenessFrame {
  clientId: string
  principalId: string
  displayName: string
  state: {
    name?: string
    color?: string
    cursor?: { x: number; y: number } | null
    selection?: string[]
  }
}

export interface WhiteboardStreamHandle {
  sendUpdate(updateBase64: string): boolean
  sendAwareness(state: {
    name?: string
    color?: string
    cursor?: { x: number; y: number } | null
    selection?: string[]
  }): void
  subscribeNodes(nodeIds: string[]): void
  close(): void
}

export function connectWhiteboardStream(input: {
  workspaceId: string
  whiteboardId: string
  token: string
  onSync: (payload: {
    stateBase64: string
    snapshotRevision: number
    canWrite: boolean
    clientId: string
    awareness: WhiteboardAwarenessFrame[]
  }) => void
  onUpdate: (payload: { updateBase64: string; authorPrincipalId: string; seq: number }) => void
  onAwareness: (frame: WhiteboardAwarenessFrame) => void
  onAwarenessRemove: (clientId: string) => void
  onSnapshot?: (revision: number) => void
  onNodeEvent?: (frame: StreamEventFrame) => void
  onStatus?: (status: StreamStatus) => void
}): WhiteboardStreamHandle {
  let closed = false
  let socket: WebSocket | null = null
  let timer: number | undefined
  let subscribedNodes = new Set<string>()

  const sendRaw = (payload: unknown): boolean => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return false
    socket.send(JSON.stringify(payload))
    return true
  }

  const syncSubscriptions = () => {
    if (subscribedNodes.size > 0) {
      sendRaw({
        type: 'subscribe',
        topics: Array.from(subscribedNodes).map((id) => `node:${id}`)
      })
    }
  }

  const connect = () => {
    if (closed || typeof WebSocket === 'undefined') return
    input.onStatus?.('connecting')
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const url = `${proto}//${window.location.host}/api/v1/ws?workspaceId=${encodeURIComponent(
      input.workspaceId
    )}&topic=${encodeURIComponent(`whiteboard:${input.whiteboardId}`)}`

    try {
      socket = new WebSocket(url, ['opendkg-v1', `bearer.${input.token}`])
    } catch {
      input.onStatus?.('disconnected')
      return
    }

    socket.addEventListener('open', () => {
      if (closed) return
      input.onStatus?.('connected')
      syncSubscriptions()
    })

    socket.addEventListener('message', (msg) => {
      try {
        const frame = JSON.parse(String(msg.data)) as Record<string, unknown>
        if (frame.type === 'yjs.sync') {
          input.onSync({
            stateBase64: String(frame.stateBase64 ?? ''),
            snapshotRevision: Number(frame.snapshotRevision ?? 0),
            canWrite: Boolean(frame.canWrite),
            clientId: String(frame.clientId ?? ''),
            awareness: Array.isArray(frame.awareness) ? (frame.awareness as WhiteboardAwarenessFrame[]) : []
          })
        } else if (frame.type === 'yjs.update' && typeof frame.updateBase64 === 'string') {
          input.onUpdate({
            updateBase64: frame.updateBase64,
            authorPrincipalId: String(frame.authorPrincipalId ?? ''),
            seq: Number(frame.seq ?? 0)
          })
        } else if (frame.type === 'yjs.awareness') {
          input.onAwareness(frame as unknown as WhiteboardAwarenessFrame)
        } else if (frame.type === 'yjs.awareness.remove' && typeof frame.clientId === 'string') {
          input.onAwarenessRemove(frame.clientId)
        } else if (frame.type === 'yjs.snapshot' && typeof frame.revision === 'number') {
          input.onSnapshot?.(frame.revision)
        } else if (frame.type === 'event') {
          input.onNodeEvent?.(frame as unknown as StreamEventFrame)
        }
      } catch {
        // ignore malformed frame
      }
    })

    socket.addEventListener('close', (evt) => {
      if (closed) return
      if (evt.code === 1008) {
        input.onStatus?.('unauthorized')
        return
      }
      input.onStatus?.('disconnected')
      timer = window.setTimeout(connect, 2_500)
    })

    socket.addEventListener('error', () => {
      if (!closed) input.onStatus?.('disconnected')
    })
  }

  connect()

  return {
    sendUpdate(updateBase64) {
      return sendRaw({ type: 'yjs.update', updateBase64 })
    },
    sendAwareness(state) {
      sendRaw({ type: 'yjs.awareness', state })
    },
    subscribeNodes(nodeIds) {
      const next = new Set(nodeIds.filter(Boolean))
      const toAdd = Array.from(next).filter((id) => !subscribedNodes.has(id))
      const toRemove = Array.from(subscribedNodes).filter((id) => !next.has(id))
      subscribedNodes = next
      if (toAdd.length > 0) {
        sendRaw({ type: 'subscribe', topics: toAdd.map((id) => `node:${id}`) })
      }
      if (toRemove.length > 0) {
        sendRaw({ type: 'unsubscribe', topics: toRemove.map((id) => `node:${id}`) })
      }
    },
    close() {
      closed = true
      if (timer !== undefined) window.clearTimeout(timer)
      socket?.close()
    }
  }
}
