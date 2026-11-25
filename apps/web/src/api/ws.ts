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
    createdAt: string
  }
}

export interface StreamGapFrame {
  type: 'gap'
  expectedSeq: number
  resumeSeq: number
  reason: string
}

export function connectWorkspaceStream(input: {
  workspaceId: string
  token: string
  initialSeq?: number
  onEvent: (frame: StreamEventFrame) => void
  onGap?: (gap: StreamGapFrame) => void
  onStatus?: (status: StreamStatus) => void
}): () => void {
  let closed = false
  let seq = input.initialSeq ?? 0
  let socket: WebSocket | null = null
  let timer: number | undefined

  const connect = () => {
    if (closed || typeof WebSocket === 'undefined') return
    input.onStatus?.('connecting')
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const url = `${proto}//${window.location.host}/api/v1/ws?workspaceId=${encodeURIComponent(input.workspaceId)}&since=${seq}`

    try {
      socket = new WebSocket(url, ['opendkg-v1', `bearer.${input.token}`])
    } catch {
      input.onStatus?.('disconnected')
      return
    }

    socket.addEventListener('open', () => {
      if (!closed) input.onStatus?.('connected')
    })

    socket.addEventListener('message', (msg) => {
      try {
        const frame = JSON.parse(String(msg.data)) as
          | StreamEventFrame
          | StreamGapFrame
          | { type: 'ready'; seq: number }
        if (frame.type === 'event') {
          seq = Math.max(seq, frame.seq)
          input.onEvent(frame)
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
      input.onStatus?.('disconnected')
      timer = window.setTimeout(connect, 2_500)
    })

    socket.addEventListener('error', () => {
      if (!closed) input.onStatus?.('disconnected')
    })
  }

  connect()

  return () => {
    closed = true
    if (timer !== undefined) window.clearTimeout(timer)
    socket?.close()
  }
}
