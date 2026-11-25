import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@opendkg/core'
import { createMemoryStore, migrate, openSqliteDatabase, type MemoryStore } from '@opendkg/db'
import {
  FakeDkgAdapter,
  MemoryService,
  createPeerIdentity,
  signAck,
  verifyAck,
  type PeerIdentity
} from '../src/index.js'

const handle = openSqliteDatabase(':memory:')
let workspaceId: string
let memory: MemoryStore
let adapter: FakeDkgAdapter
let service: MemoryService
let peerA: PeerIdentity
let peerB: PeerIdentity

const CONTENT = '# Deployment\n\nUse the blue-green procedure.'
const revisionId = 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

beforeAll(async () => {
  await migrate(handle)
})

beforeEach(async () => {
  handle.raw.exec('DELETE FROM peer_acks; DELETE FROM memory_receipts; DELETE FROM archive_manifests; DELETE FROM peers; DELETE FROM workspaces;')
  workspaceId = uuidv7()
  handle.raw
    .prepare('INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)')
    .run(workspaceId, `ws-${workspaceId.slice(0, 6)}`, 'Test', new Date().toISOString())

  memory = createMemoryStore(handle)
  adapter = new FakeDkgAdapter()
  service = new MemoryService(memory, adapter, { maxAttempts: 3, retryBaseMs: 10 })

  peerA = createPeerIdentity('peer-a')
  peerB = createPeerIdentity('peer-b')
  for (const identity of [peerA, peerB]) {
    await memory.savePeer({
      id: identity.peerId,
      workspaceId,
      displayName: identity.peerId,
      publicKey: identity.publicKeyPem,
      status: 'active',
      createdAt: new Date().toISOString(),
      rotatedAt: null
    })
  }
})

const ref = () => ({
  revisionId,
  nodeId: 'node-1',
  workspaceId,
  subgraph: 'module/core-api',
  content: CONTENT
})

const signedAck = (identity: PeerIdentity, receipt: { revisionId: string; contentHash: string; subgraph: string }) =>
  signAck(identity, service.buildAck(receipt, identity))

describe('memory service', () => {
  it('keeps a working-memory write local', async () => {
    const receipt = await service.putWM(ref())
    expect(receipt.tier).toBe('wm')
    expect(receipt.deliveryState).toBe('LOCAL_ONLY')
    expect(receipt.dkgRef).toContain('wm://')
    expect(adapter.working.get(revisionId)).toBe(CONTENT)
  })

  it('queues a shared revision and only delivers it after every acknowledgement', async () => {
    await service.putWM(ref())
    const shared = await service.promoteToSWM(ref(), [peerA.peerId, peerB.peerId])
    expect(shared.deliveryState).toBe('QUEUED_FOR_PEER')
    expect((await service.verify(revisionId)).fidelity).toBe('confirmed')

    const first = await service.ingestAck(signedAck(peerA, shared))
    expect(first.status).toBe('accepted')
    expect(first.status === 'accepted' && first.receipt.deliveryState).toBe('QUEUED_FOR_PEER')

    const second = await service.ingestAck(signedAck(peerB, shared))
    expect(second.status).toBe('accepted')
    expect(second.status === 'accepted' && second.receipt.deliveryState).toBe('DELIVERED_ACKED')
    expect((await memory.listAcks(revisionId))).toHaveLength(2)
  })

  it('counts a repeated acknowledgement once', async () => {
    await service.putWM(ref())
    const shared = await service.promoteToSWM(ref(), [peerA.peerId])
    await service.ingestAck(signedAck(peerA, shared))
    const again = await service.ingestAck(signedAck(peerA, shared))
    expect(again.status).toBe('duplicate')
    expect(await memory.listAcks(revisionId)).toHaveLength(1)
  })

  it('rejects a tampered acknowledgement', async () => {
    await service.putWM(ref())
    const shared = await service.promoteToSWM(ref(), [peerA.peerId])
    const valid = signedAck(peerA, shared)
    const tampered = { ...valid, contentHash: `sha256:${'f'.repeat(64)}` }

    expect(verifyAck(tampered)).toBe(false)
    const result = await service.ingestAck(tampered)
    expect(result.status).toBe('rejected')
    expect(result.status === 'rejected' && result.reason).toBe('bad_signature')
    expect((await service.delivery(revisionId))!.deliveryState).toBe('QUEUED_FOR_PEER')
  })

  it('rejects an unknown peer and a substituted key', async () => {
    await service.putWM(ref())
    const shared = await service.promoteToSWM(ref(), [peerA.peerId])

    const unknown = signAck(peerB, service.buildAck(shared, { peerId: 'peer-ghost', publicKeyPem: peerB.publicKeyPem }))
    expect((await service.ingestAck(unknown)).status).toBe('rejected')

    const substituted = signAck(peerB, service.buildAck(shared, { peerId: peerA.peerId, publicKeyPem: peerB.publicKeyPem }))
    const result = await service.ingestAck(substituted)
    expect(result.status === 'rejected' && result.reason).toBe('key_mismatch')
  })

  it('rejects an acknowledgement for different content', async () => {
    await service.putWM(ref())
    const shared = await service.promoteToSWM(ref(), [peerA.peerId])

    const wrong = signAck(
      peerA,
      service.buildAck(
        { ...shared, contentHash: `sha256:${'a'.repeat(64)}` },
        peerA
      )
    )
    const result = await service.ingestAck(wrong)
    expect(result.status === 'rejected' && result.reason).toBe('content_mismatch')
  })

  it('marks delivery as failed after the retry budget is spent', async () => {
    await service.putWM(ref())
    adapter.failShareTimes = 10

    let receipt = await service.promoteToSWM(ref(), [peerA.peerId])
    expect(receipt.deliveryState).toBe('QUEUED_FOR_PEER')
    expect(receipt.attempts).toBe(1)
    expect(receipt.nextAttemptAt).not.toBeNull()

    receipt = await service.promoteToSWM(ref(), [peerA.peerId])
    receipt = await service.promoteToSWM(ref(), [peerA.peerId])

    expect(receipt.attempts).toBe(3)
    expect(receipt.deliveryState).toBe('FAILED_RETRY')
    expect(receipt.localState).toBe('failed')
    expect(receipt.lastError).toContain('swm/share failed')
  })

  it('recovers the full revision from the archive after SWM expires', async () => {
    await service.putWM(ref())
    const shared = await service.promoteToSWM(ref(), [peerA.peerId])
    await service.ingestAck(signedAck(peerA, shared))

    const manifest = await service.promoteToArchive(ref())
    expect(manifest.state).toBe('CONFIRMED')
    expect(manifest.dkgRef).toContain('ual://')

    adapter.expireSharedMemory()
    expect((await service.verify(revisionId)).fidelity).toBe('missing')

    const restored = await service.rehydrateFromArchive(revisionId)
    expect(restored.fidelity).toBe('restored')
    expect(restored.hashMatches).toBe(true)
    expect(restored.content).toBe(CONTENT)
  })

  it('leaves a failed archive promotion visible as pending', async () => {
    await service.putWM(ref())
    adapter.failArchiveTimes = 1

    const manifest = await service.promoteToArchive(ref())
    expect(manifest.state).toBe('PENDING')
    expect(manifest.dkgRef).toBeNull()
    expect(await memory.getManifest(revisionId)).toMatchObject({ state: 'PENDING' })
    expect((await service.rehydrateFromArchive(revisionId)).fidelity).toBe('missing')
  })
})
