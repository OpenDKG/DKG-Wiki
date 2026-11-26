// SPDX-License-Identifier: GPL-3.0-or-later
export type AgentPresence = 'online' | 'idle' | 'offline'

export interface HeartbeatInput {
  principalId: string
  status?: AgentPresence
  currentTaskId?: string | null
  note?: string | null
  now?: Date | number
}

export interface HeartbeatRecord {
  principalId: string
  lastHeartbeatAt: string
  status: AgentPresence
  currentTaskId: string | null
  note: string | null
}

interface InternalEntry extends HeartbeatRecord {
  lastHeartbeatMs: number
}

const DEFAULT_ONLINE_MS = 60_000
const DEFAULT_IDLE_MS = 300_000

/** In-memory agent liveness tracker keyed by principal ID. */
export class PresenceTracker {
  private readonly entries = new Map<string, InternalEntry>()
  private readonly onlineMs: number
  private readonly idleMs: number

  constructor(options: { onlineMs?: number; idleMs?: number } = {}) {
    this.onlineMs = options.onlineMs ?? DEFAULT_ONLINE_MS
    this.idleMs = Math.max(this.onlineMs, options.idleMs ?? DEFAULT_IDLE_MS)
  }

  heartbeat(input: HeartbeatInput): HeartbeatRecord {
    const nowMs = input.now instanceof Date ? input.now.getTime() : (input.now ?? Date.now())
    const entry: InternalEntry = {
      principalId: input.principalId,
      lastHeartbeatAt: new Date(nowMs).toISOString(),
      lastHeartbeatMs: nowMs,
      status: input.status ?? 'online',
      currentTaskId: input.currentTaskId ?? null,
      note: input.note ?? null
    }
    this.entries.set(input.principalId, entry)
    return {
      principalId: entry.principalId,
      lastHeartbeatAt: entry.lastHeartbeatAt,
      status: entry.status,
      currentTaskId: entry.currentTaskId,
      note: entry.note
    }
  }

  get(principalId: string): HeartbeatRecord | null {
    const entry = this.entries.get(principalId)
    if (!entry) return null
    return {
      principalId: entry.principalId,
      lastHeartbeatAt: entry.lastHeartbeatAt,
      status: entry.status,
      currentTaskId: entry.currentTaskId,
      note: entry.note
    }
  }

  lastHeartbeatAt(agentId: string): string | null {
    return this.entries.get(agentId)?.lastHeartbeatAt ?? null
  }

  presenceOf(agentId: string, now: Date | number = Date.now()): AgentPresence {
    const entry = this.entries.get(agentId)
    if (!entry || entry.status === 'offline') return 'offline'
    const nowMs = now instanceof Date ? now.getTime() : now
    const elapsed = Math.max(0, nowMs - entry.lastHeartbeatMs)
    if (elapsed <= this.onlineMs) {
      return entry.status === 'idle' ? 'idle' : 'online'
    }
    if (elapsed <= this.idleMs) {
      return 'idle'
    }
    return 'offline'
  }
}
