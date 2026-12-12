// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Zero-cost WebRTC P2P Realtime Mesh for OpenDKG Workspace (Wiki ↔ Sidekick ↔ Team).
 *
 * Uses `trystero/nostr` over free public Nostr signaling relays + free Cloudflare/Google STUN
 * so live group chat, typing indicators, handoffs, and workspace sync run directly peer-to-peer
 * with ZERO Cloudflare Worker quota usage and ZERO local DKG node requirement.
 */
import { joinRoom, type Room } from 'trystero'

export interface P2pChatPayload {
  id: string
  roomId: string
  senderId: string
  senderName: string
  senderHandle: string
  senderKind: 'human' | 'agent' | 'system'
  body: string
  createdAt: string
  replyToId?: string
  kind?: 'message' | 'handoff' | 'system'
}

export interface P2pPresencePayload {
  senderId: string
  senderName: string
  senderKind: 'human' | 'agent' | 'system'
  typing?: boolean
  ts: number
}

export interface P2pSyncSignal {
  kind: 'chat' | 'handoff' | 'task' | 'note' | 'page' | 'whiteboard'
  roomId: string
  entityId?: string
  senderId: string
  ts: number
}

export interface P2pRoomHandle {
  roomId: string
  getPeerCount: () => number
  sendChat: (msg: P2pChatPayload) => void
  sendPresence: (presence: P2pPresencePayload) => void
  sendSyncSignal: (signal: P2pSyncSignal) => void
  leave: () => void
}

export interface JoinP2pRoomOptions {
  roomId: string
  password?: string
  onChat?: (msg: P2pChatPayload, peerId: string) => void
  onPresence?: (presence: P2pPresencePayload, peerId: string) => void
  onSyncSignal?: (signal: P2pSyncSignal, peerId: string) => void
  onPeersChange?: (peerIds: string[]) => void
}

const OPENDKG_P2P_APP_ID = 'opendkg-realtime-v1'

const FREE_RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ]
}

function isWebRtcAvailable(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.RTCPeerConnection !== 'undefined' &&
    typeof window.crypto !== 'undefined' &&
    typeof window.crypto.subtle !== 'undefined'
  )
}

export function joinOpenDkgP2pRoom(options: JoinP2pRoomOptions): P2pRoomHandle {
  const { roomId, password, onChat, onPresence, onSyncSignal, onPeersChange } = options

  if (!roomId.trim() || !isWebRtcAvailable()) {
    return {
      roomId,
      getPeerCount: () => 0,
      sendChat: () => {},
      sendPresence: () => {},
      sendSyncSignal: () => {},
      leave: () => {}
    }
  }

  let room: Room | null = null
  const peers = new Set<string>()
  let emitChat: ((data: P2pChatPayload) => void) | null = null
  let emitPresence: ((data: P2pPresencePayload) => void) | null = null
  let emitSync: ((data: P2pSyncSignal) => void) | null = null

  try {
    room = joinRoom(
      {
        appId: OPENDKG_P2P_APP_ID,
        ...(password ? { password } : {}),
        rtcConfig: FREE_RTC_CONFIG
      },
      roomId
    )

    const chatAction = room.makeAction<P2pChatPayload>('odkg_chat')
    const presenceAction = room.makeAction<P2pPresencePayload>('odkg_pres')
    const syncAction = room.makeAction<P2pSyncSignal>('odkg_sync')

    emitChat = (msg) => {
      try {
        void chatAction.send(msg)
      } catch {
        // Ignore transient peer channel errors.
      }
    }
    emitPresence = (p) => {
      try {
        void presenceAction.send(p)
      } catch {
        // Ignore transient presence errors.
      }
    }
    emitSync = (sig) => {
      try {
        void syncAction.send(sig)
      } catch {
        // Ignore transient sync errors.
      }
    }

    chatAction.onMessage((data, ctx) => {
      if (data && typeof data.id === 'string' && typeof data.body === 'string') {
        onChat?.(data, ctx.peerId)
      }
    })

    presenceAction.onMessage((data, ctx) => {
      if (data && typeof data.senderId === 'string') {
        onPresence?.(data, ctx.peerId)
      }
    })

    syncAction.onMessage((data, ctx) => {
      if (data && typeof data.kind === 'string') {
        onSyncSignal?.(data, ctx.peerId)
      }
    })

    room.onPeerJoin((ctx) => {
      peers.add(ctx.peerId)
      onPeersChange?.(Array.from(peers))
    })

    room.onPeerLeave((ctx) => {
      peers.delete(ctx.peerId)
      onPeersChange?.(Array.from(peers))
    })
  } catch {
    // Gracefully degrade if WebRTC or signaling is blocked.
  }

  return {
    roomId,
    getPeerCount: () => peers.size,
    sendChat: (msg) => emitChat?.(msg),
    sendPresence: (presence) => emitPresence?.(presence),
    sendSyncSignal: (signal) => emitSync?.(signal),
    leave: () => {
      peers.clear()
      try {
        room?.leave()
      } catch {
        // Ignore cleanup errors.
      }
      room = null
    }
  }
}
