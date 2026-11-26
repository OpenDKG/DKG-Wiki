// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import WebSocket from 'ws'
import {
  createIdentityStore,
  migrate,
  openSqliteDatabase,
  type AuditEvent,
  type IdentityStore,
  type NodeStore
} from '@opendkg/db'
import { generateToken, hashToken } from '@opendkg/identity'
import { createApiServer } from '../src/server.js'
import { attachWebSocket, createEventBus } from '../src/ws.js'

const event = (seq: number, workspaceId = 'ws_1'): AuditEvent => ({
  id: `evt_${seq}`,
  workspaceId,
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
    async events(_workspaceId: string, limit = 50) {
      return events.slice(-limit)
    },
    async eventsAfter(workspaceId: string, afterSeq: number, limit = 200) {
      return events
        .filter((item) => item.workspaceId === workspaceId && item.seq > afterSeq)
        .slice(0, limit)
    }
  } as unknown as NodeStore
}

async function setupAuth() {
  const handle = openSqliteDatabase(':memory:')
  await migrate(handle)
  const identity = createIdentityStore(handle)
  const ws = await identity.createWorkspace({ slug: 'ws-one', name: 'Workspace 1' })
  const member = await identity.createPrincipal({ kind: 'human', displayName: 'Member' })
  const stranger = await identity.createPrincipal({ kind: 'human', displayName: 'Stranger' })
  await identity.createMembership({ workspaceId: ws.id, principalId: member.id, role: 'member' })

  const memberToken = generateToken()
  const strangerToken = generateToken()
  await identity.createToken({ principalId: member.id, tokenHash: hashToken(memberToken), label: 'member' })
  await identity.createToken({ principalId: stranger.id, tokenHash: hashToken(strangerToken), label: 'stranger' })

  return {
    identity,
    workspaceId: ws.id,
    memberToken,
    strangerToken,
    close: () => handle.raw.close()
  }
}

let server: Server | undefined
let closeWs: (() => Promise<void>) | undefined
let closeDb: (() => void) | undefined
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
  closeDb?.()
  closeDb = undefined
})

describe('websocket event bus', () => {
  it('rejects unauthenticated and unauthorized connections with 1008', async () => {
    const auth = await setupAuth()
    closeDb = auth.close
    const bus = createEventBus()
    const store = stubStore([event(1, auth.workspaceId)])
    server = createApiServer({
      version: '0.0.0',
      store,
      identity: auth.identity,
      teams: {} as never,
      proposals: {} as never,
      tasks: {} as never,
      github: {} as never,
      ledger: {} as never,
      bus
    })
    closeWs = attachWebSocket({ server, store, identity: auth.identity, bus }).close

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo

    const noTokenMsgs: unknown[] = []
    const unauth = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws?workspaceId=${auth.workspaceId}&since=0`)
    unauth.on('message', (data) => noTokenMsgs.push(JSON.parse(data.toString())))
    const unauthCode = await new Promise<number>((resolve) => unauth.on('close', resolve))
    expect(unauthCode).toBe(1008)
    expect(noTokenMsgs).toHaveLength(0)

    const forbiddenMsgs: unknown[] = []
    const forbidden = new WebSocket(
      `ws://127.0.0.1:${port}/api/v1/ws?workspaceId=${auth.workspaceId}&since=0`,
      { headers: { authorization: `Bearer ${auth.strangerToken}` } }
    )
    forbidden.on('message', (data) => forbiddenMsgs.push(JSON.parse(data.toString())))
    const forbiddenCode = await new Promise<number>((resolve) => forbidden.on('close', resolve))
    expect(forbiddenCode).toBe(1008)
    expect(forbiddenMsgs).toHaveLength(0)
  })

  it('replays missed events and streams live ones with Authorization bearer', async () => {
    const auth = await setupAuth()
    closeDb = auth.close
    const bus = createEventBus()
    const store = stubStore([event(1, auth.workspaceId), event(2, auth.workspaceId)])
    server = createApiServer({
      version: '0.0.0',
      store,
      identity: auth.identity as IdentityStore,
      teams: {} as never,
      proposals: {} as never,
      tasks: {} as never,
      github: {} as never,
      ledger: {} as never,
      bus
    })
    closeWs = attachWebSocket({ server, store, identity: auth.identity, bus }).close

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo

    const messages: { type: string; seq?: number }[] = []
    client = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws?workspaceId=${auth.workspaceId}&since=1`, {
      headers: { authorization: `Bearer ${auth.memberToken}` }
    })
    client.on('message', (data) => messages.push(JSON.parse(data.toString()) as { type: string; seq?: number }))

    await waitFor(() => messages.some((message) => message.type === 'ready'))
    expect(messages.filter((message) => message.type === 'event').map((message) => message.seq)).toEqual([2])

    bus.publish(event(3, auth.workspaceId))
    await waitFor(() => messages.some((message) => message.seq === 3))
    expect(messages.at(-1)).toMatchObject({ type: 'event', seq: 3 })
  })

  it('authenticates via browser subprotocol and paginates >200 missed events or signals gap', async () => {
    const auth = await setupAuth()
    closeDb = auth.close
    const bus = createEventBus()
    const many = Array.from({ length: 250 }, (_, index) => event(index + 1, auth.workspaceId))
    const store = stubStore(many)
    server = createApiServer({
      version: '0.0.0',
      store,
      identity: auth.identity,
      teams: {} as never,
      proposals: {} as never,
      tasks: {} as never,
      github: {} as never,
      ledger: {} as never,
      bus
    })
    closeWs = attachWebSocket({ server, store, identity: auth.identity, bus }).close

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo

    const messages: { type: string; seq?: number; reason?: string }[] = []
    client = new WebSocket(
      `ws://127.0.0.1:${port}/api/v1/ws?workspaceId=${auth.workspaceId}&since=0`,
      ['opendkg-v1', `bearer.${auth.memberToken}`]
    )
    client.on('message', (data) =>
      messages.push(JSON.parse(data.toString()) as { type: string; seq?: number; reason?: string })
    )

    await waitFor(() => messages.some((message) => message.type === 'ready'))
    expect(messages.filter((message) => message.type === 'event')).toHaveLength(250)
    expect(messages.find((message) => message.type === 'ready')?.seq).toBe(250)
    client.close()

    // Exceeding the 5-page replay cap (1000 events) emits an explicit gap signal.
    const huge = Array.from({ length: 1050 }, (_, index) => event(index + 1, auth.workspaceId))
    const hugeStore = stubStore(huge)
    await closeWs()
    closeWs = attachWebSocket({ server, store: hugeStore, identity: auth.identity, bus }).close

    const gapMessages: { type: string; seq?: number; reason?: string }[] = []
    client = new WebSocket(
      `ws://127.0.0.1:${port}/api/v1/ws?workspaceId=${auth.workspaceId}&since=0`,
      ['opendkg-v1', `bearer.${auth.memberToken}`]
    )
    client.on('message', (data) =>
      gapMessages.push(JSON.parse(data.toString()) as { type: string; seq?: number; reason?: string })
    )
    await waitFor(() => gapMessages.some((message) => message.type === 'ready'))
    expect(gapMessages.some((message) => message.type === 'gap' && message.reason === 'replay_limit_exceeded')).toBe(true)
  })

  it('closes a connection that does not name a workspace', async () => {
    const auth = await setupAuth()
    closeDb = auth.close
    const bus = createEventBus()
    const store = stubStore([])
    server = createApiServer({
      version: '0.0.0',
      store,
      identity: auth.identity,
      teams: {} as never,
      proposals: {} as never,
      tasks: {} as never,
      github: {} as never,
      ledger: {} as never,
      bus
    })
    closeWs = attachWebSocket({ server, store, identity: auth.identity, bus }).close

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo

    client = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws`, {
      headers: { authorization: `Bearer ${auth.memberToken}` }
    })
    const code = await new Promise<number>((resolve) => client!.on('close', (value) => resolve(value)))
    expect(code).toBe(1008)
  })
})
