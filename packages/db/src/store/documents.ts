// SPDX-License-Identifier: GPL-3.0-or-later
import { uuidv7 } from '@opendkg/core'
import type { DbHandle } from '../client.js'
import { buildFtsQuery, normalizeTimestamp, readJson } from './contract.js'

export type DocumentExtractionStatus = 'pending' | 'indexed' | 'failed'
export type DocumentProposalStatus = 'pending' | 'approved' | 'rejected'
export type DocumentSearchMode = 'hybrid' | 'fts' | 'semantic'

export class DuplicateDocumentError extends Error {
  constructor(folderPath: string, filename: string) {
    super(`a document named "${filename}" already exists in folder "${folderPath}"`)
    this.name = 'DuplicateDocumentError'
  }
}

export interface DocumentRow {
  id: string
  workspaceId: string
  projectId: string
  moduleId: string | null
  fileNodeId: string | null
  folderPath: string
  filename: string
  title: string
  mimeType: string
  currentVersion: number
  currentSha256: string
  currentByteSize: number
  extractionStatus: DocumentExtractionStatus
  extractionError: string | null
  metadata: Record<string, unknown>
  createdBy: string
  updatedBy: string
  createdAt: string
  updatedAt: string
  deletedAt: string | null
}

export interface DocumentVersionRow {
  id: string
  documentId: string
  workspaceId: string
  versionNumber: number
  objectKey: string
  sha256: string
  byteSize: number
  mimeType: string
  extractedText: string
  preview: Record<string, unknown>
  createdBy: string
  createdAt: string
}

export interface DocumentChunkRow {
  id: string
  documentId: string
  versionNumber: number
  workspaceId: string
  moduleId: string | null
  chunkIndex: number
  headingPath: string
  content: string
  contentHash: string
  embedding: number[]
  createdAt: string
}

export interface DocumentExtractionRow {
  id: string
  documentId: string
  versionNumber: number
  workspaceId: string
  moduleId: string | null
  proposalId: string | null
  targetNodeId: string | null
  targetType: string
  proposedTitle: string
  proposedBody: string
  framedContent: string
  trust: string
  status: DocumentProposalStatus
  promotedNodeId: string | null
  createdBy: string
  decidedBy: string | null
  decidedAt: string | null
  decisionNote: string | null
  createdAt: string
}

export interface DocumentChunkInsertInput {
  chunkIndex: number
  headingPath: string
  content: string
  contentHash: string
  embedding: number[]
}

export interface DocumentSearchHit {
  chunkId: string
  documentId: string
  versionNumber: number
  workspaceId: string
  moduleId: string | null
  documentTitle: string
  filename: string
  folderPath: string
  mimeType: string
  chunkIndex: number
  headingPath: string
  content: string
  score: number
  ftsScore: number
  semanticScore: number
}

export interface CreateDocumentInput {
  workspaceId: string
  projectId: string
  moduleId?: string | null
  fileNodeId?: string | null
  folderPath?: string
  filename: string
  title?: string
  mimeType: string
  objectKey: string
  sha256: string
  byteSize: number
  extractedText?: string
  preview?: Record<string, unknown>
  extractionStatus?: DocumentExtractionStatus
  extractionError?: string | null
  metadata?: Record<string, unknown>
  createdBy: string
}

export interface AddDocumentVersionInput {
  documentId: string
  objectKey: string
  sha256: string
  byteSize: number
  mimeType: string
  extractedText?: string
  preview?: Record<string, unknown>
  extractionStatus?: DocumentExtractionStatus
  extractionError?: string | null
  metadata?: Record<string, unknown>
  createdBy: string
}

export interface ListDocumentsQuery {
  workspaceId: string
  moduleId?: string | null
  allowedModuleIds?: string[]
  folderPath?: string
  q?: string
  includeDeleted?: boolean
  limit?: number
  offset?: number
}

export interface SearchDocumentChunksQuery {
  workspaceId: string
  moduleId?: string | null
  allowedModuleIds?: string[]
  q: string
  queryEmbedding: number[]
  mode?: DocumentSearchMode
  limit?: number
}

export interface CreateDocumentExtractionInput {
  documentId: string
  versionNumber: number
  workspaceId: string
  moduleId?: string | null
  proposalId?: string | null
  targetNodeId?: string | null
  targetType?: string
  proposedTitle: string
  proposedBody: string
  framedContent: string
  trust?: string
  createdBy: string
}

export interface DocumentStore {
  createDocument(input: CreateDocumentInput): Promise<{ document: DocumentRow; version: DocumentVersionRow }>
  getDocument(id: string, includeDeleted?: boolean): Promise<DocumentRow | null>
  listDocuments(query: ListDocumentsQuery): Promise<DocumentRow[]>
  listFolders(workspaceId: string, moduleId?: string | null, allowedModuleIds?: string[]): Promise<string[]>
  addVersion(input: AddDocumentVersionInput): Promise<{ document: DocumentRow; version: DocumentVersionRow } | null>
  getVersion(documentId: string, versionNumber: number): Promise<DocumentVersionRow | null>
  listVersions(documentId: string): Promise<DocumentVersionRow[]>
  countObjectRefs(objectKey: string): Promise<number>
  softDeleteDocument(id: string, updatedBy: string): Promise<DocumentRow | null>
  replaceChunks(input: {
    documentId: string
    versionNumber: number
    workspaceId: string
    moduleId: string | null
    chunks: DocumentChunkInsertInput[]
  }): Promise<DocumentChunkRow[]>
  listChunks(documentId: string, versionNumber?: number): Promise<DocumentChunkRow[]>
  searchChunks(query: SearchDocumentChunksQuery): Promise<DocumentSearchHit[]>
  createExtraction(input: CreateDocumentExtractionInput): Promise<DocumentExtractionRow>
  getExtraction(id: string): Promise<DocumentExtractionRow | null>
  listExtractions(query: {
    workspaceId: string
    documentId?: string
    status?: DocumentProposalStatus
    moduleId?: string | null
    allowedModuleIds?: string[]
  }): Promise<DocumentExtractionRow[]>
  decideExtraction(input: {
    id: string
    status: 'approved' | 'rejected'
    decidedBy: string
    decisionNote?: string | null
    promotedNodeId?: string | null
  }): Promise<DocumentExtractionRow | null>
  setExtractionPromotedNode(id: string, promotedNodeId: string): Promise<DocumentExtractionRow | null>
}

let lastIsoMs = 0

function nextIso(): string {
  const now = Date.now()
  lastIsoMs = now > lastIsoMs ? now : lastIsoMs + 1
  return new Date(lastIsoMs).toISOString()
}

export function normalizeFolderPath(raw?: string | null): string {
  if (!raw || raw.trim().length === 0) return '/'
  const cleaned = raw.trim().replace(/\\/g, '/')
  const parts = cleaned.split('/').filter((seg) => seg.length > 0 && seg !== '.')
  if (parts.some((seg) => seg === '..')) {
    throw new Error('invalid_folderPath')
  }
  return parts.length === 0 ? '/' : `/${parts.join('/')}`
}

type RawTs = string | Date | null

function iso(value: RawTs): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  return normalizeTimestamp(value)
}

function mapDocument(row: Record<string, unknown>): DocumentRow {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    projectId: String(row.project_id),
    moduleId: (row.module_id ?? null) as string | null,
    fileNodeId: (row.file_node_id ?? null) as string | null,
    folderPath: String(row.folder_path ?? '/'),
    filename: String(row.filename),
    title: String(row.title),
    mimeType: String(row.mime_type),
    currentVersion: Number(row.current_version),
    currentSha256: String(row.current_sha256),
    currentByteSize: Number(row.current_byte_size),
    extractionStatus: row.extraction_status as DocumentExtractionStatus,
    extractionError: (row.extraction_error ?? null) as string | null,
    metadata: readJson<Record<string, unknown>>(row.metadata_json, {}),
    createdBy: String(row.created_by),
    updatedBy: String(row.updated_by),
    createdAt: iso(row.created_at as RawTs)!,
    updatedAt: iso(row.updated_at as RawTs)!,
    deletedAt: iso((row.deleted_at ?? null) as RawTs)
  }
}

function mapVersion(row: Record<string, unknown>): DocumentVersionRow {
  return {
    id: String(row.id),
    documentId: String(row.document_id),
    workspaceId: String(row.workspace_id),
    versionNumber: Number(row.version_number),
    objectKey: String(row.object_key),
    sha256: String(row.sha256),
    byteSize: Number(row.byte_size),
    mimeType: String(row.mime_type),
    extractedText: String(row.extracted_text ?? ''),
    preview: readJson<Record<string, unknown>>(row.preview_json, {}),
    createdBy: String(row.created_by),
    createdAt: iso(row.created_at as RawTs)!
  }
}

function mapChunk(row: Record<string, unknown>): DocumentChunkRow {
  return {
    id: String(row.id),
    documentId: String(row.document_id),
    versionNumber: Number(row.version_number),
    workspaceId: String(row.workspace_id),
    moduleId: (row.module_id ?? null) as string | null,
    chunkIndex: Number(row.chunk_index),
    headingPath: String(row.heading_path ?? ''),
    content: String(row.content),
    contentHash: String(row.content_hash),
    embedding: readJson<number[]>(row.embedding_json, []),
    createdAt: iso(row.created_at as RawTs)!
  }
}

function mapExtraction(row: Record<string, unknown>): DocumentExtractionRow {
  return {
    id: String(row.id),
    documentId: String(row.document_id),
    versionNumber: Number(row.version_number),
    workspaceId: String(row.workspace_id),
    moduleId: (row.module_id ?? null) as string | null,
    proposalId: (row.proposal_id ?? null) as string | null,
    targetNodeId: (row.target_node_id ?? null) as string | null,
    targetType: String(row.target_type ?? 'page'),
    proposedTitle: String(row.proposed_title),
    proposedBody: String(row.proposed_body),
    framedContent: String(row.framed_content),
    trust: String(row.trust ?? 'untrusted'),
    status: row.status as DocumentProposalStatus,
    promotedNodeId: (row.promoted_node_id ?? null) as string | null,
    createdBy: String(row.created_by),
    decidedBy: (row.decided_by ?? null) as string | null,
    decidedAt: iso((row.decided_at ?? null) as RawTs),
    decisionNote: (row.decision_note ?? null) as string | null,
    createdAt: iso(row.created_at as RawTs)!
  }
}

export const PGVECTOR_DIMS = 64
const SEMANTIC_BATCH_SIZE = 500
const MAX_SEMANTIC_SCAN_CHUNKS = 25_000

/** Format a finite fixed-length vector as a pgvector literal `[v0,v1,...]`, or null if incompatible. */
export function formatPgVector(vec: readonly number[]): string | null {
  if (vec.length !== PGVECTOR_DIMS) return null
  const parts: string[] = []
  for (let i = 0; i < PGVECTOR_DIMS; i += 1) {
    const value = vec[i]
    if (typeof value !== 'number' || !Number.isFinite(value)) return null
    parts.push(String(Object.is(value, -0) ? 0 : value))
  }
  return `[${parts.join(',')}]`
}

function cosineSim(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length)
  if (len === 0) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < len; i += 1) {
    const av = a[i]!
    const bv = b[i]!
    dot += av * bv
    normA += av * av
    normB += bv * bv
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  return denom === 0 ? 0 : dot / denom
}

function computeExactMatch(row: Record<string, unknown>, normalizedQ: string): boolean {
  if (normalizedQ.length < 2) return false
  const content = String(row.content ?? '')
  const title = String(row.document_title ?? '')
  const filename = String(row.document_filename ?? '')
  return `${title} ${filename} ${content}`.toLowerCase().includes(normalizedQ)
}

interface ScoredSemanticRow {
  row: Record<string, unknown>
  preScore: number
}

function collectTopSemanticBatch(
  acc: ScoredSemanticRow[],
  seenIds: Set<string>,
  batch: Record<string, unknown>[],
  queryEmbedding: readonly number[],
  normalizedQ: string,
  candidateCap: number
): void {
  let updated = false
  for (const row of batch) {
    const id = String(row.id)
    if (seenIds.has(id)) continue
    seenIds.add(id)
    const embedding = readJson<number[]>(row.embedding_json, [])
    const sem = Math.max(0, cosineSim(queryEmbedding, embedding))
    const preScore = sem + (computeExactMatch(row, normalizedQ) ? 0.25 : 0)
    if (preScore <= 0) continue
    acc.push({ row, preScore })
    updated = true
  }
  if (updated && acc.length > candidateCap) {
    acc.sort((a, b) => b.preScore - a.preScore || String(a.row.id).localeCompare(String(b.row.id)))
    acc.length = candidateCap
  }
}

function rankSearchCandidates(input: {
  ftsRows: Array<{ row: Record<string, unknown>; rawFtsScore: number }>
  semanticRows: Record<string, unknown>[]
  queryEmbedding: number[]
  q: string
  mode: DocumentSearchMode
  limit: number
}): DocumentSearchHit[] {
  const { ftsRows, semanticRows, queryEmbedding, q, mode, limit } = input
  const byId = new Map<string, { row: Record<string, unknown>; ftsScore: number; semanticScore: number }>()
  const normalizedQ = q.trim().toLowerCase()

  for (const item of ftsRows) {
    const id = String(item.row.id)
    const embedding = readJson<number[]>(item.row.embedding_json, [])
    const semanticScore = mode !== 'fts' ? Math.max(0, cosineSim(queryEmbedding, embedding)) : 0
    byId.set(id, {
      row: item.row,
      ftsScore: item.rawFtsScore,
      semanticScore
    })
  }

  for (const row of semanticRows) {
    const id = String(row.id)
    const embedding = readJson<number[]>(row.embedding_json, [])
    const cos = Math.max(0, cosineSim(queryEmbedding, embedding))
    const existing = byId.get(id)
    if (existing) {
      existing.semanticScore = cos
    } else if (mode !== 'fts') {
      byId.set(id, { row, ftsScore: 0, semanticScore: cos })
    }
  }

  const hits: DocumentSearchHit[] = []
  for (const entry of byId.values()) {
    const { row, ftsScore, semanticScore } = entry
    const content = String(row.content)
    const title = String(row.document_title ?? '')
    const filename = String(row.document_filename ?? '')
    const exactMatch = computeExactMatch(row, normalizedQ)

    let score = 0
    if (mode === 'fts') {
      score = ftsScore + (exactMatch ? 0.25 : 0)
    } else if (mode === 'semantic') {
      score = semanticScore
    } else {
      score = 0.55 * ftsScore + 0.45 * semanticScore + (exactMatch ? 0.2 : 0)
    }

    if (mode === 'fts' && ftsScore <= 0 && !exactMatch) continue
    if (mode === 'hybrid' && ftsScore <= 0 && semanticScore <= 0.08 && !exactMatch) continue
    if (mode === 'semantic' && semanticScore <= 0.05) continue

    hits.push({
      chunkId: String(row.id),
      documentId: String(row.document_id),
      versionNumber: Number(row.version_number),
      workspaceId: String(row.workspace_id),
      moduleId: (row.module_id ?? null) as string | null,
      documentTitle: title,
      filename,
      folderPath: String(row.folder_path ?? '/'),
      mimeType: String(row.mime_type ?? 'application/octet-stream'),
      chunkIndex: Number(row.chunk_index),
      headingPath: String(row.heading_path ?? ''),
      content,
      score: Number(score.toFixed(6)),
      ftsScore: Number(ftsScore.toFixed(6)),
      semanticScore: Number(semanticScore.toFixed(6))
    })
  }

  hits.sort((a, b) => b.score - a.score || a.documentId.localeCompare(b.documentId) || a.chunkIndex - b.chunkIndex)
  return hits.slice(0, limit)
}

function isSqliteUnique(error: unknown): boolean {
  return error instanceof Error && error.message.includes('UNIQUE constraint failed')
}

function isPgUnique(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current; depth += 1) {
    if (typeof current === 'object' && current !== null) {
      if ((current as { code?: string }).code === '23505') return true
      current = (current as { cause?: unknown }).cause
    } else {
      return false
    }
  }
  return false
}

function createSqliteDocumentStore(handle: Extract<DbHandle, { dialect: 'sqlite' }>): DocumentStore {
  const { raw } = handle

  return {
    async createDocument(input) {
      const folderPath = normalizeFolderPath(input.folderPath)
      const now = nextIso()
      const doc: DocumentRow = {
        id: uuidv7(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        moduleId: input.moduleId ?? null,
        fileNodeId: input.fileNodeId ?? null,
        folderPath,
        filename: input.filename,
        title: input.title ?? input.filename,
        mimeType: input.mimeType,
        currentVersion: 1,
        currentSha256: input.sha256,
        currentByteSize: input.byteSize,
        extractionStatus: input.extractionStatus ?? 'pending',
        extractionError: input.extractionError ?? null,
        metadata: input.metadata ?? {},
        createdBy: input.createdBy,
        updatedBy: input.createdBy,
        createdAt: now,
        updatedAt: now,
        deletedAt: null
      }
      const version: DocumentVersionRow = {
        id: uuidv7(),
        documentId: doc.id,
        workspaceId: doc.workspaceId,
        versionNumber: 1,
        objectKey: input.objectKey,
        sha256: input.sha256,
        byteSize: input.byteSize,
        mimeType: input.mimeType,
        extractedText: input.extractedText ?? '',
        preview: input.preview ?? {},
        createdBy: input.createdBy,
        createdAt: now
      }

      try {
        raw.transaction(() => {
          raw
            .prepare(
              `INSERT INTO documents (
                 id, workspace_id, project_id, module_id, file_node_id, folder_path, filename, title,
                 mime_type, current_version, current_sha256, current_byte_size, extraction_status,
                 extraction_error, metadata_json, created_by, updated_by, created_at, updated_at, deleted_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              doc.id,
              doc.workspaceId,
              doc.projectId,
              doc.moduleId,
              doc.fileNodeId,
              doc.folderPath,
              doc.filename,
              doc.title,
              doc.mimeType,
              doc.currentVersion,
              doc.currentSha256,
              doc.currentByteSize,
              doc.extractionStatus,
              doc.extractionError,
              JSON.stringify(doc.metadata),
              doc.createdBy,
              doc.updatedBy,
              doc.createdAt,
              doc.updatedAt,
              doc.deletedAt
            )

          raw
            .prepare(
              `INSERT INTO document_versions (
                 id, document_id, workspace_id, version_number, object_key, sha256, byte_size,
                 mime_type, extracted_text, preview_json, created_by, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              version.id,
              version.documentId,
              version.workspaceId,
              version.versionNumber,
              version.objectKey,
              version.sha256,
              version.byteSize,
              version.mimeType,
              version.extractedText,
              JSON.stringify(version.preview),
              version.createdBy,
              version.createdAt
            )
        })()
      } catch (error) {
        if (isSqliteUnique(error)) throw new DuplicateDocumentError(folderPath, input.filename)
        throw error
      }

      return { document: doc, version }
    },

    async getDocument(id, includeDeleted = false) {
      const sql = includeDeleted
        ? 'SELECT * FROM documents WHERE id = ?'
        : 'SELECT * FROM documents WHERE id = ? AND deleted_at IS NULL'
      const row = raw.prepare(sql).get(id)
      return row ? mapDocument(row as Record<string, unknown>) : null
    },

    async listDocuments(query) {
      if (query.allowedModuleIds !== undefined && query.allowedModuleIds.length === 0) return []
      const where = ['workspace_id = ?']
      const params: unknown[] = [query.workspaceId]
      if (!query.includeDeleted) where.push('deleted_at IS NULL')

      if (query.moduleId) {
        where.push('module_id = ?')
        params.push(query.moduleId)
      } else if (query.allowedModuleIds) {
        where.push(`module_id IN (${query.allowedModuleIds.map(() => '?').join(',')})`)
        params.push(...query.allowedModuleIds)
      }

      if (query.folderPath) {
        const folder = normalizeFolderPath(query.folderPath)
        where.push('folder_path = ?')
        params.push(folder)
      }

      if (query.q && query.q.trim().length > 0) {
        const needle = `%${query.q.trim().toLowerCase()}%`
        where.push('(lower(filename) LIKE ? OR lower(title) LIKE ?)')
        params.push(needle, needle)
      }

      params.push(query.limit ?? 100, query.offset ?? 0)
      const rows = raw
        .prepare(
          `SELECT * FROM documents WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`
        )
        .all(...params)
      return rows.map((r) => mapDocument(r as Record<string, unknown>))
    },

    async listFolders(workspaceId, moduleId, allowedModuleIds) {
      if (allowedModuleIds !== undefined && allowedModuleIds.length === 0) return []
      const where = ['workspace_id = ?', 'deleted_at IS NULL']
      const params: unknown[] = [workspaceId]
      if (moduleId) {
        where.push('module_id = ?')
        params.push(moduleId)
      } else if (allowedModuleIds) {
        where.push(`module_id IN (${allowedModuleIds.map(() => '?').join(',')})`)
        params.push(...allowedModuleIds)
      }
      const rows = raw
        .prepare(`SELECT DISTINCT folder_path FROM documents WHERE ${where.join(' AND ')} ORDER BY folder_path ASC`)
        .all(...params) as { folder_path: string }[]
      return rows.map((r) => r.folder_path)
    },

    async addVersion(input) {
      const existing = await this.getDocument(input.documentId)
      if (!existing) return null
      const now = nextIso()
      const nextVersion = existing.currentVersion + 1
      const version: DocumentVersionRow = {
        id: uuidv7(),
        documentId: existing.id,
        workspaceId: existing.workspaceId,
        versionNumber: nextVersion,
        objectKey: input.objectKey,
        sha256: input.sha256,
        byteSize: input.byteSize,
        mimeType: input.mimeType,
        extractedText: input.extractedText ?? '',
        preview: input.preview ?? {},
        createdBy: input.createdBy,
        createdAt: now
      }
      const nextMeta = input.metadata ?? existing.metadata
      const nextStatus = input.extractionStatus ?? existing.extractionStatus
      const nextError = input.extractionError !== undefined ? input.extractionError : existing.extractionError

      raw.transaction(() => {
        raw
          .prepare(
            `INSERT INTO document_versions (
               id, document_id, workspace_id, version_number, object_key, sha256, byte_size,
               mime_type, extracted_text, preview_json, created_by, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            version.id,
            version.documentId,
            version.workspaceId,
            version.versionNumber,
            version.objectKey,
            version.sha256,
            version.byteSize,
            version.mimeType,
            version.extractedText,
            JSON.stringify(version.preview),
            version.createdBy,
            version.createdAt
          )

        raw
          .prepare(
            `UPDATE documents
                SET current_version = ?, current_sha256 = ?, current_byte_size = ?,
                    mime_type = ?, extraction_status = ?, extraction_error = ?,
                    metadata_json = ?, updated_by = ?, updated_at = ?
              WHERE id = ?`
          )
          .run(
            nextVersion,
            input.sha256,
            input.byteSize,
            input.mimeType,
            nextStatus,
            nextError,
            JSON.stringify(nextMeta),
            input.createdBy,
            now,
            existing.id
          )
      })()

      const updated = (await this.getDocument(existing.id))!
      return { document: updated, version }
    },

    async getVersion(documentId, versionNumber) {
      const row = raw
        .prepare('SELECT * FROM document_versions WHERE document_id = ? AND version_number = ?')
        .get(documentId, versionNumber)
      return row ? mapVersion(row as Record<string, unknown>) : null
    },

    async listVersions(documentId) {
      const rows = raw
        .prepare('SELECT * FROM document_versions WHERE document_id = ? ORDER BY version_number DESC')
        .all(documentId)
      return rows.map((r) => mapVersion(r as Record<string, unknown>))
    },

    async countObjectRefs(objectKey) {
      const row = raw
        .prepare('SELECT COUNT(*) AS count FROM document_versions WHERE object_key = ?')
        .get(objectKey) as { count: number }
      return Number(row.count)
    },

    async softDeleteDocument(id, updatedBy) {
      const now = nextIso()
      let updated: DocumentRow | null = null
      raw.transaction(() => {
        const info = raw
          .prepare('UPDATE documents SET deleted_at = ?, updated_by = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL')
          .run(now, updatedBy, now, id)
        if (info.changes === 0) return
        raw
          .prepare(
            'DELETE FROM document_chunk_search WHERE chunk_id IN (SELECT id FROM document_chunks WHERE document_id = ?)'
          )
          .run(id)
        const row = raw.prepare('SELECT * FROM documents WHERE id = ?').get(id)
        if (row) updated = mapDocument(row as Record<string, unknown>)
      })()
      return updated
    },

    async replaceChunks(input) {
      const now = nextIso()
      const inserted: DocumentChunkRow[] = input.chunks.map((c) => ({
        id: uuidv7(),
        documentId: input.documentId,
        versionNumber: input.versionNumber,
        workspaceId: input.workspaceId,
        moduleId: input.moduleId,
        chunkIndex: c.chunkIndex,
        headingPath: c.headingPath,
        content: c.content,
        contentHash: c.contentHash,
        embedding: c.embedding,
        createdAt: now
      }))

      raw.transaction(() => {
        raw
          .prepare(
            'DELETE FROM document_chunk_search WHERE chunk_id IN (SELECT id FROM document_chunks WHERE document_id = ?)'
          )
          .run(input.documentId)
        raw.prepare('DELETE FROM document_chunks WHERE document_id = ?').run(input.documentId)

        const insertChunk = raw.prepare(
          `INSERT INTO document_chunks (
             id, document_id, version_number, workspace_id, module_id, chunk_index,
             heading_path, content, content_hash, embedding_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        const insertFts = raw.prepare('INSERT INTO document_chunk_search (chunk_id, content) VALUES (?, ?)')

        for (const chunk of inserted) {
          insertChunk.run(
            chunk.id,
            chunk.documentId,
            chunk.versionNumber,
            chunk.workspaceId,
            chunk.moduleId,
            chunk.chunkIndex,
            chunk.headingPath,
            chunk.content,
            chunk.contentHash,
            JSON.stringify(chunk.embedding),
            chunk.createdAt
          )
          insertFts.run(chunk.id, chunk.content)
        }
      })()

      return inserted
    },

    async listChunks(documentId, versionNumber) {
      const rows =
        versionNumber !== undefined
          ? raw
              .prepare(
                'SELECT * FROM document_chunks WHERE document_id = ? AND version_number = ? ORDER BY chunk_index ASC'
              )
              .all(documentId, versionNumber)
          : raw
              .prepare('SELECT * FROM document_chunks WHERE document_id = ? ORDER BY version_number DESC, chunk_index ASC')
              .all(documentId)
      return rows.map((r) => mapChunk(r as Record<string, unknown>))
    },

    async searchChunks(query) {
      if (query.allowedModuleIds !== undefined && query.allowedModuleIds.length === 0) return []
      const limit = query.limit ?? 20
      const mode = query.mode ?? 'hybrid'

      const scopeWhere = ['c.workspace_id = ?', 'd.deleted_at IS NULL', 'c.version_number = d.current_version']
      const scopeParams: unknown[] = [query.workspaceId]
      if (query.moduleId) {
        scopeWhere.push('c.module_id = ?')
        scopeParams.push(query.moduleId)
      } else if (query.allowedModuleIds) {
        scopeWhere.push(`c.module_id IN (${query.allowedModuleIds.map(() => '?').join(',')})`)
        scopeParams.push(...query.allowedModuleIds)
      }

      const ftsRows: Array<{ row: Record<string, unknown>; rawFtsScore: number }> = []
      const fts = buildFtsQuery(query.q)
      if (fts && mode !== 'semantic') {
        const rows = raw
          .prepare(
            `SELECT c.*, d.title AS document_title, d.filename AS document_filename,
                    d.folder_path AS folder_path, d.mime_type AS mime_type,
                    bm25(document_chunk_search) AS fts_bm25
               FROM document_chunk_search s
               JOIN document_chunks c ON c.id = s.chunk_id
               JOIN documents d ON d.id = c.document_id
              WHERE document_chunk_search MATCH ?
                AND ${scopeWhere.join(' AND ')}
              ORDER BY fts_bm25 ASC, c.id ASC
              LIMIT ?`
          )
          .all(fts, ...scopeParams, Math.max(limit * 3, 50)) as Record<string, unknown>[]

        for (const row of rows) {
          const bm25Val = Number(row.fts_bm25 ?? 0)
          const rawFtsScore = 1 / (1 + Math.max(0, -bm25Val === 0 ? Math.abs(bm25Val) : Math.abs(bm25Val)))
          ftsRows.push({ row, rawFtsScore })
        }
      }

      const semanticCandidates: ScoredSemanticRow[] = []
      if (mode !== 'fts') {
        const candidateCap = Math.max(limit * 5, 200)
        const normalizedQ = query.q.trim().toLowerCase()
        const seenIds = new Set<string>()
        const initialStmt = raw.prepare(
          `SELECT c.*, d.title AS document_title, d.filename AS document_filename,
                  d.folder_path AS folder_path, d.mime_type AS mime_type
             FROM document_chunks c
             JOIN documents d ON d.id = c.document_id
            WHERE ${scopeWhere.join(' AND ')}
            ORDER BY c.id ASC
            LIMIT ?`
        )
        const nextStmt = raw.prepare(
          `SELECT c.*, d.title AS document_title, d.filename AS document_filename,
                  d.folder_path AS folder_path, d.mime_type AS mime_type
             FROM document_chunks c
             JOIN documents d ON d.id = c.document_id
            WHERE ${scopeWhere.join(' AND ')}
              AND c.id > ?
            ORDER BY c.id ASC
            LIMIT ?`
        )
        let lastId: string | null = null
        let scanned = 0
        while (scanned < MAX_SEMANTIC_SCAN_CHUNKS) {
          const take = Math.min(SEMANTIC_BATCH_SIZE, MAX_SEMANTIC_SCAN_CHUNKS - scanned)
          const batch = (
            lastId === null
              ? initialStmt.all(...scopeParams, take)
              : nextStmt.all(...scopeParams, lastId, take)
          ) as Record<string, unknown>[]
          if (batch.length === 0) break
          collectTopSemanticBatch(
            semanticCandidates,
            seenIds,
            batch,
            query.queryEmbedding,
            normalizedQ,
            candidateCap
          )
          scanned += batch.length
          lastId = String(batch[batch.length - 1]!.id)
          if (batch.length < take) break
        }
      }

      return rankSearchCandidates({
        ftsRows,
        semanticRows: semanticCandidates.map((entry) => entry.row),
        queryEmbedding: query.queryEmbedding,
        q: query.q,
        mode,
        limit
      })
    },

    async createExtraction(input) {
      const row: DocumentExtractionRow = {
        id: uuidv7(),
        documentId: input.documentId,
        versionNumber: input.versionNumber,
        workspaceId: input.workspaceId,
        moduleId: input.moduleId ?? null,
        proposalId: input.proposalId ?? null,
        targetNodeId: input.targetNodeId ?? null,
        targetType: input.targetType ?? 'page',
        proposedTitle: input.proposedTitle,
        proposedBody: input.proposedBody,
        framedContent: input.framedContent,
        trust: input.trust ?? 'untrusted',
        status: 'pending',
        promotedNodeId: null,
        createdBy: input.createdBy,
        decidedBy: null,
        decidedAt: null,
        decisionNote: null,
        createdAt: nextIso()
      }

      raw
        .prepare(
          `INSERT INTO document_extractions (
             id, document_id, version_number, workspace_id, module_id, proposal_id, target_node_id,
             target_type, proposed_title, proposed_body, framed_content, trust, status, promoted_node_id,
             created_by, decided_by, decided_at, decision_note, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          row.id,
          row.documentId,
          row.versionNumber,
          row.workspaceId,
          row.moduleId,
          row.proposalId,
          row.targetNodeId,
          row.targetType,
          row.proposedTitle,
          row.proposedBody,
          row.framedContent,
          row.trust,
          row.status,
          row.promotedNodeId,
          row.createdBy,
          row.decidedBy,
          row.decidedAt,
          row.decisionNote,
          row.createdAt
        )

      return row
    },

    async getExtraction(id) {
      const row = raw.prepare('SELECT * FROM document_extractions WHERE id = ?').get(id)
      return row ? mapExtraction(row as Record<string, unknown>) : null
    },

    async listExtractions(query) {
      if (query.allowedModuleIds !== undefined && query.allowedModuleIds.length === 0) return []
      const where = ['workspace_id = ?']
      const params: unknown[] = [query.workspaceId]
      if (query.documentId) {
        where.push('document_id = ?')
        params.push(query.documentId)
      }
      if (query.status) {
        where.push('status = ?')
        params.push(query.status)
      }
      if (query.moduleId) {
        where.push('module_id = ?')
        params.push(query.moduleId)
      } else if (query.allowedModuleIds) {
        where.push(`module_id IN (${query.allowedModuleIds.map(() => '?').join(',')})`)
        params.push(...query.allowedModuleIds)
      }

      const rows = raw
        .prepare(`SELECT * FROM document_extractions WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC`)
        .all(...params)
      return rows.map((r) => mapExtraction(r as Record<string, unknown>))
    },

    async decideExtraction(input) {
      const now = nextIso()
      const info = raw
        .prepare(
          `UPDATE document_extractions
              SET status = ?, decided_by = ?, decided_at = ?, decision_note = ?, promoted_node_id = ?
            WHERE id = ? AND status = 'pending'`
        )
        .run(
          input.status,
          input.decidedBy,
          now,
          input.decisionNote ?? null,
          input.promotedNodeId ?? null,
          input.id
        )
      if (info.changes === 0) return null
      return this.getExtraction(input.id)
    },

    async setExtractionPromotedNode(id, promotedNodeId) {
      const info = raw
        .prepare('UPDATE document_extractions SET promoted_node_id = ? WHERE id = ?')
        .run(promotedNodeId, id)
      if (info.changes === 0) return null
      return this.getExtraction(id)
    }
  }
}

function createPgDocumentStore(handle: Extract<DbHandle, { dialect: 'postgres' }>): DocumentStore {
  const { pool } = handle
  let cachedHasEmbeddingVec: boolean | null = null

  async function hasEmbeddingVecColumn(): Promise<boolean> {
    if (cachedHasEmbeddingVec !== null) return cachedHasEmbeddingVec
    const { rows } = await pool.query<{ present: number }>(
      `SELECT 1 AS present
         FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'document_chunks'
          AND column_name = 'embedding_vec'`
    )
    cachedHasEmbeddingVec = rows.length > 0
    return cachedHasEmbeddingVec
  }

  return {
    async createDocument(input) {
      const folderPath = normalizeFolderPath(input.folderPath)
      const now = nextIso()
      const doc: DocumentRow = {
        id: uuidv7(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        moduleId: input.moduleId ?? null,
        fileNodeId: input.fileNodeId ?? null,
        folderPath,
        filename: input.filename,
        title: input.title ?? input.filename,
        mimeType: input.mimeType,
        currentVersion: 1,
        currentSha256: input.sha256,
        currentByteSize: input.byteSize,
        extractionStatus: input.extractionStatus ?? 'pending',
        extractionError: input.extractionError ?? null,
        metadata: input.metadata ?? {},
        createdBy: input.createdBy,
        updatedBy: input.createdBy,
        createdAt: now,
        updatedAt: now,
        deletedAt: null
      }
      const version: DocumentVersionRow = {
        id: uuidv7(),
        documentId: doc.id,
        workspaceId: doc.workspaceId,
        versionNumber: 1,
        objectKey: input.objectKey,
        sha256: input.sha256,
        byteSize: input.byteSize,
        mimeType: input.mimeType,
        extractedText: input.extractedText ?? '',
        preview: input.preview ?? {},
        createdBy: input.createdBy,
        createdAt: now
      }

      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query(
          `INSERT INTO documents (
             id, workspace_id, project_id, module_id, file_node_id, folder_path, filename, title,
             mime_type, current_version, current_sha256, current_byte_size, extraction_status,
             extraction_error, metadata_json, created_by, updated_by, created_at, updated_at, deleted_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18,$19,$20)`,
          [
            doc.id,
            doc.workspaceId,
            doc.projectId,
            doc.moduleId,
            doc.fileNodeId,
            doc.folderPath,
            doc.filename,
            doc.title,
            doc.mimeType,
            doc.currentVersion,
            doc.currentSha256,
            doc.currentByteSize,
            doc.extractionStatus,
            doc.extractionError,
            JSON.stringify(doc.metadata),
            doc.createdBy,
            doc.updatedBy,
            doc.createdAt,
            doc.updatedAt,
            doc.deletedAt
          ]
        )
        await client.query(
          `INSERT INTO document_versions (
             id, document_id, workspace_id, version_number, object_key, sha256, byte_size,
             mime_type, extracted_text, preview_json, created_by, created_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12)`,
          [
            version.id,
            version.documentId,
            version.workspaceId,
            version.versionNumber,
            version.objectKey,
            version.sha256,
            version.byteSize,
            version.mimeType,
            version.extractedText,
            JSON.stringify(version.preview),
            version.createdBy,
            version.createdAt
          ]
        )
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK')
        if (isPgUnique(error)) throw new DuplicateDocumentError(folderPath, input.filename)
        throw error
      } finally {
        client.release()
      }

      return { document: doc, version }
    },

    async getDocument(id, includeDeleted = false) {
      const sql = includeDeleted
        ? 'SELECT * FROM documents WHERE id = $1'
        : 'SELECT * FROM documents WHERE id = $1 AND deleted_at IS NULL'
      const { rows } = await pool.query(sql, [id])
      return rows[0] ? mapDocument(rows[0] as Record<string, unknown>) : null
    },

    async listDocuments(query) {
      if (query.allowedModuleIds !== undefined && query.allowedModuleIds.length === 0) return []
      const where = ['workspace_id = $1']
      const params: unknown[] = [query.workspaceId]
      if (!query.includeDeleted) where.push('deleted_at IS NULL')

      if (query.moduleId) {
        params.push(query.moduleId)
        where.push(`module_id = $${params.length}`)
      } else if (query.allowedModuleIds) {
        params.push(query.allowedModuleIds)
        where.push(`module_id = ANY($${params.length}::text[])`)
      }

      if (query.folderPath) {
        params.push(normalizeFolderPath(query.folderPath))
        where.push(`folder_path = $${params.length}`)
      }

      if (query.q && query.q.trim().length > 0) {
        params.push(`%${query.q.trim().toLowerCase()}%`)
        where.push(`(lower(filename) LIKE $${params.length} OR lower(title) LIKE $${params.length})`)
      }

      params.push(query.limit ?? 100, query.offset ?? 0)
      const limitIdx = params.length - 1
      const offsetIdx = params.length
      const { rows } = await pool.query(
        `SELECT * FROM documents WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        params
      )
      return rows.map((r) => mapDocument(r as Record<string, unknown>))
    },

    async listFolders(workspaceId, moduleId, allowedModuleIds) {
      if (allowedModuleIds !== undefined && allowedModuleIds.length === 0) return []
      const where = ['workspace_id = $1', 'deleted_at IS NULL']
      const params: unknown[] = [workspaceId]
      if (moduleId) {
        params.push(moduleId)
        where.push(`module_id = $${params.length}`)
      } else if (allowedModuleIds) {
        params.push(allowedModuleIds)
        where.push(`module_id = ANY($${params.length}::text[])`)
      }
      const { rows } = await pool.query<{ folder_path: string }>(
        `SELECT DISTINCT folder_path FROM documents WHERE ${where.join(' AND ')} ORDER BY folder_path ASC`,
        params
      )
      return rows.map((r) => r.folder_path)
    },

    async addVersion(input) {
      const existing = await this.getDocument(input.documentId)
      if (!existing) return null
      const now = nextIso()
      const nextVersion = existing.currentVersion + 1
      const version: DocumentVersionRow = {
        id: uuidv7(),
        documentId: existing.id,
        workspaceId: existing.workspaceId,
        versionNumber: nextVersion,
        objectKey: input.objectKey,
        sha256: input.sha256,
        byteSize: input.byteSize,
        mimeType: input.mimeType,
        extractedText: input.extractedText ?? '',
        preview: input.preview ?? {},
        createdBy: input.createdBy,
        createdAt: now
      }
      const nextMeta = input.metadata ?? existing.metadata
      const nextStatus = input.extractionStatus ?? existing.extractionStatus
      const nextError = input.extractionError !== undefined ? input.extractionError : existing.extractionError

      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query(
          `INSERT INTO document_versions (
             id, document_id, workspace_id, version_number, object_key, sha256, byte_size,
             mime_type, extracted_text, preview_json, created_by, created_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12)`,
          [
            version.id,
            version.documentId,
            version.workspaceId,
            version.versionNumber,
            version.objectKey,
            version.sha256,
            version.byteSize,
            version.mimeType,
            version.extractedText,
            JSON.stringify(version.preview),
            version.createdBy,
            version.createdAt
          ]
        )
        await client.query(
          `UPDATE documents
              SET current_version = $1, current_sha256 = $2, current_byte_size = $3,
                  mime_type = $4, extraction_status = $5, extraction_error = $6,
                  metadata_json = $7::jsonb, updated_by = $8, updated_at = $9
            WHERE id = $10`,
          [
            nextVersion,
            input.sha256,
            input.byteSize,
            input.mimeType,
            nextStatus,
            nextError,
            JSON.stringify(nextMeta),
            input.createdBy,
            now,
            existing.id
          ]
        )
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }

      const updated = (await this.getDocument(existing.id))!
      return { document: updated, version }
    },

    async getVersion(documentId, versionNumber) {
      const { rows } = await pool.query(
        'SELECT * FROM document_versions WHERE document_id = $1 AND version_number = $2',
        [documentId, versionNumber]
      )
      return rows[0] ? mapVersion(rows[0] as Record<string, unknown>) : null
    },

    async listVersions(documentId) {
      const { rows } = await pool.query(
        'SELECT * FROM document_versions WHERE document_id = $1 ORDER BY version_number DESC',
        [documentId]
      )
      return rows.map((r) => mapVersion(r as Record<string, unknown>))
    },

    async countObjectRefs(objectKey) {
      const { rows } = await pool.query<{ count: number }>(
        'SELECT COUNT(*)::int AS count FROM document_versions WHERE object_key = $1',
        [objectKey]
      )
      return Number(rows[0]?.count ?? 0)
    },

    async softDeleteDocument(id, updatedBy) {
      const now = nextIso()
      const { rows } = await pool.query(
        'UPDATE documents SET deleted_at = $1, updated_by = $2, updated_at = $3 WHERE id = $4 AND deleted_at IS NULL RETURNING *',
        [now, updatedBy, now, id]
      )
      if (!rows[0]) return null
      await pool.query(
        'DELETE FROM document_chunk_search WHERE chunk_id IN (SELECT id FROM document_chunks WHERE document_id = $1)',
        [id]
      )
      return mapDocument(rows[0] as Record<string, unknown>)
    },

    async replaceChunks(input) {
      const now = nextIso()
      const inserted: DocumentChunkRow[] = input.chunks.map((c) => ({
        id: uuidv7(),
        documentId: input.documentId,
        versionNumber: input.versionNumber,
        workspaceId: input.workspaceId,
        moduleId: input.moduleId,
        chunkIndex: c.chunkIndex,
        headingPath: c.headingPath,
        content: c.content,
        contentHash: c.contentHash,
        embedding: c.embedding,
        createdAt: now
      }))

      const useEmbeddingVec = await hasEmbeddingVecColumn()
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query('DELETE FROM document_chunks WHERE document_id = $1', [input.documentId])
        for (const chunk of inserted) {
          const vecLiteral = useEmbeddingVec ? formatPgVector(chunk.embedding) : null
          if (useEmbeddingVec) {
            await client.query(
              `INSERT INTO document_chunks (
                 id, document_id, version_number, workspace_id, module_id, chunk_index,
                 heading_path, content, content_hash, embedding_json, embedding_vec, created_at
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::vector,$12)`,
              [
                chunk.id,
                chunk.documentId,
                chunk.versionNumber,
                chunk.workspaceId,
                chunk.moduleId,
                chunk.chunkIndex,
                chunk.headingPath,
                chunk.content,
                chunk.contentHash,
                JSON.stringify(chunk.embedding),
                vecLiteral,
                chunk.createdAt
              ]
            )
          } else {
            await client.query(
              `INSERT INTO document_chunks (
                 id, document_id, version_number, workspace_id, module_id, chunk_index,
                 heading_path, content, content_hash, embedding_json, created_at
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)`,
              [
                chunk.id,
                chunk.documentId,
                chunk.versionNumber,
                chunk.workspaceId,
                chunk.moduleId,
                chunk.chunkIndex,
                chunk.headingPath,
                chunk.content,
                chunk.contentHash,
                JSON.stringify(chunk.embedding),
                chunk.createdAt
              ]
            )
          }
          await client.query(
            `INSERT INTO document_chunk_search (chunk_id, content, search_vector)
             VALUES ($1, $2, to_tsvector('simple', $2))`,
            [chunk.id, chunk.content]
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

    async listChunks(documentId, versionNumber) {
      const { rows } =
        versionNumber !== undefined
          ? await pool.query(
              'SELECT * FROM document_chunks WHERE document_id = $1 AND version_number = $2 ORDER BY chunk_index ASC',
              [documentId, versionNumber]
            )
          : await pool.query(
              'SELECT * FROM document_chunks WHERE document_id = $1 ORDER BY version_number DESC, chunk_index ASC',
              [documentId]
            )
      return rows.map((r) => mapChunk(r as Record<string, unknown>))
    },

    async searchChunks(query) {
      if (query.allowedModuleIds !== undefined && query.allowedModuleIds.length === 0) return []
      const limit = query.limit ?? 20
      const mode = query.mode ?? 'hybrid'

      const scopeWhere = ['c.workspace_id = $1', 'd.deleted_at IS NULL', 'c.version_number = d.current_version']
      const scopeParams: unknown[] = [query.workspaceId]
      if (query.moduleId) {
        scopeParams.push(query.moduleId)
        scopeWhere.push(`c.module_id = $${scopeParams.length}`)
      } else if (query.allowedModuleIds) {
        scopeParams.push(query.allowedModuleIds)
        scopeWhere.push(`c.module_id = ANY($${scopeParams.length}::text[])`)
      }

      const chunkSelectCols = `c.id, c.document_id, c.version_number, c.workspace_id, c.module_id,
        c.chunk_index, c.heading_path, c.content, c.content_hash, c.embedding_json, c.created_at,
        d.title AS document_title, d.filename AS document_filename,
        d.folder_path AS folder_path, d.mime_type AS mime_type`

      const ftsRows: Array<{ row: Record<string, unknown>; rawFtsScore: number }> = []
      if (query.q.trim().length > 0 && mode !== 'semantic') {
        const ftsParams = [...scopeParams, query.q, Math.max(limit * 3, 50)]
        const qIdx = scopeParams.length + 1
        const limIdx = scopeParams.length + 2
        const { rows } = await pool.query(
          `SELECT ${chunkSelectCols},
                  ts_rank(s.search_vector, plainto_tsquery('simple', $${qIdx})) AS fts_rank
             FROM document_chunk_search s
             JOIN document_chunks c ON c.id = s.chunk_id
             JOIN documents d ON d.id = c.document_id
            WHERE s.search_vector @@ plainto_tsquery('simple', $${qIdx})
              AND ${scopeWhere.join(' AND ')}
            ORDER BY fts_rank DESC, c.id ASC
            LIMIT $${limIdx}`,
          ftsParams
        )
        for (const row of rows) {
          const rec = row as Record<string, unknown>
          const rawRank = Number(rec.fts_rank ?? 0)
          const rawFtsScore = rawRank / (1 + rawRank)
          ftsRows.push({ row: rec, rawFtsScore: Math.max(0.1, rawFtsScore) })
        }
      }

      const semanticCandidates: ScoredSemanticRow[] = []
      if (mode !== 'fts') {
        const candidateCap = Math.max(limit * 5, 200)
        const normalizedQ = query.q.trim().toLowerCase()
        const seenIds = new Set<string>()
        const vecLiteral =
          query.queryEmbedding.some((n) => n !== 0) ? formatPgVector(query.queryEmbedding) : null
        const useVecIndex = vecLiteral !== null && (await hasEmbeddingVecColumn())

        if (useVecIndex) {
          const vecIdx = scopeParams.length + 1
          const limIdx = scopeParams.length + 2
          const { rows } = await pool.query(
            `SELECT ${chunkSelectCols}
               FROM document_chunks c
               JOIN documents d ON d.id = c.document_id
              WHERE ${scopeWhere.join(' AND ')}
                AND c.embedding_vec IS NOT NULL
              ORDER BY c.embedding_vec <=> $${vecIdx}::vector ASC, c.id ASC
              LIMIT $${limIdx}`,
            [...scopeParams, vecLiteral, candidateCap]
          )
          collectTopSemanticBatch(
            semanticCandidates,
            seenIds,
            rows as Record<string, unknown>[],
            query.queryEmbedding,
            normalizedQ,
            candidateCap
          )
        }

        const nullVecFilter = useVecIndex ? ' AND c.embedding_vec IS NULL' : ''
        let lastId: string | null = null
        let scanned = 0
        while (scanned < MAX_SEMANTIC_SCAN_CHUNKS) {
          const take = Math.min(SEMANTIC_BATCH_SIZE, MAX_SEMANTIC_SCAN_CHUNKS - scanned)
          const batchParams = lastId !== null ? [...scopeParams, lastId, take] : [...scopeParams, take]
          const cursorClause = lastId !== null ? ` AND c.id > $${scopeParams.length + 1}` : ''
          const limParam = lastId !== null ? scopeParams.length + 2 : scopeParams.length + 1
          const { rows } = await pool.query(
            `SELECT ${chunkSelectCols}
               FROM document_chunks c
               JOIN documents d ON d.id = c.document_id
              WHERE ${scopeWhere.join(' AND ')}${nullVecFilter}${cursorClause}
              ORDER BY c.id ASC
              LIMIT $${limParam}`,
            batchParams
          )
          const batch = rows as Record<string, unknown>[]
          if (batch.length === 0) break
          collectTopSemanticBatch(
            semanticCandidates,
            seenIds,
            batch,
            query.queryEmbedding,
            normalizedQ,
            candidateCap
          )
          scanned += batch.length
          lastId = String(batch[batch.length - 1]!.id)
          if (batch.length < take) break
        }
      }

      return rankSearchCandidates({
        ftsRows,
        semanticRows: semanticCandidates.map((entry) => entry.row),
        queryEmbedding: query.queryEmbedding,
        q: query.q,
        mode,
        limit
      })
    },

    async createExtraction(input) {
      const row: DocumentExtractionRow = {
        id: uuidv7(),
        documentId: input.documentId,
        versionNumber: input.versionNumber,
        workspaceId: input.workspaceId,
        moduleId: input.moduleId ?? null,
        proposalId: input.proposalId ?? null,
        targetNodeId: input.targetNodeId ?? null,
        targetType: input.targetType ?? 'page',
        proposedTitle: input.proposedTitle,
        proposedBody: input.proposedBody,
        framedContent: input.framedContent,
        trust: input.trust ?? 'untrusted',
        status: 'pending',
        promotedNodeId: null,
        createdBy: input.createdBy,
        decidedBy: null,
        decidedAt: null,
        decisionNote: null,
        createdAt: nextIso()
      }

      await pool.query(
        `INSERT INTO document_extractions (
           id, document_id, version_number, workspace_id, module_id, proposal_id, target_node_id,
           target_type, proposed_title, proposed_body, framed_content, trust, status, promoted_node_id,
           created_by, decided_by, decided_at, decision_note, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
        [
          row.id,
          row.documentId,
          row.versionNumber,
          row.workspaceId,
          row.moduleId,
          row.proposalId,
          row.targetNodeId,
          row.targetType,
          row.proposedTitle,
          row.proposedBody,
          row.framedContent,
          row.trust,
          row.status,
          row.promotedNodeId,
          row.createdBy,
          row.decidedBy,
          row.decidedAt,
          row.decisionNote,
          row.createdAt
        ]
      )
      return row
    },

    async getExtraction(id) {
      const { rows } = await pool.query('SELECT * FROM document_extractions WHERE id = $1', [id])
      return rows[0] ? mapExtraction(rows[0] as Record<string, unknown>) : null
    },

    async listExtractions(query) {
      if (query.allowedModuleIds !== undefined && query.allowedModuleIds.length === 0) return []
      const where = ['workspace_id = $1']
      const params: unknown[] = [query.workspaceId]
      if (query.documentId) {
        params.push(query.documentId)
        where.push(`document_id = $${params.length}`)
      }
      if (query.status) {
        params.push(query.status)
        where.push(`status = $${params.length}`)
      }
      if (query.moduleId) {
        params.push(query.moduleId)
        where.push(`module_id = $${params.length}`)
      } else if (query.allowedModuleIds) {
        params.push(query.allowedModuleIds)
        where.push(`module_id = ANY($${params.length}::text[])`)
      }
      const { rows } = await pool.query(
        `SELECT * FROM document_extractions WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC`,
        params
      )
      return rows.map((r) => mapExtraction(r as Record<string, unknown>))
    },

    async decideExtraction(input) {
      const now = nextIso()
      const { rows } = await pool.query(
        `UPDATE document_extractions
            SET status = $1, decided_by = $2, decided_at = $3, decision_note = $4, promoted_node_id = $5
          WHERE id = $6 AND status = 'pending'
          RETURNING *`,
        [
          input.status,
          input.decidedBy,
          now,
          input.decisionNote ?? null,
          input.promotedNodeId ?? null,
          input.id
        ]
      )
      return rows[0] ? mapExtraction(rows[0] as Record<string, unknown>) : null
    },

    async setExtractionPromotedNode(id, promotedNodeId) {
      const { rows } = await pool.query(
        'UPDATE document_extractions SET promoted_node_id = $1 WHERE id = $2 RETURNING *',
        [promotedNodeId, id]
      )
      return rows[0] ? mapExtraction(rows[0] as Record<string, unknown>) : null
    }
  }
}

export function createDocumentStore(handle: DbHandle): DocumentStore {
  return handle.dialect === 'sqlite' ? createSqliteDocumentStore(handle) : createPgDocumentStore(handle)
}
