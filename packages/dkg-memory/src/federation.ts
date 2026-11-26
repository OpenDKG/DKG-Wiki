// SPDX-License-Identifier: GPL-3.0-or-later
import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  verify
} from 'node:crypto'
import { canonicalJson, prefixedId, sha256Hex } from '@opendkg/core'
import type {
  FederationConflictRow,
  FederationPeerRow,
  FederationQueueKind,
  FederationQueueRow,
  FederationStore,
  MemoryStore,
  NodeStore,
  ReplicatedArchiveManifest,
  ReplicatedModule,
  ReplicatedPrincipal,
  ReplicatedProject
} from '@opendkg/db'
import type { NodeEnvelope, NodeLink, NodeRevision } from '@opendkg/shared'
import { buildAckPayload, signAck, type AckEnvelope } from './acks.js'
import type { MemoryService } from './service.js'

const HKDF_INFO = Buffer.from('opendkg-federation-relay-v1', 'utf8')
const STRIPPED_META_KEYS = new Set([
  'federationLamport',
  'federationSyncedVersion',
  'federationDigest',
  'federationSourcePeer'
])

export interface FederationNodeIdentity {
  nodeId: string
  signingPrivateKeyPem: string
  signingPublicKeyPem: string
  encryptionPrivateKeyPem: string
  encryptionPublicKeyPem: string
}

/** Generate a dual-keypair identity (Ed25519 signing + X25519 E2EE key agreement). */
export function createFederationNodeIdentity(nodeId: string): FederationNodeIdentity {
  const signing = generateKeyPairSync('ed25519')
  const encryption = generateKeyPairSync('x25519')
  return {
    nodeId,
    signingPrivateKeyPem: signing.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    signingPublicKeyPem: signing.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    encryptionPrivateKeyPem: encryption.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    encryptionPublicKeyPem: encryption.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  }
}

export interface SyncNodeItem {
  node: NodeEnvelope
  revisions: NodeRevision[]
  lamportClock: number
  contentDigest: string
}

export interface FederationDeltaBundle {
  bundleVersion: 1
  bundleId: string
  workspaceId: string
  sourcePeerId: string
  lamportClock: number
  sinceCursor: number
  toCursor: number
  createdAt: string
  archiveResync: boolean
  principals: ReplicatedPrincipal[]
  projects: ReplicatedProject[]
  modules: ReplicatedModule[]
  nodes: SyncNodeItem[]
  links: NodeLink[]
  archiveManifests: ReplicatedArchiveManifest[]
  bundleDigest: string
}

export interface RelayEnvelopeHeader {
  envelopeVersion: 1
  envelopeId: string
  workspaceId: string
  kind: FederationQueueKind
  senderPeerId: string
  senderPublicKey: string
  recipientPeerId: string
  bundleId: string
  bundleDigest: string
  lamportClock: number
  toCursor?: number
  ephemeralPublicKey: string
  salt: string
  iv: string
  createdAt: string
}

export interface RelayEnvelope extends RelayEnvelopeHeader {
  authTag: string
  ciphertext: string
  signature: string
}

export interface FederationAckPayload {
  ackVersion: 1
  bundleId: string
  bundleDigest: string
  workspaceId: string
  peerId: string
  peerPublicKey: string
  appliedCount: number
  conflictCount: number
  lamportClock: number
  receivedAt: string
  revisionAcks?: AckEnvelope[]
}

export interface FederationAckEnvelope extends FederationAckPayload {
  signature: string
}

function cleanMetaForDigest(meta: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(meta)) {
    if (!STRIPPED_META_KEYS.has(key)) out[key] = value
  }
  return out
}

/** Deterministic semantic digest of a node's content & state for tie-breaking. */
export function nodeContentDigest(
  node: Pick<NodeEnvelope, 'type' | 'key' | 'title' | 'body' | 'status' | 'deletedAt' | 'dkgRef' | 'meta'>
): string {
  return `sha256:${sha256Hex(
    canonicalJson({
      type: node.type,
      key: node.key,
      title: node.title,
      body: node.body,
      status: node.status,
      deletedAt: node.deletedAt,
      dkgRef: node.dkgRef,
      meta: cleanMetaForDigest(node.meta)
    })
  )}`
}

export function effectiveNodeLamport(node: Pick<NodeEnvelope, 'version' | 'meta'>): number {
  const baseLamport = typeof node.meta.federationLamport === 'number' ? node.meta.federationLamport : 0
  const syncedVersion = typeof node.meta.federationSyncedVersion === 'number' ? node.meta.federationSyncedVersion : 0
  const localDelta = Math.max(0, node.version - syncedVersion)
  return baseLamport + localDelta
}

export function computeBundleDigest(bundle: Omit<FederationDeltaBundle, 'bundleDigest'>): string {
  return `sha256:${sha256Hex(canonicalJson(bundle))}`
}

function envelopeAad(header: RelayEnvelopeHeader): Buffer {
  return Buffer.from(
    canonicalJson({
      envelopeVersion: header.envelopeVersion,
      envelopeId: header.envelopeId,
      workspaceId: header.workspaceId,
      kind: header.kind,
      senderPeerId: header.senderPeerId,
      senderPublicKey: header.senderPublicKey,
      recipientPeerId: header.recipientPeerId,
      bundleId: header.bundleId,
      bundleDigest: header.bundleDigest,
      lamportClock: header.lamportClock,
      ...(header.toCursor !== undefined ? { toCursor: header.toCursor } : {}),
      ephemeralPublicKey: header.ephemeralPublicKey,
      salt: header.salt,
      iv: header.iv,
      createdAt: header.createdAt
    }),
    'utf8'
  )
}

/**
 * Seal a delta bundle into an authenticated E2EE relay envelope:
 * X25519 ephemeral-static ECDH + HKDF-SHA256 + AES-256-GCM + Ed25519 sender signature over JCS.
 */
export function sealRelayEnvelope(input: {
  bundle: FederationDeltaBundle
  sender: Pick<FederationNodeIdentity, 'nodeId' | 'signingPrivateKeyPem' | 'signingPublicKeyPem'>
  recipient: { peerId: string; encryptionPublicKeyPem: string }
  kind?: FederationQueueKind
  envelopeId?: string
  createdAt?: string
}): RelayEnvelope {
  const ephemeral = generateKeyPairSync('x25519')
  const sharedSecret = diffieHellman({
    privateKey: ephemeral.privateKey,
    publicKey: createPublicKey(input.recipient.encryptionPublicKeyPem)
  })
  const saltBuf = randomBytes(16)
  const ivBuf = randomBytes(12)
  const derivedKey = Buffer.from(hkdfSync('sha256', sharedSecret, saltBuf, HKDF_INFO, 32))

  const header: RelayEnvelopeHeader = {
    envelopeVersion: 1,
    envelopeId: input.envelopeId ?? prefixedId('env'),
    workspaceId: input.bundle.workspaceId,
    kind: input.kind ?? (input.bundle.archiveResync ? 'archive_resync' : 'delta_bundle'),
    senderPeerId: input.sender.nodeId,
    senderPublicKey: input.sender.signingPublicKeyPem,
    recipientPeerId: input.recipient.peerId,
    bundleId: input.bundle.bundleId,
    bundleDigest: input.bundle.bundleDigest,
    lamportClock: input.bundle.lamportClock,
    toCursor: input.bundle.toCursor,
    ephemeralPublicKey: ephemeral.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    salt: saltBuf.toString('base64'),
    iv: ivBuf.toString('base64'),
    createdAt: input.createdAt ?? new Date().toISOString()
  }

  const cipher = createCipheriv('aes-256-gcm', derivedKey, ivBuf)
  cipher.setAAD(envelopeAad(header))
  const plaintext = Buffer.from(canonicalJson(input.bundle), 'utf8')
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]).toString('base64')
  const authTag = cipher.getAuthTag().toString('base64')

  const unsigned = { ...header, authTag, ciphertext }
  const signature = sign(
    null,
    Buffer.from(canonicalJson(unsigned), 'utf8'),
    createPrivateKey(input.sender.signingPrivateKeyPem)
  ).toString('base64')

  return { ...unsigned, signature }
}

/**
 * Verify pinned Ed25519 signature, derive shared X25519 + HKDF-SHA256 key,
 * decrypt AES-256-GCM payload, and verify bundleDigest integrity.
 */
export function openRelayEnvelope(input: {
  envelope: RelayEnvelope
  recipientEncryptionPrivateKeyPem: string
  expectedSenderPublicKeyPem: string
}): FederationDeltaBundle {
  const { envelope } = input
  if (envelope.envelopeVersion !== 1) {
    throw new Error('unsupported_envelope_version')
  }
  if (envelope.senderPublicKey !== input.expectedSenderPublicKeyPem) {
    throw new Error('sender_key_mismatch')
  }

  const { signature, ...unsigned } = envelope
  const signatureValid = verify(
    null,
    Buffer.from(canonicalJson(unsigned), 'utf8'),
    createPublicKey(input.expectedSenderPublicKeyPem),
    Buffer.from(signature, 'base64')
  )
  if (!signatureValid) {
    throw new Error('invalid_envelope_signature')
  }

  const sharedSecret = diffieHellman({
    privateKey: createPrivateKey(input.recipientEncryptionPrivateKeyPem),
    publicKey: createPublicKey(envelope.ephemeralPublicKey)
  })
  const derivedKey = Buffer.from(
    hkdfSync('sha256', sharedSecret, Buffer.from(envelope.salt, 'base64'), HKDF_INFO, 32)
  )

  const header: RelayEnvelopeHeader = {
    envelopeVersion: envelope.envelopeVersion,
    envelopeId: envelope.envelopeId,
    workspaceId: envelope.workspaceId,
    kind: envelope.kind,
    senderPeerId: envelope.senderPeerId,
    senderPublicKey: envelope.senderPublicKey,
    recipientPeerId: envelope.recipientPeerId,
    bundleId: envelope.bundleId,
    bundleDigest: envelope.bundleDigest,
    lamportClock: envelope.lamportClock,
    ...(envelope.toCursor !== undefined ? { toCursor: envelope.toCursor } : {}),
    ephemeralPublicKey: envelope.ephemeralPublicKey,
    salt: envelope.salt,
    iv: envelope.iv,
    createdAt: envelope.createdAt
  }

  const decipher = createDecipheriv('aes-256-gcm', derivedKey, Buffer.from(envelope.iv, 'base64'))
  decipher.setAAD(envelopeAad(header))
  decipher.setAuthTag(Buffer.from(envelope.authTag, 'base64'))

  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
    decipher.final()
  ]).toString('utf8')

  const bundle = JSON.parse(plaintext) as FederationDeltaBundle
  const { bundleDigest, ...withoutDigest } = bundle
  const recomputed = computeBundleDigest(withoutDigest)
  if (bundleDigest !== recomputed || bundleDigest !== envelope.bundleDigest) {
    throw new Error('bundle_digest_mismatch')
  }

  return bundle
}

export function buildFederationAckPayload(input: {
  bundle: Pick<FederationDeltaBundle, 'bundleId' | 'bundleDigest' | 'workspaceId' | 'lamportClock'>
  identity: Pick<FederationNodeIdentity, 'nodeId' | 'signingPublicKeyPem'>
  appliedCount: number
  conflictCount: number
  receivedAt?: string
  revisionAcks?: AckEnvelope[]
}): FederationAckPayload {
  const payload: FederationAckPayload = {
    ackVersion: 1,
    bundleId: input.bundle.bundleId,
    bundleDigest: input.bundle.bundleDigest,
    workspaceId: input.bundle.workspaceId,
    peerId: input.identity.nodeId,
    peerPublicKey: input.identity.signingPublicKeyPem,
    appliedCount: input.appliedCount,
    conflictCount: input.conflictCount,
    lamportClock: input.bundle.lamportClock,
    receivedAt: input.receivedAt ?? new Date().toISOString()
  }
  if (input.revisionAcks && input.revisionAcks.length > 0) {
    payload.revisionAcks = input.revisionAcks
  }
  return payload
}

export function signFederationAck(
  identity: Pick<FederationNodeIdentity, 'signingPrivateKeyPem'>,
  payload: FederationAckPayload
): FederationAckEnvelope {
  const signature = sign(
    null,
    Buffer.from(canonicalJson(payload), 'utf8'),
    createPrivateKey(identity.signingPrivateKeyPem)
  ).toString('base64')
  return { ...payload, signature }
}

export function verifyFederationAck(envelope: FederationAckEnvelope, expectedPublicKeyPem?: string): boolean {
  if (envelope.ackVersion !== 1) return false
  if (expectedPublicKeyPem && envelope.peerPublicKey !== expectedPublicKeyPem) return false
  try {
    const { signature, ...payload } = envelope
    return verify(
      null,
      Buffer.from(canonicalJson(payload), 'utf8'),
      createPublicKey(envelope.peerPublicKey),
      Buffer.from(signature, 'base64')
    )
  } catch {
    return false
  }
}

export interface ConflictResolutionDecision {
  winner: 'remote' | 'local' | 'identical'
  policy: 'lamport_clock' | 'sha256_tiebreak' | 'identical'
}

export function resolveDeterministicConflict(input: {
  localLamport: number
  localDigest: string
  remoteLamport: number
  remoteDigest: string
}): ConflictResolutionDecision {
  if (input.remoteDigest === input.localDigest) {
    return { winner: 'identical', policy: 'identical' }
  }
  if (input.remoteLamport !== input.localLamport) {
    return {
      winner: input.remoteLamport > input.localLamport ? 'remote' : 'local',
      policy: 'lamport_clock'
    }
  }
  return {
    winner: input.remoteDigest > input.localDigest ? 'remote' : 'local',
    policy: 'sha256_tiebreak'
  }
}

export type RelayTransport = (
  peer: FederationPeerRow,
  envelope: RelayEnvelope,
  queueItem: FederationQueueRow
) => Promise<FederationAckEnvelope>

export interface ApplyBundleResult {
  status: 'applied' | 'duplicate'
  bundleId: string
  bundleDigest: string
  appliedCount: number
  conflictCount: number
  conflicts: FederationConflictRow[]
  ack: FederationAckEnvelope
}

export interface ReplayQueueSummary {
  checked: number
  delivered: number
  retried: number
  failed: number
  acks: FederationAckEnvelope[]
}

export interface FederationSyncEngineOptions {
  identity: FederationNodeIdentity
  federation: FederationStore
  nodeStore: NodeStore
  memoryStore?: MemoryStore
  memoryService?: MemoryService
  maxQueueAttempts?: number
  retryBaseMs?: number
}

/**
 * Multi-node hybrid federation sync engine:
 * - Builds incremental delta bundles & Persistent Archive re-sync bundles
 * - Seals / opens E2EE RelayEnvelopes (X25519 + HKDF-SHA256 + AES-256-GCM + Ed25519)
 * - Resolves conflicts deterministically (Lamport clock + SHA-256 tie-break) with zero silent data loss
 * - Replays offline queued bundles/SWM handoffs and advances state only after verified Ed25519 Signed ACK
 */
export class FederationSyncEngine {
  readonly identity: FederationNodeIdentity
  private readonly federation: FederationStore
  private readonly nodeStore: NodeStore
  private readonly memoryStore?: MemoryStore
  private readonly memoryService?: MemoryService
  private readonly lamportByWorkspace = new Map<string, number>()

  constructor(private readonly options: FederationSyncEngineOptions) {
    this.identity = options.identity
    this.federation = options.federation
    this.nodeStore = options.nodeStore
    this.memoryStore = options.memoryStore
    this.memoryService = options.memoryService
  }

  private get maxQueueAttempts(): number {
    return this.options.maxQueueAttempts ?? 8
  }

  private retryDelayMs(attempts: number): number {
    return Math.min(300_000, (this.options.retryBaseMs ?? 5_000) * 2 ** Math.min(attempts, 8))
  }

  async nextLamportClock(workspaceId: string, observed = 0): Promise<number> {
    const dbMax = await this.federation.maxLamportClock(workspaceId)
    const memMax = this.lamportByWorkspace.get(workspaceId) ?? 0
    const next = Math.max(dbMax, memMax, observed) + 1
    this.lamportByWorkspace.set(workspaceId, next)
    return next
  }

  async currentLamportClock(workspaceId: string): Promise<number> {
    const dbMax = await this.federation.maxLamportClock(workspaceId)
    const memMax = this.lamportByWorkspace.get(workspaceId) ?? 0
    return Math.max(dbMax, memMax)
  }

  async buildDeltaBundle(input: {
    workspaceId: string
    sinceCursor?: number
    archiveResync?: boolean
    nodeIds?: string[]
  }): Promise<FederationDeltaBundle> {
    const sinceCursor = input.sinceCursor ?? 0
    const archiveResync = Boolean(input.archiveResync)
    const snapshot = await this.federation.snapshotWorkspaceData(input.workspaceId, input.nodeIds)
    const bundleLamport = await this.nextLamportClock(input.workspaceId)

    const items: SyncNodeItem[] = []
    let maxItemLamport = bundleLamport

    for (const entry of snapshot.nodes) {
      const lamportClock = effectiveNodeLamport(entry.node)
      const nodeSeq = snapshot.eventSeqByNodeId[entry.node.id] ?? 0
      if (
        !archiveResync &&
        sinceCursor > 0 &&
        nodeSeq <= sinceCursor &&
        lamportClock <= sinceCursor &&
        !input.nodeIds
      ) {
        continue
      }
      if (lamportClock > maxItemLamport) maxItemLamport = lamportClock
      items.push({
        node: entry.node,
        revisions: entry.revisions,
        lamportClock,
        contentDigest: nodeContentDigest(entry.node)
      })
    }

    const toCursor = Math.max(sinceCursor, snapshot.maxEventSeq)
    const includedNodeIds = new Set(items.map((item) => item.node.id))
    const links = snapshot.links.filter(
      (link) => includedNodeIds.has(link.fromNodeId) && includedNodeIds.has(link.toNodeId)
    )

    const withoutDigest: Omit<FederationDeltaBundle, 'bundleDigest'> = {
      bundleVersion: 1,
      bundleId: prefixedId('bnd'),
      workspaceId: input.workspaceId,
      sourcePeerId: this.identity.nodeId,
      lamportClock: maxItemLamport,
      sinceCursor,
      toCursor,
      createdAt: new Date().toISOString(),
      archiveResync,
      principals: snapshot.principals,
      projects: snapshot.projects,
      modules: snapshot.modules,
      nodes: items,
      links,
      archiveManifests: archiveResync || sinceCursor === 0 ? snapshot.archiveManifests : snapshot.archiveManifests.filter((m) => includedNodeIds.has(m.nodeId))
    }

    return {
      ...withoutDigest,
      bundleDigest: computeBundleDigest(withoutDigest)
    }
  }

  async applyDeltaBundle(input: {
    bundle: FederationDeltaBundle
    peerId?: string
    expectedPeerPublicKey?: string
  }): Promise<ApplyBundleResult> {
    const { bundle } = input
    const sourcePeerId = input.peerId ?? bundle.sourcePeerId

    const { bundleDigest, ...withoutDigest } = bundle
    if (bundleDigest !== computeBundleDigest(withoutDigest)) {
      throw new Error('bundle_digest_mismatch')
    }

    if (input.expectedPeerPublicKey) {
      const peer = await this.federation.getPeer(bundle.workspaceId, sourcePeerId)
      if (!peer || peer.status !== 'active') {
        throw new Error('untrusted_peer')
      }
      if (peer.publicKey !== input.expectedPeerPublicKey) {
        throw new Error('peer_key_mismatch')
      }
    }

    const alreadyApplied = await this.federation.hasBundleDigest(
      bundle.workspaceId,
      'inbound',
      sourcePeerId,
      bundle.bundleDigest
    )
    if (alreadyApplied) {
      const ack = signFederationAck(
        this.identity,
        buildFederationAckPayload({
          bundle,
          identity: this.identity,
          appliedCount: 0,
          conflictCount: 0
        })
      )
      return {
        status: 'duplicate',
        bundleId: bundle.bundleId,
        bundleDigest: bundle.bundleDigest,
        appliedCount: 0,
        conflictCount: 0,
        conflicts: [],
        ack
      }
    }

    await this.nextLamportClock(bundle.workspaceId, bundle.lamportClock)
    await this.federation.ensureDependencies({
      principals: bundle.principals,
      projects: bundle.projects,
      modules: bundle.modules
    })

    let appliedCount = 0
    const conflicts: FederationConflictRow[] = []
    const revisionAcks: AckEnvelope[] = []

    for (const item of bundle.nodes) {
      const remoteNode = item.node
      const remoteDigest = item.contentDigest || nodeContentDigest(remoteNode)
      const remoteLamport = item.lamportClock
      const remoteLatestRev = item.revisions[item.revisions.length - 1]
      const localNode = await this.nodeStore.get(remoteNode.id)

      if (!localNode) {
        const meta = {
          ...remoteNode.meta,
          federationLamport: remoteLamport,
          federationSyncedVersion: remoteNode.version,
          federationDigest: remoteDigest,
          federationSourcePeer: sourcePeerId
        }
        await this.federation.applyReplicatedNode({
          action: 'insert_new',
          node: { ...remoteNode, meta },
          revisions: item.revisions
        })
        appliedCount += 1
      } else {
        const localDigest = nodeContentDigest(localNode)
        const localLamport = effectiveNodeLamport(localNode)
        const localRevs = await this.nodeStore.revisions(localNode.id)
        const localLatestRev = localRevs[0]
        const localMaxRevVersion = localRevs.reduce((max, r) => Math.max(max, r.version), localNode.version)

        const decision = resolveDeterministicConflict({
          localLamport,
          localDigest,
          remoteLamport,
          remoteDigest
        })

        if (decision.winner === 'identical') {
          // Still ensure any confirmed archive dkgRef is preserved if missing locally.
          if (remoteNode.dkgRef && !localNode.dkgRef && remoteLatestRev) {
            const newVersion = localMaxRevVersion + 1
            const updatedMeta = {
              ...localNode.meta,
              federationLamport: Math.max(localLamport, remoteLamport),
              federationSyncedVersion: newVersion,
              federationDigest: remoteDigest,
              federationSourcePeer: sourcePeerId
            }
            await this.federation.applyReplicatedNode({
              action: 'remote_wins',
              node: { ...localNode, dkgRef: remoteNode.dkgRef },
              winningRevision: remoteLatestRev,
              newVersion,
              updatedMeta
            })
            appliedCount += 1
          }
        } else if (decision.winner === 'remote') {
          const newVersion = localMaxRevVersion + 1
          const resolvedLamport = Math.max(localLamport, remoteLamport)
          const updatedMeta = {
            ...remoteNode.meta,
            federationLamport: resolvedLamport,
            federationSyncedVersion: newVersion,
            federationDigest: remoteDigest,
            federationSourcePeer: sourcePeerId
          }
          const winningRevision: NodeRevision = remoteLatestRev ?? {
            id: prefixedId('rev'),
            nodeId: remoteNode.id,
            version: newVersion,
            snapshot: { ...remoteNode, version: newVersion, meta: updatedMeta },
            diff: null,
            authorPrincipalId: remoteNode.updatedBy,
            causeNodeId: null,
            createdAt: remoteNode.updatedAt
          }
          await this.federation.applyReplicatedNode({
            action: 'remote_wins',
            node: remoteNode,
            winningRevision,
            newVersion,
            updatedMeta
          })
          const conflict = await this.federation.recordConflict({
            workspaceId: bundle.workspaceId,
            nodeId: localNode.id,
            localRevisionId: localLatestRev?.id ?? `${localNode.id}:v${localNode.version}`,
            remoteRevisionId: winningRevision.id,
            winningRevisionId: winningRevision.id,
            losingRevisionId: localLatestRev?.id ?? `${localNode.id}:v${localNode.version}`,
            localLamport,
            remoteLamport,
            localDigest,
            remoteDigest,
            sourcePeerId,
            resolutionPolicy: decision.policy,
            losingSnapshot: localLatestRev?.snapshot ?? (localNode as unknown as Record<string, unknown>)
          })
          conflicts.push(conflict)
          appliedCount += 1
        } else {
          // Local wins: preserve the losing remote revision in both federation_conflicts & node_revisions!
          const losingVersion = localMaxRevVersion + 1
          const winningVersion = localMaxRevVersion + 2
          const resolvedLamport = Math.max(localLamport, remoteLamport)
          const updatedMeta = {
            ...localNode.meta,
            federationLamport: resolvedLamport,
            federationSyncedVersion: winningVersion,
            federationDigest: localDigest,
            federationSourcePeer: sourcePeerId
          }
          const losingRevision: NodeRevision = remoteLatestRev ?? {
            id: prefixedId('rev'),
            nodeId: remoteNode.id,
            version: remoteNode.version,
            snapshot: remoteNode as unknown as Record<string, unknown>,
            diff: null,
            authorPrincipalId: remoteNode.updatedBy,
            causeNodeId: null,
            createdAt: remoteNode.updatedAt
          }
          await this.federation.applyReplicatedNode({
            action: 'local_wins_preserve_loser',
            nodeId: localNode.id,
            losingRevision,
            winningSnapshot: (localLatestRev?.snapshot ?? localNode) as Record<string, unknown>,
            winningAuthorPrincipalId: localNode.updatedBy,
            losingVersion,
            winningVersion,
            updatedMeta
          })
          const conflict = await this.federation.recordConflict({
            workspaceId: bundle.workspaceId,
            nodeId: localNode.id,
            localRevisionId: localLatestRev?.id ?? `${localNode.id}:v${localNode.version}`,
            remoteRevisionId: losingRevision.id,
            winningRevisionId: localLatestRev?.id ?? `${localNode.id}:v${localNode.version}`,
            losingRevisionId: losingRevision.id,
            localLamport,
            remoteLamport,
            localDigest,
            remoteDigest,
            sourcePeerId,
            resolutionPolicy: decision.policy,
            losingSnapshot: losingRevision.snapshot as Record<string, unknown>
          })
          conflicts.push(conflict)
          appliedCount += 1
        }
      }

      if (remoteLatestRev && (remoteNode.type === 'handoff' || remoteNode.type === 'task')) {
        const subgraph = remoteNode.moduleId ? `module/${remoteNode.moduleId}` : `workspace/${remoteNode.workspaceId}`
        const revHash = `sha256:${sha256Hex(canonicalJson(remoteLatestRev.snapshot))}`
        revisionAcks.push(
          signAck(
            {
              peerId: this.identity.nodeId,
              privateKeyPem: this.identity.signingPrivateKeyPem,
              publicKeyPem: this.identity.signingPublicKeyPem
            },
            buildAckPayload({
              revisionId: remoteLatestRev.id,
              contentHash: revHash,
              subgraph,
              identity: {
                peerId: this.identity.nodeId,
                publicKeyPem: this.identity.signingPublicKeyPem
              }
            })
          )
        )
      }
    }

    for (const link of bundle.links) {
      await this.federation.applyReplicatedLink(link)
    }

    for (const manifest of bundle.archiveManifests) {
      await this.federation.applyArchiveManifest(manifest)
    }

    const appliedAt = new Date().toISOString()
    await this.federation.recordBundle({
      workspaceId: bundle.workspaceId,
      bundleId: bundle.bundleId,
      bundleDigest: bundle.bundleDigest,
      direction: 'inbound',
      peerId: sourcePeerId,
      lamportClock: bundle.lamportClock,
      itemCount: bundle.nodes.length,
      archiveResync: bundle.archiveResync,
      summary: { appliedCount, conflictCount: conflicts.length },
      appliedAt
    })

    await this.federation.updatePeerCursor(
      bundle.workspaceId,
      sourcePeerId,
      0,
      bundle.bundleDigest,
      appliedAt
    )

    const ack = signFederationAck(
      this.identity,
      buildFederationAckPayload({
        bundle,
        identity: this.identity,
        appliedCount,
        conflictCount: conflicts.length,
        receivedAt: appliedAt,
        revisionAcks
      })
    )

    return {
      status: 'applied',
      bundleId: bundle.bundleId,
      bundleDigest: bundle.bundleDigest,
      appliedCount,
      conflictCount: conflicts.length,
      conflicts,
      ack
    }
  }

  async queueOutboundSync(input: {
    workspaceId: string
    peerId: string
    kind?: FederationQueueKind
    archiveResync?: boolean
    nodeIds?: string[]
    sinceCursor?: number
  }): Promise<{ bundle: FederationDeltaBundle; envelope: RelayEnvelope; queueItem: FederationQueueRow }> {
    const peer = await this.federation.getPeer(input.workspaceId, input.peerId)
    if (!peer || peer.status !== 'active') {
      throw new Error(`active federation peer ${input.peerId} not found`)
    }
    if (!peer.encryptionPublicKey) {
      throw new Error(`peer ${input.peerId} is missing encryptionPublicKey for E2EE relay sealing`)
    }

    const bundle = await this.buildDeltaBundle({
      workspaceId: input.workspaceId,
      sinceCursor: input.sinceCursor ?? peer.syncCursor,
      archiveResync: input.archiveResync,
      nodeIds: input.nodeIds
    })

    const kind: FederationQueueKind =
      input.kind ??
      (bundle.archiveResync
        ? 'archive_resync'
        : bundle.nodes.some((n) => n.node.type === 'handoff')
          ? 'swm_handoff'
          : 'delta_bundle')

    const envelope = sealRelayEnvelope({
      bundle,
      sender: this.identity,
      recipient: { peerId: peer.peerId, encryptionPublicKeyPem: peer.encryptionPublicKey },
      kind
    })

    await this.federation.recordBundle({
      workspaceId: input.workspaceId,
      bundleId: bundle.bundleId,
      bundleDigest: bundle.bundleDigest,
      direction: 'outbound',
      peerId: peer.peerId,
      lamportClock: bundle.lamportClock,
      itemCount: bundle.nodes.length,
      archiveResync: bundle.archiveResync,
      summary: { kind, queuedForPeer: peer.peerId }
    })

    const { item } = await this.federation.enqueueBundle({
      workspaceId: input.workspaceId,
      peerId: peer.peerId,
      bundleId: bundle.bundleId,
      bundleDigest: bundle.bundleDigest,
      kind,
      envelope: envelope as unknown as Record<string, unknown>,
      lamportClock: bundle.lamportClock
    })

    return { bundle, envelope, queueItem: item }
  }

  async replayQueue(input: {
    workspaceId: string
    peerId?: string
    transport: RelayTransport
    now?: Date
  }): Promise<ReplayQueueSummary> {
    const now = input.now ?? new Date()
    const items = await this.federation.listQueue(input.workspaceId, {
      peerId: input.peerId,
      states: ['queued'],
      dueBefore: now.toISOString(),
      limit: 100
    })

    const summary: ReplayQueueSummary = {
      checked: items.length,
      delivered: 0,
      retried: 0,
      failed: 0,
      acks: []
    }

    for (const item of items) {
      const peer = await this.federation.getPeer(item.workspaceId, item.peerId)
      if (!peer || peer.status !== 'active') {
        const updated = await this.federation.markQueueRetry(item.id, 'peer_inactive_or_missing', null, 1)
        if (updated?.state === 'failed') summary.failed += 1
        continue
      }

      await this.federation.markQueueInFlight(item.id)
      const envelope = item.envelope as unknown as RelayEnvelope

      try {
        const ack = await input.transport(peer, envelope, item)
        if (
          ack.peerId !== peer.peerId ||
          ack.bundleDigest !== item.bundleDigest ||
          !verifyFederationAck(ack, peer.publicKey)
        ) {
          const nextAttempt = new Date(now.getTime() + this.retryDelayMs(item.attempts)).toISOString()
          const retried = await this.federation.markQueueRetry(
            item.id,
            'invalid_ack_signature',
            nextAttempt,
            this.maxQueueAttempts
          )
          if (retried?.state === 'failed') summary.failed += 1
          else summary.retried += 1
          continue
        }

        await this.federation.markQueueAcked(
          item.id,
          ack as unknown as Record<string, unknown>,
          ack.receivedAt
        )
        await this.federation.updatePeerCursor(
          item.workspaceId,
          peer.peerId,
          envelope.toCursor ?? item.lamportClock,
          item.bundleDigest,
          ack.receivedAt
        )
        if (this.memoryService && Array.isArray(ack.revisionAcks)) {
          for (const revAck of ack.revisionAcks) {
            await this.memoryService.ingestAck(revAck)
          }
        }
        summary.delivered += 1
        summary.acks.push(ack)
      } catch (error) {
        const nextAttempt = new Date(now.getTime() + this.retryDelayMs(item.attempts)).toISOString()
        const message = error instanceof Error ? error.message : String(error)
        const retried = await this.federation.markQueueRetry(
          item.id,
          message,
          nextAttempt,
          this.maxQueueAttempts
        )
        if (retried?.state === 'failed') summary.failed += 1
        else summary.retried += 1
      }
    }

    return summary
  }

  /**
   * Persistent Archive re-sync on peer recovery:
   * rebuilds from confirmed archive manifests + nodes and replays via transport if provided.
   */
  async recoverPeerFromArchive(input: {
    workspaceId: string
    peerId: string
    transport?: RelayTransport
  }): Promise<{
    bundle: FederationDeltaBundle
    envelope: RelayEnvelope
    queueItem: FederationQueueRow
    replay?: ReplayQueueSummary
  }> {
    const queued = await this.queueOutboundSync({
      workspaceId: input.workspaceId,
      peerId: input.peerId,
      kind: 'archive_resync',
      archiveResync: true,
      sinceCursor: 0
    })
    if (!input.transport) return queued
    const replay = await this.replayQueue({
      workspaceId: input.workspaceId,
      peerId: input.peerId,
      transport: input.transport
    })
    return { ...queued, replay }
  }

  /**
   * Handle an incoming E2EE RelayEnvelope from a pinned peer:
   * authenticates sender Ed25519 signature, decrypts payload, applies bundle, returns Signed ACK.
   */
  async receiveRelayEnvelope(envelope: RelayEnvelope): Promise<ApplyBundleResult> {
    const peer = await this.federation.getPeer(envelope.workspaceId, envelope.senderPeerId)
    if (!peer || peer.status !== 'active') {
      throw new Error('untrusted_peer')
    }
    const bundle = openRelayEnvelope({
      envelope,
      recipientEncryptionPrivateKeyPem: this.identity.encryptionPrivateKeyPem,
      expectedSenderPublicKeyPem: peer.publicKey
    })
    return this.applyDeltaBundle({
      bundle,
      peerId: peer.peerId,
      expectedPeerPublicKey: peer.publicKey
    })
  }
}

/**
 * HTTP RelayTransport helper for delivering sealed envelopes to a peer's `/api/v1/federation/relay` endpoint.
 */
export function createHttpRelayTransport(options: { bearerToken?: string; fetchImpl?: typeof fetch } = {}): RelayTransport {
  const fetchFn = options.fetchImpl ?? fetch
  return async (peer, envelope) => {
    if (!peer.relayUrl) throw new Error(`peer ${peer.peerId} has no relayUrl`)
    const url = `${peer.relayUrl.replace(/\/+$/, '')}/api/v1/federation/relay`
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (options.bearerToken) headers.authorization = `Bearer ${options.bearerToken}`

    const res = await fetchFn(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ envelope })
    })
    if (!res.ok) {
      const text = await res.text()
      throw new Error(`relay_http_${res.status}: ${text}`)
    }
    const body = (await res.json()) as { ack: FederationAckEnvelope }
    if (!body?.ack) throw new Error('relay_missing_ack')
    return body.ack
  }
}
