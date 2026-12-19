// SPDX-License-Identifier: GPL-3.0-or-later
import type { DbHandle } from './client.js'

/** Parents before children so a plain INSERT sequence satisfies every foreign key. */
export const EXPORT_TABLES = [
  'workspaces',
  'principals',
  'principal_credentials',
  'projects',
  'modules',
  'memberships',
  'principal_tokens',
  'nodes',
  'node_links',
  'node_revisions',
  'events',
  'outbox',
  'peers',
  'memory_receipts',
  'peer_acks',
  'archive_manifests',
  'proposals',
  'invitations',
  'module_summaries',
  'github_repositories',
  'github_objects',
  'github_deliveries',
  'module_subscriptions',
  'note_profiles',
  'notebooks',
  'notebook_sources',
  'source_chunks',
  'notebook_notes',
  'notebook_messages',
  'whiteboards',
  'whiteboard_snapshots',
  'whiteboard_updates',
  'whiteboard_cards',
  'federation_peers',
  'federation_queue',
  'federation_conflicts',
  'federation_bundles',
  'documents',
  'document_versions',
  'document_chunks',
  'document_extractions'
] as const

/**
 * Deployment-local AI egress settings. Deliberately NOT exported: BYOK ciphertext is bound to this
 * deployment's master secret and workspace ids, and egress policy/consent must be re-granted explicitly on
 * a restored or migrated deployment (it comes back as the fail-closed `local_only` default). ADR-0019.
 */
export const EXPORT_EXCLUDED_TABLES = ['workspace_ai_settings', 'module_ai_settings', 'ai_byok_keys'] as const

export interface Dump {
  format: 'opendkg-export/1'
  dialect: 'sqlite' | 'postgres'
  exportedAt: string
  tables: Record<string, Record<string, unknown>[]>
}

const BOOLEAN_COLUMNS = new Set(['verified', 'is_pinned', 'is_selected', 'archive_resync'])
const JSON_COLUMNS = new Set(['snapshot', 'diff', 'meta'])

export function isBooleanColumn(column: string): boolean {
  return BOOLEAN_COLUMNS.has(column)
}

export function isJsonColumn(column: string): boolean {
  return column.endsWith('_json') || JSON_COLUMNS.has(column)
}

function isPlainObjectOrArray(value: unknown): value is Record<string, unknown> | unknown[] {
  if (value === null || typeof value !== 'object') return false
  if (Array.isArray(value)) return true
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function coerceBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') return value === 'true' || value === '1'
  return Boolean(value)
}

/**
 * Normalize a single exported row for insertion into `targetDialect`.
 * Handles both same-dialect and cross-dialect (`sqlite <-> postgres`) shapes:
 * - Date instances -> ISO-8601 strings
 * - `verified` / `is_pinned` -> `0|1` (SQLite) or `boolean` (Postgres)
 * - `*_json`, `snapshot`, `diff`, `meta` -> JSON text (SQLite) or parsed JSON values (Postgres)
 */
export function normalizeRowForDialect(
  row: Record<string, unknown>,
  targetDialect: 'sqlite' | 'postgres'
): Record<string, unknown> {
  const normalized: Record<string, unknown> = {}

  for (const [column, raw] of Object.entries(row)) {
    if (raw === null || raw === undefined) {
      normalized[column] = null
      continue
    }

    if (raw instanceof Date) {
      normalized[column] = raw.toISOString()
      continue
    }

    if (isBooleanColumn(column)) {
      const bool = coerceBoolean(raw)
      normalized[column] = targetDialect === 'sqlite' ? (bool ? 1 : 0) : bool
      continue
    }

    if (targetDialect === 'sqlite') {
      if (isJsonColumn(column) || isPlainObjectOrArray(raw)) {
        normalized[column] = typeof raw === 'string' ? raw : JSON.stringify(raw)
      } else {
        normalized[column] = raw
      }
      continue
    }

    if (isJsonColumn(column)) {
      normalized[column] = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw
    } else {
      normalized[column] = raw
    }
  }

  return normalized
}

function toPgParam(column: string, value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (isJsonColumn(column)) {
    return typeof value === 'string' ? value : JSON.stringify(value)
  }
  return value
}

function stripPgDerivedColumns(table: string, row: Record<string, unknown>): Record<string, unknown> {
  if (table !== 'document_chunks' || !Object.prototype.hasOwnProperty.call(row, 'embedding_vec')) {
    return row
  }
  const { embedding_vec: _vec, ...rest } = row
  return rest
}

/** Full logical export: rows only, so it is readable and diffable. */
export async function dumpDatabase(handle: DbHandle): Promise<Dump> {
  const tables: Record<string, Record<string, unknown>[]> = {}
  for (const excluded of EXPORT_EXCLUDED_TABLES) {
    if ((EXPORT_TABLES as readonly string[]).includes(excluded)) {
      throw new Error(`${excluded} holds BYOK/egress settings and must never be exported`)
    }
  }

  for (const table of EXPORT_TABLES) {
    if (handle.dialect === 'sqlite') {
      tables[table] = handle.raw.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]
    } else {
      const { rows } = await handle.pool.query(`SELECT * FROM ${table}`)
      tables[table] = (rows as Record<string, unknown>[]).map((row) => stripPgDerivedColumns(table, row))
    }
  }

  return {
    format: 'opendkg-export/1',
    dialect: handle.dialect,
    exportedAt: new Date().toISOString(),
    tables
  }
}

const SAFE_SQL_IDENT = /^[a-z_][a-z0-9_]*$/i

function assertAllowedColumns(table: string, columns: string[], allowed?: Set<string>): void {
  for (const col of columns) {
    if (!SAFE_SQL_IDENT.test(col) || (allowed && allowed.size > 0 && !allowed.has(col))) {
      throw new ImportError(`invalid or disallowed column "${col}" for table "${table}"`)
    }
  }
}

export class ImportError extends Error {}

/**
 * Restore a dump into an empty database, supporting both same-dialect and
 * cross-dialect (`sqlite <-> postgres`) imports.
 */
export async function restoreDatabase(handle: DbHandle, dump: Dump): Promise<{ rows: number }> {
  if (dump.format !== 'opendkg-export/1') {
    throw new ImportError(`unsupported export format ${String(dump.format)}`)
  }
  if (dump.dialect !== 'sqlite' && dump.dialect !== 'postgres') {
    throw new ImportError(`unsupported export dialect ${String(dump.dialect)}`)
  }

  let rows = 0

  if (handle.dialect === 'sqlite') {
    handle.raw.transaction(() => {
      for (const table of EXPORT_TABLES) {
        const tableInfo = handle.raw.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>
        const allowedColumns = new Set(tableInfo.map((col) => col.name))
        for (const rawRow of dump.tables[table] ?? []) {
          const row = normalizeRowForDialect(stripPgDerivedColumns(table, rawRow), 'sqlite')
          const columns = Object.keys(row)
          if (columns.length === 0) continue
          assertAllowedColumns(table, columns, allowedColumns)
          const quotedCols = columns.map((col) => `"${col}"`).join(',')
          const placeholders = columns.map(() => '?').join(',')
          handle.raw
            .prepare(`INSERT INTO "${table}" (${quotedCols}) VALUES (${placeholders})`)
            .run(...columns.map((column) => row[column] as never))
          rows += 1
        }
      }
      handle.raw.exec('DELETE FROM node_search')
      handle.raw.exec(
        `INSERT INTO node_search (node_id, text) SELECT id, trim(title || ' ' || key || ' ' || body) FROM nodes`
      )
      handle.raw.exec('DELETE FROM document_chunk_search')
      handle.raw.exec(
        `INSERT INTO document_chunk_search (chunk_id, content) SELECT id, content FROM document_chunks`
      )
    })()
    return { rows }
  }

  const client = await handle.pool.connect()
  try {
    await client.query('BEGIN')
    for (const table of EXPORT_TABLES) {
      const colInfo = await client.query<{ column_name: string }>(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1",
        [table]
      )
      const allowedColumns = new Set(colInfo.rows.map((r) => r.column_name))
      for (const rawRow of dump.tables[table] ?? []) {
        const row = normalizeRowForDialect(stripPgDerivedColumns(table, rawRow), 'postgres')
        const columns = Object.keys(row)
        if (columns.length === 0) continue
        assertAllowedColumns(table, columns, allowedColumns)
        const quotedCols = columns.map((col) => `"${col}"`).join(',')
        const placeholders = columns
          .map((column, index) => (isJsonColumn(column) ? `$${index + 1}::jsonb` : `$${index + 1}`))
          .join(',')
        await client.query(
          `INSERT INTO ${table} (${quotedCols}) VALUES (${placeholders})`,
          columns.map((column) => toPgParam(column, row[column]))
        )
        rows += 1
      }
    }
    await client.query('DELETE FROM node_search')
    await client.query(
      `INSERT INTO node_search (node_id, text, search_vector)
       SELECT id, text, to_tsvector('simple', text)
         FROM (SELECT id, trim(title || ' ' || key || ' ' || body) AS text FROM nodes) t`
    )
    await client.query('DELETE FROM document_chunk_search')
    await client.query(
      `INSERT INTO document_chunk_search (chunk_id, content, search_vector)
       SELECT id, content, to_tsvector('simple', content)
         FROM document_chunks`
    )
    const vecColCheck = await client.query<{ present: number }>(
      `SELECT 1 AS present
         FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'document_chunks'
          AND column_name = 'embedding_vec'`
    )
    if (vecColCheck.rows.length > 0) {
      await client.query(
        `UPDATE document_chunks
            SET embedding_vec = embedding_json::text::vector
          WHERE embedding_vec IS NULL
            AND jsonb_typeof(embedding_json) = 'array'
            AND jsonb_array_length(embedding_json) = 64
            AND NOT EXISTS (
              SELECT 1
                FROM jsonb_array_elements(embedding_json) AS elem
               WHERE jsonb_typeof(elem) <> 'number'
            )`
      )
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }

  return { rows }
}
