// SPDX-License-Identifier: GPL-3.0-or-later
import { beforeAll, describe, expect, it } from 'vitest'
import {
  createFederationStore,
  createIdentityStore,
  createMemoryStore,
  createNodeStore,
  migrate,
  openSqliteDatabase
} from '@opendkg/db'
import {
  FakeDkgAdapter,
  FederationSyncEngine,
  MemoryService,
  assertSafeRelayTarget,
  computeBundleDigest,
  createFederationNodeIdentity,
  createHttpRelayTransport,
  isPrivateOrReservedIp,
  loadOrCreateFederationIdentity,
  nodeContentDigest,
  openRelayEnvelope,
  sealRelayEnvelope,
  signDeltaBundle,
  signFederationAck,
  verifyDeltaBundleSignature,
  verifyFederationAck,
  validateRelayUrl,
  type RelayTransport
} from '../src/index.js'

interface NodeClusterPeer {
  handle: ReturnType<typeof openSqliteDatabase>
  identity: ReturnType<typeof createFederationNodeIdentity>
  nodeStore: ReturnType<typeof createNodeStore>
  identityStore: ReturnType<typeof createIdentityStore>
  memoryStore: ReturnType<typeof createMemoryStore>
  memoryService: MemoryService
  adapter: FakeDkgAdapter
  federation: ReturnType<typeof createFederationStore>
  engine: FederationSyncEngine
}

async function createClusterPeer(
  nodeId: string,
  bootstrap: { workspaceId: string; projectId: string; moduleId: string; principalId: string }
): Promise<NodeClusterPeer> {
  const handle = openSqliteDatabase(':memory:')
  await migrate(handle)
  const identity = createFederationNodeIdentity(nodeId)
  const nodeStore = createNodeStore(handle)
  const identityStore = createIdentityStore(handle)
  const memoryStore = createMemoryStore(handle)
  const adapter = new FakeDkgAdapter()
  const memoryService = new MemoryService(memoryStore, adapter)
  const federation = createFederationStore(handle)

  // Seed shared workspace/project/module/principal IDs across federated peers
  const now = new Date().toISOString()
  handle.raw
    .prepare('INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)')
    .run(bootstrap.workspaceId, 'fed-ws', 'Federated Workspace', now)
  handle.raw
    .prepare('INSERT INTO projects (id, workspace_id, slug, name, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(bootstrap.projectId, bootstrap.workspaceId, 'core', 'Core', now)
  handle.raw
    .prepare('INSERT INTO modules (id, project_id, slug, name, description, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(bootstrap.moduleId, bootstrap.projectId, 'api', 'API', '', now)
  handle.raw
    .prepare('INSERT INTO principals (id, kind, display_name, owner_principal_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(bootstrap.principalId, 'human', 'Alice', null, 'active', now)

  const engine = new FederationSyncEngine({
    identity,
    federation,
    nodeStore,
    memoryStore,
    memoryService,
    retryBaseMs: 1
  })

  return {
    handle,
    identity,
    nodeStore,
    identityStore,
    memoryStore,
    memoryService,
    adapter,
    federation,
    engine
  }
}

async function pinPeers(a: NodeClusterPeer, b: NodeClusterPeer, workspaceId: string): Promise<void> {
  await a.federation.savePeer({
    workspaceId,
    peerId: b.identity.nodeId,
    displayName: b.identity.nodeId,
    publicKey: b.identity.signingPublicKeyPem,
    encryptionPublicKey: b.identity.encryptionPublicKeyPem,
    relayUrl: `memory://${b.identity.nodeId}`,
    mode: 'hybrid'
  })
  await b.federation.savePeer({
    workspaceId,
    peerId: a.identity.nodeId,
    displayName: a.identity.nodeId,
    publicKey: a.identity.signingPublicKeyPem,
    encryptionPublicKey: a.identity.encryptionPublicKeyPem,
    relayUrl: `memory://${a.identity.nodeId}`,
    mode: 'hybrid'
  })
}

describe('multi-node hybrid federation, E2EE relay, conflicts & archive recovery (#49)', () => {
  const scope = {
    workspaceId: 'ws-fed-1',
    projectId: 'prj-fed-1',
    moduleId: 'mod-fed-1',
    principalId: 'prn-alice'
  }

  beforeAll(() => {
    expect(scope.workspaceId).toBeTruthy()
  })

  it('seals and opens authenticated E2EE relay envelopes and rejects tampering or unpinned keys', async () => {
    const peerA = await createClusterPeer('node-a', scope)
    const peerB = await createClusterPeer('node-b', scope)
    const rogue = createFederationNodeIdentity('node-rogue')

    await peerA.nodeStore.create({
      type: 'page',
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      moduleId: scope.moduleId,
      key: 'e2ee/spec',
      title: 'Encrypted Spec',
      body: 'Confidential team context',
      status: 'active',
      createdBy: scope.principalId
    })

    const bundle = await peerA.engine.buildDeltaBundle({ workspaceId: scope.workspaceId })
    const envelope = sealRelayEnvelope({
      bundle,
      sender: peerA.identity,
      recipient: {
        peerId: peerB.identity.nodeId,
        encryptionPublicKeyPem: peerB.identity.encryptionPublicKeyPem
      }
    })

    const opened = openRelayEnvelope({
      envelope,
      recipientEncryptionPrivateKeyPem: peerB.identity.encryptionPrivateKeyPem,
      expectedSenderPublicKeyPem: peerA.identity.signingPublicKeyPem
    })
    expect(opened.bundleDigest).toBe(bundle.bundleDigest)
    expect(opened.nodes[0]!.node.title).toBe('Encrypted Spec')

    // Reject wrong pinned sender key
    expect(() =>
      openRelayEnvelope({
        envelope,
        recipientEncryptionPrivateKeyPem: peerB.identity.encryptionPrivateKeyPem,
        expectedSenderPublicKeyPem: rogue.signingPublicKeyPem
      })
    ).toThrow(/sender_key_mismatch/)

    // Reject tampered signature
    expect(() =>
      openRelayEnvelope({
        envelope: { ...envelope, signature: Buffer.from('bad-sig').toString('base64') },
        recipientEncryptionPrivateKeyPem: peerB.identity.encryptionPrivateKeyPem,
        expectedSenderPublicKeyPem: peerA.identity.signingPublicKeyPem
      })
    ).toThrow(/invalid_envelope_signature/)

    // Reject tampered ciphertext even if re-signed by rogue
    const rogueSigned = sealRelayEnvelope({
      bundle,
      sender: rogue,
      recipient: {
        peerId: peerB.identity.nodeId,
        encryptionPublicKeyPem: peerB.identity.encryptionPublicKeyPem
      }
    })
    expect(() =>
      openRelayEnvelope({
        envelope: rogueSigned,
        recipientEncryptionPrivateKeyPem: peerB.identity.encryptionPrivateKeyPem,
        expectedSenderPublicKeyPem: peerA.identity.signingPublicKeyPem
      })
    ).toThrow(/sender_key_mismatch/)

    peerA.handle.raw.close()
    peerB.handle.raw.close()
  })

  it('survives multi-node partition, replays queued SWM handoffs with Signed ACKs, and converges conflicts deterministically with zero data loss', async () => {
    const nodeA = await createClusterPeer('edge-local-a', scope)
    const nodeB = await createClusterPeer('central-self-b', scope)
    await pinPeers(nodeA, nodeB, scope.workspaceId)

    // 1. Create shared baseline page on Node A and replicate to Node B before partition
    const sharedPage = await nodeA.nodeStore.create({
      type: 'page',
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      moduleId: scope.moduleId,
      key: 'arch/sync-doc',
      title: 'Baseline Title',
      body: 'Baseline body',
      status: 'draft',
      createdBy: scope.principalId
    })

    const initQueue = await nodeA.engine.queueOutboundSync({
      workspaceId: scope.workspaceId,
      peerId: nodeB.identity.nodeId
    })
    const initReplay = await nodeA.engine.replayQueue({
      workspaceId: scope.workspaceId,
      peerId: nodeB.identity.nodeId,
      transport: async (_peer, env) => (await nodeB.engine.receiveRelayEnvelope(env)).ack
    })
    expect(initReplay.delivered).toBe(1)
    expect(initQueue.queueItem.bundleDigest).toBe(initReplay.acks[0]!.bundleDigest)
    expect((await nodeB.nodeStore.get(sharedPage.id))?.title).toBe('Baseline Title')

    // 2. Network partition begins: transport rejects connections
    let partitionActive = true
    const partitionedTransport: RelayTransport = async (_peer, env) => {
      if (partitionActive) {
        throw new Error('ECONNREFUSED: peer offline during partition')
      }
      const res = await nodeB.engine.receiveRelayEnvelope(env)
      return res.ack
    }

    // 2a. Node A creates an offline SWM handoff while partitioned
    const handoff = await nodeA.nodeStore.create({
      type: 'handoff',
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      moduleId: scope.moduleId,
      key: 'handoff/offline-swm-1',
      title: 'Offline SWM Handoff',
      body: 'Complete API review upon reconnect',
      status: 'sent',
      createdBy: scope.principalId,
      meta: {
        fromPrincipalId: scope.principalId,
        toPrincipalId: scope.principalId,
        summary: 'Prepared offline delta',
        blockers: [],
        nextSteps: ['Verify conflict resolution']
      }
    })

    // 2b. Concurrent conflicting edits on `sharedPage` with equal Lamport clock (v1 -> v2 on both!)
    const updatedA = await nodeA.nodeStore.update({
      id: sharedPage.id,
      expectedVersion: 1,
      authorPrincipalId: scope.principalId,
      patch: { title: 'Concurrent Edit Alpha', body: 'Body from Node A during partition' }
    })
    const updatedB = await nodeB.nodeStore.update({
      id: sharedPage.id,
      expectedVersion: 1,
      authorPrincipalId: scope.principalId,
      patch: { title: 'Concurrent Edit Beta', body: 'Body from Node B during partition' }
    })

    const digestA = nodeContentDigest(updatedA)
    const digestB = nodeContentDigest(updatedB)
    const expectedWinningTitle = digestA > digestB ? 'Concurrent Edit Alpha' : 'Concurrent Edit Beta'
    const expectedLosingTitle = digestA > digestB ? 'Concurrent Edit Beta' : 'Concurrent Edit Alpha'

    // Node A queues outbound delta (includes SWM handoff + conflicted page) while Node B is offline
    const queuedWhileOffline = await nodeA.engine.queueOutboundSync({
      workspaceId: scope.workspaceId,
      peerId: nodeB.identity.nodeId,
      kind: 'swm_handoff'
    })
    expect(queuedWhileOffline.queueItem.kind).toBe('swm_handoff')

    // Node B also queues its concurrent delta while partitioned
    const queuedFromB = await nodeB.engine.queueOutboundSync({
      workspaceId: scope.workspaceId,
      peerId: nodeA.identity.nodeId,
      sinceCursor: 0
    })
    expect(queuedFromB.bundle.bundleDigest).toBeTruthy()

    const failedAttempt = await nodeA.engine.replayQueue({
      workspaceId: scope.workspaceId,
      peerId: nodeB.identity.nodeId,
      transport: partitionedTransport
    })
    expect(failedAttempt.checked).toBe(1)
    expect(failedAttempt.retried).toBe(1)
    expect(failedAttempt.delivered).toBe(0)

    const queuedItemAfterFail = await nodeA.federation.getQueueItem(queuedWhileOffline.queueItem.id)
    expect(queuedItemAfterFail?.state).toBe('queued')
    expect(queuedItemAfterFail?.attempts).toBe(1)
    expect(queuedItemAfterFail?.lastError).toContain('ECONNREFUSED')

    // 3. Partition heals -> reconnect & replay offline queue + bidirectional sync
    partitionActive = false
    const reconnectReplay = await nodeA.engine.replayQueue({
      workspaceId: scope.workspaceId,
      peerId: nodeB.identity.nodeId,
      transport: partitionedTransport,
      now: new Date(Date.now() + 60_000)
    })
    expect(reconnectReplay.delivered).toBe(1)
    expect(reconnectReplay.acks).toHaveLength(1)
    const ack = reconnectReplay.acks[0]!
    expect(verifyFederationAck(ack, nodeB.identity.signingPublicKeyPem)).toBe(true)

    const ackedQueueItem = await nodeA.federation.getQueueItem(queuedWhileOffline.queueItem.id)
    expect(ackedQueueItem?.state).toBe('acked')
    expect(ackedQueueItem?.ackedAt).not.toBeNull()

    // Also deliver Node B's queued concurrent changes back to Node A
    const replayBtoA = await nodeB.engine.replayQueue({
      workspaceId: scope.workspaceId,
      peerId: nodeA.identity.nodeId,
      transport: async (_peer, env) => (await nodeA.engine.receiveRelayEnvelope(env)).ack
    })
    expect(replayBtoA.delivered).toBe(1)
    expect(verifyFederationAck(replayBtoA.acks[0]!, nodeA.identity.signingPublicKeyPem)).toBe(true)

    // 4. Verify SWM handoff delivered & both nodes converged deterministically
    const handoffOnB = await nodeB.nodeStore.get(handoff.id)
    expect(handoffOnB).not.toBeNull()
    expect(handoffOnB?.title).toBe('Offline SWM Handoff')

    const finalOnA = await nodeA.nodeStore.get(sharedPage.id)
    const finalOnB = await nodeB.nodeStore.get(sharedPage.id)
    expect(finalOnA?.title).toBe(expectedWinningTitle)
    expect(finalOnB?.title).toBe(expectedWinningTitle)

    // Zero silent data loss: BOTH nodes preserve the losing revision in node_revisions & federation_conflicts!
    const revsOnA = await nodeA.nodeStore.revisions(sharedPage.id)
    const revsOnB = await nodeB.nodeStore.revisions(sharedPage.id)
    expect(revsOnA.some((r) => (r.snapshot as { title?: string }).title === expectedLosingTitle)).toBe(true)
    expect(revsOnB.some((r) => (r.snapshot as { title?: string }).title === expectedLosingTitle)).toBe(true)
    expect((revsOnA[0]!.snapshot as { title?: string }).title).toBe(expectedWinningTitle)
    expect((revsOnB[0]!.snapshot as { title?: string }).title).toBe(expectedWinningTitle)

    const conflictsOnA = await nodeA.federation.listConflicts(scope.workspaceId, { nodeId: sharedPage.id })
    const conflictsOnB = await nodeB.federation.listConflicts(scope.workspaceId, { nodeId: sharedPage.id })
    expect(conflictsOnA.length).toBeGreaterThanOrEqual(1)
    expect(conflictsOnB.length).toBeGreaterThanOrEqual(1)
    expect((conflictsOnA[0]!.losingSnapshot as { title?: string }).title).toBe(expectedLosingTitle)
    expect((conflictsOnB[0]!.losingSnapshot as { title?: string }).title).toBe(expectedLosingTitle)

    // 5. Idempotency: re-applying the same bundle returns duplicate and creates no extra conflicts
    const dupResult = await nodeB.engine.receiveRelayEnvelope(queuedWhileOffline.envelope)
    expect(dupResult.status).toBe('duplicate')
    expect((await nodeB.federation.listConflicts(scope.workspaceId, { nodeId: sharedPage.id })).length).toBe(
      conflictsOnB.length
    )

    nodeA.handle.raw.close()
    nodeB.handle.raw.close()
  })

  it('rejects forged or invalid ACKs during queue replay and supports Persistent Archive re-sync on peer recovery', async () => {
    const nodeA = await createClusterPeer('node-archive-src', scope)
    const nodeC = await createClusterPeer('node-recovering', scope)
    await pinPeers(nodeA, nodeC, scope.workspaceId)

    const page = await nodeA.nodeStore.create({
      type: 'page',
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      moduleId: scope.moduleId,
      key: 'archive/recovery-doc',
      title: 'Archived Knowledge',
      body: 'Permanent knowledge asset',
      status: 'published',
      createdBy: scope.principalId
    })
    const rev = (await nodeA.nodeStore.revisions(page.id))[0]!
    await nodeA.memoryService.putWM({
      revisionId: rev.id,
      nodeId: page.id,
      workspaceId: scope.workspaceId,
      subgraph: `module/${scope.moduleId}`,
      content: page.body
    })
    const manifest = await nodeA.memoryService.promoteToArchive({
      revisionId: rev.id,
      nodeId: page.id,
      workspaceId: scope.workspaceId,
      subgraph: `module/${scope.moduleId}`,
      content: page.body
    })
    expect(manifest.state).toBe('CONFIRMED')

    const publishedNode = await nodeA.nodeStore.update({
      id: page.id,
      expectedVersion: 1,
      authorPrincipalId: scope.principalId,
      patch: { dkgRef: manifest.dkgRef! }
    })

    // First test forged ACK rejection
    const rogue = createFederationNodeIdentity('rogue-node')
    await nodeA.engine.queueOutboundSync({
      workspaceId: scope.workspaceId,
      peerId: nodeC.identity.nodeId,
      archiveResync: true
    })
    const forgedReplay = await nodeA.engine.replayQueue({
      workspaceId: scope.workspaceId,
      peerId: nodeC.identity.nodeId,
      transport: async (_peer, env) => {
        const legitimate = await nodeC.engine.receiveRelayEnvelope(env)
        return { ...legitimate.ack, peerPublicKey: rogue.signingPublicKeyPem }
      }
    })
    expect(forgedReplay.retried).toBe(1)
    expect(forgedReplay.delivered).toBe(0)

    // Now test legitimate Persistent Archive re-sync on peer recovery
    const recovered = await nodeA.engine.recoverPeerFromArchive({
      workspaceId: scope.workspaceId,
      peerId: nodeC.identity.nodeId,
      transport: async (_peer, env) => (await nodeC.engine.receiveRelayEnvelope(env)).ack
    })
    expect(recovered.bundle.archiveResync).toBe(true)
    expect(recovered.replay?.delivered).toBeGreaterThanOrEqual(1)

    const nodeOnC = await nodeC.nodeStore.get(publishedNode.id)
    expect(nodeOnC?.dkgRef).toBe(manifest.dkgRef)
    const manifestOnC = await nodeC.memoryStore.getManifest(rev.id)
    expect(manifestOnC?.state).toBe('CONFIRMED')
    expect(manifestOnC?.dkgRef).toBe(manifest.dkgRef)

    nodeA.handle.raw.close()
    nodeC.handle.raw.close()
  })

  it('enforces Ed25519 bundle signatures, cross-workspace isolation, SSRF relay validation, and persistent identities (#105)', async () => {
    const scopeA = { ...scope, workspaceId: 'ws-sec-a', projectId: 'prj-sec-a', moduleId: 'mod-sec-a' }
    const nodeA = await createClusterPeer('sec-node-a', scopeA)
    const nodeB = await createClusterPeer('sec-node-b', scopeA)
    await pinPeers(nodeA, nodeB, scopeA.workspaceId)

    // 1. Persisted node identity survives restarts (plaintext + AES-GCM encrypted)
    const idFirst = await loadOrCreateFederationIdentity({
      federation: nodeA.federation,
      nodeId: 'persisted-node-a',
      keySecret: 'top-secret-passphrase'
    })
    const storedRow = await nodeA.federation.getNodeIdentity()
    expect(storedRow?.encrypted).toBe(true)
    expect(storedRow?.ed25519PrivateKey).toMatch(/^enc:v1:/)
    await expect(
      loadOrCreateFederationIdentity({ federation: nodeA.federation, nodeId: 'persisted-node-a' })
    ).rejects.toThrow(/federation_key_secret_required/)

    const idReloaded = await loadOrCreateFederationIdentity({
      federation: nodeA.federation,
      nodeId: 'persisted-node-a',
      keySecret: 'top-secret-passphrase'
    })
    expect(idReloaded).toEqual(idFirst)

    // 2. Signed bundle verification + rejection of unsigned / forged / unpinned bundles
    const pageA = await nodeA.nodeStore.create({
      type: 'page',
      workspaceId: scopeA.workspaceId,
      projectId: scopeA.projectId,
      moduleId: scopeA.moduleId,
      key: 'sec/page',
      title: 'Signed Page',
      body: 'Verified content',
      status: 'draft',
      createdBy: scopeA.principalId
    })
    const signedBundle = await nodeA.engine.buildDeltaBundle({ workspaceId: scopeA.workspaceId })
    expect(signedBundle.bundleSignature).toBeTruthy()
    expect(verifyDeltaBundleSignature(signedBundle, nodeA.identity.signingPublicKeyPem)).toBe(true)

    const { bundleSignature: _stripped, ...unsignedBundle } = signedBundle
    await expect(nodeB.engine.applyDeltaBundle({ bundle: unsignedBundle })).rejects.toThrow(/unsigned_delta_bundle/)

    await expect(
      nodeB.engine.applyDeltaBundle({ bundle: { ...signedBundle, bundleSignature: Buffer.from('bad').toString('base64') } })
    ).rejects.toThrow(/invalid_bundle_signature/)

    const applied = await nodeB.engine.applyDeltaBundle({ bundle: signedBundle })
    expect(applied.status).toBe('applied')
    expect((await nodeB.nodeStore.get(pageA.id))?.title).toBe('Signed Page')

    // 3. SSRF & Relay URL checks
    expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true)
    expect(isPrivateOrReservedIp('10.1.2.3')).toBe(true)
    expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true)
    expect(isPrivateOrReservedIp('172.16.0.5')).toBe(true)
    expect(isPrivateOrReservedIp('192.168.1.10')).toBe(true)
    expect(isPrivateOrReservedIp('::1')).toBe(true)
    expect(isPrivateOrReservedIp('::ffff:127.0.0.1')).toBe(true)
    expect(isPrivateOrReservedIp('fc00::1')).toBe(true)
    expect(isPrivateOrReservedIp('fe80::1')).toBe(true)
    expect(isPrivateOrReservedIp('2002::1')).toBe(true)
    expect(isPrivateOrReservedIp('100::1')).toBe(true)
    expect(isPrivateOrReservedIp('64:ff9b:1::1')).toBe(true)
    expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false)

    expect(() => validateRelayUrl('http://relay.example.com')).toThrow(/insecure_relay_url/)
    expect(() => validateRelayUrl('https://user:pass@relay.example.com')).toThrow(/credentials/)
    expect(() => validateRelayUrl('https://localhost:8443')).toThrow(/ssrf_blocked_relay_target/)
    expect(() => validateRelayUrl('https://169.254.169.254/latest')).toThrow(/ssrf_blocked_relay_target/)
    expect(() => validateRelayUrl('https://[::ffff:127.0.0.1]:3929')).toThrow(/ssrf_blocked_relay_target/)
    expect(() => validateRelayUrl('https://relay.example.com/custom-path')).toThrow(/invalid_relay_url/)
    expect(() => validateRelayUrl('https://relay.example.com?token=leak')).toThrow(/invalid_relay_url/)
    expect(() => validateRelayUrl('https://relay.example.com#frag')).toThrow(/invalid_relay_url/)
    expect(validateRelayUrl('https://relay.example.com:8443').toString()).toContain('https://relay.example.com:8443')

    // Signed cross-workspace projectId/moduleId injection & manifest collision reject BEFORE DB mutations
    const scopeB = { ...scope, workspaceId: 'ws-sec-b', projectId: 'prj-sec-b', moduleId: 'mod-sec-b' }
    const nodeWsB = await createClusterPeer('sec-node-c', scopeB)
    await nodeWsB.federation.savePeer({
      workspaceId: scopeB.workspaceId,
      peerId: nodeA.identity.nodeId,
      displayName: 'Node A',
      publicKey: nodeA.identity.signingPublicKeyPem,
      encryptionPublicKey: nodeA.identity.encryptionPublicKeyPem,
      relayUrl: `memory://${nodeA.identity.nodeId}`,
      mode: 'hybrid'
    })

    // Seed workspace A's project/module on the same DB so cross-workspace projectId/moduleId refs fail by workspace ownership, not missing FK
    const nowIso = new Date().toISOString()
    nodeWsB.handle.raw
      .prepare('INSERT INTO workspaces (id, slug, name, created_at) VALUES (?,?,?,?)')
      .run(scopeA.workspaceId, 'ws-sec-a', 'Sec A', nowIso)
    nodeWsB.handle.raw
      .prepare('INSERT INTO projects (id, workspace_id, slug, name, created_at) VALUES (?,?,?,?,?)')
      .run(scopeA.projectId, scopeA.workspaceId, 'prj-sec-a', 'Proj Sec A', nowIso)
    nodeWsB.handle.raw
      .prepare('INSERT INTO modules (id, project_id, slug, name, description, created_at) VALUES (?,?,?,?,?,?)')
      .run(scopeA.moduleId, scopeA.projectId, 'mod-sec-a', 'Mod Sec A', '', nowIso)

    const victimRevA = (await nodeA.nodeStore.revisions(pageA.id))[0]!
    await nodeWsB.memoryStore.saveManifest({
      revisionId: victimRevA.id,
      nodeId: pageA.id,
      workspaceId: scopeA.workspaceId,
      contentHash: 'sha256:x',
      state: 'CONFIRMED',
      dkgRef: 'ual://orig',
      createdAt: nowIso,
      confirmedAt: nowIso
    })

    const crossProjPayload = {
      bundleVersion: 1 as const,
      bundleId: 'bnd-cross-proj',
      workspaceId: scopeB.workspaceId,
      sourcePeerId: nodeA.identity.nodeId,
      lamportClock: 9,
      sinceCursor: 0,
      toCursor: 9,
      createdAt: new Date().toISOString(),
      archiveResync: false,
      principals: [],
      projects: [],
      modules: [],
      nodes: [
        {
          node: {
            ...pageA,
            id: 'injected-cross-proj-node',
            workspaceId: scopeB.workspaceId,
            projectId: scopeA.projectId,
            moduleId: scopeA.moduleId,
            key: 'injected/cross'
          },
          revisions: [],
          lamportClock: 9,
          contentDigest: 'sha256:0'
        }
      ],
      links: [],
      archiveManifests: [],
      bundleDigest: ''
    }
    const { bundleDigest: _cd, ...crossProjNoDigest } = crossProjPayload
    const crossProjBase = { ...crossProjNoDigest, bundleDigest: computeBundleDigest(crossProjNoDigest) }
    const crossProjSigned = {
      ...crossProjBase,
      bundleSignature: signDeltaBundle(crossProjBase, nodeA.identity.signingPrivateKeyPem)
    }
    await expect(nodeWsB.engine.applyDeltaBundle({ bundle: crossProjSigned })).rejects.toThrow(
      /cross_workspace_node_collision/
    )
    expect(await nodeWsB.nodeStore.get('injected-cross-proj-node')).toBeNull()

    // Colliding archive_manifests.revision_id pre-check prevents partial apply of valid nodes in the same bundle
    const validForBPayload = {
      bundleVersion: 1 as const,
      bundleId: 'bnd-partial-manifest',
      workspaceId: scopeB.workspaceId,
      sourcePeerId: nodeA.identity.nodeId,
      lamportClock: 10,
      sinceCursor: 0,
      toCursor: 10,
      createdAt: new Date().toISOString(),
      archiveResync: false,
      principals: [],
      projects: [],
      modules: [],
      nodes: [
        {
          node: {
            ...pageA,
            id: 'partial-apply-victim-node',
            workspaceId: scopeB.workspaceId,
            projectId: scopeB.projectId,
            moduleId: scopeB.moduleId,
            key: 'partial/victim'
          },
          revisions: [],
          lamportClock: 10,
          contentDigest: 'sha256:0'
        }
      ],
      links: [],
      archiveManifests: [
        {
          revisionId: victimRevA.id,
          nodeId: pageA.id,
          workspaceId: scopeB.workspaceId,
          contentHash: 'sha256:x',
          state: 'CONFIRMED' as const,
          dkgRef: 'ual://forged',
          createdAt: new Date().toISOString(),
          confirmedAt: new Date().toISOString()
        }
      ],
      bundleDigest: ''
    }
    const { bundleDigest: _md, ...partialNoDigest } = validForBPayload
    const partialBase = { ...partialNoDigest, bundleDigest: computeBundleDigest(partialNoDigest) }
    const partialSigned = {
      ...partialBase,
      bundleSignature: signDeltaBundle(partialBase, nodeA.identity.signingPrivateKeyPem)
    }
    await expect(nodeWsB.engine.applyDeltaBundle({ bundle: partialSigned })).rejects.toThrow(
      /cross_workspace_manifest_rejected/
    )
    expect(await nodeWsB.nodeStore.get('partial-apply-victim-node')).toBeNull()
    nodeWsB.handle.raw.close()

    // Relay token host allowlist + AbortSignal checks
    const capturedAuthHeaders: Array<{ url: string; auth?: string; hasSignal: boolean }> = []
    const tokenFetch: typeof fetch = (async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      capturedAuthHeaders.push({
        url: String(input),
        auth: headers.authorization,
        hasSignal: Boolean(init?.signal)
      })
      return new Response(
        JSON.stringify({
          ack: signFederationAck(nodeB.identity, {
            ackVersion: 1,
            bundleId: signedBundle.bundleId,
            bundleDigest: signedBundle.bundleDigest,
            workspaceId: scopeA.workspaceId,
            peerId: nodeB.identity.nodeId,
            peerPublicKey: nodeB.identity.signingPublicKeyPem,
            appliedCount: 1,
            conflictCount: 0,
            lamportClock: 1,
            receivedAt: new Date().toISOString()
          })
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }) as typeof fetch

    const dummyEnv = sealRelayEnvelope({
      bundle: signedBundle,
      sender: nodeA.identity,
      recipient: { peerId: nodeB.identity.nodeId, encryptionPublicKeyPem: nodeB.identity.encryptionPublicKeyPem }
    })
    const basePeer = {
      id: 'p-token',
      workspaceId: scopeA.workspaceId,
      peerId: nodeB.identity.nodeId,
      displayName: 'B',
      publicKey: nodeB.identity.signingPublicKeyPem,
      encryptionPublicKey: nodeB.identity.encryptionPublicKeyPem,
      mode: 'hybrid' as const,
      status: 'active' as const,
      syncCursor: 0,
      lastBundleDigest: null,
      lastSyncedAt: null,
      createdAt: '',
      updatedAt: '',
      rotatedAt: null
    }
    const baseQueue = {
      id: 'q-token',
      workspaceId: scopeA.workspaceId,
      peerId: nodeB.identity.nodeId,
      bundleId: signedBundle.bundleId,
      bundleDigest: signedBundle.bundleDigest,
      kind: 'delta_bundle' as const,
      envelope: {},
      lamportClock: 1,
      state: 'queued' as const,
      attempts: 0,
      nextAttemptAt: null,
      lastError: null,
      ack: null,
      ackedAt: null,
      createdAt: '',
      updatedAt: ''
    }

    const scopedTransport = createHttpRelayTransport({
      relayToken: 'global-secret-token',
      allowedTokenHosts: ['trusted-peer.example.com'],
      fetchImpl: tokenFetch,
      lookup: async () => [{ address: '93.184.216.34', family: 4 }]
    })
    await scopedTransport({ ...basePeer, relayUrl: 'https://attacker.example.com' }, dummyEnv, baseQueue)
    await scopedTransport({ ...basePeer, relayUrl: 'https://trusted-peer.example.com' }, dummyEnv, baseQueue)
    expect(capturedAuthHeaders).toEqual([
      { url: 'https://attacker.example.com/api/v1/federation/relay', auth: undefined, hasSignal: true },
      {
        url: 'https://trusted-peer.example.com/api/v1/federation/relay',
        auth: 'Bearer global-secret-token',
        hasSignal: true
      }
    ])

    await expect(
      assertSafeRelayTarget('https://rebind.example.com', {
        lookup: async () => [{ address: '10.0.0.5', family: 4 }]
      })
    ).rejects.toThrow(/ssrf_blocked_relay_target/)

    const fetchMock = async () => {
      throw new Error('fetch should not be called on SSRF URL')
    }
    const safeTransport = createHttpRelayTransport({
      relayToken: 'dedicated-relay-token',
      fetchImpl: fetchMock as unknown as typeof fetch,
      lookup: async () => [{ address: '192.168.10.20', family: 4 }]
    })
    const dummyEnvelope = sealRelayEnvelope({
      bundle: signedBundle,
      sender: nodeA.identity,
      recipient: { peerId: nodeB.identity.nodeId, encryptionPublicKeyPem: nodeB.identity.encryptionPublicKeyPem }
    })
    await expect(
      safeTransport(
        {
          id: 'p1',
          workspaceId: scopeA.workspaceId,
          peerId: nodeB.identity.nodeId,
          displayName: 'B',
          publicKey: nodeB.identity.signingPublicKeyPem,
          encryptionPublicKey: nodeB.identity.encryptionPublicKeyPem,
          relayUrl: 'https://internal.example.com',
          mode: 'hybrid',
          status: 'active',
          syncCursor: 0,
          lastBundleDigest: null,
          lastSyncedAt: null,
          createdAt: '',
          updatedAt: '',
          rotatedAt: null
        },
        dummyEnvelope,
        {
          id: 'q1',
          workspaceId: scopeA.workspaceId,
          peerId: nodeB.identity.nodeId,
          bundleId: signedBundle.bundleId,
          bundleDigest: signedBundle.bundleDigest,
          kind: 'delta_bundle',
          envelope: {},
          lamportClock: 1,
          state: 'queued',
          attempts: 0,
          nextAttemptAt: null,
          lastError: null,
          ack: null,
          ackedAt: null,
          createdAt: '',
          updatedAt: ''
        }
      )
    ).rejects.toThrow(/ssrf_blocked_relay_target/)

    nodeA.handle.raw.close()
    nodeB.handle.raw.close()
  })
})
