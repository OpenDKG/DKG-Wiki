import { contentHash } from '@opendkg/core'
import type { ArchiveManifestRow, MemoryReceipt, MemoryStore } from '@opendkg/db'
import type { DeliveryState, Fidelity } from '@opendkg/shared'
import type { DkgAdapter } from './adapter.js'
import {
  buildAckPayload,
  manifestDigestFor,
  verifyAck,
  type AckEnvelope,
  type AckPayload
} from './acks.js'

export interface RevisionRef {
  revisionId: string
  nodeId: string
  workspaceId: string
  subgraph: string
  content: string
}

export interface MemoryServiceOptions {
  maxAttempts?: number
  retryBaseMs?: number
}

export type AckResult =
  | { status: 'accepted'; receipt: MemoryReceipt }
  | { status: 'duplicate'; receipt: MemoryReceipt }
  | { status: 'rejected'; reason: string }

export interface Verification {
  fidelity: Fidelity
  contentHash?: string
}

export interface Rehydration {
  fidelity: 'restored' | 'partial' | 'missing'
  content?: string
  hashMatches: boolean
}

/**
 * WM -> SWM -> Persistent Archive, with delivery that is only believed when a
 * peer signs for it. See 04-DKG_MEMORY_ARCHITECTURE.
 */
export class MemoryService {
  constructor(
    private readonly store: MemoryStore,
    private readonly adapter: DkgAdapter,
    private readonly options: MemoryServiceOptions = {}
  ) {}

  private get maxAttempts(): number {
    return this.options.maxAttempts ?? 5
  }

  private retryDelayMs(attempts: number): number {
    return Math.min(300_000, (this.options.retryBaseMs ?? 2_000) * 2 ** Math.min(attempts, 8))
  }

  /** Working Memory: private, local by definition, never reported as delivered. */
  async putWM(ref: RevisionRef): Promise<MemoryReceipt> {
    const now = new Date().toISOString()
    const hash = contentHash(ref.content)
    const { dkgRef } = await this.adapter.putWorking({ revisionId: ref.revisionId, content: ref.content })

    const receipt: MemoryReceipt = {
      revisionId: ref.revisionId,
      nodeId: ref.nodeId,
      workspaceId: ref.workspaceId,
      tier: 'wm',
      subgraph: ref.subgraph,
      contentHash: hash,
      dkgRef,
      localState: 'written',
      deliveryState: 'LOCAL_ONLY',
      peerSet: [],
      attempts: 0,
      nextAttemptAt: null,
      lastError: null,
      createdAt: now,
      updatedAt: now
    }
    await this.store.saveReceipt(receipt)
    return receipt
  }

  /**
   * Promote a revision into Shared Working Memory and queue it for the peers in
   * scope. A successful local share still leaves the receipt at
   * `QUEUED_FOR_PEER`; only acknowledgements move it to `DELIVERED_ACKED`.
   */
  async promoteToSWM(ref: RevisionRef, peers: string[]): Promise<MemoryReceipt> {
    const existing = await this.store.getReceipt(ref.revisionId)
    if (!existing) throw new Error(`revision ${ref.revisionId} has no working-memory receipt`)

    const now = new Date().toISOString()
    const hash = contentHash(ref.content)

    try {
      const { dkgRef } = await this.adapter.shareToSwm({
        revisionId: ref.revisionId,
        content: ref.content,
        subgraph: ref.subgraph,
        peers
      })

      const receipt: MemoryReceipt = {
        ...existing,
        tier: 'swm',
        subgraph: ref.subgraph,
        contentHash: hash,
        dkgRef,
        localState: 'written',
        deliveryState: peers.length > 0 ? 'QUEUED_FOR_PEER' : 'LOCAL_ONLY',
        peerSet: [...peers],
        attempts: 0,
        nextAttemptAt: null,
        lastError: null,
        updatedAt: now
      }
      await this.store.saveReceipt(receipt)
      return receipt
    } catch (error) {
      const attempts = existing.attempts + 1
      const failed = attempts >= this.maxAttempts
      const state: DeliveryState = failed ? 'FAILED_RETRY' : 'QUEUED_FOR_PEER'
      const receipt: MemoryReceipt = {
        ...existing,
        tier: 'swm',
        subgraph: ref.subgraph,
        contentHash: hash,
        localState: failed ? 'failed' : existing.localState,
        deliveryState: state,
        peerSet: [...peers],
        attempts,
        nextAttemptAt: failed ? null : new Date(Date.now() + this.retryDelayMs(attempts)).toISOString(),
        lastError: error instanceof Error ? error.message : String(error),
        updatedAt: now
      }
      await this.store.saveReceipt(receipt)
      return receipt
    }
  }

  /** Accept a peer's signed acknowledgement. Signatures are verified, never trusted. */
  async ingestAck(envelope: AckEnvelope): Promise<AckResult> {
    const receipt = await this.store.getReceipt(envelope.revisionId)
    if (!receipt) return { status: 'rejected', reason: 'unknown_revision' }

    const peer = await this.store.getPeer(receipt.workspaceId, envelope.peerId)
    if (!peer || peer.status !== 'active') return { status: 'rejected', reason: 'unknown_peer' }
    if (peer.publicKey !== envelope.peerPublicKey) return { status: 'rejected', reason: 'key_mismatch' }
    if (!verifyAck(envelope)) return { status: 'rejected', reason: 'bad_signature' }
    if (envelope.contentHash !== receipt.contentHash) {
      return { status: 'rejected', reason: 'content_mismatch' }
    }

    const expectedDigest = manifestDigestFor(receipt.revisionId, receipt.contentHash, receipt.subgraph)
    if (envelope.manifestDigest !== expectedDigest) {
      return { status: 'rejected', reason: 'manifest_mismatch' }
    }

    const added = await this.store.addAck({
      revisionId: envelope.revisionId,
      peerId: envelope.peerId,
      contentHash: envelope.contentHash,
      signature: envelope.signature,
      receivedAt: envelope.receivedAt,
      verified: true
    })
    if (!added) return { status: 'duplicate', receipt }

    const acks = await this.store.listAcks(receipt.revisionId)
    const acked = new Set(acks.filter((ack) => ack.verified).map((ack) => ack.peerId))
    const allAcked = receipt.peerSet.length > 0 && receipt.peerSet.every((peerId) => acked.has(peerId))

    const updated: MemoryReceipt = {
      ...receipt,
      deliveryState: allAcked ? 'DELIVERED_ACKED' : 'QUEUED_FOR_PEER',
      nextAttemptAt: allAcked ? null : receipt.nextAttemptAt,
      updatedAt: new Date().toISOString()
    }
    await this.store.saveReceipt(updated)
    return { status: 'accepted', receipt: updated }
  }

  /**
   * Archive promotion: the manifest is written first, so a crash between the
   * manifest and the asset can never produce a node that claims provenance it
   * does not have.
   */
  async promoteToArchive(ref: RevisionRef): Promise<ArchiveManifestRow> {
    const receipt = await this.store.getReceipt(ref.revisionId)
    const now = new Date().toISOString()
    const hash = receipt?.contentHash ?? contentHash(ref.content)

    const pending: ArchiveManifestRow = {
      revisionId: ref.revisionId,
      nodeId: ref.nodeId,
      workspaceId: ref.workspaceId,
      contentHash: hash,
      state: 'PENDING',
      dkgRef: null,
      createdAt: now,
      confirmedAt: null
    }
    await this.store.saveManifest(pending)

    try {
      const { dkgRef } = await this.adapter.archive({
        revisionId: ref.revisionId,
        content: ref.content,
        subgraph: ref.subgraph
      })
      const confirmed: ArchiveManifestRow = {
        ...pending,
        state: 'CONFIRMED',
        dkgRef,
        confirmedAt: new Date().toISOString()
      }
      await this.store.saveManifest(confirmed)

      if (receipt) {
        await this.store.saveReceipt({
          ...receipt,
          tier: 'archive',
          dkgRef,
          updatedAt: new Date().toISOString()
        })
      }
      return confirmed
    } catch {
      return pending
    }
  }

  async delivery(revisionId: string): Promise<MemoryReceipt | null> {
    return this.store.getReceipt(revisionId)
  }

  /** Only a recomputed hash may be reported as `confirmed`. */
  async verify(revisionId: string): Promise<Verification> {
    const receipt = await this.store.getReceipt(revisionId)
    if (!receipt) return { fidelity: 'missing' }

    const asset = await this.adapter.fetch(revisionId)
    if (!asset) return { fidelity: 'missing' }

    const actual = contentHash(asset.content)
    return actual === receipt.contentHash
      ? { fidelity: 'confirmed', contentHash: actual }
      : { fidelity: 'partial', contentHash: actual }
  }

  /** Recover after SWM expiry: the archive is the source, the hash is the check. */
  async rehydrateFromArchive(revisionId: string): Promise<Rehydration> {
    const manifest = await this.store.getManifest(revisionId)
    if (!manifest || manifest.state !== 'CONFIRMED') return { fidelity: 'missing', hashMatches: false }

    const asset = await this.adapter.fetchArchive(revisionId)
    if (!asset) return { fidelity: 'missing', hashMatches: false }

    const hashMatches = contentHash(asset.content) === manifest.contentHash
    return {
      fidelity: hashMatches ? 'restored' : 'partial',
      content: asset.content,
      hashMatches
    }
  }

  async queryMemory(workspaceId: string, limit?: number): Promise<MemoryReceipt[]> {
    return this.store.listReceipts(workspaceId, limit)
  }

  /** Build the payload a peer should sign for a revision it received. */
  buildAck(
    receipt: Pick<MemoryReceipt, 'revisionId' | 'contentHash' | 'subgraph'>,
    identity: { peerId: string; publicKeyPem: string }
  ): AckPayload {
    return buildAckPayload({
      revisionId: receipt.revisionId,
      contentHash: receipt.contentHash,
      subgraph: receipt.subgraph,
      identity
    })
  }
}
