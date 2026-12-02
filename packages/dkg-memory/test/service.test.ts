// SPDX-License-Identifier: GPL-3.0-or-later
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
    expect(adapter.shared.get(revisionId)).toBe(CONTENT)
    expect((await service.delivery(revisionId))?.tier).toBe('swm')
    expect((await service.delivery(revisionId))?.localState).toBe('written')
    expect((await service.verify(revisionId)).fidelity).toBe('confirmed')
  })

  it('persists a failed archive promotion as FAILED and records lastError on receipt', async () => {
    await service.putWM(ref())
    adapter.failArchiveTimes = 1

    const manifest = await service.promoteToArchive(ref())
    expect(manifest.state).toBe('FAILED')
    expect(manifest.dkgRef).toBeNull()
    expect(await memory.getManifest(revisionId)).toMatchObject({ state: 'FAILED' })
    expect((await service.delivery(revisionId))?.lastError).toContain('archive unavailable')
    expect((await service.rehydrateFromArchive(revisionId)).fidelity).toBe('missing')
  })

  it('retries due pending deliveries and expires stale un-ACKed deliveries', async () => {
    await service.putWM(ref())
    adapter.failShareTimes = 1

    const initial = await service.promoteToSWM(ref(), [peerA.peerId])
    expect(initial.attempts).toBe(1)
    expect(initial.nextAttemptAt).not.toBeNull()

    // Not due yet
    const tooEarly = await service.retryPendingDeliveries(workspaceId, new Date(Date.now() - 1_000))
    expect(tooEarly.retried).toBe(0)

    // Due now -> succeeds and clears nextAttemptAt
    const future = new Date(Date.now() + 60_000)
    const retried = await service.retryPendingDeliveries(workspaceId, future)
    expect(retried).toMatchObject({ checked: 1, retried: 1, succeeded: 1, failed: 0 })
    const queued = await service.delivery(revisionId)
    expect(queued?.deliveryState).toBe('QUEUED_FOR_PEER')
    expect(queued?.localState).toBe('written')
    expect(queued?.nextAttemptAt).toBeNull()

    // Stale un-ACKed delivery past ackTimeoutMs (default 300s) expires to FAILED_RETRY
    const expired = await service.retryPendingDeliveries(workspaceId, new Date(Date.now() + 10 * 60_000))
    expect(expired.expired).toBe(1)
    const afterExpiry = await service.delivery(revisionId)
    expect(afterExpiry?.deliveryState).toBe('FAILED_RETRY')
    expect(afterExpiry?.lastError).toBe('ack_timeout')
  })

  it('recovers expired SWM assets automatically via recoverExpiredSwm', async () => {
    await service.putWM(ref())
    await service.promoteToSWM(ref(), [peerA.peerId])
    await service.promoteToArchive(ref())

    adapter.expireSharedMemory()
    expect((await service.verify(revisionId)).fidelity).toBe('missing')

    const summary = await service.recoverExpiredSwm(workspaceId)
    expect(summary).toEqual({ checked: 1, restored: 1, partial: 0, missing: 0 })
    expect((await service.verify(revisionId)).fidelity).toBe('confirmed')
  })

  it('fails closed on publication boundary violations in putWM and promoteToSWM', async () => {
    await expect(
      service.putWM({ ...ref(), path: 'private/credentials.md', content: 'normal text' })
    ).rejects.toThrow('publication boundary blocked')

    await expect(
      service.putWM({
        ...ref(),
        path: 'public/doc.md',
        content: 'recovery phrase: alpha beta gamma delta'
      })
    ).rejects.toThrow('publication boundary blocked')

    await service.putWM(ref())
    await expect(
      service.promoteToSWM({ ...ref(), path: 'drafts/internal.md' }, [peerA.peerId])
    ).rejects.toThrow('publication boundary blocked')
  })
})
