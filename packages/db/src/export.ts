import type { DbHandle } from './client.js'

/** Parents before children so a plain INSERT sequence satisfies every foreign key. */
export const EXPORT_TABLES = [
  'workspaces',
  'principals',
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
  'notebook_messages'
] as const

export interface Dump {
  format: 'opendkg-export/1'
  dialect: 'sqlite' | 'postgres'
  exportedAt: string
  tables: Record<string, Record<string, unknown>[]>
}

/** Full logical export: rows only, so it is readable and diffable. */
export async function dumpDatabase(handle: DbHandle): Promise<Dump> {
  const tables: Record<string, Record<string, unknown>[]> = {}

  for (const table of EXPORT_TABLES) {
    if (handle.dialect === 'sqlite') {
      tables[table] = handle.raw.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]
    } else {
      const { rows } = await handle.pool.query(`SELECT * FROM ${table}`)
      tables[table] = rows as Record<string, unknown>[]
    }
  }

  return {
    format: 'opendkg-export/1',
    dialect: handle.dialect,
    exportedAt: new Date().toISOString(),
    tables
  }
}

export class ImportError extends Error {}

/**
 * Restore a dump into an empty database of the same dialect.
 *
 * Cross-dialect import (Local -> Self-hosted) is deliberately not pretended:
 * JSON columns and booleans are typed differently, and a half-converted import
 * is worse than a refusal.
 */
export async function restoreDatabase(handle: DbHandle, dump: Dump): Promise<{ rows: number }> {
  if (dump.format !== 'opendkg-export/1') throw new ImportError(`unsupported export format ${dump.format}`)
  if (dump.dialect !== handle.dialect) {
    throw new ImportError(
      `cross-dialect import is not implemented yet (dump is ${dump.dialect}, target is ${handle.dialect})`
    )
  }

  let rows = 0

  if (handle.dialect === 'sqlite') {
    handle.raw.transaction(() => {
      for (const table of EXPORT_TABLES) {
        for (const row of dump.tables[table] ?? []) {
          const columns = Object.keys(row)
          const placeholders = columns.map(() => '?').join(',')
          handle.raw
            .prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${placeholders})`)
            .run(...columns.map((column) => row[column] as never))
          rows += 1
        }
      }
      handle.raw.exec('DELETE FROM node_search')
      handle.raw.exec(
        `INSERT INTO node_search (node_id, text) SELECT id, trim(title || ' ' || key || ' ' || body) FROM nodes`
      )
    })()
    return { rows }
  }

  const client = await handle.pool.connect()
  try {
    await client.query('BEGIN')
    for (const table of EXPORT_TABLES) {
      for (const row of dump.tables[table] ?? []) {
        const columns = Object.keys(row)
        const placeholders = columns.map((_, index) => `$${index + 1}`).join(',')
        await client.query(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${placeholders})`, columns.map((column) => row[column]))
        rows += 1
      }
    }
    await client.query('DELETE FROM node_search')
    await client.query(
      `INSERT INTO node_search (node_id, text, search_vector)
       SELECT id, text, to_tsvector('simple', text)
         FROM (SELECT id, trim(title || ' ' || key || ' ' || body) AS text FROM nodes) t`
    )
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }

  return { rows }
}
