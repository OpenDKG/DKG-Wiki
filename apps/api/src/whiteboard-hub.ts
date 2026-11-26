// SPDX-License-Identifier: GPL-3.0-or-later
import type { Server } from 'node:http'

export interface WhiteboardAwarenessPayload {
  name?: string
  color?: string
  cursor?: { x: number; y: number } | null
  selection?: string[]
}

export interface WhiteboardPeerClient {
  clientId: string
  principalId: string
  displayName: string
  send: (payload: unknown) => void
  awareness: WhiteboardAwarenessPayload | null
}

export interface WhiteboardHub {
  join(whiteboardId: string, client: WhiteboardPeerClient): () => void
  listAwareness(whiteboardId: string, excludeClientId?: string): Array<{
    clientId: string
    principalId: string
    displayName: string
    state: WhiteboardAwarenessPayload
  }>
  updateAwareness(whiteboardId: string, clientId: string, state: WhiteboardAwarenessPayload): void
  broadcastUpdate(
    whiteboardId: string,
    payload: { updateBase64: string; authorPrincipalId: string; seq: number },
    excludeClientId?: string
  ): void
  broadcastSync(
    whiteboardId: string,
    payload: { stateBase64: string; snapshotRevision: number; restored?: boolean },
    excludeClientId?: string
  ): void
  broadcastSnapshot(whiteboardId: string, revision: number): void
}

export function createWhiteboardHub(): WhiteboardHub {
  const rooms = new Map<string, Map<string, WhiteboardPeerClient>>()

  const roomOf = (whiteboardId: string): Map<string, WhiteboardPeerClient> => {
    let room = rooms.get(whiteboardId)
    if (!room) {
      room = new Map()
      rooms.set(whiteboardId, room)
    }
    return room
  }

  return {
    join(whiteboardId, client) {
      const room = roomOf(whiteboardId)
      room.set(client.clientId, client)
      return () => {
        const current = rooms.get(whiteboardId)
        if (!current) return
        current.delete(client.clientId)
        for (const peer of current.values()) {
          peer.send({
            type: 'yjs.awareness.remove',
            whiteboardId,
            clientId: client.clientId
          })
        }
        if (current.size === 0) rooms.delete(whiteboardId)
      }
    },

    listAwareness(whiteboardId, excludeClientId) {
      const room = rooms.get(whiteboardId)
      if (!room) return []
      const result: Array<{
        clientId: string
        principalId: string
        displayName: string
        state: WhiteboardAwarenessPayload
      }> = []
      for (const peer of room.values()) {
        if (peer.clientId === excludeClientId || !peer.awareness) continue
        result.push({
          clientId: peer.clientId,
          principalId: peer.principalId,
          displayName: peer.displayName,
          state: peer.awareness
        })
      }
      return result
    },

    updateAwareness(whiteboardId, clientId, state) {
      const room = rooms.get(whiteboardId)
      if (!room) return
      const sender = room.get(clientId)
      if (!sender) return
      sender.awareness = state
      for (const peer of room.values()) {
        if (peer.clientId === clientId) continue
        peer.send({
          type: 'yjs.awareness',
          whiteboardId,
          clientId,
          principalId: sender.principalId,
          displayName: sender.displayName,
          state
        })
      }
    },

    broadcastUpdate(whiteboardId, payload, excludeClientId) {
      const room = rooms.get(whiteboardId)
      if (!room) return
      for (const peer of room.values()) {
        if (peer.clientId === excludeClientId) continue
        peer.send({
          type: 'yjs.update',
          whiteboardId,
          ...payload
        })
      }
    },

    broadcastSync(whiteboardId, payload, excludeClientId) {
      const room = rooms.get(whiteboardId)
      if (!room) return
      for (const peer of room.values()) {
        if (peer.clientId === excludeClientId) continue
        peer.send({
          type: 'yjs.sync',
          whiteboardId,
          ...payload
        })
      }
    },

    broadcastSnapshot(whiteboardId, revision) {
      const room = rooms.get(whiteboardId)
      if (!room) return
      for (const peer of room.values()) {
        peer.send({
          type: 'yjs.snapshot',
          whiteboardId,
          revision
        })
      }
    }
  }
}

const serverHubs = new WeakMap<Server, WhiteboardHub>()

export function getOrCreateWhiteboardHub(server: Server): WhiteboardHub {
  let hub = serverHubs.get(server)
  if (!hub) {
    hub = createWhiteboardHub()
    serverHubs.set(server, hub)
  }
  return hub
}
