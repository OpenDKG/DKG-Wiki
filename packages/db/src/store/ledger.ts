// SPDX-License-Identifier: GPL-3.0-or-later
import type { DbHandle } from '../client.js'
import { eventHash } from './contract.js'

export interface LedgerQuery {
  workspaceId: string
  principalId?: string
  moduleId?: string
  type?: string
  from?: string
  to?: string
  limit?: number
}

export interface LedgerEventRow {
  id: string
  seq: number
  type: string
  principalId: string
  nodeId: string | null
  nodeTitle: string | null
  nodeKey: string | null
  nodeType: string | null
  moduleId: string | null
  payload: Record<string, unknown>
  hash: string
  createdAt: string
}

export interface HeatmapQuery {
  workspaceId: string
  from: string
  to: string
  groupBy: 'principal' | 'module'
}

export interface HeatmapCell {
  day: string
  bucket: string
  count: number
}

export interface LedgerVerifyResult {
  valid: boolean
  checkedCount: number
  brokenAtSeq: number | null
  reason: string | null
}

export interface LedgerStore {
  events(query: LedgerQuery): Promise<LedgerEventRow[]>
  heatmap(query: HeatmapQuery): Promise<HeatmapCell[]>
  verifyChain(workspaceId: string): Promise<LedgerVerifyResult>
}

type Raw = string | Date | null

function iso(value: Raw): string {
  if (value === null) return ''
  if (value instanceof Date) return value.toISOString()
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString()
}

function parseJson(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') return JSON.parse(value) as Record<string, unknown>
  if (typeof value === 'object' && value !== null) return value as Record<string, unknown>
  return {}
}

function mapEvent(row: Record<string, unknown>): LedgerEventRow {
  return {
    id: String(row.id),
    seq: Number(row.seq),
    type: String(row.type),
    principalId: String(row.principal_id ?? row.principalId),
    nodeId: (row.node_id ?? row.nodeId ?? null) as string | null,
    nodeTitle: (row.node_title ?? row.nodeTitle ?? null) as string | null,
    nodeKey: (row.node_key ?? row.nodeKey ?? null) as string | null,
    nodeType: (row.node_type ?? row.nodeType ?? null) as string | null,
    moduleId: (row.module_id ?? row.moduleId ?? null) as string | null,
    payload: parseJson(row.payload_json ?? row.payloadJson),
    hash: String(row.hash),
    createdAt: iso(row.created_at as Raw ?? row.createdAt as Raw)
  }
}

function verifyEventChain(workspaceId: string, rows: Record<string, unknown>[]): LedgerVerifyResult {
  let expectedSeq = 1
  let expectedPrevHash: string | null = null
  let checkedCount = 0

  for (const row of rows) {
    const seq = Number(row.seq)
    if (seq !== expectedSeq) {
      return {
        valid: false,
        checkedCount,
        brokenAtSeq: seq,
        reason: expectedSeq === 1 ? 'seq_must_start_at_1' : 'seq_gap'
      }
    }

    const prevHash = (row.prev_hash ?? row.prevHash ?? null) as string | null
    if (prevHash !== expectedPrevHash) {
      return {
        valid: false,
        checkedCount,
        brokenAtSeq: seq,
        reason: 'prev_hash_mismatch'
      }
    }

    let payload: Record<string, unknown>
    try {
      payload = parseJson(row.payload_json ?? row.payloadJson)
    } catch {
      return {
        valid: false,
        checkedCount,
        brokenAtSeq: seq,
        reason: 'corrupt_payload'
      }
    }

    const expectedHash = eventHash({
      workspaceId,
      seq,
      type: String(row.type),
      principalId: String(row.principal_id ?? row.principalId),
      nodeId: (row.node_id ?? row.nodeId ?? null) as string | null,
      payload,
      prevHash,
      createdAt: iso((row.created_at ?? row.createdAt) as Raw)
    })

    const actualHash = String(row.hash)
    if (actualHash !== expectedHash) {
      return {
        valid: false,
        checkedCount,
        brokenAtSeq: seq,
        reason: 'hash_mismatch'
      }
    }

    checkedCount += 1
    expectedSeq += 1
    expectedPrevHash = actualHash
  }

  return {
    valid: true,
    checkedCount,
    brokenAtSeq: null,
    reason: null
  }
}

function createSqliteLedgerStore(handle: Extract<DbHandle, { dialect: 'sqlite' }>): LedgerStore {
  const { raw } = handle

  return {
    async events(query) {
      const where = ['e.workspace_id = ?']
      const params: unknown[] = [query.workspaceId]

      if (query.principalId) {
        where.push('e.principal_id = ?')
        params.push(query.principalId)
      }
      if (query.moduleId) {
        where.push('n.module_id = ?')
        params.push(query.moduleId)
      }
      if (query.type) {
        where.push('e.type = ?')
        params.push(query.type)
      }
      if (query.from) {
        where.push('e.created_at >= ?')
        params.push(query.from)
      }
      if (query.to) {
        where.push('e.created_at <= ?')
        params.push(query.to)
      }
      params.push(query.limit ?? 100)

      const rows = raw
        .prepare(
          `SELECT e.id, e.seq, e.type, e.principal_id, e.node_id, e.payload_json, e.hash, e.created_at,
                  n.title AS node_title, n.key AS node_key, n.type AS node_type, n.module_id
             FROM events e LEFT JOIN nodes n ON n.id = e.node_id
            WHERE ${where.join(' AND ')}
            ORDER BY e.seq DESC
            LIMIT ?`
        )
        .all(...params) as Record<string, unknown>[]

      return rows.map(mapEvent)
    },

    async heatmap(query) {
      const bucket = query.groupBy === 'principal' ? 'e.principal_id' : "COALESCE(n.module_id, 'none')"
      const rows = raw
        .prepare(
          `SELECT date(e.created_at) AS day, ${bucket} AS bucket, COUNT(*) AS count
             FROM events e LEFT JOIN nodes n ON n.id = e.node_id
            WHERE e.workspace_id = ? AND e.created_at >= ? AND e.created_at <= ?
            GROUP BY day, bucket
            ORDER BY day`
        )
        .all(query.workspaceId, query.from, query.to) as Record<string, unknown>[]

      return rows.map((row) => ({
        day: String(row.day),
        bucket: String(row.bucket),
        count: Number(row.count)
      }))
    },

    async verifyChain(workspaceId) {
      const rows = raw
        .prepare(
          `SELECT seq, type, principal_id, node_id, payload_json, prev_hash, hash, created_at
             FROM events
            WHERE workspace_id = ?
            ORDER BY seq ASC`
        )
        .all(workspaceId) as Record<string, unknown>[]
      return verifyEventChain(workspaceId, rows)
    }
  }
}

function createPgLedgerStore(handle: Extract<DbHandle, { dialect: 'postgres' }>): LedgerStore {
  const { pool } = handle

  return {
    async events(query) {
      const where = ['e.workspace_id = $1']
      const params: unknown[] = [query.workspaceId]

      const add = (clause: (index: number) => string, value: unknown) => {
        params.push(value)
        where.push(clause(params.length))
      }

      if (query.principalId) add((index) => `e.principal_id = $${index}`, query.principalId)
      if (query.moduleId) add((index) => `n.module_id = $${index}`, query.moduleId)
      if (query.type) add((index) => `e.type = $${index}`, query.type)
      if (query.from) add((index) => `e.created_at >= $${index}`, query.from)
      if (query.to) add((index) => `e.created_at <= $${index}`, query.to)

      params.push(query.limit ?? 100)
      const limitIndex = params.length

      const { rows } = await pool.query(
        `SELECT e.id, e.seq, e.type, e.principal_id, e.node_id, e.payload_json, e.hash, e.created_at,
                n.title AS node_title, n.key AS node_key, n.type AS node_type, n.module_id
           FROM events e LEFT JOIN nodes n ON n.id = e.node_id
          WHERE ${where.join(' AND ')}
          ORDER BY e.seq DESC
          LIMIT $${limitIndex}`,
        params
      )

      return rows.map((row) => mapEvent(row as Record<string, unknown>))
    },

    async heatmap(query) {
      const bucket = query.groupBy === 'principal' ? 'e.principal_id' : "COALESCE(n.module_id, 'none')"
      const { rows } = await pool.query(
        `SELECT date(e.created_at) AS day, ${bucket} AS bucket, COUNT(*)::int AS count
           FROM events e LEFT JOIN nodes n ON n.id = e.node_id
          WHERE e.workspace_id = $1 AND e.created_at >= $2 AND e.created_at <= $3
          GROUP BY day, bucket
          ORDER BY day`,
        [query.workspaceId, query.from, query.to]
      )

      return rows.map((row) => ({
        day: iso(row.day as Raw).slice(0, 10),
        bucket: String(row.bucket),
        count: Number(row.count)
      }))
    },

    async verifyChain(workspaceId) {
      const { rows } = await pool.query(
        `SELECT seq, type, principal_id, node_id, payload_json, prev_hash, hash, created_at
           FROM events
          WHERE workspace_id = $1
          ORDER BY seq ASC`,
        [workspaceId]
      )
      return verifyEventChain(workspaceId, rows as Record<string, unknown>[])
    }
  }
}

export function createLedgerStore(handle: DbHandle): LedgerStore {
  return handle.dialect === 'sqlite' ? createSqliteLedgerStore(handle) : createPgLedgerStore(handle)
}
