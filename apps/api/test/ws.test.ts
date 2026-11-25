import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import WebSocket from 'ws'
import type { AuditEvent, IdentityStore, NodeStore } from '@opendkg/db'
import { createApiServer } from '../src/server.js'
import { attachWebSocket, createEventBus } from '../src/ws.js'

const event = (seq: number): AuditEvent => ({
  id: `evt_${seq}`,
  workspaceId: 'ws_1',
  seq,
  type: 'node.created',
  principalId: 'prn_1',
  nodeId: `node_${seq}`,
  payload: { nodeId: `node_${seq}` },
  prevHash: seq === 1 ? null : `sha256:${'0'.repeat(64)}`,
  hash: `sha256:${String(seq).repeat(64).slice(0, 64)}`,
  createdAt: new Date(1_700_000_000_000 + seq * 1000).toISOString()
})

function stubStore(events: AuditEvent[]): NodeStore {
  return {
    async events() {
      return events
    }
  } as unknown as NodeStore
}

let server: Server | undefined
let closeWs: (() => Promise<void>) | undefined
let client: WebSocket | undefined

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for websocket message')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

afterEach(async () => {
  client?.close()
  client = undefined
  await closeWs?.()
  closeWs = undefined
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()))
    server = undefined
  }
})

describe('websocket event bus', () => {
  it('replays missed events and then streams live ones', async () => {
    const bus = createEventBus()
    const store = stubStore([event(1), event(2)])
    server = createApiServer({ version: '0.0.0', store, identity: {} as IdentityStore, teams: {} as never, proposals: {} as never, tasks: {} as never, github: {} as never, ledger: {} as never, bus })
    closeWs = attachWebSocket({ server, store, bus }).close

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo

    const messages: { type: string; seq?: number }[] = []
    client = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws?workspaceId=ws_1&since=1`)
    client.on('message', (data) => messages.push(JSON.parse(data.toString()) as { type: string; seq?: number }))

    await waitFor(() => messages.some((message) => message.type === 'ready'))
    expect(messages.filter((message) => message.type === 'event').map((message) => message.seq)).toEqual([2])

    bus.publish(event(3))
    await waitFor(() => messages.some((message) => message.seq === 3))
    expect(messages.at(-1)).toMatchObject({ type: 'event', seq: 3 })
  })

  it('closes a connection that does not name a workspace', async () => {
    const bus = createEventBus()
    const store = stubStore([])
    server = createApiServer({ version: '0.0.0', store, identity: {} as IdentityStore, teams: {} as never, proposals: {} as never, tasks: {} as never, github: {} as never, ledger: {} as never, bus })
    closeWs = attachWebSocket({ server, store, bus }).close

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo

    client = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws`)
    const code = await new Promise<number>((resolve) => client!.on('close', (value) => resolve(value)))
    expect(code).toBe(1008)
  })
})
