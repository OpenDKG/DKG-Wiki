// SPDX-License-Identifier: GPL-3.0-or-later
import { uuidv7 } from '@opendkg/core'
import type { DeliveryState } from '@opendkg/shared'
import type { DbHandle } from '../client.js'

export interface MemoryReceipt {
  revisionId: string
  nodeId: string
  workspaceId: string
  tier: 'wm' | 'swm' | 'archive'
  subgraph: string
  contentHash: string
  dkgRef: string | null
  localState: 'written' | 'failed'
  deliveryState: DeliveryState
  peerSet: string[]
  attempts: number
  nextAttemptAt: string | null
  lastError: string | null
  createdAt: string
  updatedAt: string
}

export interface PeerAckRow {
  id: string
  revisionId: string
  peerId: string
  contentHash: string
  signature: string
  receivedAt: string
  verified: boolean
}

export interface ArchiveManifestRow {
  revisionId: string
  nodeId: string
  workspaceId: string
  contentHash: string
  state: 'PENDING' | 'CONFIRMED' | 'FAILED'
  dkgRef: string | null
  createdAt: string
  confirmedAt: string | null
}

export interface PeerRow {
  id: string
  workspaceId: string
  displayName: string
  publicKey: string
  status: 'active' | 'revoked'
  createdAt: string
  rotatedAt: string | null
}

export interface MemoryStore {
  saveReceipt(receipt: MemoryReceipt): Promise<void>
  getReceipt(revisionId: string): Promise<MemoryReceipt | null>
  listReceipts(workspaceId: string, limit?: number): Promise<MemoryReceipt[]>
  listRetryableReceipts(workspaceId?: string, limit?: number): Promise<MemoryReceipt[]>
  addAck(ack: Omit<PeerAckRow, 'id'>): Promise<boolean>
  listAcks(revisionId: string): Promise<PeerAckRow[]>
  listAcksForWorkspace(workspaceId: string, limit?: number): Promise<PeerAckRow[]>
  saveManifest(manifest: ArchiveManifestRow): Promise<void>
  getManifest(revisionId: string): Promise<ArchiveManifestRow | null>
  listManifests(workspaceId?: string, state?: ArchiveManifestRow['state'], limit?: number): Promise<ArchiveManifestRow[]>
  savePeer(peer: PeerRow): Promise<void>
  getPeer(workspaceId: string, peerId: string): Promise<PeerRow | null>
  listPeers(workspaceId: string, status?: PeerRow['status']): Promise<PeerRow[]>
}

type Raw = string | Date | null

function iso(value: Raw): string | null {
  if (value === null) return null
  if (value instanceof Date) return value.toISOString()
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString()
}

function parsePeers(value: unknown): string[] {
  if (Array.isArray(value)) return value as string[]
  if (typeof value === 'string') return JSON.parse(value) as string[]
  return []
}

function mapReceipt(row: Record<string, unknown>): MemoryReceipt {
  return {
    revisionId: String(row.revision_id ?? row.revisionId),
    nodeId: String(row.node_id ?? row.nodeId),
    workspaceId: String(row.workspace_id ?? row.workspaceId),
    tier: (row.tier as MemoryReceipt['tier']) ?? 'wm',
    subgraph: String(row.subgraph),
    contentHash: String(row.content_hash ?? row.contentHash),
    dkgRef: (row.dkg_ref ?? row.dkgRef ?? null) as string | null,
    localState: (row.local_state ?? row.localState) as MemoryReceipt['localState'],
    deliveryState: (row.delivery_state ?? row.deliveryState) as DeliveryState,
    peerSet: parsePeers(row.peer_set_json ?? row.peerSetJson ?? row.peer_set),
    attempts: Number(row.attempts ?? 0),
    nextAttemptAt: iso((row.next_attempt_at ?? row.nextAttemptAt ?? null) as Raw),
    lastError: (row.last_error ?? row.lastError ?? null) as string | null,
    createdAt: iso(row.created_at as Raw ?? row.createdAt as Raw)!,
    updatedAt: iso(row.updated_at as Raw ?? row.updatedAt as Raw)!
  }
}

function mapManifest(row: Record<string, unknown>): ArchiveManifestRow {
  return {
    revisionId: String(row.revision_id),
    nodeId: String(row.node_id),
    workspaceId: String(row.workspace_id),
    contentHash: String(row.content_hash),
    state: row.state as ArchiveManifestRow['state'],
    dkgRef: (row.dkg_ref ?? null) as string | null,
    createdAt: iso(row.created_at as Raw)!,
    confirmedAt: iso((row.confirmed_at ?? null) as Raw)
  }
}

function mapPeer(row: Record<string, unknown>): PeerRow {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    displayName: String(row.display_name),
    publicKey: String(row.public_key),
    status: row.status as PeerRow['status'],
    createdAt: iso(row.created_at as Raw)!,
    rotatedAt: iso((row.rotated_at ?? null) as Raw)
  }
}

function mapAck(row: Record<string, unknown>): PeerAckRow {
  return {
    id: String(row.id),
    revisionId: String(row.revision_id ?? row.revisionId),
    peerId: String(row.peer_id ?? row.peerId),
    contentHash: String(row.content_hash ?? row.contentHash),
    signature: String(row.signature),
    receivedAt: iso((row.received_at ?? row.receivedAt) as Raw)!,
    verified: Boolean(row.verified)
  }
}

type PgRow = Record<string, unknown>

function createPgMemoryStore(handle: Extract<DbHandle, { dialect: 'postgres' }>): MemoryStore {
  const { pool } = handle

  return {
    async saveReceipt(receipt) {
      await pool.query(
        `INSERT INTO memory_receipts (revision_id, node_id, workspace_id, tier, subgraph, content_hash, dkg_ref,
           local_state, delivery_state, peer_set_json, attempts, next_attempt_at, last_error, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15)
         ON CONFLICT (revision_id) DO UPDATE SET
           tier = EXCLUDED.tier, content_hash = EXCLUDED.content_hash, dkg_ref = EXCLUDED.dkg_ref,
           local_state = EXCLUDED.local_state, delivery_state = EXCLUDED.delivery_state,
           peer_set_json = EXCLUDED.peer_set_json, attempts = EXCLUDED.attempts,
           next_attempt_at = EXCLUDED.next_attempt_at, last_error = EXCLUDED.last_error,
           updated_at = EXCLUDED.updated_at`,
        [
          receipt.revisionId,
          receipt.nodeId,
          receipt.workspaceId,
          receipt.tier,
          receipt.subgraph,
          receipt.contentHash,
          receipt.dkgRef,
          receipt.localState,
          receipt.deliveryState,
          JSON.stringify(receipt.peerSet),
          receipt.attempts,
          receipt.nextAttemptAt,
          receipt.lastError,
          receipt.createdAt,
          receipt.updatedAt
        ]
      )
    },

    async getReceipt(revisionId) {
      const { rows } = await pool.query('SELECT * FROM memory_receipts WHERE revision_id = $1', [revisionId])
      return rows[0] ? mapReceipt(rows[0] as PgRow) : null
    },

    async listReceipts(workspaceId, limit = 50) {
      const { rows } = await pool.query(
        'SELECT * FROM memory_receipts WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT $2',
        [workspaceId, limit]
      )
      return rows.map((row) => mapReceipt(row as PgRow))
    },

    async listRetryableReceipts(workspaceId, limit = 100) {
      const { rows } = workspaceId
        ? await pool.query(
            `SELECT * FROM memory_receipts
              WHERE workspace_id = $1 AND delivery_state IN ('QUEUED_FOR_PEER', 'FAILED_RETRY')
              ORDER BY updated_at ASC LIMIT $2`,
            [workspaceId, limit]
          )
        : await pool.query(
            `SELECT * FROM memory_receipts
              WHERE delivery_state IN ('QUEUED_FOR_PEER', 'FAILED_RETRY')
              ORDER BY updated_at ASC LIMIT $1`,
            [limit]
          )
      return rows.map((row) => mapReceipt(row as PgRow))
    },

    async addAck(ack) {
      const { rowCount } = await pool.query(
        `INSERT INTO peer_acks (id, revision_id, peer_id, content_hash, signature, received_at, verified)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (revision_id, peer_id) DO NOTHING`,
        [uuidv7(), ack.revisionId, ack.peerId, ack.contentHash, ack.signature, ack.receivedAt, ack.verified]
      )
      return (rowCount ?? 0) > 0
    },

    async listAcks(revisionId) {
      const { rows } = await pool.query('SELECT * FROM peer_acks WHERE revision_id = $1 ORDER BY received_at', [
        revisionId
      ])
      return rows.map((row) => mapAck(row as PgRow))
    },

    async listAcksForWorkspace(workspaceId, limit = 500) {
      const { rows } = await pool.query(
        `SELECT a.*
           FROM peer_acks a
           INNER JOIN memory_receipts r ON r.revision_id = a.revision_id
          WHERE r.workspace_id = $1
          ORDER BY a.received_at DESC
          LIMIT $2`,
        [workspaceId, limit]
      )
      return rows.map((row) => mapAck(row as PgRow))
    },

    async saveManifest(manifest) {
      await pool.query(
        `INSERT INTO archive_manifests (revision_id, node_id, workspace_id, content_hash, state, dkg_ref, created_at, confirmed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (revision_id) DO UPDATE SET
           state = EXCLUDED.state, dkg_ref = EXCLUDED.dkg_ref, confirmed_at = EXCLUDED.confirmed_at`,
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
    },

    async getManifest(revisionId) {
      const { rows } = await pool.query('SELECT * FROM archive_manifests WHERE revision_id = $1', [revisionId])
      return rows[0] ? mapManifest(rows[0] as PgRow) : null
    },

    async listManifests(workspaceId, state, limit = 100) {
      const clauses: string[] = []
      const params: unknown[] = []
      if (workspaceId) {
        params.push(workspaceId)
        clauses.push(`workspace_id = $${params.length}`)
      }
      if (state) {
        params.push(state)
        clauses.push(`state = $${params.length}`)
      }
      params.push(limit)
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
      const { rows } = await pool.query(
        `SELECT * FROM archive_manifests ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
        params
      )
      return rows.map((row) => mapManifest(row as PgRow))
    },

    async savePeer(peer) {
      await pool.query(
        `INSERT INTO peers (id, workspace_id, display_name, public_key, status, created_at, rotated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (id) DO UPDATE SET
           public_key = EXCLUDED.public_key, status = EXCLUDED.status, rotated_at = EXCLUDED.rotated_at`,
        [peer.id, peer.workspaceId, peer.displayName, peer.publicKey, peer.status, peer.createdAt, peer.rotatedAt]
      )
    },

    async getPeer(workspaceId, peerId) {
      const { rows } = await pool.query('SELECT * FROM peers WHERE workspace_id = $1 AND id = $2', [
        workspaceId,
        peerId
      ])
      return rows[0] ? mapPeer(rows[0] as PgRow) : null
    },

    async listPeers(workspaceId, status) {
      const { rows } = status
        ? await pool.query('SELECT * FROM peers WHERE workspace_id = $1 AND status = $2 ORDER BY created_at ASC', [
            workspaceId,
            status
          ])
        : await pool.query('SELECT * FROM peers WHERE workspace_id = $1 ORDER BY created_at ASC', [workspaceId])
      return rows.map((row) => mapPeer(row as PgRow))
    }
  }
}

function createSqliteMemoryStore(handle: Extract<DbHandle, { dialect: 'sqlite' }>): MemoryStore {
  const { raw } = handle

  return {
    async saveReceipt(receipt) {
      raw
        .prepare(
          `INSERT INTO memory_receipts (revision_id, node_id, workspace_id, tier, subgraph, content_hash, dkg_ref,
             local_state, delivery_state, peer_set_json, attempts, next_attempt_at, last_error, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT (revision_id) DO UPDATE SET
             tier = excluded.tier, content_hash = excluded.content_hash, dkg_ref = excluded.dkg_ref,
             local_state = excluded.local_state, delivery_state = excluded.delivery_state,
             peer_set_json = excluded.peer_set_json, attempts = excluded.attempts,
             next_attempt_at = excluded.next_attempt_at, last_error = excluded.last_error,
             updated_at = excluded.updated_at`
        )
        .run(
          receipt.revisionId,
          receipt.nodeId,
          receipt.workspaceId,
          receipt.tier,
          receipt.subgraph,
          receipt.contentHash,
          receipt.dkgRef,
          receipt.localState,
          receipt.deliveryState,
          JSON.stringify(receipt.peerSet),
          receipt.attempts,
          receipt.nextAttemptAt,
          receipt.lastError,
          receipt.createdAt,
          receipt.updatedAt
        )
    },

    async getReceipt(revisionId) {
      const row = raw.prepare('SELECT * FROM memory_receipts WHERE revision_id = ?').get(revisionId)
      return row ? mapReceipt(row as PgRow) : null
    },

    async listReceipts(workspaceId, limit = 50) {
      const rows = raw
        .prepare('SELECT * FROM memory_receipts WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?')
        .all(workspaceId, limit)
      return rows.map((row) => mapReceipt(row as PgRow))
    },

    async listRetryableReceipts(workspaceId, limit = 100) {
      const rows = workspaceId
        ? raw
            .prepare(
              `SELECT * FROM memory_receipts
                WHERE workspace_id = ? AND delivery_state IN ('QUEUED_FOR_PEER', 'FAILED_RETRY')
                ORDER BY updated_at ASC LIMIT ?`
            )
            .all(workspaceId, limit)
        : raw
            .prepare(
              `SELECT * FROM memory_receipts
                WHERE delivery_state IN ('QUEUED_FOR_PEER', 'FAILED_RETRY')
                ORDER BY updated_at ASC LIMIT ?`
            )
            .all(limit)
      return rows.map((row) => mapReceipt(row as PgRow))
    },

    async addAck(ack) {
      const info = raw
        .prepare(
          `INSERT INTO peer_acks (id, revision_id, peer_id, content_hash, signature, received_at, verified)
           VALUES (?,?,?,?,?,?,?) ON CONFLICT (revision_id, peer_id) DO NOTHING`
        )
        .run(uuidv7(), ack.revisionId, ack.peerId, ack.contentHash, ack.signature, ack.receivedAt, ack.verified ? 1 : 0)
      return info.changes > 0
    },

    async listAcks(revisionId) {
      const rows = raw.prepare('SELECT * FROM peer_acks WHERE revision_id = ? ORDER BY received_at').all(revisionId)
      return rows.map((row) => mapAck(row as PgRow))
    },

    async listAcksForWorkspace(workspaceId, limit = 500) {
      const rows = raw
        .prepare(
          `SELECT a.*
             FROM peer_acks a
             INNER JOIN memory_receipts r ON r.revision_id = a.revision_id
            WHERE r.workspace_id = ?
            ORDER BY a.received_at DESC
            LIMIT ?`
        )
        .all(workspaceId, limit)
      return rows.map((row) => mapAck(row as PgRow))
    },

    async saveManifest(manifest) {
      raw
        .prepare(
          `INSERT INTO archive_manifests (revision_id, node_id, workspace_id, content_hash, state, dkg_ref, created_at, confirmed_at)
           VALUES (?,?,?,?,?,?,?,?)
           ON CONFLICT (revision_id) DO UPDATE SET
             state = excluded.state, dkg_ref = excluded.dkg_ref, confirmed_at = excluded.confirmed_at`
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
    },

    async getManifest(revisionId) {
      const row = raw.prepare('SELECT * FROM archive_manifests WHERE revision_id = ?').get(revisionId)
      return row ? mapManifest(row as PgRow) : null
    },

    async listManifests(workspaceId, state, limit = 100) {
      const clauses: string[] = []
      const params: unknown[] = []
      if (workspaceId) {
        clauses.push('workspace_id = ?')
        params.push(workspaceId)
      }
      if (state) {
        clauses.push('state = ?')
        params.push(state)
      }
      params.push(limit)
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
      const rows = raw
        .prepare(`SELECT * FROM archive_manifests ${where} ORDER BY created_at DESC LIMIT ?`)
        .all(...params)
      return rows.map((row) => mapManifest(row as PgRow))
    },

    async savePeer(peer) {
      raw
        .prepare(
          `INSERT INTO peers (id, workspace_id, display_name, public_key, status, created_at, rotated_at)
           VALUES (?,?,?,?,?,?,?)
           ON CONFLICT (id) DO UPDATE SET
             public_key = excluded.public_key, status = excluded.status, rotated_at = excluded.rotated_at`
        )
        .run(peer.id, peer.workspaceId, peer.displayName, peer.publicKey, peer.status, peer.createdAt, peer.rotatedAt)
    },

    async getPeer(workspaceId, peerId) {
      const row = raw.prepare('SELECT * FROM peers WHERE workspace_id = ? AND id = ?').get(workspaceId, peerId)
      return row ? mapPeer(row as PgRow) : null
    },

    async listPeers(workspaceId, status) {
      const rows = status
        ? raw
            .prepare('SELECT * FROM peers WHERE workspace_id = ? AND status = ? ORDER BY created_at ASC')
            .all(workspaceId, status)
        : raw.prepare('SELECT * FROM peers WHERE workspace_id = ? ORDER BY created_at ASC').all(workspaceId)
      return rows.map((row) => mapPeer(row as PgRow))
    }
  }
}

export function createMemoryStore(handle: DbHandle): MemoryStore {
  return handle.dialect === 'sqlite' ? createSqliteMemoryStore(handle) : createPgMemoryStore(handle)
}
