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
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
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
const IDENTITY_KEY_INFO = Buffer.from('opendkg-federation-identity-v1', 'utf8')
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

export interface LoadOrCreateFederationIdentityOptions {
  federation: FederationStore
  nodeId: string
  keySecret?: string
  slot?: string
}

function deriveIdentityStorageKey(keySecret: string, slot: string): Buffer {
  return Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(keySecret, 'utf8'),
      Buffer.from('opendkg-fed-identity-salt', 'utf8'),
      Buffer.concat([IDENTITY_KEY_INFO, Buffer.from(`:${slot}`, 'utf8')]),
      32
    )
  )
}

function encryptPrivateKeyPem(pem: string, keySecret: string, slot: string): string {
  const key = deriveIdentityStorageKey(keySecret, slot)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([cipher.update(Buffer.from(pem, 'utf8')), cipher.final()])
  const tag = cipher.getAuthTag()
  return `enc:v1:${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`
}

function decryptPrivateKeyPem(stored: string, keySecret: string | undefined, slot: string): string {
  if (!stored.startsWith('enc:v1:')) return stored
  if (!keySecret) {
    throw new Error('federation_key_secret_required')
  }
  const parts = stored.split(':')
  if (parts.length !== 5) {
    throw new Error('invalid_encrypted_federation_key')
  }
  const [, , ivB64, tagB64, ctB64] = parts
  const key = deriveIdentityStorageKey(keySecret, slot)
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64!, 'base64'))
  decipher.setAuthTag(Buffer.from(tagB64!, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(ctB64!, 'base64')), decipher.final()]).toString('utf8')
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

/**
 * Load a persisted federation node keypair from SQLite/PostgreSQL, or generate and persist
 * a new one cleanly so pinned public keys survive restarts.
 */
export async function loadOrCreateFederationIdentity(
  options: LoadOrCreateFederationIdentityOptions
): Promise<FederationNodeIdentity> {
  const slot = options.slot ?? 'default'
  const existing = await options.federation.getNodeIdentity(slot)
  if (existing) {
    const signingPrivateKeyPem = existing.encrypted
      ? decryptPrivateKeyPem(existing.ed25519PrivateKey, options.keySecret, slot)
      : existing.ed25519PrivateKey
    const encryptionPrivateKeyPem = existing.encrypted
      ? decryptPrivateKeyPem(existing.x25519PrivateKey, options.keySecret, slot)
      : existing.x25519PrivateKey

    if (!existing.encrypted && options.keySecret) {
      await options.federation.saveNodeIdentity({
        slot,
        nodeId: existing.nodeId,
        ed25519PublicKey: existing.ed25519PublicKey,
        ed25519PrivateKey: encryptPrivateKeyPem(signingPrivateKeyPem, options.keySecret, slot),
        x25519PublicKey: existing.x25519PublicKey,
        x25519PrivateKey: encryptPrivateKeyPem(encryptionPrivateKeyPem, options.keySecret, slot),
        encrypted: true
      })
    }

    return {
      nodeId: existing.nodeId,
      signingPublicKeyPem: existing.ed25519PublicKey,
      signingPrivateKeyPem,
      encryptionPublicKeyPem: existing.x25519PublicKey,
      encryptionPrivateKeyPem
    }
  }

  const created = createFederationNodeIdentity(options.nodeId)
  const useEncrypted = Boolean(options.keySecret)
  await options.federation.saveNodeIdentity({
    slot,
    nodeId: created.nodeId,
    ed25519PublicKey: created.signingPublicKeyPem,
    ed25519PrivateKey: options.keySecret
      ? encryptPrivateKeyPem(created.signingPrivateKeyPem, options.keySecret, slot)
      : created.signingPrivateKeyPem,
    x25519PublicKey: created.encryptionPublicKeyPem,
    x25519PrivateKey: options.keySecret
      ? encryptPrivateKeyPem(created.encryptionPrivateKeyPem, options.keySecret, slot)
      : created.encryptionPrivateKeyPem,
    encrypted: useEncrypted
  })
  return created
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
  bundleSignature?: string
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

export function computeBundleDigest(bundle: Omit<FederationDeltaBundle, 'bundleDigest' | 'bundleSignature'>): string {
  return `sha256:${sha256Hex(canonicalJson(bundle))}`
}

export function signDeltaBundle(
  bundle: Omit<FederationDeltaBundle, 'bundleSignature'> | FederationDeltaBundle,
  signingPrivateKeyPem: string
): string {
  const { bundleSignature: _sig, ...signable } = bundle as FederationDeltaBundle
  return sign(
    null,
    Buffer.from(canonicalJson(signable), 'utf8'),
    createPrivateKey(signingPrivateKeyPem)
  ).toString('base64')
}

export function verifyDeltaBundleSignature(bundle: FederationDeltaBundle, signingPublicKeyPem: string): boolean {
  if (!bundle.bundleSignature || typeof bundle.bundleSignature !== 'string') return false
  try {
    const { bundleSignature, ...signable } = bundle
    const { bundleDigest, ...withoutDigest } = signable
    if (bundleDigest !== computeBundleDigest(withoutDigest)) return false
    return verify(
      null,
      Buffer.from(canonicalJson(signable), 'utf8'),
      createPublicKey(signingPublicKeyPem),
      Buffer.from(bundleSignature, 'base64')
    )
  } catch {
    return false
  }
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
  const { bundleDigest, bundleSignature: _bundleSig, ...withoutDigest } = bundle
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

    const withoutDigest: Omit<FederationDeltaBundle, 'bundleDigest' | 'bundleSignature'> = {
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

    const baseBundle: Omit<FederationDeltaBundle, 'bundleSignature'> = {
      ...withoutDigest,
      bundleDigest: computeBundleDigest(withoutDigest)
    }

    return {
      ...baseBundle,
      bundleSignature: signDeltaBundle(baseBundle, this.identity.signingPrivateKeyPem)
    }
  }

  async applyDeltaBundle(input: {
    bundle: FederationDeltaBundle
    peerId?: string
    expectedPeerPublicKey?: string
    verifiedEnvelope?: boolean
    allowUnverifiedBundle?: boolean
  }): Promise<ApplyBundleResult> {
    const { bundle } = input
    const sourcePeerId = input.peerId ?? bundle.sourcePeerId

    if (input.peerId && input.peerId !== bundle.sourcePeerId) {
      throw new Error('peer_identity_mismatch')
    }

    const { bundleDigest, bundleSignature: _bundleSig, ...withoutDigest } = bundle
    if (bundleDigest !== computeBundleDigest(withoutDigest)) {
      throw new Error('bundle_digest_mismatch')
    }

    if (!input.verifiedEnvelope && !input.allowUnverifiedBundle) {
      const peer = await this.federation.getPeer(bundle.workspaceId, sourcePeerId)
      if (!peer || peer.status !== 'active') {
        throw new Error('untrusted_peer')
      }
      if (input.expectedPeerPublicKey && peer.publicKey !== input.expectedPeerPublicKey) {
        throw new Error('peer_key_mismatch')
      }
      if (!bundle.bundleSignature) {
        throw new Error('unsigned_delta_bundle')
      }
      if (!verifyDeltaBundleSignature(bundle, peer.publicKey)) {
        throw new Error('invalid_bundle_signature')
      }
    } else if (input.expectedPeerPublicKey) {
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

    // Pre-mutation cross-workspace validation before touching DB tables
    for (const proj of bundle.projects) {
      if (proj.workspaceId !== bundle.workspaceId) {
        throw new Error('cross_workspace_bundle_rejected')
      }
    }
    const incomingNodeIds = new Set<string>()
    for (const item of bundle.nodes) {
      if (item.node.workspaceId !== bundle.workspaceId) {
        throw new Error('cross_workspace_bundle_rejected')
      }
      for (const rev of item.revisions) {
        if (rev.nodeId !== item.node.id) {
          throw new Error('cross_workspace_bundle_rejected')
        }
      }
      const existingLocal = await this.nodeStore.get(item.node.id)
      if (existingLocal && existingLocal.workspaceId !== bundle.workspaceId) {
        throw new Error('cross_workspace_bundle_rejected')
      }
      incomingNodeIds.add(item.node.id)
    }
    for (const link of bundle.links) {
      if (!incomingNodeIds.has(link.fromNodeId)) {
        const fromNode = await this.nodeStore.get(link.fromNodeId)
        if (!fromNode || fromNode.workspaceId !== bundle.workspaceId) {
          throw new Error('cross_workspace_bundle_rejected')
        }
      }
      if (!incomingNodeIds.has(link.toNodeId)) {
        const toNode = await this.nodeStore.get(link.toNodeId)
        if (!toNode || toNode.workspaceId !== bundle.workspaceId) {
          throw new Error('cross_workspace_bundle_rejected')
        }
      }
    }
    for (const manifest of bundle.archiveManifests) {
      if (manifest.workspaceId !== bundle.workspaceId) {
        throw new Error('cross_workspace_bundle_rejected')
      }
      if (!incomingNodeIds.has(manifest.nodeId)) {
        const targetNode = await this.nodeStore.get(manifest.nodeId)
        if (targetNode && targetNode.workspaceId !== bundle.workspaceId) {
          throw new Error('cross_workspace_bundle_rejected')
        }
      }
    }

    await this.federation.validateBundleScope({
      workspaceId: bundle.workspaceId,
      projects: bundle.projects,
      modules: bundle.modules,
      nodes: bundle.nodes,
      archiveManifests: bundle.archiveManifests
    })

    await this.nextLamportClock(bundle.workspaceId, bundle.lamportClock)
    await this.federation.ensureDependencies({
      workspaceId: bundle.workspaceId,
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
            workspaceId: bundle.workspaceId,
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
      await this.federation.applyReplicatedLink(link, bundle.workspaceId)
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
    if (bundle.workspaceId !== envelope.workspaceId || bundle.sourcePeerId !== envelope.senderPeerId) {
      throw new Error('envelope_bundle_mismatch')
    }
    if (bundle.bundleSignature && !verifyDeltaBundleSignature(bundle, peer.publicKey)) {
      throw new Error('invalid_bundle_signature')
    }
    return this.applyDeltaBundle({
      bundle,
      peerId: peer.peerId,
      expectedPeerPublicKey: peer.publicKey,
      verifiedEnvelope: true
    })
  }
}

export interface ValidateRelayUrlOptions {
  allowInsecureDev?: boolean
}

export type RelayDnsLookup = (hostname: string) => Promise<Array<{ address: string; family?: number }>>

export interface AssertSafeRelayTargetOptions extends ValidateRelayUrlOptions {
  lookup?: RelayDnsLookup
}

function normalizeIpLiteral(rawIp: string): string {
  return rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0]!.toLowerCase()
}

function isPrivateOrReservedIpv4Parts(o0: number, o1: number, o2: number, o3: number): boolean {
  if (o0 === 0) return true // 0.0.0.0/8 "this network"
  if (o0 === 10) return true // 10.0.0.0/8 RFC1918
  if (o0 === 100 && o1 >= 64 && o1 <= 127) return true // 100.64.0.0/10 CGNAT RFC6598
  if (o0 === 127) return true // 127.0.0.0/8 loopback
  if (o0 === 169 && o1 === 254) return true // 169.254.0.0/16 link-local & cloud metadata
  if (o0 === 172 && o1 >= 16 && o1 <= 31) return true // 172.16.0.0/12 RFC1918
  if (o0 === 192 && o1 === 0 && o2 === 0) return true // 192.0.0.0/24 IETF protocol
  if (o0 === 192 && o1 === 168) return true // 192.168.0.0/16 RFC1918
  if (o0 === 198 && (o1 === 18 || o1 === 19)) return true // 198.18.0.0/15 benchmarking
  if (o0 >= 224) return true // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  void o3
  return false
}

function parseIpv6Groups(ip: string): number[] | null {
  const lower = ip.toLowerCase()
  const halves = lower.split('::')
  if (halves.length > 2) return null

  const expandHalf = (part: string): number[] | null => {
    if (!part) return []
    const tokens = part.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!
      if (tok.includes('.')) {
        if (i !== tokens.length - 1 || isIP(tok) !== 4) return null
        const octets = tok.split('.').map(Number)
        out.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!)
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null
        out.push(Number.parseInt(tok, 16))
      }
    }
    return out
  }

  const left = expandHalf(halves[0]!)
  if (!left) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  const right = expandHalf(halves[1]!)
  if (!right) return null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...Array.from({ length: missing }, () => 0), ...right]
}

/** Return true if `ip` is loopback, RFC1918 private, CGNAT, link-local, metadata, multicast, or ULA. */
export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = normalizeIpLiteral(ip)
  const family = isIP(normalized)
  if (family === 4) {
    const [o0, o1, o2, o3] = normalized.split('.').map(Number)
    return isPrivateOrReservedIpv4Parts(o0!, o1!, o2!, o3!)
  }
  if (family !== 6) return true

  const groups = parseIpv6Groups(normalized)
  if (!groups) return true

  const allZeroExceptLast = groups.slice(0, 7).every((g) => g === 0)
  if (allZeroExceptLast && (groups[7] === 0 || groups[7] === 1)) return true // :: or ::1

  // IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96), or NAT64 (64:ff9b::/96)
  const isV4Mapped = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff
  const isV4Compatible = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0
  const isNat64 = groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0
  if (isV4Mapped || isV4Compatible || isNat64) {
    const o0 = (groups[6]! >> 8) & 0xff
    const o1 = groups[6]! & 0xff
    const o2 = (groups[7]! >> 8) & 0xff
    const o3 = groups[7]! & 0xff
    return isPrivateOrReservedIpv4Parts(o0, o1, o2, o3)
  }

  const g0 = groups[0]!
  if ((g0 & 0xfe00) === 0xfc00) return true // fc00::/7 Unique Local Address
  if ((g0 & 0xffc0) === 0xfe80) return true // fe80::/10 Link-local
  if ((g0 & 0xffc0) === 0xfec0) return true // fec0::/10 Deprecated site-local
  if ((g0 & 0xff00) === 0xff00) return true // ff00::/8 Multicast
  if (g0 === 0x2002) return true // 2002::/16 6to4 IPv4-embedded tunnel
  if (g0 === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true // 100::/64 Discard-Only
  if (g0 === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001) return true // 64:ff9b:1::/48 Local-use NAT64
  return false
}

function isLoopbackHost(hostname: string): boolean {
  const host = normalizeIpLiteral(hostname.replace(/\.$/, ''))
  return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1'
}

/** Validate a federation peer `relayUrl` against HTTPS-only and SSRF hostname/IP policies. */
export function validateRelayUrl(rawUrl: string, options: ValidateRelayUrlOptions = {}): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('invalid_relay_url')
  }

  if (parsed.username || parsed.password) {
    throw new Error('invalid_relay_url: credentials disallowed')
  }

  if (options.allowInsecureDev) {
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('invalid_relay_url: unsupported protocol')
    }
    if (parsed.search || parsed.hash || (parsed.pathname !== '/' && parsed.pathname !== '')) {
      throw new Error('invalid_relay_url: query, hash, and non-root paths are disallowed')
    }
    return parsed
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('insecure_relay_url: HTTPS is required unless allowInsecureDev is enabled')
  }

  const host = normalizeIpLiteral(parsed.hostname.replace(/\.$/, ''))
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.arpa') ||
    host === 'metadata.google.internal'
  ) {
    throw new Error(`ssrf_blocked_relay_target: forbidden host ${parsed.hostname}`)
  }

  if (isIP(host) !== 0 && isPrivateOrReservedIp(host)) {
    throw new Error(`ssrf_blocked_relay_target: private or reserved IP ${parsed.hostname}`)
  }

  if (parsed.search || parsed.hash || (parsed.pathname !== '/' && parsed.pathname !== '')) {
    throw new Error('invalid_relay_url: query, hash, and non-root paths are disallowed')
  }

  return parsed
}

/** Validate `relayUrl` and resolve DNS to block private/loopback/metadata IP rebinding (SSRF). */
export async function assertSafeRelayTarget(
  rawUrl: string,
  options: AssertSafeRelayTargetOptions = {}
): Promise<URL> {
  const parsed = validateRelayUrl(rawUrl, options)
  if (options.allowInsecureDev) return parsed

  const host = normalizeIpLiteral(parsed.hostname.replace(/\.$/, ''))
  if (isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error(`ssrf_blocked_relay_target: private or reserved IP ${host}`)
    }
    return parsed
  }

  const resolveHost: RelayDnsLookup =
    options.lookup ?? ((hostname) => dnsLookup(hostname, { all: true }))
  let records: Array<{ address: string }>
  try {
    records = await resolveHost(host)
  } catch {
    throw new Error(`relay_dns_resolution_failed: ${host}`)
  }
  if (!records || records.length === 0) {
    throw new Error(`relay_dns_resolution_failed: ${host}`)
  }
  for (const record of records) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new Error(`ssrf_blocked_relay_target: ${host} resolved to private/reserved IP ${record.address}`)
    }
  }
  return parsed
}

/**
 * HTTP RelayTransport helper for delivering sealed envelopes to a peer's `/api/v1/federation/relay` endpoint.
 */
export function createHttpRelayTransport(
  options: {
    relayToken?: string
    /** Allowlisted origins, host:ports, or hostnames authorized to receive `relayToken`. */
    allowedTokenHosts?: string[]
    /** @deprecated Prefer relayToken; caller session bearer tokens must never be forwarded. */
    bearerToken?: string
    fetchImpl?: typeof fetch
    allowInsecureDev?: boolean
    lookup?: RelayDnsLookup
    timeoutMs?: number
  } = {}
): RelayTransport {
  const fetchFn = options.fetchImpl ?? fetch
  const token = options.relayToken ?? options.bearerToken
  const allowedHosts = (options.allowedTokenHosts ?? []).map((entry) => entry.trim().toLowerCase()).filter(Boolean)
  const timeoutMs = options.timeoutMs ?? 15_000
  return async (peer, envelope) => {
    if (!peer.relayUrl) throw new Error(`peer ${peer.peerId} has no relayUrl`)
    const safeUrl = await assertSafeRelayTarget(peer.relayUrl, {
      allowInsecureDev: options.allowInsecureDev,
      lookup: options.lookup
    })
    const url = new URL('/api/v1/federation/relay', safeUrl.origin).toString()
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    const shouldAttachToken = Boolean(
      token &&
        (allowedHosts.length > 0
          ? allowedHosts.includes(safeUrl.origin.toLowerCase()) ||
            allowedHosts.includes(safeUrl.host.toLowerCase()) ||
            allowedHosts.includes(safeUrl.hostname.toLowerCase())
          : options.allowInsecureDev === true && isLoopbackHost(safeUrl.hostname))
    )
    if (shouldAttachToken) headers.authorization = `Bearer ${token}`

    const res = await fetchFn(url, {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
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
