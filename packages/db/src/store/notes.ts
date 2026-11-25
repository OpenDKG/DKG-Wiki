import type { NodeEnvelope, NodeType } from '@opendkg/shared'
import type { DbHandle } from '../client.js'
import { buildFtsQuery, normalizeTimestamp, readJson } from './contract.js'

export type VerificationStatus = 'local_draft' | 'indexed' | 'dkg_verified'
export type NoteSortMode = 'pinned' | 'relevance' | 'updated' | 'created' | 'cited'

export interface StructuredNoteMeta {
  tldr?: string
  key_facts?: string[]
  action_items?: { text: string; done: boolean; assignee: string | null }[]
  auto_tags?: string[]
  related_note_ids?: string[]
}

export interface NoteProfileRow {
  nodeId: string
  workspaceId: string
  isPinned: boolean
  pinOrder: string | null
  colorToken: string | null
  verificationStatus: VerificationStatus
  sourceType: string
  lastCitedAt: string | null
  structuredMeta: StructuredNoteMeta
  updatedAt: string
}

export interface UpsertNoteProfileInput {
  nodeId: string
  workspaceId: string
  isPinned?: boolean
  pinOrder?: string | null
  colorToken?: string | null
  verificationStatus?: VerificationStatus
  sourceType?: string
  lastCitedAt?: string | null
  structuredMeta?: StructuredNoteMeta
}

export interface NoteQuery {
  workspaceId: string
  moduleId?: string | null
  allowedModuleIds?: string[]
  sort?: NoteSortMode
  q?: string
  contextNodeId?: string
  pinned?: boolean
  tag?: string
  colorToken?: string
  verificationStatus?: VerificationStatus
  sourceType?: string
  limit?: number
  offset?: number
}

export interface EnrichedNoteItem extends NodeEnvelope {
  pinKey: string | null
  colorToken: string | null
  verificationStatus: VerificationStatus
  sourceType: string
  lastCitedAt: string | null
  structuredMeta: StructuredNoteMeta
}

export interface NoteStore {
  upsertProfile(input: UpsertNoteProfileInput): Promise<NoteProfileRow>
  getProfile(nodeId: string): Promise<NoteProfileRow | null>
  touchCited(nodeId: string, citedAt?: string): Promise<void>
  listPinnedKeys(workspaceId: string): Promise<{ nodeId: string; pinOrder: string | null }[]>
  queryNotes(query: NoteQuery): Promise<EnrichedNoteItem[]>
}

type Raw = string | Date | null

function iso(value: Raw): string | null {
  if (value === null) return null
  if (value instanceof Date) return value.toISOString()
  return normalizeTimestamp(value)
}

function mapProfile(row: Record<string, unknown>): NoteProfileRow {
  return {
    nodeId: String(row.node_id ?? row.nodeId),
    workspaceId: String(row.workspace_id ?? row.workspaceId),
    isPinned: Boolean(row.is_pinned ?? row.isPinned),
    pinOrder: (row.pin_order ?? row.pinOrder ?? null) as string | null,
    colorToken: (row.color_token ?? row.colorToken ?? null) as string | null,
    verificationStatus: (row.verification_status ?? row.verificationStatus ?? 'local_draft') as VerificationStatus,
    sourceType: String(row.source_type ?? row.sourceType ?? 'manual'),
    lastCitedAt: iso((row.last_cited_at ?? row.lastCitedAt ?? null) as Raw),
    structuredMeta: readJson<StructuredNoteMeta>(row.structured_meta_json ?? row.structuredMetaJson, {}),
    updatedAt: iso((row.updated_at ?? row.updatedAt) as Raw)!
  }
}

function mapEnrichedNote(row: Record<string, unknown>): EnrichedNoteItem {
  const meta = readJson<Record<string, unknown>>(row.meta_json ?? row.metaJson, {})
  const structuredMeta = readJson<StructuredNoteMeta>(row.structured_meta_json ?? row.structuredMetaJson, {})
  const verificationStatus = (row.profile_verification_status ?? 'local_draft') as VerificationStatus
  const colorToken = (row.profile_color_token ?? null) as string | null
  const pinKey = (row.profile_pin_order ?? null) as string | null
  const sourceType = String(row.profile_source_type ?? 'manual')
  const lastCitedAt = iso((row.profile_last_cited_at ?? null) as Raw)

  return {
    id: String(row.id),
    type: row.type as NodeType,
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
    deletedAt: iso((row.deleted_at ?? null) as Raw),
    dkgRef: (row.dkg_ref ?? null) as string | null,
    leaseOwner: (row.lease_owner ?? null) as string | null,
    leaseExpiresAt: iso((row.lease_expires_at ?? null) as Raw),
    meta,
    pinKey,
    colorToken,
    verificationStatus,
    sourceType,
    lastCitedAt,
    structuredMeta
  }
}

function createSqliteNoteStore(handle: Extract<DbHandle, { dialect: 'sqlite' }>): NoteStore {
  const { raw } = handle

  return {
    async upsertProfile(input) {
      const existing = raw.prepare('SELECT * FROM note_profiles WHERE node_id = ?').get(input.nodeId) as
        | Record<string, unknown>
        | undefined
      const current = existing ? mapProfile(existing) : null
      const next: NoteProfileRow = {
        nodeId: input.nodeId,
        workspaceId: input.workspaceId,
        isPinned: input.isPinned ?? current?.isPinned ?? false,
        pinOrder: input.pinOrder !== undefined ? input.pinOrder : (current?.pinOrder ?? null),
        colorToken: input.colorToken !== undefined ? input.colorToken : (current?.colorToken ?? null),
        verificationStatus: input.verificationStatus ?? current?.verificationStatus ?? 'local_draft',
        sourceType: input.sourceType ?? current?.sourceType ?? 'manual',
        lastCitedAt: input.lastCitedAt !== undefined ? input.lastCitedAt : (current?.lastCitedAt ?? null),
        structuredMeta: input.structuredMeta ?? current?.structuredMeta ?? {},
        updatedAt: new Date().toISOString()
      }

      raw
        .prepare(
          `INSERT INTO note_profiles (
             node_id, workspace_id, is_pinned, pin_order, color_token, verification_status,
             source_type, last_cited_at, structured_meta_json, updated_at
           )
           VALUES (?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT (node_id) DO UPDATE SET
             is_pinned = excluded.is_pinned,
             pin_order = excluded.pin_order,
             color_token = excluded.color_token,
             verification_status = excluded.verification_status,
             source_type = excluded.source_type,
             last_cited_at = excluded.last_cited_at,
             structured_meta_json = excluded.structured_meta_json,
             updated_at = excluded.updated_at`
        )
        .run(
          next.nodeId,
          next.workspaceId,
          next.isPinned ? 1 : 0,
          next.pinOrder,
          next.colorToken,
          next.verificationStatus,
          next.sourceType,
          next.lastCitedAt,
          JSON.stringify(next.structuredMeta),
          next.updatedAt
        )
      return next
    },

    async getProfile(nodeId) {
      const row = raw.prepare('SELECT * FROM note_profiles WHERE node_id = ?').get(nodeId)
      return row ? mapProfile(row as Record<string, unknown>) : null
    },

    async touchCited(nodeId, citedAt = new Date().toISOString()) {
      const node = raw.prepare('SELECT workspace_id FROM nodes WHERE id = ?').get(nodeId) as
        | { workspace_id: string }
        | undefined
      if (!node) return
      raw
        .prepare(
          `INSERT INTO note_profiles (node_id, workspace_id, last_cited_at, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (node_id) DO UPDATE SET
             last_cited_at = excluded.last_cited_at,
             updated_at = excluded.updated_at`
        )
        .run(nodeId, node.workspace_id, citedAt, citedAt)
    },

    async listPinnedKeys(workspaceId) {
      const rows = raw
        .prepare(
          `SELECT node_id, pin_order FROM note_profiles
            WHERE workspace_id = ? AND is_pinned = 1
            ORDER BY COALESCE(pin_order, '~') ASC, updated_at DESC`
        )
        .all(workspaceId) as { node_id: string; pin_order: string | null }[]
      return rows.map((row) => ({ nodeId: row.node_id, pinOrder: row.pin_order }))
    },

    async queryNotes(query) {
      if (query.allowedModuleIds !== undefined && query.allowedModuleIds.length === 0) return []

      const where = [`n.workspace_id = ?`, `n.type = 'note'`, `n.deleted_at IS NULL`]
      const params: unknown[] = [query.workspaceId]

      if (query.moduleId) {
        where.push('n.module_id = ?')
        params.push(query.moduleId)
      } else if (query.allowedModuleIds) {
        where.push(`n.module_id IN (${query.allowedModuleIds.map(() => '?').join(',')})`)
        params.push(...query.allowedModuleIds)
      }

      if (query.pinned === true) {
        where.push(`(COALESCE(p.is_pinned, 0) = 1 OR json_extract(n.meta_json, '$.pinned') = 1)`)
      } else if (query.pinned === false) {
        where.push(`(COALESCE(p.is_pinned, 0) = 0 AND COALESCE(json_extract(n.meta_json, '$.pinned'), 0) = 0)`)
      }

      if (query.tag) {
        where.push(
          `(EXISTS (SELECT 1 FROM json_each(n.meta_json, '$.tags') WHERE value = ?)
            OR EXISTS (SELECT 1 FROM json_each(COALESCE(p.structured_meta_json, '{}'), '$.auto_tags') WHERE value = ?))`
        )
        params.push(query.tag, query.tag)
      }

      if (query.colorToken) {
        where.push('p.color_token = ?')
        params.push(query.colorToken)
      }

      if (query.verificationStatus) {
        where.push(`COALESCE(p.verification_status, 'local_draft') = ?`)
        params.push(query.verificationStatus)
      }

      if (query.sourceType) {
        where.push(`COALESCE(p.source_type, 'manual') = ?`)
        params.push(query.sourceType)
      }

      const sort = query.sort ?? 'pinned'
      let selectScore = ''
      const scoreParams: unknown[] = []
      let orderClause = `ORDER BY MAX(COALESCE(p.is_pinned, 0), COALESCE(json_extract(n.meta_json, '$.pinned'), 0)) DESC,
                                  COALESCE(p.pin_order, '~') ASC,
                                  n.updated_at DESC,
                                  n.id DESC`

      if (sort === 'created') {
        orderClause = 'ORDER BY n.created_at DESC, n.id DESC'
      } else if (sort === 'updated') {
        orderClause = 'ORDER BY n.updated_at DESC, n.id DESC'
      } else if (sort === 'cited') {
        orderClause = `ORDER BY COALESCE(p.last_cited_at, '') DESC, n.updated_at DESC, n.id DESC`
      } else if (sort === 'relevance') {
        const terms: string[] = []
        const trimmedQ = query.q?.trim() ?? ''
        const fts = trimmedQ ? buildFtsQuery(trimmedQ) : ''
        if (fts) {
          terms.push(
            `(CASE WHEN n.id IN (SELECT node_id FROM node_search WHERE node_search MATCH ?) THEN 6.0 ELSE 0.0 END)`
          )
          scoreParams.push(fts)
        }
        if (trimmedQ) {
          const like = `%${trimmedQ.toLowerCase()}%`
          terms.push(`(CASE WHEN lower(n.title) LIKE ? OR lower(n.body) LIKE ? THEN 3.0 ELSE 0.0 END)`)
          scoreParams.push(like, like)
        }
        if (query.contextNodeId) {
          terms.push(
            `((SELECT COUNT(*) FROM node_links l
                WHERE (l.from_node_id = n.id AND l.to_node_id = ?)
                   OR (l.to_node_id = n.id AND l.from_node_id = ?)) * 5.0)`
          )
          scoreParams.push(query.contextNodeId, query.contextNodeId)
          terms.push(
            `((SELECT COUNT(DISTINCT l2.to_node_id) FROM node_links l1
                JOIN node_links l2 ON l1.to_node_id = l2.to_node_id
               WHERE l1.from_node_id = n.id AND l2.from_node_id = ?) * 2.0)`
          )
          scoreParams.push(query.contextNodeId)
        }
        const scoreExpr = terms.length > 0 ? terms.join(' + ') : '0.0'
        selectScore = `, (${scoreExpr}) AS relevance_score`
        orderClause = `ORDER BY relevance_score DESC, COALESCE(p.is_pinned, 0) DESC, n.updated_at DESC, n.id DESC`
      }

      const limit = query.limit ?? 100
      const offset = query.offset ?? 0

      const rows = raw
        .prepare(
          `SELECT n.*,
                  p.pin_order AS profile_pin_order,
                  p.color_token AS profile_color_token,
                  p.verification_status AS profile_verification_status,
                  p.source_type AS profile_source_type,
                  p.last_cited_at AS profile_last_cited_at,
                  p.structured_meta_json AS structured_meta_json
                  ${selectScore}
             FROM nodes n
             LEFT JOIN note_profiles p ON p.node_id = n.id
            WHERE ${where.join(' AND ')}
            ${orderClause}
            LIMIT ? OFFSET ?`
        )
        .all(...scoreParams, ...params, limit, offset) as Record<string, unknown>[]

      return rows.map(mapEnrichedNote)
    }
  }
}

function createPgNoteStore(handle: Extract<DbHandle, { dialect: 'postgres' }>): NoteStore {
  const { pool } = handle

  return {
    async upsertProfile(input) {
      const { rows: existingRows } = await pool.query('SELECT * FROM note_profiles WHERE node_id = $1', [
        input.nodeId
      ])
      const current = existingRows[0] ? mapProfile(existingRows[0] as Record<string, unknown>) : null
      const next: NoteProfileRow = {
        nodeId: input.nodeId,
        workspaceId: input.workspaceId,
        isPinned: input.isPinned ?? current?.isPinned ?? false,
        pinOrder: input.pinOrder !== undefined ? input.pinOrder : (current?.pinOrder ?? null),
        colorToken: input.colorToken !== undefined ? input.colorToken : (current?.colorToken ?? null),
        verificationStatus: input.verificationStatus ?? current?.verificationStatus ?? 'local_draft',
        sourceType: input.sourceType ?? current?.sourceType ?? 'manual',
        lastCitedAt: input.lastCitedAt !== undefined ? input.lastCitedAt : (current?.lastCitedAt ?? null),
        structuredMeta: input.structuredMeta ?? current?.structuredMeta ?? {},
        updatedAt: new Date().toISOString()
      }

      await pool.query(
        `INSERT INTO note_profiles (
           node_id, workspace_id, is_pinned, pin_order, color_token, verification_status,
           source_type, last_cited_at, structured_meta_json, updated_at
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)
         ON CONFLICT (node_id) DO UPDATE SET
           is_pinned = EXCLUDED.is_pinned,
           pin_order = EXCLUDED.pin_order,
           color_token = EXCLUDED.color_token,
           verification_status = EXCLUDED.verification_status,
           source_type = EXCLUDED.source_type,
           last_cited_at = EXCLUDED.last_cited_at,
           structured_meta_json = EXCLUDED.structured_meta_json,
           updated_at = EXCLUDED.updated_at`,
        [
          next.nodeId,
          next.workspaceId,
          next.isPinned,
          next.pinOrder,
          next.colorToken,
          next.verificationStatus,
          next.sourceType,
          next.lastCitedAt,
          JSON.stringify(next.structuredMeta),
          next.updatedAt
        ]
      )
      return next
    },

    async getProfile(nodeId) {
      const { rows } = await pool.query('SELECT * FROM note_profiles WHERE node_id = $1', [nodeId])
      return rows[0] ? mapProfile(rows[0] as Record<string, unknown>) : null
    },

    async touchCited(nodeId, citedAt = new Date().toISOString()) {
      const { rows } = await pool.query<{ workspace_id: string }>('SELECT workspace_id FROM nodes WHERE id = $1', [
        nodeId
      ])
      const node = rows[0]
      if (!node) return
      await pool.query(
        `INSERT INTO note_profiles (node_id, workspace_id, last_cited_at, updated_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (node_id) DO UPDATE SET
           last_cited_at = EXCLUDED.last_cited_at,
           updated_at = EXCLUDED.updated_at`,
        [nodeId, node.workspace_id, citedAt, citedAt]
      )
    },

    async listPinnedKeys(workspaceId) {
      const { rows } = await pool.query<{ node_id: string; pin_order: string | null }>(
        `SELECT node_id, pin_order FROM note_profiles
          WHERE workspace_id = $1 AND is_pinned = true
          ORDER BY COALESCE(pin_order, '~') COLLATE "C" ASC, updated_at DESC`,
        [workspaceId]
      )
      return rows.map((row) => ({ nodeId: row.node_id, pinOrder: row.pin_order }))
    },

    async queryNotes(query) {
      if (query.allowedModuleIds !== undefined && query.allowedModuleIds.length === 0) return []

      const params: unknown[] = [query.workspaceId]
      const add = (value: unknown): string => {
        params.push(value)
        return `$${params.length}`
      }

      const sort = query.sort ?? 'pinned'
      let joinSearch = ''
      let selectScore = ''
      if (sort === 'relevance') {
        const terms: string[] = []
        const trimmedQ = query.q?.trim() ?? ''
        if (trimmedQ) {
          const pQ = add(trimmedQ)
          joinSearch = 'LEFT JOIN node_search s ON s.node_id = n.id'
          terms.push(
            `(ts_rank(COALESCE(s.search_vector, to_tsvector('simple', '')), plainto_tsquery('simple', ${pQ})) * 10.0)`
          )
          const pLike = add(`%${trimmedQ.toLowerCase()}%`)
          terms.push(`(CASE WHEN lower(n.title) LIKE ${pLike} OR lower(n.body) LIKE ${pLike} THEN 3.0 ELSE 0.0 END)`)
        }
        if (query.contextNodeId) {
          const pCtx = add(query.contextNodeId)
          terms.push(
            `((SELECT COUNT(*) FROM node_links l
                WHERE (l.from_node_id = n.id AND l.to_node_id = ${pCtx})
                   OR (l.to_node_id = n.id AND l.from_node_id = ${pCtx})) * 5.0)`
          )
          terms.push(
            `((SELECT COUNT(DISTINCT l2.to_node_id) FROM node_links l1
                JOIN node_links l2 ON l1.to_node_id = l2.to_node_id
               WHERE l1.from_node_id = n.id AND l2.from_node_id = ${pCtx}) * 2.0)`
          )
        }
        selectScore = `, (${terms.length > 0 ? terms.join(' + ') : '0.0'}) AS relevance_score`
      }

      const where = [`n.workspace_id = $1`, `n.type = 'note'`, `n.deleted_at IS NULL`]

      if (query.moduleId) {
        where.push(`n.module_id = ${add(query.moduleId)}`)
      } else if (query.allowedModuleIds) {
        where.push(`n.module_id = ANY(${add(query.allowedModuleIds)}::text[])`)
      }

      if (query.pinned === true) {
        where.push(`(COALESCE(p.is_pinned, false) = true OR (n.meta_json->>'pinned') = 'true')`)
      } else if (query.pinned === false) {
        where.push(`(COALESCE(p.is_pinned, false) = false AND COALESCE(n.meta_json->>'pinned', 'false') <> 'true')`)
      }

      if (query.tag) {
        const pTag = add(query.tag)
        where.push(
          `((COALESCE(n.meta_json->'tags', '[]'::jsonb) @> to_jsonb(${pTag}::text))
            OR (COALESCE(p.structured_meta_json->'auto_tags', '[]'::jsonb) @> to_jsonb(${pTag}::text)))`
        )
      }

      if (query.colorToken) {
        where.push(`p.color_token = ${add(query.colorToken)}`)
      }

      if (query.verificationStatus) {
        where.push(`COALESCE(p.verification_status, 'local_draft') = ${add(query.verificationStatus)}`)
      }

      if (query.sourceType) {
        where.push(`COALESCE(p.source_type, 'manual') = ${add(query.sourceType)}`)
      }

      let orderClause = `ORDER BY (COALESCE(p.is_pinned, false) OR COALESCE((n.meta_json->>'pinned') = 'true', false)) DESC,
                                  COALESCE(p.pin_order, '~') COLLATE "C" ASC,
                                  n.updated_at DESC,
                                  n.id DESC`
      if (sort === 'created') {
        orderClause = 'ORDER BY n.created_at DESC, n.id DESC'
      } else if (sort === 'updated') {
        orderClause = 'ORDER BY n.updated_at DESC, n.id DESC'
      } else if (sort === 'cited') {
        orderClause = 'ORDER BY p.last_cited_at DESC NULLS LAST, n.updated_at DESC, n.id DESC'
      } else if (sort === 'relevance') {
        orderClause = 'ORDER BY relevance_score DESC, COALESCE(p.is_pinned, false) DESC, n.updated_at DESC, n.id DESC'
      }

      const pLimit = add(query.limit ?? 100)
      const pOffset = add(query.offset ?? 0)

      const { rows } = await pool.query(
        `SELECT n.*,
                p.pin_order AS profile_pin_order,
                p.color_token AS profile_color_token,
                p.verification_status AS profile_verification_status,
                p.source_type AS profile_source_type,
                p.last_cited_at AS profile_last_cited_at,
                p.structured_meta_json AS structured_meta_json
                ${selectScore}
           FROM nodes n
           ${joinSearch}
           LEFT JOIN note_profiles p ON p.node_id = n.id
          WHERE ${where.join(' AND ')}
          ${orderClause}
          LIMIT ${pLimit} OFFSET ${pOffset}`,
        params
      )

      return rows.map((row) => mapEnrichedNote(row as Record<string, unknown>))
    }
  }
}

export function createNoteStore(handle: DbHandle): NoteStore {
  return handle.dialect === 'sqlite' ? createSqliteNoteStore(handle) : createPgNoteStore(handle)
}
