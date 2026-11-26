// SPDX-License-Identifier: GPL-3.0-or-later
import { uuidv7 } from '@opendkg/core'
import type { LinkRelation, NodeEnvelope, NodeLink, NodeRevision, NodeType } from '@opendkg/shared'
import type { DbHandle } from '../client.js'
import { normalizeTimestamp, readJson, searchTextOf } from './contract.js'

export type FederationMode = 'local' | 'self_hosted' | 'hybrid'
export type FederationPeerStatus = 'active' | 'paused' | 'revoked'
export type FederationQueueKind = 'delta_bundle' | 'swm_handoff' | 'archive_resync'
export type FederationQueueState = 'queued' | 'in_flight' | 'acked' | 'failed'
export type FederationConflictStatus = 'open' | 'resolved'
export type FederationBundleDirection = 'outbound' | 'inbound'

export type FederationScopeErrorCode =
  | 'cross_workspace_node_collision'
  | 'cross_workspace_link_rejected'
  | 'cross_workspace_manifest_rejected'

export class FederationScopeError extends Error {
  constructor(
    readonly code: FederationScopeErrorCode,
    message: string
  ) {
    super(`${code}: ${message}`)
    this.name = 'FederationScopeError'
  }
}

export interface FederationNodeIdentityRow {
  slot: string
  nodeId: string
  ed25519PublicKey: string
  ed25519PrivateKey: string
  x25519PublicKey: string
  x25519PrivateKey: string
  encrypted: boolean
  createdAt: string
  updatedAt: string
}

export interface SaveFederationNodeIdentityInput {
  slot?: string
  nodeId: string
  ed25519PublicKey: string
  ed25519PrivateKey: string
  x25519PublicKey: string
  x25519PrivateKey: string
  encrypted: boolean
  createdAt?: string
  updatedAt?: string
}

export interface FederationPeerRow {
  id: string
  workspaceId: string
  peerId: string
  displayName: string
  publicKey: string
  encryptionPublicKey: string | null
  relayUrl: string
  mode: FederationMode
  status: FederationPeerStatus
  syncCursor: number
  lastBundleDigest: string | null
  lastSyncedAt: string | null
  createdAt: string
  updatedAt: string
  rotatedAt: string | null
}

export interface SaveFederationPeerInput {
  id?: string
  workspaceId: string
  peerId: string
  displayName?: string
  publicKey: string
  encryptionPublicKey?: string | null
  relayUrl?: string
  mode?: FederationMode
  status?: FederationPeerStatus
  syncCursor?: number
  lastBundleDigest?: string | null
  lastSyncedAt?: string | null
  rotatedAt?: string | null
}

export interface FederationQueueRow {
  id: string
  workspaceId: string
  peerId: string
  bundleId: string
  bundleDigest: string
  kind: FederationQueueKind
  envelope: Record<string, unknown>
  lamportClock: number
  state: FederationQueueState
  attempts: number
  nextAttemptAt: string | null
  lastError: string | null
  ack: Record<string, unknown> | null
  ackedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface EnqueueFederationBundleInput {
  workspaceId: string
  peerId: string
  bundleId: string
  bundleDigest: string
  kind?: FederationQueueKind
  envelope: Record<string, unknown>
  lamportClock: number
}

export interface FederationConflictRow {
  id: string
  workspaceId: string
  nodeId: string
  localRevisionId: string
  remoteRevisionId: string
  winningRevisionId: string
  losingRevisionId: string
  localLamport: number
  remoteLamport: number
  localDigest: string
  remoteDigest: string
  sourcePeerId: string
  resolutionPolicy: string
  losingSnapshot: Record<string, unknown>
  status: FederationConflictStatus
  createdAt: string
  resolvedAt: string | null
}

export interface RecordFederationConflictInput {
  workspaceId: string
  nodeId: string
  localRevisionId: string
  remoteRevisionId: string
  winningRevisionId: string
  losingRevisionId: string
  localLamport: number
  remoteLamport: number
  localDigest: string
  remoteDigest: string
  sourcePeerId: string
  resolutionPolicy: string
  losingSnapshot: Record<string, unknown>
}

export interface FederationBundleRow {
  id: string
  workspaceId: string
  bundleId: string
  bundleDigest: string
  direction: FederationBundleDirection
  peerId: string
  lamportClock: number
  itemCount: number
  archiveResync: boolean
  summary: Record<string, unknown>
  createdAt: string
  appliedAt: string | null
}

export interface RecordFederationBundleInput {
  workspaceId: string
  bundleId: string
  bundleDigest: string
  direction: FederationBundleDirection
  peerId: string
  lamportClock: number
  itemCount: number
  archiveResync?: boolean
  summary?: Record<string, unknown>
  appliedAt?: string | null
}

export interface ReplicatedPrincipal {
  id: string
  kind: 'human' | 'agent' | 'system'
  displayName: string
  ownerPrincipalId: string | null
  capabilities: string[]
  status: 'active' | 'suspended' | 'revoked'
  createdAt: string
}

export interface ReplicatedProject {
  id: string
  workspaceId: string
  slug: string
  name: string
  createdAt: string
}

export interface ReplicatedModule {
  id: string
  projectId: string
  slug: string
  name: string
  description: string
  createdAt: string
}

export interface ReplicatedArchiveManifest {
  revisionId: string
  nodeId: string
  workspaceId: string
  contentHash: string
  state: 'PENDING' | 'CONFIRMED' | 'FAILED'
  dkgRef: string | null
  createdAt: string
  confirmedAt: string | null
}

export interface WorkspaceDeltaSnapshot {
  principals: ReplicatedPrincipal[]
  projects: ReplicatedProject[]
  modules: ReplicatedModule[]
  nodes: Array<{
    node: NodeEnvelope
    revisions: NodeRevision[]
  }>
  links: NodeLink[]
  archiveManifests: ReplicatedArchiveManifest[]
  eventSeqByNodeId: Record<string, number>
  maxEventSeq: number
}

export type ReplicateNodeInput =
  | {
      action: 'insert_new'
      node: NodeEnvelope
      revisions: NodeRevision[]
    }
  | {
      action: 'remote_wins'
      node: NodeEnvelope
      winningRevision: NodeRevision
      newVersion: number
      updatedMeta: Record<string, unknown>
    }
  | {
      action: 'local_wins_preserve_loser'
      workspaceId: string
      nodeId: string
      losingRevision: NodeRevision
      winningSnapshot: Record<string, unknown>
      winningAuthorPrincipalId: string
      losingVersion: number
      winningVersion: number
      updatedMeta: Record<string, unknown>
    }

export interface FederationStore {
  getNodeIdentity(slot?: string): Promise<FederationNodeIdentityRow | null>
  saveNodeIdentity(input: SaveFederationNodeIdentityInput): Promise<FederationNodeIdentityRow>

  savePeer(input: SaveFederationPeerInput): Promise<FederationPeerRow>
  getPeer(workspaceId: string, peerId: string): Promise<FederationPeerRow | null>
  listPeers(workspaceId: string, status?: FederationPeerStatus): Promise<FederationPeerRow[]>
  updatePeerCursor(
    workspaceId: string,
    peerId: string,
    syncCursor: number,
    lastBundleDigest?: string | null,
    syncedAt?: string
  ): Promise<FederationPeerRow | null>
  revokePeer(workspaceId: string, peerId: string): Promise<boolean>

  enqueueBundle(input: EnqueueFederationBundleInput): Promise<{ item: FederationQueueRow; inserted: boolean }>
  getQueueItem(id: string): Promise<FederationQueueRow | null>
  listQueue(
    workspaceId: string,
    options?: { peerId?: string; states?: FederationQueueState[]; dueBefore?: string; limit?: number }
  ): Promise<FederationQueueRow[]>
  markQueueInFlight(id: string): Promise<void>
  markQueueAcked(id: string, ack: Record<string, unknown>, ackedAt?: string): Promise<FederationQueueRow | null>
  markQueueRetry(id: string, error: string, nextAttemptAt: string | null, maxAttempts?: number): Promise<FederationQueueRow | null>

  recordConflict(input: RecordFederationConflictInput): Promise<FederationConflictRow>
  listConflicts(
    workspaceId: string,
    options?: { nodeId?: string; status?: FederationConflictStatus; limit?: number }
  ): Promise<FederationConflictRow[]>
  resolveConflict(id: string): Promise<FederationConflictRow | null>

  recordBundle(input: RecordFederationBundleInput): Promise<{ bundle: FederationBundleRow; inserted: boolean }>
  hasBundleDigest(
    workspaceId: string,
    direction: FederationBundleDirection,
    peerId: string,
    bundleDigest: string
  ): Promise<boolean>
  listBundles(workspaceId: string, direction?: FederationBundleDirection, limit?: number): Promise<FederationBundleRow[]>
  maxLamportClock(workspaceId: string): Promise<number>

  snapshotWorkspaceData(workspaceId: string, nodeIds?: string[]): Promise<WorkspaceDeltaSnapshot>
  validateBundleScope(input: {
    workspaceId: string
    projects: ReplicatedProject[]
    modules: ReplicatedModule[]
    nodes: Array<{ node: NodeEnvelope }>
    archiveManifests: ReplicatedArchiveManifest[]
  }): Promise<void>
  ensureDependencies(input: {
    workspaceId?: string
    principals: ReplicatedPrincipal[]
    projects: ReplicatedProject[]
    modules: ReplicatedModule[]
  }): Promise<void>
  applyReplicatedNode(input: ReplicateNodeInput): Promise<void>
  applyReplicatedLink(link: NodeLink, expectedWorkspaceId?: string): Promise<void>
  applyArchiveManifest(manifest: ReplicatedArchiveManifest): Promise<void>
}

type Raw = string | Date | null | undefined

function iso(value: Raw): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  return normalizeTimestamp(String(value))
}

function mapNodeIdentity(row: Record<string, unknown>): FederationNodeIdentityRow {
  return {
    slot: String(row.slot),
    nodeId: String(row.node_id ?? row.nodeId),
    ed25519PublicKey: String(row.ed25519_public_key ?? row.ed25519PublicKey),
    ed25519PrivateKey: String(row.ed25519_private_key ?? row.ed25519PrivateKey),
    x25519PublicKey: String(row.x25519_public_key ?? row.x25519PublicKey),
    x25519PrivateKey: String(row.x25519_private_key ?? row.x25519PrivateKey),
    encrypted: Boolean(row.encrypted),
    createdAt: iso((row.created_at ?? row.createdAt) as Raw)!,
    updatedAt: iso((row.updated_at ?? row.updatedAt) as Raw)!
  }
}

function mapPeer(row: Record<string, unknown>): FederationPeerRow {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id ?? row.workspaceId),
    peerId: String(row.peer_id ?? row.peerId),
    displayName: String(row.display_name ?? row.displayName ?? ''),
    publicKey: String(row.public_key ?? row.publicKey),
    encryptionPublicKey: (row.encryption_public_key ?? row.encryptionPublicKey ?? null) as string | null,
    relayUrl: String(row.relay_url ?? row.relayUrl ?? ''),
    mode: (row.mode as FederationMode) ?? 'hybrid',
    status: (row.status as FederationPeerStatus) ?? 'active',
    syncCursor: Number(row.sync_cursor ?? row.syncCursor ?? 0),
    lastBundleDigest: (row.last_bundle_digest ?? row.lastBundleDigest ?? null) as string | null,
    lastSyncedAt: iso((row.last_synced_at ?? row.lastSyncedAt ?? null) as Raw),
    createdAt: iso((row.created_at ?? row.createdAt) as Raw)!,
    updatedAt: iso((row.updated_at ?? row.updatedAt) as Raw)!,
    rotatedAt: iso((row.rotated_at ?? row.rotatedAt ?? null) as Raw)
  }
}

function mapQueue(row: Record<string, unknown>): FederationQueueRow {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id ?? row.workspaceId),
    peerId: String(row.peer_id ?? row.peerId),
    bundleId: String(row.bundle_id ?? row.bundleId),
    bundleDigest: String(row.bundle_digest ?? row.bundleDigest),
    kind: (row.kind as FederationQueueKind) ?? 'delta_bundle',
    envelope: readJson<Record<string, unknown>>(row.envelope_json ?? row.envelopeJson, {}),
    lamportClock: Number(row.lamport_clock ?? row.lamportClock ?? 0),
    state: (row.state as FederationQueueState) ?? 'queued',
    attempts: Number(row.attempts ?? 0),
    nextAttemptAt: iso((row.next_attempt_at ?? row.nextAttemptAt ?? null) as Raw),
    lastError: (row.last_error ?? row.lastError ?? null) as string | null,
    ack: row.ack_json !== null && row.ack_json !== undefined ? readJson<Record<string, unknown>>(row.ack_json, {}) : null,
    ackedAt: iso((row.acked_at ?? row.ackedAt ?? null) as Raw),
    createdAt: iso((row.created_at ?? row.createdAt) as Raw)!,
    updatedAt: iso((row.updated_at ?? row.updatedAt) as Raw)!
  }
}

function mapConflict(row: Record<string, unknown>): FederationConflictRow {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id ?? row.workspaceId),
    nodeId: String(row.node_id ?? row.nodeId),
    localRevisionId: String(row.local_revision_id ?? row.localRevisionId),
    remoteRevisionId: String(row.remote_revision_id ?? row.remoteRevisionId),
    winningRevisionId: String(row.winning_revision_id ?? row.winningRevisionId),
    losingRevisionId: String(row.losing_revision_id ?? row.losingRevisionId),
    localLamport: Number(row.local_lamport ?? row.localLamport),
    remoteLamport: Number(row.remote_lamport ?? row.remoteLamport),
    localDigest: String(row.local_digest ?? row.localDigest),
    remoteDigest: String(row.remote_digest ?? row.remoteDigest),
    sourcePeerId: String(row.source_peer_id ?? row.sourcePeerId),
    resolutionPolicy: String(row.resolution_policy ?? row.resolutionPolicy),
    losingSnapshot: readJson<Record<string, unknown>>(row.losing_snapshot_json ?? row.losingSnapshotJson, {}),
    status: (row.status as FederationConflictStatus) ?? 'open',
    createdAt: iso((row.created_at ?? row.createdAt) as Raw)!,
    resolvedAt: iso((row.resolved_at ?? row.resolvedAt ?? null) as Raw)
  }
}

function mapBundle(row: Record<string, unknown>): FederationBundleRow {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id ?? row.workspaceId),
    bundleId: String(row.bundle_id ?? row.bundleId),
    bundleDigest: String(row.bundle_digest ?? row.bundleDigest),
    direction: row.direction as FederationBundleDirection,
    peerId: String(row.peer_id ?? row.peerId),
    lamportClock: Number(row.lamport_clock ?? row.lamportClock ?? 0),
    itemCount: Number(row.item_count ?? row.itemCount ?? 0),
    archiveResync: Boolean(row.archive_resync ?? row.archiveResync ?? false),
    summary: readJson<Record<string, unknown>>(row.summary_json ?? row.summaryJson, {}),
    createdAt: iso((row.created_at ?? row.createdAt) as Raw)!,
    appliedAt: iso((row.applied_at ?? row.appliedAt ?? null) as Raw)
  }
}

function mapNodeRow(row: Record<string, unknown>): NodeEnvelope {
  return {
    id: String(row.id),
    type: String(row.type) as NodeType,
    workspaceId: String(row.workspace_id),
    projectId: String(row.project_id),
    moduleId: (row.module_id ?? null) as string | null,
    key: String(row.key),
    title: String(row.title ?? ''),
    body: String(row.body ?? ''),
    status: String(row.status),
    version: Number(row.version),
    createdBy: String(row.created_by),
    updatedBy: String(row.updated_by),
    createdAt: iso(row.created_at as Raw)!,
    updatedAt: iso(row.updated_at as Raw)!,
    deletedAt: iso(row.deleted_at as Raw),
    dkgRef: (row.dkg_ref ?? null) as string | null,
    leaseOwner: (row.lease_owner ?? null) as string | null,
    leaseExpiresAt: iso(row.lease_expires_at as Raw),
    meta: readJson<Record<string, unknown>>(row.meta_json, {})
  }
}

function mapRevisionRow(row: Record<string, unknown>): NodeRevision {
  return {
    id: String(row.id),
    nodeId: String(row.node_id),
    version: Number(row.version),
    snapshot: readJson<Record<string, unknown>>(row.snapshot_json, {}),
    diff: row.diff_json ? readJson<Record<string, unknown>>(row.diff_json, {}) : null,
    authorPrincipalId: String(row.author_principal_id),
    causeNodeId: (row.cause_node_id ?? null) as string | null,
    createdAt: iso(row.created_at as Raw)!
  }
}

function mapLinkRow(row: Record<string, unknown>): NodeLink {
  return {
    id: String(row.id),
    fromNodeId: String(row.from_node_id),
    toNodeId: String(row.to_node_id),
    relation: String(row.relation) as LinkRelation,
    createdBy: String(row.created_by),
    createdAt: iso(row.created_at as Raw)!,
    meta: readJson<Record<string, unknown>>(row.meta_json, {})
  }
}

function createSqliteFederationStore(handle: Extract<DbHandle, { dialect: 'sqlite' }>): FederationStore {
  const { raw } = handle

  function upsertSearch(node: Pick<NodeEnvelope, 'id' | 'title' | 'key' | 'body' | 'meta' | 'deletedAt'>): void {
    raw.prepare('DELETE FROM node_search WHERE node_id = ?').run(node.id)
    if (node.deletedAt === null) {
      raw.prepare('INSERT INTO node_search (node_id, text) VALUES (?, ?)').run(node.id, searchTextOf(node))
    }
  }

  return {
    async getNodeIdentity(slot = 'default') {
      const row = raw.prepare('SELECT * FROM federation_node_identity WHERE slot = ?').get(slot) as
        | Record<string, unknown>
        | undefined
      return row ? mapNodeIdentity(row) : null
    },

    async saveNodeIdentity(input) {
      const slot = input.slot ?? 'default'
      const now = new Date().toISOString()
      const existing = raw.prepare('SELECT created_at FROM federation_node_identity WHERE slot = ?').get(slot) as
        | { created_at: string }
        | undefined
      const createdAt = existing?.created_at ?? input.createdAt ?? now
      const updatedAt = input.updatedAt ?? now
      raw
        .prepare(
          `INSERT INTO federation_node_identity
             (slot, node_id, ed25519_public_key, ed25519_private_key, x25519_public_key, x25519_private_key, encrypted, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?)
           ON CONFLICT (slot) DO UPDATE SET
             node_id = excluded.node_id,
             ed25519_public_key = excluded.ed25519_public_key,
             ed25519_private_key = excluded.ed25519_private_key,
             x25519_public_key = excluded.x25519_public_key,
             x25519_private_key = excluded.x25519_private_key,
             encrypted = excluded.encrypted,
             updated_at = excluded.updated_at`
        )
        .run(
          slot,
          input.nodeId,
          input.ed25519PublicKey,
          input.ed25519PrivateKey,
          input.x25519PublicKey,
          input.x25519PrivateKey,
          input.encrypted ? 1 : 0,
          createdAt,
          updatedAt
        )
      const saved = raw.prepare('SELECT * FROM federation_node_identity WHERE slot = ?').get(slot) as Record<
        string,
        unknown
      >
      return mapNodeIdentity(saved)
    },

    async savePeer(input) {
      const now = new Date().toISOString()
      const existing = raw
        .prepare('SELECT * FROM federation_peers WHERE workspace_id = ? AND peer_id = ?')
        .get(input.workspaceId, input.peerId) as Record<string, unknown> | undefined
      const id = existing ? String(existing.id) : (input.id ?? uuidv7())

      raw
        .prepare(
          `INSERT INTO federation_peers
             (id, workspace_id, peer_id, display_name, public_key, encryption_public_key, relay_url,
              mode, status, sync_cursor, last_bundle_digest, last_synced_at, created_at, updated_at, rotated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT (workspace_id, peer_id) DO UPDATE SET
             display_name = excluded.display_name,
             public_key = excluded.public_key,
             encryption_public_key = COALESCE(excluded.encryption_public_key, federation_peers.encryption_public_key),
             relay_url = excluded.relay_url,
             mode = excluded.mode,
             status = excluded.status,
             sync_cursor = COALESCE(?, federation_peers.sync_cursor),
             last_bundle_digest = COALESCE(?, federation_peers.last_bundle_digest),
             last_synced_at = COALESCE(?, federation_peers.last_synced_at),
             updated_at = excluded.updated_at,
             rotated_at = COALESCE(excluded.rotated_at, federation_peers.rotated_at)`
        )
        .run(
          id,
          input.workspaceId,
          input.peerId,
          input.displayName ?? (existing ? String(existing.display_name) : input.peerId),
          input.publicKey,
          input.encryptionPublicKey ?? null,
          input.relayUrl ?? (existing ? String(existing.relay_url) : ''),
          input.mode ?? (existing ? (existing.mode as FederationMode) : 'hybrid'),
          input.status ?? 'active',
          input.syncCursor ?? (existing ? Number(existing.sync_cursor) : 0),
          input.lastBundleDigest ?? null,
          input.lastSyncedAt ?? null,
          existing ? String(existing.created_at) : now,
          now,
          input.rotatedAt ?? null,
          input.syncCursor ?? null,
          input.lastBundleDigest ?? null,
          input.lastSyncedAt ?? null
        )

      const row = raw
        .prepare('SELECT * FROM federation_peers WHERE workspace_id = ? AND peer_id = ?')
        .get(input.workspaceId, input.peerId) as Record<string, unknown>
      return mapPeer(row)
    },

    async getPeer(workspaceId, peerId) {
      const row = raw
        .prepare('SELECT * FROM federation_peers WHERE workspace_id = ? AND peer_id = ?')
        .get(workspaceId, peerId) as Record<string, unknown> | undefined
      return row ? mapPeer(row) : null
    },

    async listPeers(workspaceId, status) {
      const rows = status
        ? raw
            .prepare('SELECT * FROM federation_peers WHERE workspace_id = ? AND status = ? ORDER BY created_at ASC')
            .all(workspaceId, status)
        : raw.prepare('SELECT * FROM federation_peers WHERE workspace_id = ? ORDER BY created_at ASC').all(workspaceId)
      return (rows as Record<string, unknown>[]).map(mapPeer)
    },

    async updatePeerCursor(workspaceId, peerId, syncCursor, lastBundleDigest, syncedAt = new Date().toISOString()) {
      raw
        .prepare(
          `UPDATE federation_peers
              SET sync_cursor = CASE WHEN sync_cursor < ? THEN ? ELSE sync_cursor END,
                  last_bundle_digest = COALESCE(?, last_bundle_digest),
                  last_synced_at = ?,
                  updated_at = ?
            WHERE workspace_id = ? AND peer_id = ?`
        )
        .run(syncCursor, syncCursor, lastBundleDigest ?? null, syncedAt, syncedAt, workspaceId, peerId)
      const row = raw
        .prepare('SELECT * FROM federation_peers WHERE workspace_id = ? AND peer_id = ?')
        .get(workspaceId, peerId) as Record<string, unknown> | undefined
      return row ? mapPeer(row) : null
    },

    async revokePeer(workspaceId, peerId) {
      const now = new Date().toISOString()
      const info = raw
        .prepare(
          `UPDATE federation_peers SET status = 'revoked', rotated_at = ?, updated_at = ? WHERE workspace_id = ? AND peer_id = ?`
        )
        .run(now, now, workspaceId, peerId)
      return info.changes > 0
    },

    async enqueueBundle(input) {
      const now = new Date().toISOString()
      const id = uuidv7()
      const info = raw
        .prepare(
          `INSERT INTO federation_queue
             (id, workspace_id, peer_id, bundle_id, bundle_digest, kind, envelope_json, lamport_clock,
              state, attempts, next_attempt_at, last_error, ack_json, acked_at, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?, 'queued', 0, ?, NULL, NULL, NULL, ?, ?)
           ON CONFLICT (workspace_id, peer_id, bundle_digest) DO NOTHING`
        )
        .run(
          id,
          input.workspaceId,
          input.peerId,
          input.bundleId,
          input.bundleDigest,
          input.kind ?? 'delta_bundle',
          JSON.stringify(input.envelope),
          input.lamportClock,
          now,
          now,
          now
        )
      const row = raw
        .prepare('SELECT * FROM federation_queue WHERE workspace_id = ? AND peer_id = ? AND bundle_digest = ?')
        .get(input.workspaceId, input.peerId, input.bundleDigest) as Record<string, unknown>
      return { item: mapQueue(row), inserted: info.changes > 0 }
    },

    async getQueueItem(id) {
      const row = raw.prepare('SELECT * FROM federation_queue WHERE id = ?').get(id) as
        | Record<string, unknown>
        | undefined
      return row ? mapQueue(row) : null
    },

    async listQueue(workspaceId, options = {}) {
      const clauses = ['workspace_id = ?']
      const params: unknown[] = [workspaceId]
      if (options.peerId) {
        clauses.push('peer_id = ?')
        params.push(options.peerId)
      }
      if (options.states && options.states.length > 0) {
        clauses.push(`state IN (${options.states.map(() => '?').join(',')})`)
        params.push(...options.states)
      }
      if (options.dueBefore) {
        clauses.push('(next_attempt_at IS NULL OR next_attempt_at <= ?)')
        params.push(options.dueBefore)
      }
      params.push(options.limit ?? 100)
      const rows = raw
        .prepare(`SELECT * FROM federation_queue WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC LIMIT ?`)
        .all(...params) as Record<string, unknown>[]
      return rows.map(mapQueue)
    },

    async markQueueInFlight(id) {
      const now = new Date().toISOString()
      raw.prepare(`UPDATE federation_queue SET state = 'in_flight', updated_at = ? WHERE id = ?`).run(now, id)
    },

    async markQueueAcked(id, ack, ackedAt = new Date().toISOString()) {
      raw
        .prepare(
          `UPDATE federation_queue
              SET state = 'acked', ack_json = ?, acked_at = ?, last_error = NULL, next_attempt_at = NULL, updated_at = ?
            WHERE id = ?`
        )
        .run(JSON.stringify(ack), ackedAt, ackedAt, id)
      const row = raw.prepare('SELECT * FROM federation_queue WHERE id = ?').get(id) as
        | Record<string, unknown>
        | undefined
      return row ? mapQueue(row) : null
    },

    async markQueueRetry(id, error, nextAttemptAt, maxAttempts = 5) {
      const existing = raw.prepare('SELECT attempts FROM federation_queue WHERE id = ?').get(id) as
        | { attempts: number }
        | undefined
      if (!existing) return null
      const attempts = Number(existing.attempts) + 1
      const exhausted = attempts >= maxAttempts
      const now = new Date().toISOString()
      raw
        .prepare(
          `UPDATE federation_queue
              SET state = ?, attempts = ?, last_error = ?, next_attempt_at = ?, updated_at = ?
            WHERE id = ?`
        )
        .run(exhausted ? 'failed' : 'queued', attempts, error, exhausted ? null : nextAttemptAt, now, id)
      const row = raw.prepare('SELECT * FROM federation_queue WHERE id = ?').get(id) as
        | Record<string, unknown>
        | undefined
      return row ? mapQueue(row) : null
    },

    async recordConflict(input) {
      const existing = raw
        .prepare(
          `SELECT * FROM federation_conflicts
            WHERE workspace_id = ? AND node_id = ? AND local_revision_id = ? AND remote_revision_id = ?`
        )
        .get(input.workspaceId, input.nodeId, input.localRevisionId, input.remoteRevisionId) as
        | Record<string, unknown>
        | undefined
      if (existing) return mapConflict(existing)

      const now = new Date().toISOString()
      const id = uuidv7()
      raw
        .prepare(
          `INSERT INTO federation_conflicts
             (id, workspace_id, node_id, local_revision_id, remote_revision_id, winning_revision_id, losing_revision_id,
              local_lamport, remote_lamport, local_digest, remote_digest, source_peer_id, resolution_policy,
              losing_snapshot_json, status, created_at, resolved_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'open',?,NULL)`
        )
        .run(
          id,
          input.workspaceId,
          input.nodeId,
          input.localRevisionId,
          input.remoteRevisionId,
          input.winningRevisionId,
          input.losingRevisionId,
          input.localLamport,
          input.remoteLamport,
          input.localDigest,
          input.remoteDigest,
          input.sourcePeerId,
          input.resolutionPolicy,
          JSON.stringify(input.losingSnapshot),
          now
        )
      const row = raw.prepare('SELECT * FROM federation_conflicts WHERE id = ?').get(id) as Record<string, unknown>
      return mapConflict(row)
    },

    async listConflicts(workspaceId, options = {}) {
      const clauses = ['workspace_id = ?']
      const params: unknown[] = [workspaceId]
      if (options.nodeId) {
        clauses.push('node_id = ?')
        params.push(options.nodeId)
      }
      if (options.status) {
        clauses.push('status = ?')
        params.push(options.status)
      }
      params.push(options.limit ?? 100)
      const rows = raw
        .prepare(`SELECT * FROM federation_conflicts WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
        .all(...params) as Record<string, unknown>[]
      return rows.map(mapConflict)
    },

    async resolveConflict(id) {
      const now = new Date().toISOString()
      raw
        .prepare(`UPDATE federation_conflicts SET status = 'resolved', resolved_at = ? WHERE id = ?`)
        .run(now, id)
      const row = raw.prepare('SELECT * FROM federation_conflicts WHERE id = ?').get(id) as
        | Record<string, unknown>
        | undefined
      return row ? mapConflict(row) : null
    },

    async recordBundle(input) {
      const now = new Date().toISOString()
      const id = uuidv7()
      const info = raw
        .prepare(
          `INSERT INTO federation_bundles
             (id, workspace_id, bundle_id, bundle_digest, direction, peer_id, lamport_clock, item_count,
              archive_resync, summary_json, created_at, applied_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT (workspace_id, direction, peer_id, bundle_digest) DO NOTHING`
        )
        .run(
          id,
          input.workspaceId,
          input.bundleId,
          input.bundleDigest,
          input.direction,
          input.peerId,
          input.lamportClock,
          input.itemCount,
          input.archiveResync ? 1 : 0,
          JSON.stringify(input.summary ?? {}),
          now,
          input.appliedAt ?? null
        )
      const row = raw
        .prepare(
          `SELECT * FROM federation_bundles WHERE workspace_id = ? AND direction = ? AND peer_id = ? AND bundle_digest = ?`
        )
        .get(input.workspaceId, input.direction, input.peerId, input.bundleDigest) as Record<string, unknown>
      return { bundle: mapBundle(row), inserted: info.changes > 0 }
    },

    async hasBundleDigest(workspaceId, direction, peerId, bundleDigest) {
      const row = raw
        .prepare(
          `SELECT 1 FROM federation_bundles WHERE workspace_id = ? AND direction = ? AND peer_id = ? AND bundle_digest = ?`
        )
        .get(workspaceId, direction, peerId, bundleDigest)
      return row !== undefined
    },

    async listBundles(workspaceId, direction, limit = 100) {
      const rows = direction
        ? raw
            .prepare(
              'SELECT * FROM federation_bundles WHERE workspace_id = ? AND direction = ? ORDER BY created_at DESC LIMIT ?'
            )
            .all(workspaceId, direction, limit)
        : raw
            .prepare('SELECT * FROM federation_bundles WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?')
            .all(workspaceId, limit)
      return (rows as Record<string, unknown>[]).map(mapBundle)
    },

    async maxLamportClock(workspaceId) {
      const b = raw
        .prepare('SELECT COALESCE(MAX(lamport_clock), 0) AS m FROM federation_bundles WHERE workspace_id = ?')
        .get(workspaceId) as { m: number }
      const q = raw
        .prepare('SELECT COALESCE(MAX(lamport_clock), 0) AS m FROM federation_queue WHERE workspace_id = ?')
        .get(workspaceId) as { m: number }
      const c = raw
        .prepare(
          'SELECT COALESCE(MAX(CASE WHEN local_lamport > remote_lamport THEN local_lamport ELSE remote_lamport END), 0) AS m FROM federation_conflicts WHERE workspace_id = ?'
        )
        .get(workspaceId) as { m: number }
      return Math.max(Number(b.m ?? 0), Number(q.m ?? 0), Number(c.m ?? 0))
    },

    async snapshotWorkspaceData(workspaceId, nodeIds) {
      const nodeRows = (
        nodeIds && nodeIds.length > 0
          ? raw
              .prepare(
                `SELECT * FROM nodes WHERE workspace_id = ? AND id IN (${nodeIds.map(() => '?').join(',')}) ORDER BY updated_at ASC, id ASC`
              )
              .all(workspaceId, ...nodeIds)
          : raw.prepare('SELECT * FROM nodes WHERE workspace_id = ? ORDER BY updated_at ASC, id ASC').all(workspaceId)
      ) as Record<string, unknown>[]

      const mappedNodes = nodeRows.map(mapNodeRow)
      const nodesWithRevisions = mappedNodes.map((node) => {
        const revRows = raw
          .prepare('SELECT * FROM node_revisions WHERE node_id = ? ORDER BY version ASC')
          .all(node.id) as Record<string, unknown>[]
        return { node, revisions: revRows.map(mapRevisionRow) }
      })

      const projectRows = raw
        .prepare('SELECT * FROM projects WHERE workspace_id = ? ORDER BY created_at ASC')
        .all(workspaceId) as Record<string, unknown>[]
      const projects: ReplicatedProject[] = projectRows.map((r) => ({
        id: String(r.id),
        workspaceId: String(r.workspace_id),
        slug: String(r.slug),
        name: String(r.name),
        createdAt: iso(r.created_at as Raw)!
      }))

      const projectIds = projects.map((p) => p.id)
      const moduleRows =
        projectIds.length > 0
          ? (raw
              .prepare(`SELECT * FROM modules WHERE project_id IN (${projectIds.map(() => '?').join(',')}) ORDER BY created_at ASC`)
              .all(...projectIds) as Record<string, unknown>[])
          : []
      const modules: ReplicatedModule[] = moduleRows.map((r) => ({
        id: String(r.id),
        projectId: String(r.project_id),
        slug: String(r.slug),
        name: String(r.name),
        description: String(r.description ?? ''),
        createdAt: iso(r.created_at as Raw)!
      }))

      const principalIds = new Set<string>()
      for (const { node, revisions } of nodesWithRevisions) {
        principalIds.add(node.createdBy)
        principalIds.add(node.updatedBy)
        for (const rev of revisions) principalIds.add(rev.authorPrincipalId)
      }
      const linkRows =
        mappedNodes.length > 0
          ? (raw
              .prepare(
                `SELECT * FROM node_links WHERE from_node_id IN (${mappedNodes.map(() => '?').join(',')})`
              )
              .all(...mappedNodes.map((n) => n.id)) as Record<string, unknown>[])
          : []
      const links = linkRows.map(mapLinkRow)
      for (const link of links) principalIds.add(link.createdBy)

      const principalList = [...principalIds]
      const principalRows =
        principalList.length > 0
          ? (raw
              .prepare(`SELECT * FROM principals WHERE id IN (${principalList.map(() => '?').join(',')})`)
              .all(...principalList) as Record<string, unknown>[])
          : []
      const principals: ReplicatedPrincipal[] = principalRows.map((r) => ({
        id: String(r.id),
        kind: r.kind as ReplicatedPrincipal['kind'],
        displayName: String(r.display_name),
        ownerPrincipalId: (r.owner_principal_id ?? null) as string | null,
        capabilities: readJson<string[]>(r.capabilities_json, []),
        status: r.status as ReplicatedPrincipal['status'],
        createdAt: iso(r.created_at as Raw)!
      }))

      const manifestRows = raw
        .prepare(`SELECT * FROM archive_manifests WHERE workspace_id = ? AND state = 'CONFIRMED' ORDER BY created_at ASC`)
        .all(workspaceId) as Record<string, unknown>[]
      const archiveManifests: ReplicatedArchiveManifest[] = manifestRows.map((r) => ({
        revisionId: String(r.revision_id),
        nodeId: String(r.node_id),
        workspaceId: String(r.workspace_id),
        contentHash: String(r.content_hash),
        state: r.state as ReplicatedArchiveManifest['state'],
        dkgRef: (r.dkg_ref ?? null) as string | null,
        createdAt: iso(r.created_at as Raw)!,
        confirmedAt: iso(r.confirmed_at as Raw)
      }))

      const seqRows = raw
        .prepare(
          `SELECT node_id, MAX(seq) AS max_seq FROM events WHERE workspace_id = ? AND node_id IS NOT NULL GROUP BY node_id`
        )
        .all(workspaceId) as Array<{ node_id: string; max_seq: number }>
      const eventSeqByNodeId: Record<string, number> = {}
      for (const sr of seqRows) eventSeqByNodeId[String(sr.node_id)] = Number(sr.max_seq)
      const maxSeqRow = raw
        .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events WHERE workspace_id = ?')
        .get(workspaceId) as { max_seq: number }

      return {
        principals,
        projects,
        modules,
        nodes: nodesWithRevisions,
        links,
        archiveManifests,
        eventSeqByNodeId,
        maxEventSeq: Number(maxSeqRow?.max_seq ?? 0)
      }
    },

    async validateBundleScope(input) {
      const validProjectIds = new Set<string>()
      for (const prj of input.projects) {
        if (prj.workspaceId !== input.workspaceId) {
          throw new FederationScopeError(
            'cross_workspace_node_collision',
            `replicated project ${prj.id} belongs to workspace ${prj.workspaceId}, expected ${input.workspaceId}`
          )
        }
        const existingProj = raw.prepare('SELECT workspace_id FROM projects WHERE id = ?').get(prj.id) as
          | { workspace_id: string }
          | undefined
        if (existingProj && existingProj.workspace_id !== input.workspaceId) {
          throw new FederationScopeError(
            'cross_workspace_node_collision',
            `project ${prj.id} already belongs to another workspace`
          )
        }
        validProjectIds.add(prj.id)
      }

      const validModuleProjectById = new Map<string, string>()
      for (const mod of input.modules) {
        if (!validProjectIds.has(mod.projectId)) {
          const projRow = raw.prepare('SELECT workspace_id FROM projects WHERE id = ?').get(mod.projectId) as
            | { workspace_id: string }
            | undefined
          if (!projRow || projRow.workspace_id !== input.workspaceId) {
            throw new FederationScopeError(
              'cross_workspace_node_collision',
              `module ${mod.id} references project ${mod.projectId} outside workspace ${input.workspaceId}`
            )
          }
        }
        const existingMod = raw
          .prepare('SELECT m.project_id, p.workspace_id FROM modules m JOIN projects p ON p.id = m.project_id WHERE m.id = ?')
          .get(mod.id) as { project_id: string; workspace_id: string } | undefined
        if (existingMod && (existingMod.workspace_id !== input.workspaceId || existingMod.project_id !== mod.projectId)) {
          throw new FederationScopeError(
            'cross_workspace_node_collision',
            `module ${mod.id} already belongs to another workspace or project`
          )
        }
        validModuleProjectById.set(mod.id, mod.projectId)
      }

      for (const item of input.nodes) {
        const n = item.node
        if (n.workspaceId !== input.workspaceId) {
          throw new FederationScopeError(
            'cross_workspace_node_collision',
            `node ${n.id} belongs to workspace ${n.workspaceId}, expected ${input.workspaceId}`
          )
        }
        const existingNode = raw.prepare('SELECT workspace_id, project_id FROM nodes WHERE id = ?').get(n.id) as
          | { workspace_id: string; project_id: string }
          | undefined
        if (existingNode && existingNode.workspace_id !== input.workspaceId) {
          throw new FederationScopeError(
            'cross_workspace_node_collision',
            `node ${n.id} already exists in workspace ${existingNode.workspace_id}`
          )
        }
        if (!validProjectIds.has(n.projectId)) {
          const projRow = raw.prepare('SELECT workspace_id FROM projects WHERE id = ?').get(n.projectId) as
            | { workspace_id: string }
            | undefined
          if (!projRow || projRow.workspace_id !== input.workspaceId) {
            throw new FederationScopeError(
              'cross_workspace_node_collision',
              `node ${n.id} references project ${n.projectId} outside workspace ${input.workspaceId}`
            )
          }
        }
        if (n.moduleId !== null) {
          const expectedProjId = existingNode?.project_id ?? n.projectId
          const modProjInBundle = validModuleProjectById.get(n.moduleId)
          if (modProjInBundle !== undefined) {
            if (modProjInBundle !== expectedProjId) {
              throw new FederationScopeError(
                'cross_workspace_node_collision',
                `node ${n.id} references module ${n.moduleId} belonging to another project`
              )
            }
          } else {
            const modRow = raw
              .prepare(
                'SELECT m.project_id, p.workspace_id FROM modules m JOIN projects p ON p.id = m.project_id WHERE m.id = ?'
              )
              .get(n.moduleId) as { project_id: string; workspace_id: string } | undefined
            if (!modRow || modRow.workspace_id !== input.workspaceId || modRow.project_id !== expectedProjId) {
              throw new FederationScopeError(
                'cross_workspace_node_collision',
                `node ${n.id} references module ${n.moduleId} outside workspace ${input.workspaceId}`
              )
            }
          }
        }
      }

      for (const manifest of input.archiveManifests) {
        if (manifest.workspaceId !== input.workspaceId) {
          throw new FederationScopeError(
            'cross_workspace_manifest_rejected',
            `archive manifest ${manifest.revisionId} belongs to workspace ${manifest.workspaceId}`
          )
        }
        const existingManifest = raw
          .prepare('SELECT workspace_id FROM archive_manifests WHERE revision_id = ?')
          .get(manifest.revisionId) as { workspace_id: string } | undefined
        if (existingManifest && existingManifest.workspace_id !== input.workspaceId) {
          throw new FederationScopeError(
            'cross_workspace_manifest_rejected',
            `archive manifest ${manifest.revisionId} belongs to workspace ${existingManifest.workspace_id}`
          )
        }
        const targetNode = raw.prepare('SELECT workspace_id FROM nodes WHERE id = ?').get(manifest.nodeId) as
          | { workspace_id: string }
          | undefined
        if (targetNode && targetNode.workspace_id !== input.workspaceId) {
          throw new FederationScopeError(
            'cross_workspace_manifest_rejected',
            `archive manifest node ${manifest.nodeId} belongs to workspace ${targetNode.workspace_id}`
          )
        }
      }
    },

    async ensureDependencies(input) {
      raw.transaction(() => {
        if (input.workspaceId) {
          const validProjectIds = new Set<string>()
          for (const prj of input.projects) {
            if (prj.workspaceId !== input.workspaceId) {
              throw new FederationScopeError(
                'cross_workspace_node_collision',
                `replicated project ${prj.id} belongs to workspace ${prj.workspaceId}, expected ${input.workspaceId}`
              )
            }
            const existingProj = raw.prepare('SELECT workspace_id FROM projects WHERE id = ?').get(prj.id) as
              | { workspace_id: string }
              | undefined
            if (existingProj && existingProj.workspace_id !== input.workspaceId) {
              throw new FederationScopeError(
                'cross_workspace_node_collision',
                `project ${prj.id} already belongs to another workspace`
              )
            }
            validProjectIds.add(prj.id)
          }
          for (const mod of input.modules) {
            if (!validProjectIds.has(mod.projectId)) {
              const projRow = raw.prepare('SELECT workspace_id FROM projects WHERE id = ?').get(mod.projectId) as
                | { workspace_id: string }
                | undefined
              if (!projRow || projRow.workspace_id !== input.workspaceId) {
                throw new FederationScopeError(
                  'cross_workspace_node_collision',
                  `module ${mod.id} references project ${mod.projectId} outside workspace ${input.workspaceId}`
                )
              }
            }
            const existingMod = raw
              .prepare(
                `SELECT p.workspace_id FROM modules m JOIN projects p ON p.id = m.project_id WHERE m.id = ?`
              )
              .get(mod.id) as { workspace_id: string } | undefined
            if (existingMod && existingMod.workspace_id !== input.workspaceId) {
              throw new FederationScopeError(
                'cross_workspace_node_collision',
                `module ${mod.id} already belongs to another workspace`
              )
            }
          }
        }
        for (const p of input.principals) {
          raw
            .prepare(
              `INSERT INTO principals (id, kind, display_name, owner_principal_id, capabilities_json, status, created_at)
               VALUES (?,?,?,?,?,?,?) ON CONFLICT (id) DO NOTHING`
            )
            .run(p.id, p.kind, p.displayName, p.ownerPrincipalId, JSON.stringify(p.capabilities), p.status, p.createdAt)
        }
        for (const prj of input.projects) {
          raw
            .prepare(
              `INSERT INTO projects (id, workspace_id, slug, name, created_at)
               VALUES (?,?,?,?,?) ON CONFLICT (id) DO NOTHING`
            )
            .run(prj.id, prj.workspaceId, prj.slug, prj.name, prj.createdAt)
        }
        for (const mod of input.modules) {
          raw
            .prepare(
              `INSERT INTO modules (id, project_id, slug, name, description, created_at)
               VALUES (?,?,?,?,?,?) ON CONFLICT (id) DO NOTHING`
            )
            .run(mod.id, mod.projectId, mod.slug, mod.name, mod.description, mod.createdAt)
        }
      })()
    },

    async applyReplicatedNode(input) {
      const assertProjectAndModuleScope = (
        workspaceId: string,
        projectId: string,
        moduleId: string | null,
        nodeId: string
      ) => {
        const projRow = raw.prepare('SELECT workspace_id FROM projects WHERE id = ?').get(projectId) as
          | { workspace_id: string }
          | undefined
        if (!projRow || projRow.workspace_id !== workspaceId) {
          throw new FederationScopeError(
            'cross_workspace_node_collision',
            `node ${nodeId} references project ${projectId} outside workspace ${workspaceId}`
          )
        }
        if (moduleId !== null) {
          const modRow = raw
            .prepare(
              'SELECT m.project_id, p.workspace_id FROM modules m JOIN projects p ON p.id = m.project_id WHERE m.id = ?'
            )
            .get(moduleId) as { project_id: string; workspace_id: string } | undefined
          if (!modRow || modRow.workspace_id !== workspaceId || modRow.project_id !== projectId) {
            throw new FederationScopeError(
              'cross_workspace_node_collision',
              `node ${nodeId} references module ${moduleId} outside workspace ${workspaceId}`
            )
          }
        }
      }

      raw.transaction(() => {
        if (input.action === 'insert_new') {
          const n = input.node
          const existingNode = raw.prepare('SELECT workspace_id FROM nodes WHERE id = ?').get(n.id) as
            | { workspace_id: string }
            | undefined
          if (existingNode && existingNode.workspace_id !== n.workspaceId) {
            throw new FederationScopeError(
              'cross_workspace_node_collision',
              `node ${n.id} already exists in workspace ${existingNode.workspace_id}`
            )
          }
          assertProjectAndModuleScope(n.workspaceId, n.projectId, n.moduleId, n.id)
          raw
            .prepare(
              `INSERT INTO nodes
                 (id, type, workspace_id, project_id, module_id, key, title, body, status, version,
                  created_by, updated_by, created_at, updated_at, deleted_at, dkg_ref, lease_owner, lease_expires_at, meta_json)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
               ON CONFLICT (id) DO NOTHING`
            )
            .run(
              n.id,
              n.type,
              n.workspaceId,
              n.projectId,
              n.moduleId,
              n.key,
              n.title,
              n.body,
              n.status,
              n.version,
              n.createdBy,
              n.updatedBy,
              n.createdAt,
              n.updatedAt,
              n.deletedAt,
              n.dkgRef,
              n.leaseOwner,
              n.leaseExpiresAt,
              JSON.stringify(n.meta)
            )
          for (const rev of input.revisions) {
            raw
              .prepare(
                `INSERT INTO node_revisions
                   (id, node_id, version, snapshot_json, diff_json, author_principal_id, cause_node_id, created_at)
                 VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`
              )
              .run(
                rev.id,
                rev.nodeId,
                rev.version,
                JSON.stringify(rev.snapshot),
                rev.diff ? JSON.stringify(rev.diff) : null,
                rev.authorPrincipalId,
                rev.causeNodeId,
                rev.createdAt
              )
          }
          upsertSearch(n)
          return
        }

        if (input.action === 'remote_wins') {
          const n = input.node
          const existingNode = raw.prepare('SELECT workspace_id, project_id FROM nodes WHERE id = ?').get(n.id) as
            | { workspace_id: string; project_id: string }
            | undefined
          if (!existingNode || existingNode.workspace_id !== n.workspaceId) {
            throw new FederationScopeError(
              'cross_workspace_node_collision',
              `node ${n.id} belongs to another workspace or does not exist in ${n.workspaceId}`
            )
          }
          assertProjectAndModuleScope(n.workspaceId, n.projectId, n.moduleId, n.id)
          if (existingNode.project_id !== n.projectId) {
            throw new FederationScopeError(
              'cross_workspace_node_collision',
              `node ${n.id} cannot change project from ${existingNode.project_id} to ${n.projectId}`
            )
          }
          raw
            .prepare(
              `UPDATE nodes
                  SET key = ?, title = ?, body = ?, status = ?, module_id = ?, version = ?,
                      updated_by = ?, updated_at = ?, deleted_at = ?, dkg_ref = ?, meta_json = ?
                WHERE id = ? AND workspace_id = ?`
            )
            .run(
              n.key,
              n.title,
              n.body,
              n.status,
              n.moduleId,
              input.newVersion,
              n.updatedBy,
              n.updatedAt,
              n.deletedAt,
              n.dkgRef,
              JSON.stringify(input.updatedMeta),
              n.id,
              n.workspaceId
            )
          const existingRev = raw.prepare('SELECT 1 FROM node_revisions WHERE id = ?').get(input.winningRevision.id)
          const revId = existingRev ? uuidv7() : input.winningRevision.id
          raw
            .prepare(
              `INSERT INTO node_revisions
                 (id, node_id, version, snapshot_json, diff_json, author_principal_id, cause_node_id, created_at)
               VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`
            )
            .run(
              revId,
              n.id,
              input.newVersion,
              JSON.stringify({ ...input.winningRevision.snapshot, version: input.newVersion, meta: input.updatedMeta }),
              input.winningRevision.diff ? JSON.stringify(input.winningRevision.diff) : null,
              input.winningRevision.authorPrincipalId,
              input.winningRevision.causeNodeId,
              input.winningRevision.createdAt
            )
          upsertSearch({ ...n, meta: input.updatedMeta })
          return
        }

        // local_wins_preserve_loser
        const existingNode = raw.prepare('SELECT workspace_id FROM nodes WHERE id = ?').get(input.nodeId) as
          | { workspace_id: string }
          | undefined
        if (!existingNode || existingNode.workspace_id !== input.workspaceId) {
          throw new FederationScopeError(
            'cross_workspace_node_collision',
            `node ${input.nodeId} belongs to another workspace or does not exist in ${input.workspaceId}`
          )
        }
        const existingRev = raw.prepare('SELECT 1 FROM node_revisions WHERE id = ?').get(input.losingRevision.id)
        const loserRevId = existingRev ? uuidv7() : input.losingRevision.id
        raw
          .prepare(
            `INSERT INTO node_revisions
               (id, node_id, version, snapshot_json, diff_json, author_principal_id, cause_node_id, created_at)
             VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`
          )
          .run(
            loserRevId,
            input.nodeId,
            input.losingVersion,
            JSON.stringify(input.losingRevision.snapshot),
            JSON.stringify({ conflictResolution: 'preserved_losing_revision', originalRevisionId: input.losingRevision.id }),
            input.losingRevision.authorPrincipalId,
            input.losingRevision.causeNodeId,
            input.losingRevision.createdAt
          )
        raw
          .prepare(
            `INSERT INTO node_revisions
               (id, node_id, version, snapshot_json, diff_json, author_principal_id, cause_node_id, created_at)
             VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`
          )
          .run(
            uuidv7(),
            input.nodeId,
            input.winningVersion,
            JSON.stringify({ ...input.winningSnapshot, version: input.winningVersion, meta: input.updatedMeta }),
            JSON.stringify({ conflictResolution: 'retained_winner', losingRevisionId: input.losingRevision.id }),
            input.winningAuthorPrincipalId,
            null,
            new Date().toISOString()
          )
        raw
          .prepare(`UPDATE nodes SET version = ?, meta_json = ? WHERE id = ? AND workspace_id = ?`)
          .run(input.winningVersion, JSON.stringify(input.updatedMeta), input.nodeId, input.workspaceId)
      })()
    },

    async applyReplicatedLink(link, expectedWorkspaceId) {
      const fromRow = raw.prepare('SELECT workspace_id FROM nodes WHERE id = ?').get(link.fromNodeId) as
        | { workspace_id: string }
        | undefined
      const toRow = raw.prepare('SELECT workspace_id FROM nodes WHERE id = ?').get(link.toNodeId) as
        | { workspace_id: string }
        | undefined
      if (
        !fromRow ||
        !toRow ||
        fromRow.workspace_id !== toRow.workspace_id ||
        (expectedWorkspaceId !== undefined && fromRow.workspace_id !== expectedWorkspaceId)
      ) {
        throw new FederationScopeError(
          'cross_workspace_link_rejected',
          `link endpoints ${link.fromNodeId} -> ${link.toNodeId} are missing or span multiple workspaces`
        )
      }
      raw
        .prepare(
          `INSERT INTO node_links (id, from_node_id, to_node_id, relation, created_by, created_at, meta_json)
           VALUES (?,?,?,?,?,?,?) ON CONFLICT (from_node_id, to_node_id, relation) DO NOTHING`
        )
        .run(
          link.id,
          link.fromNodeId,
          link.toNodeId,
          link.relation,
          link.createdBy,
          link.createdAt,
          JSON.stringify(link.meta)
        )
    },

    async applyArchiveManifest(manifest) {
      const existingManifest = raw
        .prepare('SELECT workspace_id FROM archive_manifests WHERE revision_id = ?')
        .get(manifest.revisionId) as { workspace_id: string } | undefined
      if (existingManifest && existingManifest.workspace_id !== manifest.workspaceId) {
        throw new FederationScopeError(
          'cross_workspace_manifest_rejected',
          `archive manifest ${manifest.revisionId} belongs to workspace ${existingManifest.workspace_id}`
        )
      }
      const targetNode = raw.prepare('SELECT workspace_id FROM nodes WHERE id = ?').get(manifest.nodeId) as
        | { workspace_id: string }
        | undefined
      if (targetNode && targetNode.workspace_id !== manifest.workspaceId) {
        throw new FederationScopeError(
          'cross_workspace_manifest_rejected',
          `archive manifest node ${manifest.nodeId} belongs to workspace ${targetNode.workspace_id}`
        )
      }
      raw
        .prepare(
          `INSERT INTO archive_manifests
             (revision_id, node_id, workspace_id, content_hash, state, dkg_ref, created_at, confirmed_at)
           VALUES (?,?,?,?,?,?,?,?)
           ON CONFLICT (revision_id) DO UPDATE SET
             state = excluded.state,
             dkg_ref = COALESCE(excluded.dkg_ref, archive_manifests.dkg_ref),
             confirmed_at = COALESCE(excluded.confirmed_at, archive_manifests.confirmed_at)
           WHERE archive_manifests.workspace_id = excluded.workspace_id`
        )
        .run(
          manifest.revisionId,
          manifest.nodeId,
          manifest.workspaceId,
          manifest.contentHash,
          manifest.state,
          manifest.dkgRef,
          manifest.createdAt,
          manifest.confirmedAt
        )
    }
  }
}

function createPgFederationStore(handle: Extract<DbHandle, { dialect: 'postgres' }>): FederationStore {
  const { pool } = handle

  return {
    async getNodeIdentity(slot = 'default') {
      const { rows } = await pool.query('SELECT * FROM federation_node_identity WHERE slot = $1', [slot])
      return rows[0] ? mapNodeIdentity(rows[0] as Record<string, unknown>) : null
    },

    async saveNodeIdentity(input) {
      const slot = input.slot ?? 'default'
      const now = new Date().toISOString()
      const existingRes = await pool.query('SELECT created_at FROM federation_node_identity WHERE slot = $1', [slot])
      const existing = existingRes.rows[0] as { created_at: Raw } | undefined
      const createdAt = existing ? iso(existing.created_at) : (input.createdAt ?? now)
      const updatedAt = input.updatedAt ?? now
      await pool.query(
        `INSERT INTO federation_node_identity
           (slot, node_id, ed25519_public_key, ed25519_private_key, x25519_public_key, x25519_private_key, encrypted, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (slot) DO UPDATE SET
           node_id = EXCLUDED.node_id,
           ed25519_public_key = EXCLUDED.ed25519_public_key,
           ed25519_private_key = EXCLUDED.ed25519_private_key,
           x25519_public_key = EXCLUDED.x25519_public_key,
           x25519_private_key = EXCLUDED.x25519_private_key,
           encrypted = EXCLUDED.encrypted,
           updated_at = EXCLUDED.updated_at`,
        [
          slot,
          input.nodeId,
          input.ed25519PublicKey,
          input.ed25519PrivateKey,
          input.x25519PublicKey,
          input.x25519PrivateKey,
          Boolean(input.encrypted),
          createdAt,
          updatedAt
        ]
      )
      const { rows } = await pool.query('SELECT * FROM federation_node_identity WHERE slot = $1', [slot])
      return mapNodeIdentity(rows[0] as Record<string, unknown>)
    },

    async savePeer(input) {
      const now = new Date().toISOString()
      const existingRes = await pool.query('SELECT * FROM federation_peers WHERE workspace_id = $1 AND peer_id = $2', [
        input.workspaceId,
        input.peerId
      ])
      const existing = existingRes.rows[0] as Record<string, unknown> | undefined
      const id = existing ? String(existing.id) : (input.id ?? uuidv7())

      await pool.query(
        `INSERT INTO federation_peers
           (id, workspace_id, peer_id, display_name, public_key, encryption_public_key, relay_url,
            mode, status, sync_cursor, last_bundle_digest, last_synced_at, created_at, updated_at, rotated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         ON CONFLICT (workspace_id, peer_id) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           public_key = EXCLUDED.public_key,
           encryption_public_key = COALESCE(EXCLUDED.encryption_public_key, federation_peers.encryption_public_key),
           relay_url = EXCLUDED.relay_url,
           mode = EXCLUDED.mode,
           status = EXCLUDED.status,
           sync_cursor = COALESCE($16, federation_peers.sync_cursor),
           last_bundle_digest = COALESCE($17, federation_peers.last_bundle_digest),
           last_synced_at = COALESCE($18, federation_peers.last_synced_at),
           updated_at = EXCLUDED.updated_at,
           rotated_at = COALESCE(EXCLUDED.rotated_at, federation_peers.rotated_at)`,
        [
          id,
          input.workspaceId,
          input.peerId,
          input.displayName ?? (existing ? String(existing.display_name) : input.peerId),
          input.publicKey,
          input.encryptionPublicKey ?? null,
          input.relayUrl ?? (existing ? String(existing.relay_url) : ''),
          input.mode ?? (existing ? (existing.mode as FederationMode) : 'hybrid'),
          input.status ?? 'active',
          input.syncCursor ?? (existing ? Number(existing.sync_cursor) : 0),
          input.lastBundleDigest ?? null,
          input.lastSyncedAt ?? null,
          existing ? iso(existing.created_at as Raw) : now,
          now,
          input.rotatedAt ?? null,
          input.syncCursor ?? null,
          input.lastBundleDigest ?? null,
          input.lastSyncedAt ?? null
        ]
      )
      const { rows } = await pool.query('SELECT * FROM federation_peers WHERE workspace_id = $1 AND peer_id = $2', [
        input.workspaceId,
        input.peerId
      ])
      return mapPeer(rows[0] as Record<string, unknown>)
    },

    async getPeer(workspaceId, peerId) {
      const { rows } = await pool.query('SELECT * FROM federation_peers WHERE workspace_id = $1 AND peer_id = $2', [
        workspaceId,
        peerId
      ])
      return rows[0] ? mapPeer(rows[0] as Record<string, unknown>) : null
    },

    async listPeers(workspaceId, status) {
      const { rows } = status
        ? await pool.query(
            'SELECT * FROM federation_peers WHERE workspace_id = $1 AND status = $2 ORDER BY created_at ASC',
            [workspaceId, status]
          )
        : await pool.query('SELECT * FROM federation_peers WHERE workspace_id = $1 ORDER BY created_at ASC', [
            workspaceId
          ])
      return rows.map((row) => mapPeer(row as Record<string, unknown>))
    },

    async updatePeerCursor(workspaceId, peerId, syncCursor, lastBundleDigest, syncedAt = new Date().toISOString()) {
      await pool.query(
        `UPDATE federation_peers
            SET sync_cursor = GREATEST(sync_cursor, $1),
                last_bundle_digest = COALESCE($2, last_bundle_digest),
                last_synced_at = $3,
                updated_at = $4
          WHERE workspace_id = $5 AND peer_id = $6`,
        [syncCursor, lastBundleDigest ?? null, syncedAt, syncedAt, workspaceId, peerId]
      )
      const { rows } = await pool.query('SELECT * FROM federation_peers WHERE workspace_id = $1 AND peer_id = $2', [
        workspaceId,
        peerId
      ])
      return rows[0] ? mapPeer(rows[0] as Record<string, unknown>) : null
    },

    async revokePeer(workspaceId, peerId) {
      const now = new Date().toISOString()
      const { rowCount } = await pool.query(
        `UPDATE federation_peers SET status = 'revoked', rotated_at = $1, updated_at = $2 WHERE workspace_id = $3 AND peer_id = $4`,
        [now, now, workspaceId, peerId]
      )
      return (rowCount ?? 0) > 0
    },

    async enqueueBundle(input) {
      const now = new Date().toISOString()
      const id = uuidv7()
      const { rowCount } = await pool.query(
        `INSERT INTO federation_queue
           (id, workspace_id, peer_id, bundle_id, bundle_digest, kind, envelope_json, lamport_clock,
            state, attempts, next_attempt_at, last_error, ack_json, acked_at, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,'queued',0,$9,NULL,NULL,NULL,$10,$11)
         ON CONFLICT (workspace_id, peer_id, bundle_digest) DO NOTHING`,
        [
          id,
          input.workspaceId,
          input.peerId,
          input.bundleId,
          input.bundleDigest,
          input.kind ?? 'delta_bundle',
          JSON.stringify(input.envelope),
          input.lamportClock,
          now,
          now,
          now
        ]
      )
      const { rows } = await pool.query(
        'SELECT * FROM federation_queue WHERE workspace_id = $1 AND peer_id = $2 AND bundle_digest = $3',
        [input.workspaceId, input.peerId, input.bundleDigest]
      )
      return { item: mapQueue(rows[0] as Record<string, unknown>), inserted: (rowCount ?? 0) > 0 }
    },

    async getQueueItem(id) {
      const { rows } = await pool.query('SELECT * FROM federation_queue WHERE id = $1', [id])
      return rows[0] ? mapQueue(rows[0] as Record<string, unknown>) : null
    },

    async listQueue(workspaceId, options = {}) {
      const clauses = ['workspace_id = $1']
      const params: unknown[] = [workspaceId]
      if (options.peerId) {
        params.push(options.peerId)
        clauses.push(`peer_id = $${params.length}`)
      }
      if (options.states && options.states.length > 0) {
        const placeholders = options.states.map((state) => {
          params.push(state)
          return `$${params.length}`
        })
        clauses.push(`state IN (${placeholders.join(',')})`)
      }
      if (options.dueBefore) {
        params.push(options.dueBefore)
        clauses.push(`(next_attempt_at IS NULL OR next_attempt_at <= $${params.length})`)
      }
      params.push(options.limit ?? 100)
      const { rows } = await pool.query(
        `SELECT * FROM federation_queue WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC LIMIT $${params.length}`,
        params
      )
      return rows.map((row) => mapQueue(row as Record<string, unknown>))
    },

    async markQueueInFlight(id) {
      await pool.query(`UPDATE federation_queue SET state = 'in_flight', updated_at = $1 WHERE id = $2`, [
        new Date().toISOString(),
        id
      ])
    },

    async markQueueAcked(id, ack, ackedAt = new Date().toISOString()) {
      await pool.query(
        `UPDATE federation_queue
            SET state = 'acked', ack_json = $1::jsonb, acked_at = $2, last_error = NULL, next_attempt_at = NULL, updated_at = $3
          WHERE id = $4`,
        [JSON.stringify(ack), ackedAt, ackedAt, id]
      )
      const { rows } = await pool.query('SELECT * FROM federation_queue WHERE id = $1', [id])
      return rows[0] ? mapQueue(rows[0] as Record<string, unknown>) : null
    },

    async markQueueRetry(id, error, nextAttemptAt, maxAttempts = 5) {
      const existing = await pool.query('SELECT attempts FROM federation_queue WHERE id = $1', [id])
      const row = existing.rows[0] as { attempts: number } | undefined
      if (!row) return null
      const attempts = Number(row.attempts) + 1
      const exhausted = attempts >= maxAttempts
      const now = new Date().toISOString()
      await pool.query(
        `UPDATE federation_queue
            SET state = $1, attempts = $2, last_error = $3, next_attempt_at = $4, updated_at = $5
          WHERE id = $6`,
        [exhausted ? 'failed' : 'queued', attempts, error, exhausted ? null : nextAttemptAt, now, id]
      )
      const { rows } = await pool.query('SELECT * FROM federation_queue WHERE id = $1', [id])
      return rows[0] ? mapQueue(rows[0] as Record<string, unknown>) : null
    },

    async recordConflict(input) {
      const existing = await pool.query(
        `SELECT * FROM federation_conflicts
          WHERE workspace_id = $1 AND node_id = $2 AND local_revision_id = $3 AND remote_revision_id = $4`,
        [input.workspaceId, input.nodeId, input.localRevisionId, input.remoteRevisionId]
      )
      if (existing.rows[0]) return mapConflict(existing.rows[0] as Record<string, unknown>)

      const now = new Date().toISOString()
      const id = uuidv7()
      await pool.query(
        `INSERT INTO federation_conflicts
           (id, workspace_id, node_id, local_revision_id, remote_revision_id, winning_revision_id, losing_revision_id,
            local_lamport, remote_lamport, local_digest, remote_digest, source_peer_id, resolution_policy,
            losing_snapshot_json, status, created_at, resolved_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,'open',$15,NULL)`,
        [
          id,
          input.workspaceId,
          input.nodeId,
          input.localRevisionId,
          input.remoteRevisionId,
          input.winningRevisionId,
          input.losingRevisionId,
          input.localLamport,
          input.remoteLamport,
          input.localDigest,
          input.remoteDigest,
          input.sourcePeerId,
          input.resolutionPolicy,
          JSON.stringify(input.losingSnapshot),
          now
        ]
      )
      const { rows } = await pool.query('SELECT * FROM federation_conflicts WHERE id = $1', [id])
      return mapConflict(rows[0] as Record<string, unknown>)
    },

    async listConflicts(workspaceId, options = {}) {
      const clauses = ['workspace_id = $1']
      const params: unknown[] = [workspaceId]
      if (options.nodeId) {
        params.push(options.nodeId)
        clauses.push(`node_id = $${params.length}`)
      }
      if (options.status) {
        params.push(options.status)
        clauses.push(`status = $${params.length}`)
      }
      params.push(options.limit ?? 100)
      const { rows } = await pool.query(
        `SELECT * FROM federation_conflicts WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT $${params.length}`,
        params
      )
      return rows.map((row) => mapConflict(row as Record<string, unknown>))
    },

    async resolveConflict(id) {
      const now = new Date().toISOString()
      await pool.query(`UPDATE federation_conflicts SET status = 'resolved', resolved_at = $1 WHERE id = $2`, [now, id])
      const { rows } = await pool.query('SELECT * FROM federation_conflicts WHERE id = $1', [id])
      return rows[0] ? mapConflict(rows[0] as Record<string, unknown>) : null
    },

    async recordBundle(input) {
      const now = new Date().toISOString()
      const id = uuidv7()
      const { rowCount } = await pool.query(
        `INSERT INTO federation_bundles
           (id, workspace_id, bundle_id, bundle_digest, direction, peer_id, lamport_clock, item_count,
            archive_resync, summary_json, created_at, applied_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12)
         ON CONFLICT (workspace_id, direction, peer_id, bundle_digest) DO NOTHING`,
        [
          id,
          input.workspaceId,
          input.bundleId,
          input.bundleDigest,
          input.direction,
          input.peerId,
          input.lamportClock,
          input.itemCount,
          Boolean(input.archiveResync),
          JSON.stringify(input.summary ?? {}),
          now,
          input.appliedAt ?? null
        ]
      )
      const { rows } = await pool.query(
        `SELECT * FROM federation_bundles WHERE workspace_id = $1 AND direction = $2 AND peer_id = $3 AND bundle_digest = $4`,
        [input.workspaceId, input.direction, input.peerId, input.bundleDigest]
      )
      return { bundle: mapBundle(rows[0] as Record<string, unknown>), inserted: (rowCount ?? 0) > 0 }
    },

    async hasBundleDigest(workspaceId, direction, peerId, bundleDigest) {
      const { rows } = await pool.query(
        `SELECT 1 FROM federation_bundles WHERE workspace_id = $1 AND direction = $2 AND peer_id = $3 AND bundle_digest = $4`,
        [workspaceId, direction, peerId, bundleDigest]
      )
      return rows.length > 0
    },

    async listBundles(workspaceId, direction, limit = 100) {
      const { rows } = direction
        ? await pool.query(
            'SELECT * FROM federation_bundles WHERE workspace_id = $1 AND direction = $2 ORDER BY created_at DESC LIMIT $3',
            [workspaceId, direction, limit]
          )
        : await pool.query(
            'SELECT * FROM federation_bundles WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT $2',
            [workspaceId, limit]
          )
      return rows.map((row) => mapBundle(row as Record<string, unknown>))
    },

    async maxLamportClock(workspaceId) {
      const b = await pool.query<{ m: number }>(
        'SELECT COALESCE(MAX(lamport_clock), 0)::int AS m FROM federation_bundles WHERE workspace_id = $1',
        [workspaceId]
      )
      const q = await pool.query<{ m: number }>(
        'SELECT COALESCE(MAX(lamport_clock), 0)::int AS m FROM federation_queue WHERE workspace_id = $1',
        [workspaceId]
      )
      const c = await pool.query<{ m: number }>(
        'SELECT COALESCE(MAX(GREATEST(local_lamport, remote_lamport)), 0)::int AS m FROM federation_conflicts WHERE workspace_id = $1',
        [workspaceId]
      )
      return Math.max(b.rows[0]?.m ?? 0, q.rows[0]?.m ?? 0, c.rows[0]?.m ?? 0)
    },

    async snapshotWorkspaceData(workspaceId, nodeIds) {
      const nodeRes =
        nodeIds && nodeIds.length > 0
          ? await pool.query(
              'SELECT * FROM nodes WHERE workspace_id = $1 AND id = ANY($2::text[]) ORDER BY updated_at ASC, id ASC',
              [workspaceId, nodeIds]
            )
          : await pool.query('SELECT * FROM nodes WHERE workspace_id = $1 ORDER BY updated_at ASC, id ASC', [workspaceId])

      const mappedNodes = nodeRes.rows.map((row) => mapNodeRow(row as Record<string, unknown>))
      const nodesWithRevisions: WorkspaceDeltaSnapshot['nodes'] = []
      for (const node of mappedNodes) {
        const revRes = await pool.query('SELECT * FROM node_revisions WHERE node_id = $1 ORDER BY version ASC', [
          node.id
        ])
        nodesWithRevisions.push({
          node,
          revisions: revRes.rows.map((row) => mapRevisionRow(row as Record<string, unknown>))
        })
      }

      const projectRes = await pool.query('SELECT * FROM projects WHERE workspace_id = $1 ORDER BY created_at ASC', [
        workspaceId
      ])
      const projects: ReplicatedProject[] = projectRes.rows.map((r) => ({
        id: String(r.id),
        workspaceId: String(r.workspace_id),
        slug: String(r.slug),
        name: String(r.name),
        createdAt: iso(r.created_at as Raw)!
      }))

      const projectIds = projects.map((p) => p.id)
      const moduleRows =
        projectIds.length > 0
          ? (
              await pool.query('SELECT * FROM modules WHERE project_id = ANY($1::text[]) ORDER BY created_at ASC', [
                projectIds
              ])
            ).rows
          : []
      const modules: ReplicatedModule[] = moduleRows.map((r) => ({
        id: String(r.id),
        projectId: String(r.project_id),
        slug: String(r.slug),
        name: String(r.name),
        description: String(r.description ?? ''),
        createdAt: iso(r.created_at as Raw)!
      }))

      const principalIds = new Set<string>()
      for (const { node, revisions } of nodesWithRevisions) {
        principalIds.add(node.createdBy)
        principalIds.add(node.updatedBy)
        for (const rev of revisions) principalIds.add(rev.authorPrincipalId)
      }

      const linkRows =
        mappedNodes.length > 0
          ? (
              await pool.query('SELECT * FROM node_links WHERE from_node_id = ANY($1::text[])', [
                mappedNodes.map((n) => n.id)
              ])
            ).rows
          : []
      const links = linkRows.map((row) => mapLinkRow(row as Record<string, unknown>))
      for (const link of links) principalIds.add(link.createdBy)

      const principalList = [...principalIds]
      const principalRows =
        principalList.length > 0
          ? (await pool.query('SELECT * FROM principals WHERE id = ANY($1::text[])', [principalList])).rows
          : []
      const principals: ReplicatedPrincipal[] = principalRows.map((r) => ({
        id: String(r.id),
        kind: r.kind as ReplicatedPrincipal['kind'],
        displayName: String(r.display_name),
        ownerPrincipalId: (r.owner_principal_id ?? null) as string | null,
        capabilities: readJson<string[]>(r.capabilities_json, []),
        status: r.status as ReplicatedPrincipal['status'],
        createdAt: iso(r.created_at as Raw)!
      }))

      const manifestRes = await pool.query(
        `SELECT * FROM archive_manifests WHERE workspace_id = $1 AND state = 'CONFIRMED' ORDER BY created_at ASC`,
        [workspaceId]
      )
      const archiveManifests: ReplicatedArchiveManifest[] = manifestRes.rows.map((r) => ({
        revisionId: String(r.revision_id),
        nodeId: String(r.node_id),
        workspaceId: String(r.workspace_id),
        contentHash: String(r.content_hash),
        state: r.state as ReplicatedArchiveManifest['state'],
        dkgRef: (r.dkg_ref ?? null) as string | null,
        createdAt: iso(r.created_at as Raw)!,
        confirmedAt: iso(r.confirmed_at as Raw)
      }))

      const seqRes = await pool.query<{ node_id: string; max_seq: number }>(
        `SELECT node_id, MAX(seq)::int AS max_seq FROM events WHERE workspace_id = $1 AND node_id IS NOT NULL GROUP BY node_id`,
        [workspaceId]
      )
      const eventSeqByNodeId: Record<string, number> = {}
      for (const sr of seqRes.rows) eventSeqByNodeId[String(sr.node_id)] = Number(sr.max_seq)
      const maxSeqRes = await pool.query<{ max_seq: number }>(
        'SELECT COALESCE(MAX(seq), 0)::int AS max_seq FROM events WHERE workspace_id = $1',
        [workspaceId]
      )

      return {
        principals,
        projects,
        modules,
        nodes: nodesWithRevisions,
        links,
        archiveManifests,
        eventSeqByNodeId,
        maxEventSeq: Number(maxSeqRes.rows[0]?.max_seq ?? 0)
      }
    },

    async validateBundleScope(input) {
      const validProjectIds = new Set<string>()
      for (const prj of input.projects) {
        if (prj.workspaceId !== input.workspaceId) {
          throw new FederationScopeError(
            'cross_workspace_node_collision',
            `replicated project ${prj.id} belongs to workspace ${prj.workspaceId}, expected ${input.workspaceId}`
          )
        }
        const existingProj = await pool.query('SELECT workspace_id FROM projects WHERE id = $1', [prj.id])
        if (existingProj.rows[0] && String(existingProj.rows[0].workspace_id) !== input.workspaceId) {
          throw new FederationScopeError(
            'cross_workspace_node_collision',
            `project ${prj.id} already belongs to another workspace`
          )
        }
        validProjectIds.add(prj.id)
      }

      const validModuleProjectById = new Map<string, string>()
      for (const mod of input.modules) {
        if (!validProjectIds.has(mod.projectId)) {
          const projRes = await pool.query('SELECT workspace_id FROM projects WHERE id = $1', [mod.projectId])
          if (!projRes.rows[0] || String(projRes.rows[0].workspace_id) !== input.workspaceId) {
            throw new FederationScopeError(
              'cross_workspace_node_collision',
              `module ${mod.id} references project ${mod.projectId} outside workspace ${input.workspaceId}`
            )
          }
        }
        const existingMod = await pool.query(
          'SELECT m.project_id, p.workspace_id FROM modules m JOIN projects p ON p.id = m.project_id WHERE m.id = $1',
          [mod.id]
        )
        if (
          existingMod.rows[0] &&
          (String(existingMod.rows[0].workspace_id) !== input.workspaceId ||
            String(existingMod.rows[0].project_id) !== mod.projectId)
        ) {
          throw new FederationScopeError(
            'cross_workspace_node_collision',
            `module ${mod.id} already belongs to another workspace or project`
          )
        }
        validModuleProjectById.set(mod.id, mod.projectId)
      }

      for (const item of input.nodes) {
        const n = item.node
        if (n.workspaceId !== input.workspaceId) {
          throw new FederationScopeError(
            'cross_workspace_node_collision',
            `node ${n.id} belongs to workspace ${n.workspaceId}, expected ${input.workspaceId}`
          )
        }
        const existingNode = await pool.query('SELECT workspace_id, project_id FROM nodes WHERE id = $1', [n.id])
        if (existingNode.rows[0] && String(existingNode.rows[0].workspace_id) !== input.workspaceId) {
          throw new FederationScopeError(
            'cross_workspace_node_collision',
            `node ${n.id} already exists in workspace ${String(existingNode.rows[0].workspace_id)}`
          )
        }
        if (!validProjectIds.has(n.projectId)) {
          const projRes = await pool.query('SELECT workspace_id FROM projects WHERE id = $1', [n.projectId])
          if (!projRes.rows[0] || String(projRes.rows[0].workspace_id) !== input.workspaceId) {
            throw new FederationScopeError(
              'cross_workspace_node_collision',
              `node ${n.id} references project ${n.projectId} outside workspace ${input.workspaceId}`
            )
          }
        }
        if (n.moduleId !== null) {
          const expectedProjId = existingNode.rows[0] ? String(existingNode.rows[0].project_id) : n.projectId
          const modProjInBundle = validModuleProjectById.get(n.moduleId)
          if (modProjInBundle !== undefined) {
            if (modProjInBundle !== expectedProjId) {
              throw new FederationScopeError(
                'cross_workspace_node_collision',
                `node ${n.id} references module ${n.moduleId} belonging to another project`
              )
            }
          } else {
            const modRes = await pool.query(
              'SELECT m.project_id, p.workspace_id FROM modules m JOIN projects p ON p.id = m.project_id WHERE m.id = $1',
              [n.moduleId]
            )
            if (
              !modRes.rows[0] ||
              String(modRes.rows[0].workspace_id) !== input.workspaceId ||
              String(modRes.rows[0].project_id) !== expectedProjId
            ) {
              throw new FederationScopeError(
                'cross_workspace_node_collision',
                `node ${n.id} references module ${n.moduleId} outside workspace ${input.workspaceId}`
              )
            }
          }
        }
      }

      for (const manifest of input.archiveManifests) {
        if (manifest.workspaceId !== input.workspaceId) {
          throw new FederationScopeError(
            'cross_workspace_manifest_rejected',
            `archive manifest ${manifest.revisionId} belongs to workspace ${manifest.workspaceId}`
          )
        }
        const existingManifest = await pool.query('SELECT workspace_id FROM archive_manifests WHERE revision_id = $1', [
          manifest.revisionId
        ])
        if (
          existingManifest.rows[0] &&
          String(existingManifest.rows[0].workspace_id) !== input.workspaceId
        ) {
          throw new FederationScopeError(
            'cross_workspace_manifest_rejected',
            `archive manifest ${manifest.revisionId} belongs to workspace ${String(existingManifest.rows[0].workspace_id)}`
          )
        }
        const targetNode = await pool.query('SELECT workspace_id FROM nodes WHERE id = $1', [manifest.nodeId])
        if (targetNode.rows[0] && String(targetNode.rows[0].workspace_id) !== input.workspaceId) {
          throw new FederationScopeError(
            'cross_workspace_manifest_rejected',
            `archive manifest node ${manifest.nodeId} belongs to workspace ${String(targetNode.rows[0].workspace_id)}`
          )
        }
      }
    },

    async ensureDependencies(input) {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        if (input.workspaceId) {
          const validProjectIds = new Set<string>()
          for (const prj of input.projects) {
            if (prj.workspaceId !== input.workspaceId) {
              throw new FederationScopeError(
                'cross_workspace_node_collision',
                `replicated project ${prj.id} belongs to workspace ${prj.workspaceId}, expected ${input.workspaceId}`
              )
            }
            const existingProj = await client.query('SELECT workspace_id FROM projects WHERE id = $1', [prj.id])
            if (existingProj.rows[0] && String(existingProj.rows[0].workspace_id) !== input.workspaceId) {
              throw new FederationScopeError(
                'cross_workspace_node_collision',
                `project ${prj.id} already belongs to another workspace`
              )
            }
            validProjectIds.add(prj.id)
          }
          for (const mod of input.modules) {
            if (!validProjectIds.has(mod.projectId)) {
              const projRes = await client.query('SELECT workspace_id FROM projects WHERE id = $1', [mod.projectId])
              if (!projRes.rows[0] || String(projRes.rows[0].workspace_id) !== input.workspaceId) {
                throw new FederationScopeError(
                  'cross_workspace_node_collision',
                  `module ${mod.id} references project ${mod.projectId} outside workspace ${input.workspaceId}`
                )
              }
            }
            const existingMod = await client.query(
              `SELECT p.workspace_id FROM modules m JOIN projects p ON p.id = m.project_id WHERE m.id = $1`,
              [mod.id]
            )
            if (existingMod.rows[0] && String(existingMod.rows[0].workspace_id) !== input.workspaceId) {
              throw new FederationScopeError(
                'cross_workspace_node_collision',
                `module ${mod.id} already belongs to another workspace`
              )
            }
          }
        }
        for (const p of input.principals) {
          await client.query(
            `INSERT INTO principals (id, kind, display_name, owner_principal_id, capabilities_json, status, created_at)
             VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7) ON CONFLICT (id) DO NOTHING`,
            [p.id, p.kind, p.displayName, p.ownerPrincipalId, JSON.stringify(p.capabilities), p.status, p.createdAt]
          )
        }
        for (const prj of input.projects) {
          await client.query(
            `INSERT INTO projects (id, workspace_id, slug, name, created_at)
             VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
            [prj.id, prj.workspaceId, prj.slug, prj.name, prj.createdAt]
          )
        }
        for (const mod of input.modules) {
          await client.query(
            `INSERT INTO modules (id, project_id, slug, name, description, created_at)
             VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING`,
            [mod.id, mod.projectId, mod.slug, mod.name, mod.description, mod.createdAt]
          )
        }
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    },

    async applyReplicatedNode(input) {
      const client = await pool.connect()
      const assertProjectAndModuleScopePg = async (
        workspaceId: string,
        projectId: string,
        moduleId: string | null,
        nodeId: string
      ) => {
        const projRes = await client.query('SELECT workspace_id FROM projects WHERE id = $1', [projectId])
        if (!projRes.rows[0] || String(projRes.rows[0].workspace_id) !== workspaceId) {
          throw new FederationScopeError(
            'cross_workspace_node_collision',
            `node ${nodeId} references project ${projectId} outside workspace ${workspaceId}`
          )
        }
        if (moduleId !== null) {
          const modRes = await client.query(
            'SELECT m.project_id, p.workspace_id FROM modules m JOIN projects p ON p.id = m.project_id WHERE m.id = $1',
            [moduleId]
          )
          if (
            !modRes.rows[0] ||
            String(modRes.rows[0].workspace_id) !== workspaceId ||
            String(modRes.rows[0].project_id) !== projectId
          ) {
            throw new FederationScopeError(
              'cross_workspace_node_collision',
              `node ${nodeId} references module ${moduleId} outside workspace ${workspaceId}`
            )
          }
        }
      }

      try {
        await client.query('BEGIN')
        if (input.action === 'insert_new') {
          const n = input.node
          const existingNode = await client.query('SELECT workspace_id FROM nodes WHERE id = $1', [n.id])
          if (existingNode.rows[0] && String(existingNode.rows[0].workspace_id) !== n.workspaceId) {
            throw new FederationScopeError(
              'cross_workspace_node_collision',
              `node ${n.id} already exists in workspace ${String(existingNode.rows[0].workspace_id)}`
            )
          }
          await assertProjectAndModuleScopePg(n.workspaceId, n.projectId, n.moduleId, n.id)
          await client.query(
            `INSERT INTO nodes
               (id, type, workspace_id, project_id, module_id, key, title, body, status, version,
                created_by, updated_by, created_at, updated_at, deleted_at, dkg_ref, lease_owner, lease_expires_at, meta_json)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb)
             ON CONFLICT (id) DO NOTHING`,
            [
              n.id,
              n.type,
              n.workspaceId,
              n.projectId,
              n.moduleId,
              n.key,
              n.title,
              n.body,
              n.status,
              n.version,
              n.createdBy,
              n.updatedBy,
              n.createdAt,
              n.updatedAt,
              n.deletedAt,
              n.dkgRef,
              n.leaseOwner,
              n.leaseExpiresAt,
              JSON.stringify(n.meta)
            ]
          )
          for (const rev of input.revisions) {
            await client.query(
              `INSERT INTO node_revisions
                 (id, node_id, version, snapshot_json, diff_json, author_principal_id, cause_node_id, created_at)
               VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8) ON CONFLICT DO NOTHING`,
              [
                rev.id,
                rev.nodeId,
                rev.version,
                JSON.stringify(rev.snapshot),
                rev.diff ? JSON.stringify(rev.diff) : null,
                rev.authorPrincipalId,
                rev.causeNodeId,
                rev.createdAt
              ]
            )
          }
          if (n.deletedAt === null) {
            const text = searchTextOf(n)
            await client.query(
              `INSERT INTO node_search (node_id, text, search_vector)
               VALUES ($1, $2, to_tsvector('simple', $2))
               ON CONFLICT (node_id) DO UPDATE SET text = EXCLUDED.text, search_vector = EXCLUDED.search_vector`,
              [n.id, text]
            )
          } else {
            await client.query('DELETE FROM node_search WHERE node_id = $1', [n.id])
          }
          await client.query('COMMIT')
          return
        }

        if (input.action === 'remote_wins') {
          const n = input.node
          const existingNode = await client.query('SELECT workspace_id, project_id FROM nodes WHERE id = $1', [n.id])
          if (!existingNode.rows[0] || String(existingNode.rows[0].workspace_id) !== n.workspaceId) {
            throw new FederationScopeError(
              'cross_workspace_node_collision',
              `node ${n.id} belongs to another workspace or does not exist in ${n.workspaceId}`
            )
          }
          await assertProjectAndModuleScopePg(n.workspaceId, n.projectId, n.moduleId, n.id)
          if (String(existingNode.rows[0].project_id) !== n.projectId) {
            throw new FederationScopeError(
              'cross_workspace_node_collision',
              `node ${n.id} cannot change project from ${String(existingNode.rows[0].project_id)} to ${n.projectId}`
            )
          }
          await client.query(
            `UPDATE nodes
                SET key = $1, title = $2, body = $3, status = $4, module_id = $5, version = $6,
                    updated_by = $7, updated_at = $8, deleted_at = $9, dkg_ref = $10, meta_json = $11::jsonb
              WHERE id = $12 AND workspace_id = $13`,
            [
              n.key,
              n.title,
              n.body,
              n.status,
              n.moduleId,
              input.newVersion,
              n.updatedBy,
              n.updatedAt,
              n.deletedAt,
              n.dkgRef,
              JSON.stringify(input.updatedMeta),
              n.id,
              n.workspaceId
            ]
          )
          const existingRev = await client.query('SELECT 1 FROM node_revisions WHERE id = $1', [input.winningRevision.id])
          const revId = existingRev.rows.length > 0 ? uuidv7() : input.winningRevision.id
          await client.query(
            `INSERT INTO node_revisions
               (id, node_id, version, snapshot_json, diff_json, author_principal_id, cause_node_id, created_at)
             VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8) ON CONFLICT DO NOTHING`,
            [
              revId,
              n.id,
              input.newVersion,
              JSON.stringify({ ...input.winningRevision.snapshot, version: input.newVersion, meta: input.updatedMeta }),
              input.winningRevision.diff ? JSON.stringify(input.winningRevision.diff) : null,
              input.winningRevision.authorPrincipalId,
              input.winningRevision.causeNodeId,
              input.winningRevision.createdAt
            ]
          )
          if (n.deletedAt === null) {
            const text = searchTextOf({ ...n, meta: input.updatedMeta })
            await client.query(
              `INSERT INTO node_search (node_id, text, search_vector)
               VALUES ($1, $2, to_tsvector('simple', $2))
               ON CONFLICT (node_id) DO UPDATE SET text = EXCLUDED.text, search_vector = EXCLUDED.search_vector`,
              [n.id, text]
            )
          } else {
            await client.query('DELETE FROM node_search WHERE node_id = $1', [n.id])
          }
          await client.query('COMMIT')
          return
        }

        // local_wins_preserve_loser
        const existingNode = await client.query('SELECT workspace_id FROM nodes WHERE id = $1', [input.nodeId])
        if (!existingNode.rows[0] || String(existingNode.rows[0].workspace_id) !== input.workspaceId) {
          throw new FederationScopeError(
            'cross_workspace_node_collision',
            `node ${input.nodeId} belongs to another workspace or does not exist in ${input.workspaceId}`
          )
        }
        const existingRev = await client.query('SELECT 1 FROM node_revisions WHERE id = $1', [input.losingRevision.id])
        const loserRevId = existingRev.rows.length > 0 ? uuidv7() : input.losingRevision.id
        await client.query(
          `INSERT INTO node_revisions
             (id, node_id, version, snapshot_json, diff_json, author_principal_id, cause_node_id, created_at)
           VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8) ON CONFLICT DO NOTHING`,
          [
            loserRevId,
            input.nodeId,
            input.losingVersion,
            JSON.stringify(input.losingRevision.snapshot),
            JSON.stringify({ conflictResolution: 'preserved_losing_revision', originalRevisionId: input.losingRevision.id }),
            input.losingRevision.authorPrincipalId,
            input.losingRevision.causeNodeId,
            input.losingRevision.createdAt
          ]
        )
        await client.query(
          `INSERT INTO node_revisions
             (id, node_id, version, snapshot_json, diff_json, author_principal_id, cause_node_id, created_at)
           VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8) ON CONFLICT DO NOTHING`,
          [
            uuidv7(),
            input.nodeId,
            input.winningVersion,
            JSON.stringify({ ...input.winningSnapshot, version: input.winningVersion, meta: input.updatedMeta }),
            JSON.stringify({ conflictResolution: 'retained_winner', losingRevisionId: input.losingRevision.id }),
            input.winningAuthorPrincipalId,
            null,
            new Date().toISOString()
          ]
        )
        await client.query(`UPDATE nodes SET version = $1, meta_json = $2::jsonb WHERE id = $3 AND workspace_id = $4`, [
          input.winningVersion,
          JSON.stringify(input.updatedMeta),
          input.nodeId,
          input.workspaceId
        ])
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    },

    async applyReplicatedLink(link, expectedWorkspaceId) {
      const fromRes = await pool.query('SELECT workspace_id FROM nodes WHERE id = $1', [link.fromNodeId])
      const toRes = await pool.query('SELECT workspace_id FROM nodes WHERE id = $1', [link.toNodeId])
      const fromWs = fromRes.rows[0]?.workspace_id as string | undefined
      const toWs = toRes.rows[0]?.workspace_id as string | undefined
      if (!fromWs || !toWs || fromWs !== toWs || (expectedWorkspaceId !== undefined && fromWs !== expectedWorkspaceId)) {
        throw new FederationScopeError(
          'cross_workspace_link_rejected',
          `link endpoints ${link.fromNodeId} -> ${link.toNodeId} are missing or span multiple workspaces`
        )
      }
      await pool.query(
        `INSERT INTO node_links (id, from_node_id, to_node_id, relation, created_by, created_at, meta_json)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb) ON CONFLICT (from_node_id, to_node_id, relation) DO NOTHING`,
        [
          link.id,
          link.fromNodeId,
          link.toNodeId,
          link.relation,
          link.createdBy,
          link.createdAt,
          JSON.stringify(link.meta)
        ]
      )
    },

    async applyArchiveManifest(manifest) {
      const existingManifest = await pool.query('SELECT workspace_id FROM archive_manifests WHERE revision_id = $1', [
        manifest.revisionId
      ])
      if (
        existingManifest.rows[0] &&
        String(existingManifest.rows[0].workspace_id) !== manifest.workspaceId
      ) {
        throw new FederationScopeError(
          'cross_workspace_manifest_rejected',
          `archive manifest ${manifest.revisionId} belongs to workspace ${String(existingManifest.rows[0].workspace_id)}`
        )
      }
      const targetNode = await pool.query('SELECT workspace_id FROM nodes WHERE id = $1', [manifest.nodeId])
      if (targetNode.rows[0] && String(targetNode.rows[0].workspace_id) !== manifest.workspaceId) {
        throw new FederationScopeError(
          'cross_workspace_manifest_rejected',
          `archive manifest node ${manifest.nodeId} belongs to workspace ${String(targetNode.rows[0].workspace_id)}`
        )
      }
      await pool.query(
        `INSERT INTO archive_manifests
           (revision_id, node_id, workspace_id, content_hash, state, dkg_ref, created_at, confirmed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (revision_id) DO UPDATE SET
           state = EXCLUDED.state,
           dkg_ref = COALESCE(EXCLUDED.dkg_ref, archive_manifests.dkg_ref),
           confirmed_at = COALESCE(EXCLUDED.confirmed_at, archive_manifests.confirmed_at)
         WHERE archive_manifests.workspace_id = EXCLUDED.workspace_id`,
        [
          manifest.revisionId,
          manifest.nodeId,
          manifest.workspaceId,
          manifest.contentHash,
          manifest.state,
          manifest.dkgRef,
          manifest.createdAt,
          manifest.confirmedAt
        ]
      )
    }
  }
}

export function createFederationStore(handle: DbHandle): FederationStore {
  return handle.dialect === 'sqlite' ? createSqliteFederationStore(handle) : createPgFederationStore(handle)
}
