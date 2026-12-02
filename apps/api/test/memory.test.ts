// SPDX-License-Identifier: GPL-3.0-or-later
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createGithubStore,
  createIdentityStore,
  createLedgerStore,
  createMemoryStore,
  createNodeStore,
  createNoteStore,
  createProposalStore,
  createTaskStore,
  createTeamStore,
  migrate,
  openSqliteDatabase,
  type IdentityStore,
  type MemoryStore,
  type NodeStore
} from '@opendkg/db'
import {
  FakeDkgAdapter,
  MemoryService,
  createPeerIdentity,
  signAck,
  type PeerIdentity
} from '@opendkg/dkg-memory'
import { generateToken, hashToken } from '@opendkg/identity'
import type { NodeEnvelope } from '@opendkg/shared'
import { createMemoryOutboxHandlers } from '../src/routes/memory.js'
import { createApiServer } from '../src/server.js'
import { drainOutbox } from '../src/worker.js'

interface Ctx {
  base: string
  store: NodeStore
  identity: IdentityStore
  memoryStore: MemoryStore
  adapter: FakeDkgAdapter
  memory: MemoryService
  peerA: PeerIdentity
  tokens: Record<'member' | 'viewer' | 'agent' | 'stranger', string>
  ids: {
    workspaceId: string
    projectId: string
    moduleId: string
    memberId: string
    agentId: string
  }
  close(): Promise<void>
}

let ctx: Ctx

async function startCtx(): Promise<Ctx> {
  const handle = openSqliteDatabase(':memory:')
  await migrate(handle)
  const store = createNodeStore(handle)
  const identity = createIdentityStore(handle)
  const teams = createTeamStore(handle)
  const proposals = createProposalStore(handle)
  const tasks = createTaskStore(handle)
  const github = createGithubStore(handle)
  const ledger = createLedgerStore(handle)
  const notes = createNoteStore(handle)
  const memoryStore = createMemoryStore(handle)
  const adapter = new FakeDkgAdapter()
  const memory = new MemoryService(memoryStore, adapter)

  const workspace = await identity.createWorkspace({ slug: 'mem', name: 'Mem' })
  const project = await identity.createProject({ workspaceId: workspace.id, slug: 'core', name: 'Core' })
  const mod = await identity.createModule({ projectId: project.id, slug: 'api', name: 'API' })

  const member = await identity.createPrincipal({ kind: 'human', displayName: 'Member' })
  const viewer = await identity.createPrincipal({ kind: 'human', displayName: 'Viewer' })
  const stranger = await identity.createPrincipal({ kind: 'human', displayName: 'Stranger' })
  const agent = await identity.createPrincipal({
    kind: 'agent',
    displayName: 'Agent',
    ownerPrincipalId: member.id
  })

  await identity.createMembership({ workspaceId: workspace.id, principalId: member.id, role: 'member' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: viewer.id, role: 'viewer' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: agent.id, role: 'member' })

  const tokens = {} as Ctx['tokens']
  for (const [name, p] of Object.entries({ member, viewer, agent, stranger })) {
    const token = generateToken()
    await identity.createToken({ principalId: p.id, tokenHash: hashToken(token), label: name })
    tokens[name as keyof Ctx['tokens']] = token
  }

  const peerA = createPeerIdentity('peer-a')
  await memoryStore.savePeer({
    id: peerA.peerId,
    workspaceId: workspace.id,
    displayName: 'Peer A',
    publicKey: peerA.publicKeyPem,
    status: 'active',
    createdAt: new Date().toISOString(),
    rotatedAt: null
  })

  const server: Server = createApiServer({
    version: '0.0.0',
    store,
    identity,
    teams,
    proposals,
    tasks,
    github,
    ledger,
    notes,
    memory,
    memoryStore
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  return {
    base: `http://127.0.0.1:${port}`,
    store,
    identity,
    memoryStore,
    adapter,
    memory,
    peerA,
    tokens,
    ids: {
      workspaceId: workspace.id,
      projectId: project.id,
      moduleId: mod.id,
      memberId: member.id,
      agentId: agent.id
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await store.close()
    }
  }
}

beforeEach(async () => {
  ctx = await startCtx()
})

afterEach(async () => {
  await ctx.close()
})

const auth = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' })

describe('memory routes, outbox handler, acks, publish, rehydrate (#76)', () => {
  it('drains memory.publish outbox, ingests signed ACKs, enforces human publish gate, and rehydrates SWM', async () => {
    const createRes = await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({
        type: 'page',
        workspaceId: ctx.ids.workspaceId,
        projectId: ctx.ids.projectId,
        moduleId: ctx.ids.moduleId,
        key: 'arch/memory',
        title: 'Memory Architecture',
        body: '# Memory\n\nDual-layer DKG memory.',
        status: 'draft'
      })
    })
    expect(createRes.status).toBe(201)
    const node = (await createRes.json()) as NodeEnvelope

    const drained = await drainOutbox({
      store: ctx.store,
      leaseOwner: 'test-worker',
      handlers: createMemoryOutboxHandlers({ store: ctx.store, memory: ctx.memory }),
      strictConsumers: ['memory.publish']
    })
    expect(drained.retried).toBe(0)
    expect(drained.failed).toBe(0)

    const receiptsRes = await fetch(`${ctx.base}/api/v1/memory/receipts?workspaceId=${ctx.ids.workspaceId}`, {
      headers: auth(ctx.tokens.viewer)
    })
    expect(receiptsRes.status).toBe(200)
    const receiptsBody = (await receiptsRes.json()) as {
      items: { revisionId: string; deliveryState: string; tier: string }[]
    }
    expect(receiptsBody.items).toHaveLength(1)
    // Draft node must stay in local WM and NEVER auto-promote to SWM before human approval/publish.
    expect(receiptsBody.items[0]!.tier).toBe('wm')
    expect(receiptsBody.items[0]!.deliveryState).toBe('LOCAL_ONLY')

    // Human explicitly publishes the node -> now outbox promotes to SWM.
    const pubPatch = await fetch(`${ctx.base}/api/v1/nodes/${node.id}`, {
      method: 'PATCH',
      headers: { ...auth(ctx.tokens.member), 'if-match': `"${node.version}"` },
      body: JSON.stringify({ status: 'published' })
    })
    expect(pubPatch.status).toBe(200)

    const drainedPublished = await drainOutbox({
      store: ctx.store,
      leaseOwner: 'test-worker',
      handlers: createMemoryOutboxHandlers({ store: ctx.store, memory: ctx.memory }),
      strictConsumers: ['memory.publish']
    })
    expect(drainedPublished.retried).toBe(0)
    expect(drainedPublished.failed).toBe(0)

    const swmReceiptsRes = await fetch(`${ctx.base}/api/v1/memory/receipts?workspaceId=${ctx.ids.workspaceId}`, {
      headers: auth(ctx.tokens.viewer)
    })
    expect(swmReceiptsRes.status).toBe(200)
    const swmReceiptsBody = (await swmReceiptsRes.json()) as {
      items: { revisionId: string; deliveryState: string; tier: string }[]
    }
    const receipt = swmReceiptsBody.items.find((r) => r.tier === 'swm')!
    expect(receipt).toBeDefined()
    expect(receipt.tier).toBe('swm')
    expect(receipt.deliveryState).toBe('QUEUED_FOR_PEER')

    const provQueued = (await (
      await fetch(`${ctx.base}/api/v1/nodes/${node.id}/provenance`, { headers: auth(ctx.tokens.viewer) })
    ).json()) as { deliveryState: string; fidelity: string }
    expect(provQueued.deliveryState).toBe('QUEUED_FOR_PEER')
    expect(provQueued.fidelity).toBe('confirmed')

    // Stranger cannot list receipts or submit ack
    expect(
      (
        await fetch(`${ctx.base}/api/v1/memory/receipts?workspaceId=${ctx.ids.workspaceId}`, {
          headers: auth(ctx.tokens.stranger)
        })
      ).status
    ).toBe(403)

    const fullReceipt = (await ctx.memory.delivery(receipt.revisionId))!
    const validAck = signAck(ctx.peerA, ctx.memory.buildAck(fullReceipt, ctx.peerA))

    // Viewer cannot write ACK
    expect(
      (
        await fetch(`${ctx.base}/api/v1/memory/acks`, {
          method: 'POST',
          headers: auth(ctx.tokens.viewer),
          body: JSON.stringify(validAck)
        })
      ).status
    ).toBe(403)

    // Tampered ACK rejected with 403
    expect(
      (
        await fetch(`${ctx.base}/api/v1/memory/acks`, {
          method: 'POST',
          headers: auth(ctx.tokens.member),
          body: JSON.stringify({ ...validAck, signature: 'bad-sig' })
        })
      ).status
    ).toBe(403)

    // Valid ACK accepted -> DELIVERED_ACKED
    const ackRes = await fetch(`${ctx.base}/api/v1/memory/acks`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify(validAck)
    })
    expect(ackRes.status).toBe(200)
    const ackBody = (await ackRes.json()) as { status: string; receipt: { deliveryState: string } }
    expect(ackBody.status).toBe('accepted')
    expect(ackBody.receipt.deliveryState).toBe('DELIVERED_ACKED')

    // Agent is blocked by human-only gate on /publish
    const agentPub = await fetch(`${ctx.base}/api/v1/nodes/${node.id}/publish`, {
      method: 'POST',
      headers: auth(ctx.tokens.agent)
    })
    expect(agentPub.status).toBe(403)

    // Failed archive promotion returns 502 with FAILED manifest and preserves node.dkgRef = null
    ctx.adapter.failArchiveTimes = 1
    const failPub = await fetch(`${ctx.base}/api/v1/nodes/${node.id}/publish`, {
      method: 'POST',
      headers: auth(ctx.tokens.member)
    })
    expect(failPub.status).toBe(502)
    const failBody = (await failPub.json()) as { manifest: { state: string } }
    expect(failBody.manifest.state).toBe('FAILED')

    // Human publish succeeds and sets node.dkgRef
    const pubRes = await fetch(`${ctx.base}/api/v1/nodes/${node.id}/publish`, {
      method: 'POST',
      headers: auth(ctx.tokens.member)
    })
    expect(pubRes.status).toBe(200)
    const pubBody = (await pubRes.json()) as {
      manifest: { state: string; dkgRef: string }
      node: NodeEnvelope
    }
    expect(pubBody.manifest.state).toBe('CONFIRMED')
    expect(pubBody.node.dkgRef).toContain('ual://')

    const provConfirmed = (await (
      await fetch(`${ctx.base}/api/v1/nodes/${node.id}/provenance`, { headers: auth(ctx.tokens.viewer) })
    ).json()) as { dkgRef: string; deliveryState: string; fidelity: string }
    expect(provConfirmed.dkgRef).toBe(pubBody.node.dkgRef)
    expect(provConfirmed.fidelity).toBe('confirmed')

    // Expire SWM and rehydrate via API
    ctx.adapter.expireSharedMemory()
    expect((await ctx.memory.verify(receipt.revisionId)).fidelity).toBe('missing')

    const rehydrateRes = await fetch(`${ctx.base}/api/v1/memory/rehydrate`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ revisionId: receipt.revisionId })
    })
    expect(rehydrateRes.status).toBe(200)
    const rehydrateBody = (await rehydrateRes.json()) as { fidelity: string; hashMatches: boolean }
    expect(rehydrateBody.fidelity).toBe('restored')
    expect(rehydrateBody.hashMatches).toBe(true)
    expect((await ctx.memory.verify(receipt.revisionId)).fidelity).toBe('confirmed')
  })

  it('always promotes handoff nodes to SWM without peers/module and completes Agent A -> Agent B ACK -> Human archive (#43)', async () => {
    // Dedicated workspace with zero active peers to prove handoff promotes to SWM even without peers or moduleId
    const ws = await ctx.identity.createWorkspace({ slug: 'handoff-ws', name: 'Handoff WS' })
    const proj = await ctx.identity.createProject({ workspaceId: ws.id, slug: 'core', name: 'Core' })
    const human = await ctx.identity.createPrincipal({ kind: 'human', displayName: 'Reviewer' })
    const agentA = await ctx.identity.createPrincipal({
      kind: 'agent',
      displayName: 'Agent A',
      ownerPrincipalId: human.id
    })
    const agentB = await ctx.identity.createPrincipal({
      kind: 'agent',
      displayName: 'Agent B',
      ownerPrincipalId: human.id
    })
    for (const p of [human, agentA, agentB]) {
      await ctx.identity.createMembership({ workspaceId: ws.id, principalId: p.id, role: 'admin' })
    }
    const humanTok = generateToken()
    const agentATok = generateToken()
    const agentBTok = generateToken()
    await ctx.identity.createToken({ principalId: human.id, tokenHash: hashToken(humanTok), label: 'h' })
    await ctx.identity.createToken({ principalId: agentA.id, tokenHash: hashToken(agentATok), label: 'a' })
    await ctx.identity.createToken({ principalId: agentB.id, tokenHash: hashToken(agentBTok), label: 'b' })

    const handoffRes = await fetch(`${ctx.base}/api/v1/handoffs`, {
      method: 'POST',
      headers: auth(agentATok),
      body: JSON.stringify({
        workspaceId: ws.id,
        projectId: proj.id,
        moduleId: null,
        toPrincipalId: agentB.id,
        summary: 'Review auth state machine',
        nextSteps: ['Verify lease contention tests']
      })
    })
    expect(handoffRes.status).toBe(201)
    const handoff = (await handoffRes.json()) as NodeEnvelope

    const drained = await drainOutbox({
      store: ctx.store,
      leaseOwner: 'handoff-worker',
      handlers: createMemoryOutboxHandlers({ store: ctx.store, memory: ctx.memory }),
      strictConsumers: ['memory.publish']
    })
    expect(drained.failed).toBe(0)

    const receipts = await ctx.memory.queryMemory(ws.id)
    expect(receipts).toHaveLength(1)
    // Unapproved agent handoff stays in local WM until a human explicitly approves/publishes.
    expect(receipts[0]?.tier).toBe('wm')
    expect(receipts[0]?.deliveryState).toBe('LOCAL_ONLY')
    expect(receipts[0]?.dkgRef).toContain('wm://')

    // Agent B receives and acknowledges the handoff
    const ackRes = await fetch(`${ctx.base}/api/v1/handoffs/${handoff.id}/ack`, {
      method: 'POST',
      headers: auth(agentBTok)
    })
    expect(ackRes.status).toBe(200)
    expect(((await ackRes.json()) as NodeEnvelope).status).toBe('acknowledged')

    // Human reviews and publishes handoff to Persistent Archive
    const pubRes = await fetch(`${ctx.base}/api/v1/nodes/${handoff.id}/publish`, {
      method: 'POST',
      headers: auth(humanTok)
    })
    expect(pubRes.status).toBe(200)
    const pubData = (await pubRes.json()) as { manifest: { state: string; dkgRef: string } }
    expect(pubData.manifest.state).toBe('CONFIRMED')
    expect(pubData.manifest.dkgRef).toContain('ual://')

    const prov = (await (
      await fetch(`${ctx.base}/api/v1/nodes/${handoff.id}/provenance`, { headers: auth(humanTok) })
    ).json()) as { archiveState: string | null; dkgRef: string | null; fidelity: string }
    expect(prov.archiveState).toBe('CONFIRMED')
    expect(prov.dkgRef).toBe(pubData.manifest.dkgRef)
    expect(prov.fidelity).toBe('confirmed')
  })
})
