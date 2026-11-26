// SPDX-License-Identifier: GPL-3.0-or-later
import { uuidv7 } from '@opendkg/core'
import type { DbHandle } from '../client.js'
import { normalizeTimestamp, readJson } from './contract.js'

export type SourceSyncStatus = 'pending' | 'indexed' | 'error'
export type NotebookMessageRole = 'user' | 'assistant'

export interface NotebookCitation {
  marker: number
  sourceId: string
  chunkId: string
  headingPath: string
  sourceTitle: string
  quote: string
}

export interface NotebookRow {
  id: string
  workspaceId: string
  projectId: string
  moduleId: string | null
  title: string
  editorDraft: string
  createdBy: string
  createdAt: string
  updatedAt: string
}

export interface NotebookSourceRow {
  id: string
  notebookId: string
  workspaceId: string
  sourceNodeId: string | null
  sourceType: string
  title: string
  dkgUal: string | null
  contentHash: string
  isSelected: boolean
  syncStatus: SourceSyncStatus
  syncError: string | null
  createdBy: string
  createdAt: string
  updatedAt: string
}

export interface SourceChunkRow {
  id: string
  sourceId: string
  notebookId: string
  chunkIndex: number
  headingPath: string
  content: string
  contentHash: string
  embedding: number[]
  createdAt: string
}

export interface SelectedSourceChunkRow extends SourceChunkRow {
  sourceTitle: string
  sourceType: string
  sourceNodeId: string | null
  dkgUal: string | null
}

export interface NotebookNoteRow {
  id: string
  notebookId: string
  workspaceId: string
  noteNodeId: string | null
  originType: string
  title: string
  body: string
  citations: NotebookCitation[]
  promotedSourceId: string | null
  createdBy: string
  createdAt: string
}

export interface NotebookMessageRow {
  id: string
  notebookId: string
  role: NotebookMessageRole
  body: string
  citations: NotebookCitation[]
  createdBy: string
  createdAt: string
}

export interface CreateNotebookInput {
  workspaceId: string
  projectId: string
  moduleId?: string | null
  title: string
  editorDraft?: string
  createdBy: string
}

export interface UpdateNotebookPatch {
  title?: string
  editorDraft?: string
}

export interface AddNotebookSourceInput {
  notebookId: string
  workspaceId: string
  sourceNodeId?: string | null
  sourceType: string
  title: string
  dkgUal?: string | null
  contentHash: string
  isSelected?: boolean
  syncStatus?: SourceSyncStatus
  syncError?: string | null
  createdBy: string
}

export interface UpdateSourceSyncPatch {
  syncStatus: SourceSyncStatus
  syncError?: string | null
  contentHash?: string
  title?: string
}

export interface ChunkInsertInput {
  chunkIndex: number
  headingPath: string
  content: string
  contentHash: string
  embedding: number[]
}

export interface AddNotebookMessageInput {
  notebookId: string
  role: NotebookMessageRole
  body: string
  citations?: NotebookCitation[]
  createdBy: string
}

export interface CreateNotebookNoteInput {
  notebookId: string
  workspaceId: string
  noteNodeId?: string | null
  originType: string
  title: string
  body: string
  citations?: NotebookCitation[]
  promotedSourceId?: string | null
  createdBy: string
}

export interface NotebookStore {
  createNotebook(input: CreateNotebookInput): Promise<NotebookRow>
  getNotebook(id: string): Promise<NotebookRow | null>
  listNotebooks(workspaceId: string, moduleId?: string | null, allowedModuleIds?: string[]): Promise<NotebookRow[]>
  updateNotebook(id: string, patch: UpdateNotebookPatch): Promise<NotebookRow | null>
  addSource(input: AddNotebookSourceInput): Promise<NotebookSourceRow>
  getSource(sourceId: string): Promise<NotebookSourceRow | null>
  listSources(notebookId: string): Promise<NotebookSourceRow[]>
  setSourceSelected(notebookId: string, sourceId: string, isSelected: boolean): Promise<NotebookSourceRow | null>
  updateSourceSync(sourceId: string, patch: UpdateSourceSyncPatch): Promise<NotebookSourceRow | null>
  deleteSource(notebookId: string, sourceId: string): Promise<boolean>
  replaceChunks(sourceId: string, notebookId: string, chunks: ChunkInsertInput[]): Promise<SourceChunkRow[]>
  listChunksForSelectedSources(notebookId: string): Promise<SelectedSourceChunkRow[]>
  getChunk(chunkId: string): Promise<SelectedSourceChunkRow | null>
  addMessage(input: AddNotebookMessageInput): Promise<NotebookMessageRow>
  listMessages(notebookId: string): Promise<NotebookMessageRow[]>
  createNote(input: CreateNotebookNoteInput): Promise<NotebookNoteRow>
  getNote(noteId: string): Promise<NotebookNoteRow | null>
  listNotes(notebookId: string): Promise<NotebookNoteRow[]>
  markNotePromoted(noteId: string, promotedSourceId: string): Promise<NotebookNoteRow | null>
}

type RawTs = string | Date | null

function iso(value: RawTs): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  return normalizeTimestamp(value)
}

function mapNotebook(row: Record<string, unknown>): NotebookRow {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    projectId: String(row.project_id),
    moduleId: (row.module_id ?? null) as string | null,
    title: String(row.title),
    editorDraft: String(row.editor_draft ?? ''),
    createdBy: String(row.created_by),
    createdAt: iso(row.created_at as RawTs)!,
    updatedAt: iso(row.updated_at as RawTs)!
  }
}

function mapSource(row: Record<string, unknown>): NotebookSourceRow {
  return {
    id: String(row.id),
    notebookId: String(row.notebook_id),
    workspaceId: String(row.workspace_id),
    sourceNodeId: (row.source_node_id ?? null) as string | null,
    sourceType: String(row.source_type),
    title: String(row.title),
    dkgUal: (row.dkg_ual ?? null) as string | null,
    contentHash: String(row.content_hash),
    isSelected: Boolean(row.is_selected),
    syncStatus: row.sync_status as SourceSyncStatus,
    syncError: (row.sync_error ?? null) as string | null,
    createdBy: String(row.created_by),
    createdAt: iso(row.created_at as RawTs)!,
    updatedAt: iso(row.updated_at as RawTs)!
  }
}

function mapChunk(row: Record<string, unknown>): SourceChunkRow {
  return {
    id: String(row.id),
    sourceId: String(row.source_id),
    notebookId: String(row.notebook_id),
    chunkIndex: Number(row.chunk_index),
    headingPath: String(row.heading_path ?? ''),
    content: String(row.content),
    contentHash: String(row.content_hash),
    embedding: readJson<number[]>(row.embedding_json, []),
    createdAt: iso(row.created_at as RawTs)!
  }
}

function mapSelectedChunk(row: Record<string, unknown>): SelectedSourceChunkRow {
  return {
    ...mapChunk(row),
    sourceTitle: String(row.source_title ?? ''),
    sourceType: String(row.source_type ?? 'markdown'),
    sourceNodeId: (row.source_node_id ?? null) as string | null,
    dkgUal: (row.dkg_ual ?? null) as string | null
  }
}

function mapNote(row: Record<string, unknown>): NotebookNoteRow {
  return {
    id: String(row.id),
    notebookId: String(row.notebook_id),
    workspaceId: String(row.workspace_id),
    noteNodeId: (row.note_node_id ?? null) as string | null,
    originType: String(row.origin_type),
    title: String(row.title),
    body: String(row.body),
    citations: readJson<NotebookCitation[]>(row.citations_json, []),
    promotedSourceId: (row.promoted_source_id ?? null) as string | null,
    createdBy: String(row.created_by),
    createdAt: iso(row.created_at as RawTs)!
  }
}

function mapMessage(row: Record<string, unknown>): NotebookMessageRow {
  return {
    id: String(row.id),
    notebookId: String(row.notebook_id),
    role: row.role as NotebookMessageRole,
    body: String(row.body),
    citations: readJson<NotebookCitation[]>(row.citations_json, []),
    createdBy: String(row.created_by),
    createdAt: iso(row.created_at as RawTs)!
  }
}

let lastIsoMs = 0

function nextIso(): string {
  const now = Date.now()
  lastIsoMs = now > lastIsoMs ? now : lastIsoMs + 1
  return new Date(lastIsoMs).toISOString()
}

function createSqliteNotebookStore(handle: Extract<DbHandle, { dialect: 'sqlite' }>): NotebookStore {
  const { raw } = handle

  return {
    async createNotebook(input) {
      const id = uuidv7()
      const now = new Date().toISOString()
      const row: NotebookRow = {
        id,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        moduleId: input.moduleId ?? null,
        title: input.title,
        editorDraft: input.editorDraft ?? '',
        createdBy: input.createdBy,
        createdAt: now,
        updatedAt: now
      }
      raw
        .prepare(
          `INSERT INTO notebooks (id, workspace_id, project_id, module_id, title, editor_draft, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(row.id, row.workspaceId, row.projectId, row.moduleId, row.title, row.editorDraft, row.createdBy, row.createdAt, row.updatedAt)
      return row
    },

    async getNotebook(id) {
      const row = raw.prepare('SELECT * FROM notebooks WHERE id = ?').get(id)
      return row ? mapNotebook(row as Record<string, unknown>) : null
    },

    async listNotebooks(workspaceId, moduleId, allowedModuleIds) {
      if (allowedModuleIds !== undefined && allowedModuleIds.length === 0) return []
      const where = ['workspace_id = ?']
      const params: unknown[] = [workspaceId]
      if (moduleId) {
        where.push('module_id = ?')
        params.push(moduleId)
      } else if (allowedModuleIds) {
        where.push(`module_id IN (${allowedModuleIds.map(() => '?').join(',')})`)
        params.push(...allowedModuleIds)
      }
      const rows = raw
        .prepare(`SELECT * FROM notebooks WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC`)
        .all(...params) as Record<string, unknown>[]
      return rows.map(mapNotebook)
    },

    async updateNotebook(id, patch) {
      const existing = await this.getNotebook(id)
      if (!existing) return null
      const next: NotebookRow = {
        ...existing,
        title: patch.title ?? existing.title,
        editorDraft: patch.editorDraft ?? existing.editorDraft,
        updatedAt: new Date().toISOString()
      }
      raw
        .prepare('UPDATE notebooks SET title = ?, editor_draft = ?, updated_at = ? WHERE id = ?')
        .run(next.title, next.editorDraft, next.updatedAt, id)
      return next
    },

    async addSource(input) {
      const id = uuidv7()
      const now = new Date().toISOString()
      const row: NotebookSourceRow = {
        id,
        notebookId: input.notebookId,
        workspaceId: input.workspaceId,
        sourceNodeId: input.sourceNodeId ?? null,
        sourceType: input.sourceType,
        title: input.title,
        dkgUal: input.dkgUal ?? null,
        contentHash: input.contentHash,
        isSelected: input.isSelected ?? true,
        syncStatus: input.syncStatus ?? 'pending',
        syncError: input.syncError ?? null,
        createdBy: input.createdBy,
        createdAt: now,
        updatedAt: now
      }
      raw
        .prepare(
          `INSERT INTO notebook_sources (
             id, notebook_id, workspace_id, source_node_id, source_type, title, dkg_ual,
             content_hash, is_selected, sync_status, sync_error, created_by, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          row.id,
          row.notebookId,
          row.workspaceId,
          row.sourceNodeId,
          row.sourceType,
          row.title,
          row.dkgUal,
          row.contentHash,
          row.isSelected ? 1 : 0,
          row.syncStatus,
          row.syncError,
          row.createdBy,
          row.createdAt,
          row.updatedAt
        )
      return row
    },

    async getSource(sourceId) {
      const row = raw.prepare('SELECT * FROM notebook_sources WHERE id = ?').get(sourceId)
      return row ? mapSource(row as Record<string, unknown>) : null
    },

    async listSources(notebookId) {
      const rows = raw
        .prepare('SELECT * FROM notebook_sources WHERE notebook_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(notebookId) as Record<string, unknown>[]
      return rows.map(mapSource)
    },

    async setSourceSelected(notebookId, sourceId, isSelected) {
      const now = new Date().toISOString()
      const result = raw
        .prepare('UPDATE notebook_sources SET is_selected = ?, updated_at = ? WHERE id = ? AND notebook_id = ?')
        .run(isSelected ? 1 : 0, now, sourceId, notebookId)
      if (result.changes === 0) return null
      return this.getSource(sourceId)
    },

    async updateSourceSync(sourceId, patch) {
      const existing = await this.getSource(sourceId)
      if (!existing) return null
      const now = new Date().toISOString()
      const next: NotebookSourceRow = {
        ...existing,
        syncStatus: patch.syncStatus,
        syncError: patch.syncError !== undefined ? patch.syncError : existing.syncError,
        contentHash: patch.contentHash ?? existing.contentHash,
        title: patch.title ?? existing.title,
        updatedAt: now
      }
      raw
        .prepare(
          'UPDATE notebook_sources SET sync_status = ?, sync_error = ?, content_hash = ?, title = ?, updated_at = ? WHERE id = ?'
        )
        .run(next.syncStatus, next.syncError, next.contentHash, next.title, next.updatedAt, sourceId)
      return next
    },

    async deleteSource(notebookId, sourceId) {
      const result = raw
        .prepare('DELETE FROM notebook_sources WHERE id = ? AND notebook_id = ?')
        .run(sourceId, notebookId)
      return result.changes > 0
    },

    async replaceChunks(sourceId, notebookId, chunks) {
      const now = new Date().toISOString()
      const inserted: SourceChunkRow[] = chunks.map((chunk) => ({
        id: uuidv7(),
        sourceId,
        notebookId,
        chunkIndex: chunk.chunkIndex,
        headingPath: chunk.headingPath,
        content: chunk.content,
        contentHash: chunk.contentHash,
        embedding: chunk.embedding,
        createdAt: now
      }))

      raw.transaction(() => {
        raw.prepare('DELETE FROM source_chunks WHERE source_id = ?').run(sourceId)
        const stmt = raw.prepare(
          `INSERT INTO source_chunks (
             id, source_id, notebook_id, chunk_index, heading_path, content, content_hash, embedding_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        for (const chunk of inserted) {
          stmt.run(
            chunk.id,
            chunk.sourceId,
            chunk.notebookId,
            chunk.chunkIndex,
            chunk.headingPath,
            chunk.content,
            chunk.contentHash,
            JSON.stringify(chunk.embedding),
            chunk.createdAt
          )
        }
      })()

      return inserted
    },

    async listChunksForSelectedSources(notebookId) {
      const rows = raw
        .prepare(
          `SELECT c.*, s.title AS source_title, s.source_type AS source_type,
                  s.source_node_id AS source_node_id, s.dkg_ual AS dkg_ual
             FROM source_chunks c
             JOIN notebook_sources s ON s.id = c.source_id
            WHERE c.notebook_id = ? AND s.notebook_id = ? AND s.is_selected = 1
            ORDER BY s.created_at ASC, c.chunk_index ASC`
        )
        .all(notebookId, notebookId) as Record<string, unknown>[]
      return rows.map(mapSelectedChunk)
    },

    async getChunk(chunkId) {
      const row = raw
        .prepare(
          `SELECT c.*, s.title AS source_title, s.source_type AS source_type,
                  s.source_node_id AS source_node_id, s.dkg_ual AS dkg_ual
             FROM source_chunks c
             JOIN notebook_sources s ON s.id = c.source_id
            WHERE c.id = ?`
        )
        .get(chunkId)
      return row ? mapSelectedChunk(row as Record<string, unknown>) : null
    },

    async addMessage(input) {
      const row: NotebookMessageRow = {
        id: uuidv7(),
        notebookId: input.notebookId,
        role: input.role,
        body: input.body,
        citations: input.citations ?? [],
        createdBy: input.createdBy,
        createdAt: nextIso()
      }
      raw
        .prepare(
          `INSERT INTO notebook_messages (id, notebook_id, role, body, citations_json, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(row.id, row.notebookId, row.role, row.body, JSON.stringify(row.citations), row.createdBy, row.createdAt)
      return row
    },

    async listMessages(notebookId) {
      const rows = raw
        .prepare('SELECT * FROM notebook_messages WHERE notebook_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(notebookId) as Record<string, unknown>[]
      return rows.map(mapMessage)
    },

    async createNote(input) {
      const row: NotebookNoteRow = {
        id: uuidv7(),
        notebookId: input.notebookId,
        workspaceId: input.workspaceId,
        noteNodeId: input.noteNodeId ?? null,
        originType: input.originType,
        title: input.title,
        body: input.body,
        citations: input.citations ?? [],
        promotedSourceId: input.promotedSourceId ?? null,
        createdBy: input.createdBy,
        createdAt: new Date().toISOString()
      }
      raw
        .prepare(
          `INSERT INTO notebook_notes (
             id, notebook_id, workspace_id, note_node_id, origin_type, title, body,
             citations_json, promoted_source_id, created_by, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          row.id,
          row.notebookId,
          row.workspaceId,
          row.noteNodeId,
          row.originType,
          row.title,
          row.body,
          JSON.stringify(row.citations),
          row.promotedSourceId,
          row.createdBy,
          row.createdAt
        )
      return row
    },

    async getNote(noteId) {
      const row = raw.prepare('SELECT * FROM notebook_notes WHERE id = ?').get(noteId)
      return row ? mapNote(row as Record<string, unknown>) : null
    },

    async listNotes(notebookId) {
      const rows = raw
        .prepare('SELECT * FROM notebook_notes WHERE notebook_id = ? ORDER BY created_at DESC, id DESC')
        .all(notebookId) as Record<string, unknown>[]
      return rows.map(mapNote)
    },

    async markNotePromoted(noteId, promotedSourceId) {
      const result = raw
        .prepare('UPDATE notebook_notes SET promoted_source_id = ? WHERE id = ?')
        .run(promotedSourceId, noteId)
      if (result.changes === 0) return null
      return this.getNote(noteId)
    }
  }
}

function createPgNotebookStore(handle: Extract<DbHandle, { dialect: 'postgres' }>): NotebookStore {
  const { pool } = handle

  return {
    async createNotebook(input) {
      const id = uuidv7()
      const now = new Date().toISOString()
      const row: NotebookRow = {
        id,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        moduleId: input.moduleId ?? null,
        title: input.title,
        editorDraft: input.editorDraft ?? '',
        createdBy: input.createdBy,
        createdAt: now,
        updatedAt: now
      }
      await pool.query(
        `INSERT INTO notebooks (id, workspace_id, project_id, module_id, title, editor_draft, created_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [row.id, row.workspaceId, row.projectId, row.moduleId, row.title, row.editorDraft, row.createdBy, row.createdAt, row.updatedAt]
      )
      return row
    },

    async getNotebook(id) {
      const { rows } = await pool.query('SELECT * FROM notebooks WHERE id = $1', [id])
      return rows[0] ? mapNotebook(rows[0] as Record<string, unknown>) : null
    },

    async listNotebooks(workspaceId, moduleId, allowedModuleIds) {
      if (allowedModuleIds !== undefined && allowedModuleIds.length === 0) return []
      const where = ['workspace_id = $1']
      const params: unknown[] = [workspaceId]
      if (moduleId) {
        params.push(moduleId)
        where.push(`module_id = $${params.length}`)
      } else if (allowedModuleIds) {
        params.push(allowedModuleIds)
        where.push(`module_id = ANY($${params.length}::text[])`)
      }
      const { rows } = await pool.query(
        `SELECT * FROM notebooks WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC`,
        params
      )
      return rows.map((row) => mapNotebook(row as Record<string, unknown>))
    },

    async updateNotebook(id, patch) {
      const existing = await this.getNotebook(id)
      if (!existing) return null
      const next: NotebookRow = {
        ...existing,
        title: patch.title ?? existing.title,
        editorDraft: patch.editorDraft ?? existing.editorDraft,
        updatedAt: new Date().toISOString()
      }
      await pool.query('UPDATE notebooks SET title = $1, editor_draft = $2, updated_at = $3 WHERE id = $4', [
        next.title,
        next.editorDraft,
        next.updatedAt,
        id
      ])
      return next
    },

    async addSource(input) {
      const id = uuidv7()
      const now = new Date().toISOString()
      const row: NotebookSourceRow = {
        id,
        notebookId: input.notebookId,
        workspaceId: input.workspaceId,
        sourceNodeId: input.sourceNodeId ?? null,
        sourceType: input.sourceType,
        title: input.title,
        dkgUal: input.dkgUal ?? null,
        contentHash: input.contentHash,
        isSelected: input.isSelected ?? true,
        syncStatus: input.syncStatus ?? 'pending',
        syncError: input.syncError ?? null,
        createdBy: input.createdBy,
        createdAt: now,
        updatedAt: now
      }
      await pool.query(
        `INSERT INTO notebook_sources (
           id, notebook_id, workspace_id, source_node_id, source_type, title, dkg_ual,
           content_hash, is_selected, sync_status, sync_error, created_by, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          row.id,
          row.notebookId,
          row.workspaceId,
          row.sourceNodeId,
          row.sourceType,
          row.title,
          row.dkgUal,
          row.contentHash,
          row.isSelected,
          row.syncStatus,
          row.syncError,
          row.createdBy,
          row.createdAt,
          row.updatedAt
        ]
      )
      return row
    },

    async getSource(sourceId) {
      const { rows } = await pool.query('SELECT * FROM notebook_sources WHERE id = $1', [sourceId])
      return rows[0] ? mapSource(rows[0] as Record<string, unknown>) : null
    },

    async listSources(notebookId) {
      const { rows } = await pool.query(
        'SELECT * FROM notebook_sources WHERE notebook_id = $1 ORDER BY created_at ASC, id ASC',
        [notebookId]
      )
      return rows.map((row) => mapSource(row as Record<string, unknown>))
    },

    async setSourceSelected(notebookId, sourceId, isSelected) {
      const now = new Date().toISOString()
      const { rowCount } = await pool.query(
        'UPDATE notebook_sources SET is_selected = $1, updated_at = $2 WHERE id = $3 AND notebook_id = $4',
        [isSelected, now, sourceId, notebookId]
      )
      if (!rowCount) return null
      return this.getSource(sourceId)
    },

    async updateSourceSync(sourceId, patch) {
      const existing = await this.getSource(sourceId)
      if (!existing) return null
      const now = new Date().toISOString()
      const next: NotebookSourceRow = {
        ...existing,
        syncStatus: patch.syncStatus,
        syncError: patch.syncError !== undefined ? patch.syncError : existing.syncError,
        contentHash: patch.contentHash ?? existing.contentHash,
        title: patch.title ?? existing.title,
        updatedAt: now
      }
      await pool.query(
        'UPDATE notebook_sources SET sync_status = $1, sync_error = $2, content_hash = $3, title = $4, updated_at = $5 WHERE id = $6',
        [next.syncStatus, next.syncError, next.contentHash, next.title, next.updatedAt, sourceId]
      )
      return next
    },

    async deleteSource(notebookId, sourceId) {
      const { rowCount } = await pool.query('DELETE FROM notebook_sources WHERE id = $1 AND notebook_id = $2', [
        sourceId,
        notebookId
      ])
      return (rowCount ?? 0) > 0
    },

    async replaceChunks(sourceId, notebookId, chunks) {
      const now = new Date().toISOString()
      const inserted: SourceChunkRow[] = chunks.map((chunk) => ({
        id: uuidv7(),
        sourceId,
        notebookId,
        chunkIndex: chunk.chunkIndex,
        headingPath: chunk.headingPath,
        content: chunk.content,
        contentHash: chunk.contentHash,
        embedding: chunk.embedding,
        createdAt: now
      }))

      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query('DELETE FROM source_chunks WHERE source_id = $1', [sourceId])
        for (const chunk of inserted) {
          await client.query(
            `INSERT INTO source_chunks (
               id, source_id, notebook_id, chunk_index, heading_path, content, content_hash, embedding_json, created_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
            [
              chunk.id,
              chunk.sourceId,
              chunk.notebookId,
              chunk.chunkIndex,
              chunk.headingPath,
              chunk.content,
              chunk.contentHash,
              JSON.stringify(chunk.embedding),
              chunk.createdAt
            ]
          )
        }
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }

      return inserted
    },

    async listChunksForSelectedSources(notebookId) {
      const { rows } = await pool.query(
        `SELECT c.*, s.title AS source_title, s.source_type AS source_type,
                s.source_node_id AS source_node_id, s.dkg_ual AS dkg_ual
           FROM source_chunks c
           JOIN notebook_sources s ON s.id = c.source_id
          WHERE c.notebook_id = $1 AND s.notebook_id = $1 AND s.is_selected = true
          ORDER BY s.created_at ASC, c.chunk_index ASC`,
        [notebookId]
      )
      return rows.map((row) => mapSelectedChunk(row as Record<string, unknown>))
    },

    async getChunk(chunkId) {
      const { rows } = await pool.query(
        `SELECT c.*, s.title AS source_title, s.source_type AS source_type,
                s.source_node_id AS source_node_id, s.dkg_ual AS dkg_ual
           FROM source_chunks c
           JOIN notebook_sources s ON s.id = c.source_id
          WHERE c.id = $1`,
        [chunkId]
      )
      return rows[0] ? mapSelectedChunk(rows[0] as Record<string, unknown>) : null
    },

    async addMessage(input) {
      const row: NotebookMessageRow = {
        id: uuidv7(),
        notebookId: input.notebookId,
        role: input.role,
        body: input.body,
        citations: input.citations ?? [],
        createdBy: input.createdBy,
        createdAt: nextIso()
      }
      await pool.query(
        `INSERT INTO notebook_messages (id, notebook_id, role, body, citations_json, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
        [row.id, row.notebookId, row.role, row.body, JSON.stringify(row.citations), row.createdBy, row.createdAt]
      )
      return row
    },

    async listMessages(notebookId) {
      const { rows } = await pool.query(
        'SELECT * FROM notebook_messages WHERE notebook_id = $1 ORDER BY created_at ASC, id ASC',
        [notebookId]
      )
      return rows.map((row) => mapMessage(row as Record<string, unknown>))
    },

    async createNote(input) {
      const row: NotebookNoteRow = {
        id: uuidv7(),
        notebookId: input.notebookId,
        workspaceId: input.workspaceId,
        noteNodeId: input.noteNodeId ?? null,
        originType: input.originType,
        title: input.title,
        body: input.body,
        citations: input.citations ?? [],
        promotedSourceId: input.promotedSourceId ?? null,
        createdBy: input.createdBy,
        createdAt: new Date().toISOString()
      }
      await pool.query(
        `INSERT INTO notebook_notes (
           id, notebook_id, workspace_id, note_node_id, origin_type, title, body,
           citations_json, promoted_source_id, created_by, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)`,
        [
          row.id,
          row.notebookId,
          row.workspaceId,
          row.noteNodeId,
          row.originType,
          row.title,
          row.body,
          JSON.stringify(row.citations),
          row.promotedSourceId,
          row.createdBy,
          row.createdAt
        ]
      )
      return row
    },

    async getNote(noteId) {
      const { rows } = await pool.query('SELECT * FROM notebook_notes WHERE id = $1', [noteId])
      return rows[0] ? mapNote(rows[0] as Record<string, unknown>) : null
    },

    async listNotes(notebookId) {
      const { rows } = await pool.query(
        'SELECT * FROM notebook_notes WHERE notebook_id = $1 ORDER BY created_at DESC, id DESC',
        [notebookId]
      )
      return rows.map((row) => mapNote(row as Record<string, unknown>))
    },

    async markNotePromoted(noteId, promotedSourceId) {
      const { rowCount } = await pool.query('UPDATE notebook_notes SET promoted_source_id = $1 WHERE id = $2', [
        promotedSourceId,
        noteId
      ])
      if (!rowCount) return null
      return this.getNote(noteId)
    }
  }
}

export function createNotebookStore(handle: DbHandle): NotebookStore {
  return handle.dialect === 'sqlite' ? createSqliteNotebookStore(handle) : createPgNotebookStore(handle)
}
