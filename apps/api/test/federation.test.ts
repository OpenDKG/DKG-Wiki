// SPDX-License-Identifier: GPL-3.0-or-later
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createFederationStore,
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
  type FederationStore,
  type NodeStore
} from '@opendkg/db'
import {
  FakeDkgAdapter,
  FederationSyncEngine,
  MemoryService,
  createFederationNodeIdentity,
  sealRelayEnvelope,
  verifyFederationAck,
  type FederationNodeIdentity
} from '@opendkg/dkg-memory'
import { generateToken, hashToken } from '@opendkg/identity'
import { createApiServer } from '../src/server.js'

interface NodeServer {
  base: string
  server: Server
  store: NodeStore
  federation: FederationStore
  engine: FederationSyncEngine
  identity: FederationNodeIdentity
  workspaceId: string
  projectId: string
  moduleId: string
  tokens: { admin: string; member: string; viewer: string; stranger: string }
  close(): Promise<void>
}

const activeServers: NodeServer[] = []

async function bootNode(
  nodeId: string,
  fixedIds?: { workspaceId: string; projectId: string; moduleId: string; adminId: string }
): Promise<NodeServer> {
  const handle = openSqliteDatabase(':memory:')
  await migrate(handle)
  const store = createNodeStore(handle)
  const identityStore = createIdentityStore(handle)
  const teams = createTeamStore(handle)
  const proposals = createProposalStore(handle)
  const tasks = createTaskStore(handle)
  const github = createGithubStore(handle)
  const ledger = createLedgerStore(handle)
  const notes = createNoteStore(handle)
  const memoryStore = createMemoryStore(handle)
  const federation = createFederationStore(handle)
  const adapter = new FakeDkgAdapter()
  const memory = new MemoryService(memoryStore, adapter)

  let workspaceId: string
  let projectId: string
  let moduleId: string
  let adminId: string

  const now = new Date().toISOString()
  if (fixedIds) {
    workspaceId = fixedIds.workspaceId
    projectId = fixedIds.projectId
    moduleId = fixedIds.moduleId
    adminId = fixedIds.adminId
    handle.raw
      .prepare('INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)')
      .run(workspaceId, 'fed-api', 'Fed API', now)
    handle.raw
      .prepare('INSERT INTO projects (id, workspace_id, slug, name, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(projectId, workspaceId, 'core', 'Core', now)
    handle.raw
      .prepare('INSERT INTO modules (id, project_id, slug, name, description, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(moduleId, projectId, 'api', 'API', '', now)
    handle.raw
      .prepare('INSERT INTO principals (id, kind, display_name, owner_principal_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(adminId, 'human', 'Admin', null, 'active', now)
  } else {
    const ws = await identityStore.createWorkspace({ slug: 'fed-api', name: 'Fed API' })
    const prj = await identityStore.createProject({ workspaceId: ws.id, slug: 'core', name: 'Core' })
    const mod = await identityStore.createModule({ projectId: prj.id, slug: 'api', name: 'API' })
    const adm = await identityStore.createPrincipal({ kind: 'human', displayName: 'Admin' })
    workspaceId = ws.id
    projectId = prj.id
    moduleId = mod.id
    adminId = adm.id
  }

  await identityStore.createMembership({ workspaceId, principalId: adminId, role: 'admin' })
  const member = await identityStore.createPrincipal({ kind: 'human', displayName: 'Member' })
  const viewer = await identityStore.createPrincipal({ kind: 'human', displayName: 'Viewer' })
  const stranger = await identityStore.createPrincipal({ kind: 'human', displayName: 'Stranger' })
  await identityStore.createMembership({ workspaceId, principalId: member.id, role: 'member' })
  await identityStore.createMembership({ workspaceId, principalId: viewer.id, role: 'viewer' })

  const tokens = {} as NodeServer['tokens']
  for (const [role, pid] of [
    ['admin', adminId],
    ['member', member.id],
    ['viewer', viewer.id],
    ['stranger', stranger.id]
  ] as const) {
    const raw = generateToken()
    await identityStore.createToken({ principalId: pid, tokenHash: hashToken(raw), label: role })
    tokens[role] = raw
  }

  const fedIdentity = createFederationNodeIdentity(nodeId)
  const engine = new FederationSyncEngine({
    identity: fedIdentity,
    federation,
    nodeStore: store,
    memoryStore,
    memoryService: memory
  })

  const server = createApiServer({
    version: '0.0.0',
    store,
    identity: identityStore,
    teams,
    proposals,
    tasks,
    github,
    ledger,
    notes,
    memory,
    memoryStore,
    federation,
    federationEngine: engine
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  const instance: NodeServer = {
    base: `http://127.0.0.1:${port}`,
    server,
    store,
    federation,
    engine,
    identity: fedIdentity,
    workspaceId,
    projectId,
    moduleId,
    tokens,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await store.close()
    }
  }
  activeServers.push(instance)
  return instance
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!
    await srv.close()
  }
})

const auth = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' })

describe('federation HTTP routes (/api/v1/federation/*) (#49)', () => {
  it('enforces admin-gated peer registration & key pinning, E2EE relay, sync push/pull, status, and conflicts', async () => {
    const nodeA = await bootNode('api-node-a')
    const nodeB = await bootNode('api-node-b', {
      workspaceId: nodeA.workspaceId,
      projectId: nodeA.projectId,
      moduleId: nodeA.moduleId,
      adminId: 'admin-fixed'
    })

    // Unauthenticated & non-admin blocked on POST/GET /peers
    expect(
      (
        await fetch(`${nodeA.base}/api/v1/federation/peers?workspaceId=${nodeA.workspaceId}`)
      ).status
    ).toBe(401)
    expect(
      (
        await fetch(`${nodeA.base}/api/v1/federation/peers`, {
          method: 'POST',
          headers: auth(nodeA.tokens.member),
          body: JSON.stringify({
            workspaceId: nodeA.workspaceId,
            peerId: nodeB.identity.nodeId,
            publicKey: nodeB.identity.signingPublicKeyPem
          })
        })
      ).status
    ).toBe(403)

    // Invalid PEM rejected with 400
    expect(
      (
        await fetch(`${nodeA.base}/api/v1/federation/peers`, {
          method: 'POST',
          headers: auth(nodeA.tokens.admin),
          body: JSON.stringify({
            workspaceId: nodeA.workspaceId,
            peerId: nodeB.identity.nodeId,
            publicKey: 'not-a-pem'
          })
        })
      ).status
    ).toBe(400)

    // Admin pins Node B on Node A and Node A on Node B
    const pinB = await fetch(`${nodeA.base}/api/v1/federation/peers`, {
      method: 'POST',
      headers: auth(nodeA.tokens.admin),
      body: JSON.stringify({
        workspaceId: nodeA.workspaceId,
        peerId: nodeB.identity.nodeId,
        displayName: 'Node B Relay',
        publicKey: nodeB.identity.signingPublicKeyPem,
        encryptionPublicKey: nodeB.identity.encryptionPublicKeyPem,
        relayUrl: nodeB.base,
        mode: 'hybrid'
      })
    })
    expect(pinB.status).toBe(201)

    const pinA = await fetch(`${nodeB.base}/api/v1/federation/peers`, {
      method: 'POST',
      headers: auth(nodeB.tokens.admin),
      body: JSON.stringify({
        workspaceId: nodeB.workspaceId,
        peerId: nodeA.identity.nodeId,
        displayName: 'Node A Edge',
        publicKey: nodeA.identity.signingPublicKeyPem,
        encryptionPublicKey: nodeA.identity.encryptionPublicKeyPem,
        relayUrl: nodeA.base,
        mode: 'local'
      })
    })
    expect(pinA.status).toBe(201)

    const listPeers = await fetch(`${nodeA.base}/api/v1/federation/peers?workspaceId=${nodeA.workspaceId}`, {
      headers: auth(nodeA.tokens.admin)
    })
    expect(listPeers.status).toBe(200)
    expect(((await listPeers.json()) as { items: unknown[] }).items).toHaveLength(1)

    // Create a handoff node on Node A and push via /sync/push -> Node B /relay over HTTP!
    const createdRes = await fetch(`${nodeA.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(nodeA.tokens.member),
      body: JSON.stringify({
        type: 'handoff',
        workspaceId: nodeA.workspaceId,
        projectId: nodeA.projectId,
        moduleId: nodeA.moduleId,
        key: 'handoff/http-1',
        title: 'HTTP Relay Handoff',
        body: 'Deliver over E2EE relay',
        status: 'sent'
      })
    })
    expect(createdRes.status).toBe(201)
    const handoffNode = (await createdRes.json()) as { id: string }

    // Push from Node A to Node B using Node B's member token (in real deployments a shared relay token or peer token)
    const bundle = await nodeA.engine.buildDeltaBundle({ workspaceId: nodeA.workspaceId })
    const sealed = sealRelayEnvelope({
      bundle,
      sender: nodeA.identity,
      recipient: {
        peerId: nodeB.identity.nodeId,
        encryptionPublicKeyPem: nodeB.identity.encryptionPublicKeyPem
      }
    })

    // Unauthenticated relay rejected with 401
    expect(
      (
        await fetch(`${nodeB.base}/api/v1/federation/relay`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ envelope: sealed })
        })
      ).status
    ).toBe(401)

    // Tampered signature on relay rejected with 403
    expect(
      (
        await fetch(`${nodeB.base}/api/v1/federation/relay`, {
          method: 'POST',
          headers: auth(nodeB.tokens.member),
          body: JSON.stringify({ envelope: { ...sealed, signature: 'ZmFrZQ==' } })
        })
      ).status
    ).toBe(403)

    // Valid relay succeeds and returns verified Ed25519 Signed ACK
    const relayRes = await fetch(`${nodeB.base}/api/v1/federation/relay`, {
      method: 'POST',
      headers: auth(nodeB.tokens.member),
      body: JSON.stringify({ envelope: sealed })
    })
    expect(relayRes.status).toBe(200)
    const relayBody = (await relayRes.json()) as {
      status: string
      appliedCount: number
      ack: Parameters<typeof verifyFederationAck>[0]
    }
    expect(relayBody.status).toBe('applied')
    expect(relayBody.appliedCount).toBe(1)
    expect(verifyFederationAck(relayBody.ack, nodeB.identity.signingPublicKeyPem)).toBe(true)

    // Node B now has the handoff node
    const nodeOnB = await fetch(`${nodeB.base}/api/v1/nodes/${handoffNode.id}`, {
      headers: auth(nodeB.tokens.viewer)
    })
    expect(nodeOnB.status).toBe(200)

    // Create a conflict by updating on both Node A and Node B, then sync/pull from B and sync/push to A
    await fetch(`${nodeA.base}/api/v1/nodes/${handoffNode.id}`, {
      method: 'PATCH',
      headers: { ...auth(nodeA.tokens.member), 'if-match': '"1"' },
      body: JSON.stringify({ title: 'Title A' })
    })
    await fetch(`${nodeB.base}/api/v1/nodes/${handoffNode.id}`, {
      method: 'PATCH',
      headers: { ...auth(nodeB.tokens.member), 'if-match': '"1"' },
      body: JSON.stringify({ title: 'Title B' })
    })

    const pullRes = await fetch(
      `${nodeB.base}/api/v1/federation/sync/pull?workspaceId=${nodeB.workspaceId}&peerId=${nodeA.identity.nodeId}&sinceCursor=0&seal=true`,
      { headers: auth(nodeB.tokens.viewer) }
    )
    expect(pullRes.status).toBe(200)
    const pulled = (await pullRes.json()) as { envelope: unknown }
    expect(pulled.envelope).toBeDefined()

    const pushRes = await fetch(`${nodeA.base}/api/v1/federation/sync/push`, {
      method: 'POST',
      headers: auth(nodeA.tokens.member),
      body: JSON.stringify({ envelope: pulled.envelope })
    })
    expect(pushRes.status).toBe(200)
    const pushBody = (await pushRes.json()) as { conflictCount: number }
    expect(pushBody.conflictCount).toBe(1)

    // Check /status and /conflicts + resolve conflict
    const statusRes = await fetch(`${nodeA.base}/api/v1/federation/status?workspaceId=${nodeA.workspaceId}`, {
      headers: auth(nodeA.tokens.viewer)
    })
    expect(statusRes.status).toBe(200)
    const statusBody = (await statusRes.json()) as { conflictsOpen: number; peers: unknown[] }
    expect(statusBody.conflictsOpen).toBe(1)
    expect(statusBody.peers).toHaveLength(1)

    const conflictsRes = await fetch(`${nodeA.base}/api/v1/federation/conflicts?workspaceId=${nodeA.workspaceId}`, {
      headers: auth(nodeA.tokens.viewer)
    })
    expect(conflictsRes.status).toBe(200)
    const conflictsBody = (await conflictsRes.json()) as { items: Array<{ id: string; status: string }> }
    expect(conflictsBody.items).toHaveLength(1)

    const resolveRes = await fetch(
      `${nodeA.base}/api/v1/federation/conflicts/${conflictsBody.items[0]!.id}/resolve`,
      {
        method: 'POST',
        headers: auth(nodeA.tokens.member),
        body: JSON.stringify({ workspaceId: nodeA.workspaceId })
      }
    )
    expect(resolveRes.status).toBe(200)
    expect(((await resolveRes.json()) as { conflict: { status: string } }).conflict.status).toBe('resolved')
  })
})
