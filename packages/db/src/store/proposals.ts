// SPDX-License-Identifier: GPL-3.0-or-later
import { uuidv7 } from '@opendkg/core'
import type { DbHandle } from '../client.js'

export type ProposalStatus = 'open' | 'accepted' | 'rejected' | 'superseded'

export interface ProposalRow {
  id: string
  nodeId: string
  workspaceId: string
  baseVersion: number
  body: string
  summary: string
  authorPrincipalId: string
  status: ProposalStatus
  decidedBy: string | null
  decidedAt: string | null
  decisionNote: string | null
  createdAt: string
}

export interface ProposalStore {
  create(input: {
    nodeId: string
    workspaceId: string
    baseVersion: number
    body: string
    summary?: string
    authorPrincipalId: string
  }): Promise<ProposalRow>
  get(id: string): Promise<ProposalRow | null>
  list(nodeId: string, status?: ProposalStatus): Promise<ProposalRow[]>
  decide(
    id: string,
    status: 'accepted' | 'rejected',
    decidedBy: string,
    note?: string | null
  ): Promise<ProposalRow | null>
}

type Raw = string | Date | null

function iso(value: Raw): string | null {
  if (value === null) return null
  if (value instanceof Date) return value.toISOString()
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString()
}

function mapProposal(row: Record<string, unknown>): ProposalRow {
  return {
    id: String(row.id),
    nodeId: String(row.node_id ?? row.nodeId),
    workspaceId: String(row.workspace_id ?? row.workspaceId),
    baseVersion: Number(row.base_version ?? row.baseVersion),
    body: String(row.body ?? ''),
    summary: String(row.summary ?? ''),
    authorPrincipalId: String(row.author_principal_id ?? row.authorPrincipalId),
    status: row.status as ProposalStatus,
    decidedBy: (row.decided_by ?? row.decidedBy ?? null) as string | null,
    decidedAt: iso((row.decided_at ?? row.decidedAt ?? null) as Raw),
    decisionNote: (row.decision_note ?? row.decisionNote ?? null) as string | null,
    createdAt: iso(row.created_at as Raw ?? row.createdAt as Raw)!
  }
}

function createPgProposalStore(handle: Extract<DbHandle, { dialect: 'postgres' }>): ProposalStore {
  const { pool } = handle

  return {
    async create(input) {
      const row: ProposalRow = {
        id: uuidv7(),
        nodeId: input.nodeId,
        workspaceId: input.workspaceId,
        baseVersion: input.baseVersion,
        body: input.body,
        summary: input.summary ?? '',
        authorPrincipalId: input.authorPrincipalId,
        status: 'open',
        decidedBy: null,
        decidedAt: null,
        decisionNote: null,
        createdAt: new Date().toISOString()
      }

      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query(
          `UPDATE proposals SET status = 'superseded' WHERE node_id = $1 AND status = 'open'`,
          [input.nodeId]
        )
        await client.query(
          `INSERT INTO proposals (id, node_id, workspace_id, base_version, body, summary, author_principal_id, status, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [row.id, row.nodeId, row.workspaceId, row.baseVersion, row.body, row.summary, row.authorPrincipalId, row.status, row.createdAt]
        )
        await client.query('COMMIT')
        return row
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    },

    async get(id) {
      const { rows } = await pool.query('SELECT * FROM proposals WHERE id = $1', [id])
      return rows[0] ? mapProposal(rows[0] as Record<string, unknown>) : null
    },

    async list(nodeId, status) {
      const { rows } = status
        ? await pool.query('SELECT * FROM proposals WHERE node_id = $1 AND status = $2 ORDER BY created_at DESC', [
            nodeId,
            status
          ])
        : await pool.query('SELECT * FROM proposals WHERE node_id = $1 ORDER BY created_at DESC', [nodeId])
      return rows.map((row) => mapProposal(row as Record<string, unknown>))
    },

    async decide(id, status, decidedBy, note) {
      const { rows } = await pool.query(
        `UPDATE proposals SET status = $2, decided_by = $3, decided_at = $4, decision_note = $5
          WHERE id = $1 AND status = 'open'
          RETURNING *`,
        [id, status, decidedBy, new Date().toISOString(), note ?? null]
      )
      return rows[0] ? mapProposal(rows[0] as Record<string, unknown>) : null
    }
  }
}

function createSqliteProposalStore(handle: Extract<DbHandle, { dialect: 'sqlite' }>): ProposalStore {
  const { raw } = handle

  return {
    async create(input) {
      const row: ProposalRow = {
        id: uuidv7(),
        nodeId: input.nodeId,
        workspaceId: input.workspaceId,
        baseVersion: input.baseVersion,
        body: input.body,
        summary: input.summary ?? '',
        authorPrincipalId: input.authorPrincipalId,
        status: 'open',
        decidedBy: null,
        decidedAt: null,
        decisionNote: null,
        createdAt: new Date().toISOString()
      }

      raw.transaction(() => {
        raw.prepare(`UPDATE proposals SET status = 'superseded' WHERE node_id = ? AND status = 'open'`).run(input.nodeId)
        raw
          .prepare(
            `INSERT INTO proposals (id, node_id, workspace_id, base_version, body, summary, author_principal_id, status, created_at)
             VALUES (?,?,?,?,?,?,?,?,?)`
          )
          .run(row.id, row.nodeId, row.workspaceId, row.baseVersion, row.body, row.summary, row.authorPrincipalId, row.status, row.createdAt)
      })()

      return row
    },

    async get(id) {
      const row = raw.prepare('SELECT * FROM proposals WHERE id = ?').get(id)
      return row ? mapProposal(row as Record<string, unknown>) : null
    },

    async list(nodeId, status) {
      const rows = status
        ? raw.prepare('SELECT * FROM proposals WHERE node_id = ? AND status = ? ORDER BY created_at DESC').all(nodeId, status)
        : raw.prepare('SELECT * FROM proposals WHERE node_id = ? ORDER BY created_at DESC').all(nodeId)
      return rows.map((row) => mapProposal(row as Record<string, unknown>))
    },

    async decide(id, status, decidedBy, note) {
      const info = raw
        .prepare(
          `UPDATE proposals SET status = ?, decided_by = ?, decided_at = ?, decision_note = ?
            WHERE id = ? AND status = 'open'`
        )
        .run(status, decidedBy, new Date().toISOString(), note ?? null, id)
      if (info.changes === 0) return null
      const row = raw.prepare('SELECT * FROM proposals WHERE id = ?').get(id)
      return row ? mapProposal(row as Record<string, unknown>) : null
    }
  }
}

export function createProposalStore(handle: DbHandle): ProposalStore {
  return handle.dialect === 'sqlite' ? createSqliteProposalStore(handle) : createPgProposalStore(handle)
}
