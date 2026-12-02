// SPDX-License-Identifier: GPL-3.0-or-later
import { contentHash } from '@opendkg/core'
import type { ArchiveManifestRow, MemoryReceipt, MemoryStore, PeerRow } from '@opendkg/db'
import type { DeliveryState, Fidelity } from '@opendkg/shared'
import type { DkgAdapter } from './adapter.js'
import {
  buildAckPayload,
  manifestDigestFor,
  verifyAck,
  type AckEnvelope,
  type AckPayload
} from './acks.js'
import { evaluatePublicationBoundary, type PublicationBoundaryDecision } from './privacy-policy.js'

export class PublicationBoundaryError extends Error {
  readonly decision: PublicationBoundaryDecision
  constructor(decision: PublicationBoundaryDecision) {
    super(`publication boundary blocked (${decision.decision}:${decision.matchedRule ?? 'policy'}): ${decision.reason}`)
    this.name = 'PublicationBoundaryError'
    this.decision = decision
  }
}

export const DEFAULT_SWM_TTL_SECONDS = 86_400

export type MemoryTelemetryKind =
  | 'memory.wm_written'
  | 'memory.swm_promoted'
  | 'memory.swm_share_failed'
  | 'memory.ack_accepted'
  | 'memory.archive_pending'
  | 'memory.archive_confirmed'
  | 'memory.archive_failed'
  | 'memory.swm_rehydrated'
  | 'memory.retry_succeeded'
  | 'memory.ack_timed_out'

export interface MemoryTelemetryEvent {
  kind: MemoryTelemetryKind
  workspaceId: string
  nodeId: string
  revisionId: string
  tier: 'local' | 'wm' | 'swm' | 'archive'
  deliveryState: DeliveryState
  dkgRef: string | null
  archiveState?: ArchiveManifestRow['state'] | null
  lastError: string | null
  peerSet: string[]
  verifiedAckCount?: number
  expectedPeerCount?: number
  timestamp: string
}

export type MemoryTelemetryListener = (event: MemoryTelemetryEvent) => void

export interface RevisionRef {
  revisionId: string
  nodeId: string
  workspaceId: string
  subgraph: string
  content: string
  /** Optional logical path/key (e.g. node key) evaluated against publication boundary rules. */
  path?: string
}

export interface MemoryServiceOptions {
  maxAttempts?: number
  retryBaseMs?: number
  ackTimeoutMs?: number
  resolveContent?: (revisionId: string) => Promise<string | null>
  onTelemetry?: MemoryTelemetryListener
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

export interface RetrySummary {
  checked: number
  retried: number
  succeeded: number
  failed: number
  expired: number
}

export interface RecoverySummary {
  checked: number
  restored: number
  partial: number
  missing: number
}

/**
 * WM -> SWM -> Persistent Archive, with delivery that is only believed when a
 * peer signs for it. See 04-DKG_MEMORY_ARCHITECTURE.
 */
export class MemoryService {
  private readonly telemetryListeners = new Set<MemoryTelemetryListener>()

  constructor(
    private readonly store: MemoryStore,
    private readonly adapter: DkgAdapter,
    private readonly options: MemoryServiceOptions = {}
  ) {
    if (options.onTelemetry) {
      this.telemetryListeners.add(options.onTelemetry)
    }
  }

  /** Subscribe to live memory-tier and delivery state transitions. */
  addTelemetryListener(listener: MemoryTelemetryListener): () => void {
    this.telemetryListeners.add(listener)
    return () => {
      this.telemetryListeners.delete(listener)
    }
  }

  private emitTelemetry(event: MemoryTelemetryEvent): void {
    for (const listener of this.telemetryListeners) {
      try {
        listener(event)
      } catch {
        // Telemetry observers must never break durable memory persistence.
      }
    }
  }

  private emitReceiptTelemetry(
    kind: MemoryTelemetryKind,
    receipt: MemoryReceipt,
    extra: {
      archiveState?: ArchiveManifestRow['state'] | null
      verifiedAckCount?: number
      timestamp?: string
    } = {}
  ): void {
    this.emitTelemetry({
      kind,
      workspaceId: receipt.workspaceId,
      nodeId: receipt.nodeId,
      revisionId: receipt.revisionId,
      tier: receipt.tier,
      deliveryState: receipt.deliveryState,
      dkgRef: receipt.dkgRef,
      archiveState: extra.archiveState,
      lastError: receipt.lastError,
      peerSet: [...receipt.peerSet],
      verifiedAckCount: extra.verifiedAckCount,
      expectedPeerCount: receipt.peerSet.length,
      timestamp: extra.timestamp ?? receipt.updatedAt
    })
  }

  private get maxAttempts(): number {
    return this.options.maxAttempts ?? 5
  }

  private get ackTimeoutMs(): number {
    return this.options.ackTimeoutMs ?? 300_000
  }

  private retryDelayMs(attempts: number): number {
    return Math.min(300_000, (this.options.retryBaseMs ?? 2_000) * 2 ** Math.min(attempts, 8))
  }

  private async saveShareFailure(
    existing: MemoryReceipt,
    input: { subgraph: string; contentHash: string; peers: string[] },
    error: unknown,
    nowMs = Date.now()
  ): Promise<MemoryReceipt> {
    const attempts = existing.attempts + 1
    const failed = attempts >= this.maxAttempts
    const state: DeliveryState = failed ? 'FAILED_RETRY' : 'QUEUED_FOR_PEER'
    const receipt: MemoryReceipt = {
      ...existing,
      tier: 'swm',
      subgraph: input.subgraph,
      contentHash: input.contentHash,
      localState: failed ? 'failed' : existing.localState,
      deliveryState: state,
      peerSet: [...input.peers],
      attempts,
      nextAttemptAt: failed ? null : new Date(nowMs + this.retryDelayMs(attempts)).toISOString(),
      lastError: error instanceof Error ? error.message : String(error),
      updatedAt: new Date(nowMs).toISOString()
    }
    await this.store.saveReceipt(receipt)
    this.emitReceiptTelemetry('memory.swm_share_failed', receipt)
    return receipt
  }

  /** Working Memory: private, local by definition, never reported as delivered. */
  async putWM(ref: RevisionRef): Promise<MemoryReceipt> {
    const boundary = evaluatePublicationBoundary({
      path: ref.path ?? ref.subgraph,
      content: ref.content
    })
    if (!boundary.allowed) {
      throw new PublicationBoundaryError(boundary)
    }

    const now = new Date().toISOString()
    const hash = contentHash(ref.content)
    const { dkgRef } = await this.adapter.putWorking({
      revisionId: ref.revisionId,
      content: ref.content,
      nodeId: ref.nodeId,
      workspaceId: ref.workspaceId,
      subgraph: ref.subgraph
    })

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
    this.emitReceiptTelemetry('memory.wm_written', receipt)
    return receipt
  }

  /**
   * Promote a revision into Shared Working Memory and queue it for the peers in
   * scope. A successful local share still leaves the receipt at
   * `QUEUED_FOR_PEER`; only acknowledgements move it to `DELIVERED_ACKED`.
   */
  async promoteToSWM(ref: RevisionRef, peers: string[]): Promise<MemoryReceipt> {
    const boundary = evaluatePublicationBoundary({
      path: ref.path ?? ref.subgraph,
      content: ref.content
    })
    if (!boundary.allowed) {
      throw new PublicationBoundaryError(boundary)
    }

    const existing = await this.store.getReceipt(ref.revisionId)
    if (!existing) throw new Error(`revision ${ref.revisionId} has no working-memory receipt`)

    const now = new Date().toISOString()
    const hash = contentHash(ref.content)

    try {
      const { dkgRef } = await this.adapter.shareToSwm({
        revisionId: ref.revisionId,
        content: ref.content,
        subgraph: ref.subgraph,
        peers,
        nodeId: ref.nodeId,
        workspaceId: ref.workspaceId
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
      this.emitReceiptTelemetry('memory.swm_promoted', receipt)
      return receipt
    } catch (error) {
      return this.saveShareFailure(existing, { subgraph: ref.subgraph, contentHash: hash, peers }, error)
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
      lastError: allAcked ? null : receipt.lastError,
      updatedAt: new Date().toISOString()
    }
    await this.store.saveReceipt(updated)
    this.emitReceiptTelemetry('memory.ack_accepted', updated, { verifiedAckCount: acked.size })
    return { status: 'accepted', receipt: updated }
  }

  /**
   * Archive promotion: the manifest is written first, so a crash between the
   * manifest and the asset can never produce a node that claims provenance it
   * does not have. Failures persist `FAILED` on the manifest and error on receipt.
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
    this.emitTelemetry({
      kind: 'memory.archive_pending',
      workspaceId: pending.workspaceId,
      nodeId: pending.nodeId,
      revisionId: pending.revisionId,
      tier: receipt?.tier ?? 'local',
      deliveryState: receipt?.deliveryState ?? 'LOCAL_ONLY',
      dkgRef: null,
      archiveState: 'PENDING',
      lastError: null,
      peerSet: receipt ? [...receipt.peerSet] : [],
      expectedPeerCount: receipt?.peerSet.length ?? 0,
      timestamp: pending.createdAt
    })

    try {
      const { dkgRef } = await this.adapter.archive({
        revisionId: ref.revisionId,
        content: ref.content,
        subgraph: ref.subgraph,
        nodeId: ref.nodeId,
        workspaceId: ref.workspaceId
      })
      const confirmedAt = new Date().toISOString()
      const confirmed: ArchiveManifestRow = {
        ...pending,
        state: 'CONFIRMED',
        dkgRef,
        confirmedAt
      }
      await this.store.saveManifest(confirmed)

      if (receipt) {
        const updatedReceipt: MemoryReceipt = {
          ...receipt,
          tier: 'archive',
          dkgRef,
          lastError: null,
          updatedAt: confirmedAt
        }
        await this.store.saveReceipt(updatedReceipt)
        this.emitReceiptTelemetry('memory.archive_confirmed', updatedReceipt, { archiveState: 'CONFIRMED' })
      } else {
        this.emitTelemetry({
          kind: 'memory.archive_confirmed',
          workspaceId: confirmed.workspaceId,
          nodeId: confirmed.nodeId,
          revisionId: confirmed.revisionId,
          tier: 'archive',
          deliveryState: 'LOCAL_ONLY',
          dkgRef,
          archiveState: 'CONFIRMED',
          lastError: null,
          peerSet: [],
          expectedPeerCount: 0,
          timestamp: confirmedAt
        })
      }
      return confirmed
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      const failed: ArchiveManifestRow = {
        ...pending,
        state: 'FAILED'
      }
      await this.store.saveManifest(failed)
      if (receipt) {
        const updatedReceipt: MemoryReceipt = {
          ...receipt,
          lastError: errorMessage,
          updatedAt: new Date().toISOString()
        }
        await this.store.saveReceipt(updatedReceipt)
        this.emitReceiptTelemetry('memory.archive_failed', updatedReceipt, { archiveState: 'FAILED' })
      } else {
        this.emitTelemetry({
          kind: 'memory.archive_failed',
          workspaceId: failed.workspaceId,
          nodeId: failed.nodeId,
          revisionId: failed.revisionId,
          tier: 'local',
          deliveryState: 'LOCAL_ONLY',
          dkgRef: null,
          archiveState: 'FAILED',
          lastError: errorMessage,
          peerSet: [],
          expectedPeerCount: 0,
          timestamp: new Date().toISOString()
        })
      }
      return failed
    }
  }

  async delivery(revisionId: string): Promise<MemoryReceipt | null> {
    return this.store.getReceipt(revisionId)
  }

  async getManifest(revisionId: string): Promise<ArchiveManifestRow | null> {
    return this.store.getManifest(revisionId)
  }

  async listActivePeers(workspaceId: string): Promise<PeerRow[]> {
    return this.store.listPeers(workspaceId, 'active')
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

  /**
   * Recover after SWM expiry: the archive is the source, the hash is the check.
   * When verified and a receipt exists, re-publishes the verified content back into SWM.
   */
  async rehydrateFromArchive(revisionId: string): Promise<Rehydration> {
    const manifest = await this.store.getManifest(revisionId)
    if (!manifest || manifest.state !== 'CONFIRMED') return { fidelity: 'missing', hashMatches: false }

    const asset = await this.adapter.fetchArchive(revisionId)
    if (!asset) return { fidelity: 'missing', hashMatches: false }

    const hashMatches = contentHash(asset.content) === manifest.contentHash
    if (!hashMatches) {
      return {
        fidelity: 'partial',
        content: asset.content,
        hashMatches: false
      }
    }

    const receipt = await this.store.getReceipt(revisionId)
    if (receipt) {
      const { dkgRef } = await this.adapter.shareToSwm({
        revisionId,
        content: asset.content,
        subgraph: receipt.subgraph,
        peers: receipt.peerSet,
        nodeId: receipt.nodeId,
        workspaceId: receipt.workspaceId
      })
      const rehydratedReceipt: MemoryReceipt = {
        ...receipt,
        tier: 'swm',
        dkgRef,
        localState: 'written',
        lastError: null,
        updatedAt: new Date().toISOString()
      }
      await this.store.saveReceipt(rehydratedReceipt)
      this.emitReceiptTelemetry('memory.swm_rehydrated', rehydratedReceipt)
    }

    return {
      fidelity: 'restored',
      content: asset.content,
      hashMatches: true
    }
  }

  /**
   * Retry due `QUEUED_FOR_PEER` / `FAILED_RETRY` deliveries whose `nextAttemptAt <= now`
   * and expire stale un-ACKed `QUEUED_FOR_PEER` deliveries past the ACK timeout.
   */
  async retryPendingDeliveries(workspaceId?: string, now: Date = new Date()): Promise<RetrySummary> {
    const receipts = await this.store.listRetryableReceipts(workspaceId)
    const nowMs = now.getTime()
    const nowIso = now.toISOString()
    const summary: RetrySummary = { checked: receipts.length, retried: 0, succeeded: 0, failed: 0, expired: 0 }

    for (const receipt of receipts) {
      if (receipt.nextAttemptAt !== null) {
        if (Date.parse(receipt.nextAttemptAt) > nowMs) continue

        summary.retried += 1
        const content =
          (await this.adapter.fetch(receipt.revisionId))?.content ??
          (await this.adapter.fetchArchive(receipt.revisionId))?.content ??
          (await this.options.resolveContent?.(receipt.revisionId)) ??
          null

        if (content === null) {
          await this.saveShareFailure(
            receipt,
            { subgraph: receipt.subgraph, contentHash: receipt.contentHash, peers: receipt.peerSet },
            new Error('content_unavailable_for_retry'),
            nowMs
          )
          summary.failed += 1
          continue
        }

        try {
          const { dkgRef } = await this.adapter.shareToSwm({
            revisionId: receipt.revisionId,
            content,
            subgraph: receipt.subgraph,
            peers: receipt.peerSet,
            nodeId: receipt.nodeId,
            workspaceId: receipt.workspaceId
          })
          const retriedReceipt: MemoryReceipt = {
            ...receipt,
            tier: 'swm',
            dkgRef,
            localState: 'written',
            deliveryState: receipt.peerSet.length > 0 ? 'QUEUED_FOR_PEER' : 'LOCAL_ONLY',
            nextAttemptAt: null,
            lastError: null,
            updatedAt: nowIso
          }
          await this.store.saveReceipt(retriedReceipt)
          this.emitReceiptTelemetry('memory.retry_succeeded', retriedReceipt)
          summary.succeeded += 1
        } catch (error) {
          await this.saveShareFailure(
            receipt,
            { subgraph: receipt.subgraph, contentHash: receipt.contentHash, peers: receipt.peerSet },
            error,
            nowMs
          )
          summary.failed += 1
        }
        continue
      }

      if (
        receipt.deliveryState === 'QUEUED_FOR_PEER' &&
        this.ackTimeoutMs > 0 &&
        nowMs - Date.parse(receipt.updatedAt) >= this.ackTimeoutMs
      ) {
        const timedOutReceipt: MemoryReceipt = {
          ...receipt,
          deliveryState: 'FAILED_RETRY',
          lastError: 'ack_timeout',
          updatedAt: nowIso
        }
        await this.store.saveReceipt(timedOutReceipt)
        this.emitReceiptTelemetry('memory.ack_timed_out', timedOutReceipt)
        summary.expired += 1
      }
    }

    return summary
  }

  /** Detect missing SWM assets for confirmed archive manifests and rehydrate them. */
  async recoverExpiredSwm(workspaceId?: string): Promise<RecoverySummary> {
    const manifests = await this.store.listManifests(workspaceId, 'CONFIRMED')
    const summary: RecoverySummary = { checked: 0, restored: 0, partial: 0, missing: 0 }

    for (const manifest of manifests) {
      const receipt = await this.store.getReceipt(manifest.revisionId)
      if (!receipt) continue
      summary.checked += 1

      const check = await this.verify(manifest.revisionId)
      if (check.fidelity !== 'missing') continue

      const rehydrated = await this.rehydrateFromArchive(manifest.revisionId)
      if (rehydrated.fidelity === 'restored') summary.restored += 1
      else if (rehydrated.fidelity === 'partial') summary.partial += 1
      else summary.missing += 1
    }

    return summary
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
