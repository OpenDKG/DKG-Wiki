// SPDX-License-Identifier: GPL-3.0-or-later
import { generateKeyPairSync } from 'node:crypto'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import {
  createDocumentStore,
  createFederationStore,
  createGithubStore,
  createIdentityStore,
  createLedgerStore,
  createMemoryStore,
  createNodeStore,
  createNotebookStore,
  createNoteStore,
  createProposalStore,
  createTaskStore,
  createTeamStore,
  createWhiteboardStore,
  migrate,
  openSqliteDatabase
} from '@opendkg/db'
import {
  FakeDkgAdapter,
  FederationSyncEngine,
  MemoryService,
  buildAckPayload,
  createFederationNodeIdentity,
  signAck,
  signFederationAck,
  verifyDeltaBundleSignature
} from '@opendkg/dkg-memory'
import { generateToken, hashToken } from '@opendkg/identity'
import type { WorkspaceGraphResponse } from '../src/routes/graph.js'
import { createApiServer } from '../src/server.js'
import { attachWebSocket, createEventBus } from '../src/ws.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

const auth = (token: string) => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json'
})

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('timed out waiting for predicate')
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function setupGraphFixture() {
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
  const federation = createFederationStore(handle)
  const notebooks = createNotebookStore(handle)
  const whiteboards = createWhiteboardStore(handle)
  const documents = createDocumentStore(handle)

  const adapter = new FakeDkgAdapter()
  const memory = new MemoryService(memoryStore, adapter)
  const localFedIdentity = createFederationNodeIdentity('local-graph-node')
  const federationEngine = new FederationSyncEngine({
    identity: localFedIdentity,
    federation,
    nodeStore: store,
    memoryStore,
    memoryService: memory
  })
  const bus = createEventBus()

  const ws = await identity.createWorkspace({ slug: 'dkg-graph', name: 'Graph Workspace' })
  const proj1 = await identity.createProject({ workspaceId: ws.id, slug: 'core', name: 'Core' })
  const proj2 = await identity.createProject({ workspaceId: ws.id, slug: 'labs', name: 'Labs' })
  const modA = await identity.createModule({ projectId: proj1.id, slug: 'mod-a', name: 'Module Alpha' })
  const modB = await identity.createModule({ projectId: proj2.id, slug: 'mod-b', name: 'Module Beta' })

  const alice = await identity.createPrincipal({ kind: 'human', displayName: 'Alice Admin' })
  const builder = await identity.createPrincipal({
    kind: 'agent',
    displayName: 'Builder Agent',
    ownerPrincipalId: alice.id
  })
  const modAUser = await identity.createPrincipal({ kind: 'human', displayName: 'Module A Reader' })
  const modBOnlyActor = await identity.createPrincipal({ kind: 'human', displayName: 'Secret Beta Lead' })
  const outsider = await identity.createPrincipal({ kind: 'human', displayName: 'Outsider' })

  await identity.createMembership({ workspaceId: ws.id, principalId: alice.id, role: 'admin' })
  await identity.createMembership({ workspaceId: ws.id, principalId: builder.id, role: 'member' })
  await identity.createMembership({ workspaceId: ws.id, principalId: modAUser.id, role: 'member', moduleId: modA.id })
  await identity.createMembership({ workspaceId: ws.id, principalId: modBOnlyActor.id, role: 'member', moduleId: modB.id })

  const aliceTok = generateToken()
  const modATok = generateToken()
  const outsiderTok = generateToken()
  await identity.createToken({ principalId: alice.id, tokenHash: hashToken(aliceTok), label: 'alice' })
  await identity.createToken({ principalId: modAUser.id, tokenHash: hashToken(modATok), label: 'modA' })
  await identity.createToken({ principalId: outsider.id, tokenHash: hashToken(outsiderTok), label: 'outsider' })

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
    memoryStore,
    federation,
    federationEngine,
    notebooks,
    whiteboards,
    documents,
    bus
  })

  const wsServer = attachWebSocket({ server, store, identity, bus, whiteboards, documents, notebooks })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  cleanups.push(async () => {
    await wsServer.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    handle.raw.close()
  })

  return {
    base: `http://127.0.0.1:${port}`,
    wsBase: `ws://127.0.0.1:${port}/api/v1/ws`,
    wsId: ws.id,
    proj1,
    proj2,
    modA,
    modB,
    alice,
    builder,
    modAUser,
    modBOnlyActor,
    tokens: { alice: aliceTok, modA: modATok, outsider: outsiderTok },
    store,
    teams,
    github,
    memory,
    memoryStore,
    federation,
    federationEngine,
    notebooks,
    whiteboards,
    documents
  }
}

describe('Visual DKG Knowledge Graph API & live sync telemetry (#111)', () => {
  it('returns all 15 entity types, all typed edges, per-node sync telemetry, TTL warnings, filters, subgraph BFS, pagination, and strict RBAC isolation', async () => {
    const f = await setupGraphFixture()

    // Register active peer & federation peer
    const peerKp = generateKeyPairSync('ed25519')
    const peerPub = peerKp.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const peerPriv = peerKp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    await f.memoryStore.savePeer({
      id: 'peer-east',
      workspaceId: f.wsId,
      displayName: 'East Relay',
      publicKey: peerPub,
      status: 'active',
      createdAt: new Date().toISOString(),
      rotatedAt: null
    })
    await f.federation.savePeer({
      workspaceId: f.wsId,
      peerId: 'peer-east',
      displayName: 'East Relay',
      publicKey: peerPub,
      relayUrl: 'https://east.example.com',
      mode: 'hybrid'
    })

    // Module subscription -> depends_on edge between modules
    await f.teams.subscribeModule({
      workspaceId: f.wsId,
      upstreamModuleId: f.modB.id,
      downstreamModuleId: f.modA.id,
      createdBy: f.alice.id
    })

    // Core entities in Mod A
    const pageA = await f.store.create({
      type: 'page',
      workspaceId: f.wsId,
      projectId: f.proj1.id,
      moduleId: f.modA.id,
      key: 'arch/overview',
      title: 'Architecture Overview',
      body: 'Core architecture',
      status: 'published',
      createdBy: f.alice.id
    })
    const noteA = await f.store.create({
      type: 'note',
      workspaceId: f.wsId,
      projectId: f.proj1.id,
      moduleId: f.modA.id,
      key: 'note/latency',
      title: 'Latency Observations',
      body: 'Measured p99 under 40ms',
      status: 'active',
      createdBy: f.alice.id
    })
    const decisionA = await f.store.create({
      type: 'decision',
      workspaceId: f.wsId,
      projectId: f.proj1.id,
      moduleId: f.modA.id,
      key: 'adr/001',
      title: 'Use DKG Archive',
      body: 'Adopt immutable V10 manifests',
      status: 'approved',
      createdBy: f.alice.id
    })
    const taskA = await f.store.create({
      type: 'task',
      workspaceId: f.wsId,
      projectId: f.proj1.id,
      moduleId: f.modA.id,
      key: 'task/ship-graph',
      title: 'Ship Knowledge Graph API',
      body: 'Build endpoint',
      status: 'in_progress',
      createdBy: f.alice.id,
      meta: { dependsOn: [decisionA.id], assignee: f.builder.id }
    })
    const handoffA = await f.store.create({
      type: 'handoff',
      workspaceId: f.wsId,
      projectId: f.proj1.id,
      moduleId: f.modA.id,
      key: 'handoff/graph-review',
      title: 'Handoff to reviewer',
      body: 'Ready for review',
      status: 'open',
      createdBy: f.builder.id,
      meta: { toPrincipalId: f.alice.id, taskId: taskA.id }
    })
    await f.store.link({
      fromNodeId: pageA.id,
      toNodeId: noteA.id,
      relation: 'references',
      createdBy: f.alice.id
    })

    // GitHub issue & PR
    const ghIssue = await f.store.create({
      type: 'github_issue',
      workspaceId: f.wsId,
      projectId: f.proj1.id,
      moduleId: f.modA.id,
      key: 'github/OpenDKG/DKG-Wiki#111',
      title: 'Visual DKG Knowledge Graph API',
      status: 'open',
      createdBy: f.alice.id
    })
    const ghPr = await f.store.create({
      type: 'github_pull_request',
      workspaceId: f.wsId,
      projectId: f.proj1.id,
      moduleId: f.modA.id,
      key: 'github/OpenDKG/DKG-Wiki#200',
      title: 'PR: Implement Graph Endpoint',
      status: 'open',
      createdBy: f.builder.id
    })
    await f.store.link({ fromNodeId: ghPr.id, toNodeId: ghIssue.id, relation: 'implements', createdBy: f.builder.id })

    // Document + fileNodeId + extraction promoted -> derived_from
    const fileNode = await f.store.create({
      type: 'file',
      workspaceId: f.wsId,
      projectId: f.proj1.id,
      moduleId: f.modA.id,
      key: 'files/spec.md',
      title: 'spec.md',
      status: 'active',
      createdBy: f.alice.id
    })
    const { document: docA } = await f.documents.createDocument({
      workspaceId: f.wsId,
      projectId: f.proj1.id,
      moduleId: f.modA.id,
      fileNodeId: fileNode.id,
      folderPath: '/specs',
      filename: 'spec.md',
      title: 'Graph Spec Document',
      mimeType: 'text/markdown',
      objectKey: 'blobs/spec-sha',
      sha256: 'abc123',
      byteSize: 42,
      extractedText: 'Graph spec',
      createdBy: f.alice.id
    })
    const extA = await f.documents.createExtraction({
      documentId: docA.id,
      versionNumber: 1,
      workspaceId: f.wsId,
      moduleId: f.modA.id,
      targetNodeId: pageA.id,
      targetType: 'page',
      proposedTitle: pageA.title,
      proposedBody: 'Graph spec',
      framedContent: 'Graph spec',
      createdBy: f.builder.id
    })
    await f.documents.decideExtraction({
      id: extA.id,
      status: 'approved',
      decidedBy: f.alice.id,
      promotedNodeId: pageA.id
    })

    // Notebook & Notebook Source
    const nbA = await f.notebooks.createNotebook({
      workspaceId: f.wsId,
      projectId: f.proj1.id,
      moduleId: f.modA.id,
      title: 'Synthesis Notebook',
      createdBy: f.alice.id
    })
    await f.notebooks.addSource({
      notebookId: nbA.id,
      workspaceId: f.wsId,
      sourceNodeId: pageA.id,
      sourceType: 'wiki_page',
      title: 'Architecture Overview Source',
      contentHash: 'src-hash',
      createdBy: f.alice.id
    })

    // Whiteboard & Card
    const wbA = await f.whiteboards.createWhiteboard({
      workspaceId: f.wsId,
      projectId: f.proj1.id,
      moduleId: f.modA.id,
      title: 'Architecture Diagram',
      createdBy: f.alice.id
    })
    await f.whiteboards.upsertCard({
      whiteboardId: wbA.whiteboard.id,
      elementId: 'rect-1',
      refNodeId: pageA.id,
      label: 'document',
      x: 10,
      y: 20,
      w: 200,
      h: 100,
      authorPrincipalId: f.alice.id
    })

    // Promote pageA -> WM -> SWM -> Peer ACK -> Archive (creates knowledge_asset & replicated_to + published_as_ka)
    const pageRev = (await f.store.revisions(pageA.id))[0]!
    const pageRef = {
      revisionId: pageRev.id,
      nodeId: pageA.id,
      workspaceId: f.wsId,
      subgraph: `module/${f.modA.id}`,
      content: pageA.body
    }
    await f.memory.putWM(pageRef)
    const swmReceipt = await f.memory.promoteToSWM(pageRef, ['peer-east'])
    const payload = buildAckPayload({
      revisionId: swmReceipt.revisionId,
      contentHash: swmReceipt.contentHash,
      subgraph: swmReceipt.subgraph,
      identity: { peerId: 'peer-east', publicKeyPem: peerPub }
    })
    const signedAck = signAck(
      { peerId: 'peer-east', privateKeyPem: peerPriv, publicKeyPem: peerPub },
      payload
    )
    const ackRes = await fetch(`${f.base}/api/v1/memory/acks`, {
      method: 'POST',
      headers: auth(f.tokens.alice),
      body: JSON.stringify(signedAck)
    })
    expect(ackRes.status).toBe(200)
    await f.memory.promoteToArchive(pageRef)

    // Near-expiry SWM receipt for noteA to verify ttlWarning + FAILED_RETRY case
    const noteRev = (await f.store.revisions(noteA.id))[0]!
    const staleSwmTime = new Date(Date.now() - (86_400 - 1_200) * 1000).toISOString()
    await f.memoryStore.saveReceipt({
      revisionId: noteRev.id,
      nodeId: noteA.id,
      workspaceId: f.wsId,
      tier: 'swm',
      subgraph: `module/${f.modA.id}`,
      contentHash: 'sha256:note',
      dkgRef: 'swm://note',
      localState: 'written',
      deliveryState: 'QUEUED_FOR_PEER',
      peerSet: ['peer-east'],
      attempts: 1,
      nextAttemptAt: null,
      lastError: null,
      createdAt: staleSwmTime,
      updatedAt: staleSwmTime
    })

    // Restricted Module B entities (must NEVER leak to modAUser)
    const secretPageB = await f.store.create({
      type: 'page',
      workspaceId: f.wsId,
      projectId: f.proj2.id,
      moduleId: f.modB.id,
      key: 'secret/roadmap',
      title: 'Top Secret Beta Roadmap',
      body: 'Restricted B',
      status: 'published',
      createdBy: f.modBOnlyActor.id
    })
    const secretRevB = (await f.store.revisions(secretPageB.id))[0]!
    await f.memory.promoteToArchive({
      revisionId: secretRevB.id,
      nodeId: secretPageB.id,
      workspaceId: f.wsId,
      subgraph: `module/${f.modB.id}`,
      content: secretPageB.body
    })

    // 1. Admin fetches full graph -> all 15 entity types + telemetry + edges present
    const fullRes = await fetch(`${f.base}/api/v1/workspaces/${f.wsId}/graph?limit=500`, {
      headers: auth(f.tokens.alice)
    })
    expect(fullRes.status).toBe(200)
    const fullGraph = (await fullRes.json()) as WorkspaceGraphResponse

    const entityTypes = new Set(fullGraph.nodes.map((n) => n.entityType))
    expect([...entityTypes].sort()).toEqual([
      'actor',
      'decision',
      'document',
      'github_issue',
      'github_pull_request',
      'handoff',
      'knowledge_asset',
      'module',
      'note',
      'notebook',
      'notebook_source',
      'page',
      'peer',
      'task',
      'whiteboard'
    ])
    expect(fullGraph.nodes.find((n) => n.id === fileNode.id)).toBeUndefined()
    expect(fullGraph.nodes.filter((n) => n.id === wbA.node.id)).toHaveLength(1)

    const relations = new Set(fullGraph.edges.map((e) => e.relation))
    expect(relations).toContain('references')
    expect(relations).toContain('derived_from')
    expect(relations).toContain('assigned_to')
    expect(relations).toContain('depends_on')
    expect(relations).toContain('published_as_ka')
    expect(relations).toContain('replicated_to')
    expect(relations).toContain('implements')
    expect(relations).toContain('parent')

    const pageGraphNode = fullGraph.nodes.find((n) => n.id === pageA.id)!
    expect(pageGraphNode.telemetry.memoryTier).toBe('archive')
    expect(pageGraphNode.telemetry.deliveryState).toBe('DELIVERED_ACKED')
    expect(pageGraphNode.telemetry.archiveState).toBe('CONFIRMED')
    expect(pageGraphNode.telemetry.verifiedAckCount).toBe(1)
    expect(pageGraphNode.telemetry.expectedPeerCount).toBe(1)
    expect(pageGraphNode.telemetry.peerAcks[0]?.peerId).toBe('peer-east')

    const noteGraphNode = fullGraph.nodes.find((n) => n.id === noteA.id)!
    expect(noteGraphNode.telemetry.memoryTier).toBe('swm')
    expect(noteGraphNode.telemetry.ttlWarning).toBe(true)
    expect(noteGraphNode.telemetry.swmExpiresAt).toBeTruthy()
    expect(noteGraphNode.telemetry.swmTtlSecondsRemaining!).toBeGreaterThan(0)
    expect(noteGraphNode.telemetry.swmTtlSecondsRemaining!).toBeLessThanOrEqual(3600)
    expect(fullGraph.counts.ttlWarnings).toBeGreaterThanOrEqual(1)

    // 2. Strict RBAC isolation for Mod A user
    const scopedRes = await fetch(`${f.base}/api/v1/workspaces/${f.wsId}/graph`, {
      headers: auth(f.tokens.modA)
    })
    expect(scopedRes.status).toBe(200)
    const scopedGraph = (await scopedRes.json()) as WorkspaceGraphResponse
    const scopedIds = new Set(scopedGraph.nodes.map((n) => n.id))
    expect(scopedIds.has(pageA.id)).toBe(true)
    expect(scopedIds.has(secretPageB.id)).toBe(false)
    expect(scopedIds.has(f.modB.id)).toBe(false)
    expect(scopedIds.has(f.modBOnlyActor.id)).toBe(false)
    expect(scopedIds.has(`ka:${secretRevB.id}`)).toBe(false)
    for (const edge of scopedGraph.edges) {
      expect(scopedIds.has(edge.source)).toBe(true)
      expect(scopedIds.has(edge.target)).toBe(true)
    }

    // Requesting restricted rootNodeId -> 403 forbidden
    const forbiddenRoot = await fetch(
      `${f.base}/api/v1/workspaces/${f.wsId}/graph?rootNodeId=${secretPageB.id}`,
      { headers: auth(f.tokens.modA) }
    )
    expect(forbiddenRoot.status).toBe(403)

    // Unauthenticated & outsider -> 401 / 403
    expect((await fetch(`${f.base}/api/v1/workspaces/${f.wsId}/graph`)).status).toBe(401)
    expect(
      (await fetch(`${f.base}/api/v1/workspaces/${f.wsId}/graph`, { headers: auth(f.tokens.outsider) })).status
    ).toBe(403)

    // 3. Contextual subgraph traversal (depth=1 vs depth=2) & error cases (400, 404)
    const depth1Res = await fetch(
      `${f.base}/api/v1/workspaces/${f.wsId}/graph?rootNodeId=${ghPr.id}&depth=1`,
      { headers: auth(f.tokens.alice) }
    )
    expect(depth1Res.status).toBe(200)
    const depth1 = (await depth1Res.json()) as WorkspaceGraphResponse
    const depth1Ids = new Set(depth1.nodes.map((n) => n.id))
    expect(depth1Ids.has(ghPr.id)).toBe(true)
    expect(depth1Ids.has(ghIssue.id)).toBe(true)
    expect(depth1Ids.has(f.modA.id)).toBe(true)
    expect(depth1Ids.has(secretPageB.id)).toBe(false)

    for (const badQuery of [
      'depth=0',
      'depth=4',
      'depth=abc',
      'limit=0',
      'limit=501',
      'entityTypes=invalid_kind',
      'memoryTier=bogus',
      'deliveryState=bogus',
      'from=not-a-date',
      'from=2026-12-01T00:00:00Z&to=2026-01-01T00:00:00Z',
      'cursor=not-valid-base64'
    ]) {
      const badRes = await fetch(`${f.base}/api/v1/workspaces/${f.wsId}/graph?${badQuery}`, {
        headers: auth(f.tokens.alice)
      })
      expect(badRes.status).toBe(400)
    }

    const missingRoot = await fetch(
      `${f.base}/api/v1/workspaces/${f.wsId}/graph?rootNodeId=does-not-exist`,
      { headers: auth(f.tokens.alice) }
    )
    expect(missingRoot.status).toBe(404)

    // 4. Attribute filters (entityTypes, memoryTier, deliveryState, projectId, authorId, from/to, q)
    const filteredRes = await fetch(
      `${f.base}/api/v1/workspaces/${f.wsId}/graph?projectId=${f.proj1.id}&entityTypes=page&memoryTier=archive&deliveryState=DELIVERED_ACKED&authorId=${f.alice.id}&q=overview`,
      { headers: auth(f.tokens.alice) }
    )
    expect(filteredRes.status).toBe(200)
    const filteredGraph = (await filteredRes.json()) as WorkspaceGraphResponse
    expect(filteredGraph.nodes.map((n) => n.id)).toEqual([pageA.id])

    // 5. Cursor pagination & strict edge clipping
    const collectedIds: string[] = []
    let nextCursor: string | null = null
    let guard = 0
    do {
      const qs = new URLSearchParams({ limit: '4' })
      if (nextCursor) qs.set('cursor', nextCursor)
      const pageRes = await fetch(`${f.base}/api/v1/workspaces/${f.wsId}/graph?${qs.toString()}`, {
        headers: auth(f.tokens.alice)
      })
      expect(pageRes.status).toBe(200)
      const pageBody = (await pageRes.json()) as WorkspaceGraphResponse
      const pageIds = new Set(pageBody.nodes.map((n) => n.id))
      for (const edge of pageBody.edges) {
        expect(pageIds.has(edge.source)).toBe(true)
        expect(pageIds.has(edge.target)).toBe(true)
      }
      collectedIds.push(...pageBody.nodes.map((n) => n.id))
      nextCursor = pageBody.nextCursor
      guard += 1
      expect(guard).toBeLessThan(20)
    } while (nextCursor)

    expect(new Set(collectedIds).size).toBe(fullGraph.totalNodes)
    expect(collectedIds).toHaveLength(fullGraph.totalNodes)
  })

  it('streams RBAC-filtered live { type: "sync.telemetry", telemetry } WS frames on MemoryService and federation updates', async () => {
    const f = await setupGraphFixture()

    const pageA = await f.store.create({
      type: 'page',
      workspaceId: f.wsId,
      projectId: f.proj1.id,
      moduleId: f.modA.id,
      key: 'ws/live-a',
      title: 'Live Page A',
      body: 'Mod A live',
      status: 'draft',
      createdBy: f.alice.id
    })
    const pageB = await f.store.create({
      type: 'page',
      workspaceId: f.wsId,
      projectId: f.proj2.id,
      moduleId: f.modB.id,
      key: 'ws/live-b',
      title: 'Live Page B',
      body: 'Mod B restricted live',
      status: 'draft',
      createdBy: f.alice.id
    })

    // Connect admin WS + module-A-scoped WS
    const adminMessages: Array<{ type: string; telemetry?: Record<string, unknown> }> = []
    const modAMessages: Array<{ type: string; telemetry?: Record<string, unknown> }> = []
    let adminReady = false
    let modAReady = false

    const adminWs = new WebSocket(`${f.wsBase}?workspaceId=${f.wsId}`, ['opendkg-v1', `bearer.${f.tokens.alice}`])
    const modAWs = new WebSocket(`${f.wsBase}?workspaceId=${f.wsId}&moduleId=${f.modA.id}`, [
      'opendkg-v1',
      `bearer.${f.tokens.modA}`
    ])
    cleanups.push(async () => {
      adminWs.close()
      modAWs.close()
    })

    adminWs.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { type: string; telemetry?: Record<string, unknown> }
      if (msg.type === 'ready') adminReady = true
      adminMessages.push(msg)
    })
    modAWs.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { type: string; telemetry?: Record<string, unknown> }
      if (msg.type === 'ready') modAReady = true
      modAMessages.push(msg)
    })

    await waitFor(() => adminReady && modAReady)

    // Module B user connecting with moduleId=modB fails 1008 forbidden
    const modBUnauthorized = new WebSocket(`${f.wsBase}?workspaceId=${f.wsId}&moduleId=${f.modB.id}`, [
      'opendkg-v1',
      `bearer.${f.tokens.modA}`
    ])
    const closeCode = await new Promise<number>((resolve) => {
      modBUnauthorized.once('close', (code) => resolve(code))
    })
    expect(closeCode).toBe(1008)

    // Trigger MemoryService transitions for both Mod A and Mod B nodes
    const revA = (await f.store.revisions(pageA.id))[0]!
    const revB = (await f.store.revisions(pageB.id))[0]!
    await f.memory.putWM({
      revisionId: revA.id,
      nodeId: pageA.id,
      workspaceId: f.wsId,
      subgraph: `module/${f.modA.id}`,
      content: pageA.body
    })
    await f.memory.promoteToSWM(
      {
        revisionId: revA.id,
        nodeId: pageA.id,
        workspaceId: f.wsId,
        subgraph: `module/${f.modA.id}`,
        content: pageA.body
      },
      []
    )
    await f.memory.putWM({
      revisionId: revB.id,
      nodeId: pageB.id,
      workspaceId: f.wsId,
      subgraph: `module/${f.modB.id}`,
      content: pageB.body
    })
    await f.memory.promoteToArchive({
      revisionId: revB.id,
      nodeId: pageB.id,
      workspaceId: f.wsId,
      subgraph: `module/${f.modB.id}`,
      content: pageB.body
    })

    // Trigger federation signed push via HTTP (goes through proxied federationEngine).
    // The server runs with strict federation rules, which require an HTTPS relay on a public
    // address. 192.0.2.0/24 is reserved for documentation and is never routed; the relay itself
    // is stood in for at the fetch boundary below.
    const remoteIdentity = createFederationNodeIdentity('remote-peer-1')
    const relayUrl = 'https://192.0.2.10'
    const pinPeerRes = await fetch(`${f.base}/api/v1/federation/peers`, {
      method: 'POST',
      headers: auth(f.tokens.alice),
      body: JSON.stringify({
        workspaceId: f.wsId,
        peerId: remoteIdentity.nodeId,
        publicKey: remoteIdentity.signingPublicKeyPem,
        encryptionPublicKey: remoteIdentity.encryptionPublicKeyPem,
        relayUrl
      })
    })
    // Without a pinned key the signed push below is refused, so a failed pin must show here.
    expect(pinPeerRes.status).toBe(201)

    const remoteDb = openSqliteDatabase(':memory:')
    await migrate(remoteDb)
    cleanups.push(async () => {
      remoteDb.raw.close()
    })
    const remoteNodeStore = createNodeStore(remoteDb)
    const remoteFedStore = createFederationStore(remoteDb)
    const remoteIdentityStore = createIdentityStore(remoteDb)
    await remoteIdentityStore.createWorkspace({ slug: 'dup', name: 'Dup' })
    remoteDb.raw
      .prepare('UPDATE workspaces SET id = ?')
      .run(f.wsId)
    remoteDb.raw
      .prepare('INSERT INTO projects (id, workspace_id, slug, name, created_at) VALUES (?,?,?,?,?)')
      .run(f.proj1.id, f.wsId, 'core', 'Core', new Date().toISOString())
    remoteDb.raw
      .prepare('INSERT INTO modules (id, project_id, slug, name, description, created_at) VALUES (?,?,?,?,?,?)')
      .run(f.modA.id, f.proj1.id, 'mod-a', 'Module Alpha', '', new Date().toISOString())
    remoteDb.raw
      .prepare('INSERT INTO principals (id, kind, display_name, owner_principal_id, status, created_at) VALUES (?,?,?,?,?,?)')
      .run(f.alice.id, 'human', 'Alice', null, 'active', new Date().toISOString())

    const replicatedNode = await remoteNodeStore.create({
      type: 'page',
      workspaceId: f.wsId,
      projectId: f.proj1.id,
      moduleId: f.modA.id,
      key: 'fed/from-remote',
      title: 'Federated Mod A Page',
      body: 'Hello from remote peer',
      status: 'active',
      createdBy: f.alice.id
    })
    const remoteEngine = new FederationSyncEngine({
      identity: remoteIdentity,
      federation: remoteFedStore,
      nodeStore: remoteNodeStore
    })
    const bundle = await remoteEngine.buildDeltaBundle({
      workspaceId: f.wsId,
      nodeIds: [replicatedNode.id]
    })

    expect(verifyDeltaBundleSignature(bundle, remoteIdentity.signingPublicKeyPem)).toBe(true)

    const pushRes = await fetch(`${f.base}/api/v1/federation/sync/push`, {
      method: 'POST',
      headers: auth(f.tokens.alice),
      body: JSON.stringify({ bundle })
    })
    expect(pushRes.status).toBe(200)
    expect(((await pushRes.json()) as { appliedCount: number }).appliedCount).toBeGreaterThanOrEqual(1)

    // Queue + replay ACK via HTTP /federation/sync/push against a stand-in for the peer relay
    const realFetch = globalThis.fetch
    const relayRequests: Array<{ url: string; authorization: string | null }> = []
    const relaySpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      if (!url.startsWith(`${relayUrl}/`)) return realFetch(input, init)
      relayRequests.push({ url, authorization: new Headers(init?.headers).get('authorization') })
      const env = (
        JSON.parse(String(init?.body)) as {
          envelope: { bundleId: string; bundleDigest: string; workspaceId: string; lamportClock: number }
        }
      ).envelope
      const ack = signFederationAck(remoteIdentity, {
        ackVersion: 1,
        bundleId: env.bundleId,
        bundleDigest: env.bundleDigest,
        workspaceId: env.workspaceId,
        peerId: remoteIdentity.nodeId,
        peerPublicKey: remoteIdentity.signingPublicKeyPem,
        appliedCount: 1,
        conflictCount: 0,
        lamportClock: env.lamportClock,
        receivedAt: new Date().toISOString()
      })
      return new Response(JSON.stringify({ status: 'applied', ack }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    })
    cleanups.push(async () => relaySpy.mockRestore())

    const replayRes = await fetch(`${f.base}/api/v1/federation/sync/push`, {
      method: 'POST',
      headers: auth(f.tokens.alice),
      body: JSON.stringify({
        workspaceId: f.wsId,
        peerId: remoteIdentity.nodeId,
        nodeIds: [pageA.id]
      })
    })
    expect(replayRes.status).toBe(200)
    expect(((await replayRes.json()) as { replay: { delivered: number } }).replay.delivered).toBe(1)
    // Delivered once, to the pinned relay, without forwarding the caller's session token.
    expect(relayRequests).toEqual([{ url: `${relayUrl}/api/v1/federation/relay`, authorization: null }])

    await waitFor(() => {
      const adminTelemetry = adminMessages.filter((m) => m.type === 'sync.telemetry')
      return (
        adminTelemetry.some((m) => m.telemetry?.nodeId === pageA.id && m.telemetry?.kind === 'memory.swm_promoted') &&
        adminTelemetry.some((m) => m.telemetry?.nodeId === pageB.id && m.telemetry?.kind === 'memory.archive_confirmed') &&
        adminTelemetry.some(
          (m) => m.telemetry?.nodeId === replicatedNode.id && m.telemetry?.kind === 'federation.bundle_replicated'
        ) &&
        adminTelemetry.some((m) => m.telemetry?.kind === 'federation.bundle_acked')
      )
    })

    await waitFor(() => {
      const modATelemetry = modAMessages.filter((m) => m.type === 'sync.telemetry')
      return (
        modATelemetry.some((m) => m.telemetry?.nodeId === pageA.id && m.telemetry?.kind === 'memory.swm_promoted') &&
        modATelemetry.some(
          (m) => m.telemetry?.nodeId === replicatedNode.id && m.telemetry?.kind === 'federation.bundle_replicated'
        )
      )
    })

    // Small settle delay to ensure no Mod B telemetry leaks asynchronously to modAWs
    await new Promise((resolve) => setTimeout(resolve, 60))
    const modBLeaks = modAMessages.filter(
      (m) => m.type === 'sync.telemetry' && (m.telemetry?.nodeId === pageB.id || m.telemetry?.moduleId === f.modB.id)
    )
    expect(modBLeaks).toEqual([])
  })

  it('never leaks cross-module AuditEvent frames (replay, live broadcast, or topic subscribe) on module-scoped WS', async () => {
    const f = await setupGraphFixture()

    const prePageA = await f.store.create({
      type: 'page',
      workspaceId: f.wsId,
      projectId: f.proj1.id,
      moduleId: f.modA.id,
      key: 'ws-rbac/pre-a',
      title: 'Pre Page A',
      body: 'alpha replay',
      status: 'draft',
      createdBy: f.modAUser.id
    })
    const prePageB = await f.store.create({
      type: 'page',
      workspaceId: f.wsId,
      projectId: f.proj2.id,
      moduleId: f.modB.id,
      key: 'ws-rbac/pre-b',
      title: 'Pre Page B',
      body: 'secret beta replay',
      status: 'draft',
      createdBy: f.alice.id
    })

    const received: Array<{
      type: string
      topics?: string[]
      event?: { nodeId?: string | null; type?: string }
    }> = []
    let ready = false

    const modAWs = new WebSocket(`${f.wsBase}?workspaceId=${f.wsId}&moduleId=${f.modA.id}&since=0`, [
      'opendkg-v1',
      `bearer.${f.tokens.modA}`
    ])
    cleanups.push(async () => {
      modAWs.close()
    })
    modAWs.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as {
        type: string
        topics?: string[]
        event?: { nodeId?: string | null; type?: string }
      }
      if (msg.type === 'ready') ready = true
      received.push(msg)
    })

    await waitFor(() => ready)
    const replayEvents = received.filter((m) => m.type === 'event')
    expect(replayEvents.some((m) => m.event?.nodeId === prePageA.id)).toBe(true)
    expect(replayEvents.some((m) => m.event?.nodeId === prePageB.id)).toBe(false)

    // Dynamic topic subscribe to a modB node on a modA-scoped socket must refuse
    modAWs.send(JSON.stringify({ type: 'subscribe', topics: [`node:${prePageB.id}`] }))
    await waitFor(() => received.some((m) => m.type === 'subscribed'))
    expect(received.find((m) => m.type === 'subscribed')?.topics).toEqual([])

    // Live creation in modB via HTTP must not leak m.type === 'event' to modAWs; modA creation must arrive
    const liveBRes = await fetch(`${f.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(f.tokens.alice),
      body: JSON.stringify({
        workspaceId: f.wsId,
        projectId: f.proj2.id,
        moduleId: f.modB.id,
        type: 'page',
        key: 'ws-rbac/live-b',
        title: 'Live B',
        body: 'secret live beta',
        status: 'draft'
      })
    })
    expect(liveBRes.status).toBe(201)
    const liveB = (await liveBRes.json()) as { id: string }

    const liveARes = await fetch(`${f.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(f.tokens.modA),
      body: JSON.stringify({
        workspaceId: f.wsId,
        projectId: f.proj1.id,
        moduleId: f.modA.id,
        type: 'page',
        key: 'ws-rbac/live-a',
        title: 'Live A',
        body: 'visible live alpha',
        status: 'draft'
      })
    })
    expect(liveARes.status).toBe(201)
    const liveA = (await liveARes.json()) as { id: string }

    await waitFor(() => received.some((m) => m.type === 'event' && m.event?.nodeId === liveA.id))
    await new Promise((resolve) => setTimeout(resolve, 60))

    const allEventNodeIds = received.filter((m) => m.type === 'event').map((m) => m.event?.nodeId)
    expect(allEventNodeIds).not.toContain(prePageB.id)
    expect(allEventNodeIds).not.toContain(liveB.id)
  })

  it('uses per-revision manifest and acks for multi-revision knowledge_asset nodes', async () => {
    const f = await setupGraphFixture()
    const peerKp = generateKeyPairSync('ed25519')
    const peerPub = peerKp.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const peerPriv = peerKp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    await f.memoryStore.savePeer({
      id: 'peer-ka',
      workspaceId: f.wsId,
      displayName: 'KA Peer',
      publicKey: peerPub,
      status: 'active',
      createdAt: new Date().toISOString(),
      rotatedAt: null
    })

    const page = await f.store.create({
      type: 'page',
      workspaceId: f.wsId,
      projectId: f.proj1.id,
      moduleId: f.modA.id,
      key: 'ka/multi-rev',
      title: 'Multi Revision Page',
      body: 'rev1 body',
      status: 'published',
      createdBy: f.modAUser.id
    })
    const rev1 = (await f.store.revisions(page.id))[0]!
    const updated = await f.store.update({
      id: page.id,
      expectedVersion: page.version,
      authorPrincipalId: f.modAUser.id,
      patch: { body: 'rev2 body' }
    })
    const revs = await f.store.revisions(updated.id)
    const rev2 = revs.find((r) => r.id !== rev1.id)!

    const now = new Date().toISOString()
    const rev1Time = new Date(Date.now() - 10_000).toISOString()
    await f.memoryStore.saveReceipt({
      revisionId: rev1.id,
      nodeId: page.id,
      workspaceId: f.wsId,
      tier: 'archive',
      subgraph: `module/${f.modA.id}`,
      contentHash: 'sha256:rev1',
      dkgRef: 'ual:dkg:rev1',
      localState: 'written',
      deliveryState: 'DELIVERED_ACKED',
      peerSet: ['peer-ka'],
      attempts: 1,
      nextAttemptAt: null,
      lastError: null,
      createdAt: rev1Time,
      updatedAt: now
    })
    await f.memoryStore.saveReceipt({
      revisionId: rev2.id,
      nodeId: page.id,
      workspaceId: f.wsId,
      tier: 'wm',
      subgraph: `module/${f.modA.id}`,
      contentHash: 'sha256:rev2',
      dkgRef: null,
      localState: 'written',
      deliveryState: 'LOCAL_ONLY',
      peerSet: [],
      attempts: 0,
      nextAttemptAt: null,
      lastError: null,
      createdAt: now,
      updatedAt: now
    })
    await f.memoryStore.saveManifest({
      revisionId: rev1.id,
      nodeId: page.id,
      workspaceId: f.wsId,
      contentHash: 'sha256:rev1',
      state: 'CONFIRMED',
      dkgRef: 'ual:dkg:rev1',
      createdAt: rev1Time,
      confirmedAt: now
    })
    await f.memoryStore.saveManifest({
      revisionId: rev2.id,
      nodeId: page.id,
      workspaceId: f.wsId,
      contentHash: 'sha256:rev2',
      state: 'PENDING',
      dkgRef: null,
      createdAt: now,
      confirmedAt: null
    })
    const ackPayload = buildAckPayload({
      revisionId: rev1.id,
      contentHash: 'sha256:rev1',
      subgraph: `module/${f.modA.id}`,
      identity: { peerId: 'peer-ka', publicKeyPem: peerPub },
      receivedAt: now
    })
    const signedAck = signAck(
      { peerId: 'peer-ka', privateKeyPem: peerPriv, publicKeyPem: peerPub },
      ackPayload
    )
    await f.memoryStore.addAck({
      revisionId: rev1.id,
      peerId: 'peer-ka',
      contentHash: 'sha256:rev1',
      signature: signedAck.signature,
      receivedAt: now,
      verified: true
    })

    const res = await fetch(`${f.base}/api/v1/workspaces/${f.wsId}/graph?types=page,knowledge_asset`, {
      headers: auth(f.tokens.modA)
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as WorkspaceGraphResponse
    const ka1 = body.nodes.find((n) => n.id === `ka:${rev1.id}`)
    const ka2 = body.nodes.find((n) => n.id === `ka:${rev2.id}`)
    expect(ka1).toBeDefined()
    expect(ka2).toBeDefined()
    expect(ka1?.telemetry.archiveState).toBe('CONFIRMED')
    expect(ka1?.telemetry.dkgRef).toBe('ual:dkg:rev1')
    expect(ka1?.telemetry.verifiedAckCount).toBe(1)
    expect(ka2?.telemetry.archiveState).toBe('PENDING')
    expect(ka2?.telemetry.dkgRef).toBeNull()
    expect(ka2?.telemetry.verifiedAckCount).toBe(0)
  })
})
