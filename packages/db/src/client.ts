// SPDX-License-Identifier: GPL-3.0-or-later
import Database from 'better-sqlite3'
import { drizzle as sqliteDrizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { drizzle as pgDrizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as sqliteSchema from './schema.js'
import * as pgSchema from './schema.pg.js'

export type SqliteDb = BetterSQLite3Database<typeof sqliteSchema>
export type PgDb = NodePgDatabase<typeof pgSchema>

export interface SqliteHandle {
  readonly dialect: 'sqlite'
  readonly raw: Database.Database
  readonly db: SqliteDb
}

export interface PgHandle {
  readonly dialect: 'postgres'
  readonly pool: Pool
  readonly db: PgDb
}

export type DbHandle = SqliteHandle | PgHandle

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations')
const MIGRATIONS = [
  '0001_init.sql',
  '0002_search_outbox.sql',
  '0003_memory.sql',
  '0004_identity.sql',
  '0005_teams.sql',
  '0006_knowledge.sql',
  '0007_agents.sql',
  '0008_github.sql',
  '0009_radar_and_notes.sql',
  '0010_notebooks.sql',
  '0011_whiteboards.sql',
  '0012_federation.sql',
  '0013_documents.sql',
  '0014_federation_identity.sql',
  '0016_ai_egress_byok.sql',
  '0017_principal_credentials.sql'
]

/** Migrations applied only on PostgreSQL (e.g. optional extension enhancements). */
const PG_ONLY_MIGRATIONS = ['0015_pgvector.sql']

/** Local mode: one file, WAL, foreign keys enforced. */
export function openSqliteDatabase(path = ':memory:'): SqliteHandle {
  const raw = new Database(path)
  if (path !== ':memory:') raw.pragma('journal_mode = WAL')
  raw.pragma('foreign_keys = ON')
  raw.pragma('busy_timeout = 5000')
  return { dialect: 'sqlite', raw, db: sqliteDrizzle(raw, { schema: sqliteSchema }) }
}

/** Self-hosted mode: a pool against PostgreSQL. */
export function openPgDatabase(connectionString: string): PgHandle {
  const pool = new Pool({ connectionString, max: 10 })
  return { dialect: 'postgres', pool, db: pgDrizzle(pool, { schema: pgSchema }) }
}

/** Apply migrations for the handle's dialect. Forward-only (ADR-0016). */
export async function migrate(handle: DbHandle): Promise<void> {
  if (handle.dialect === 'sqlite') return migrateSqlite(handle)
  return migratePg(handle)
}

function migrateSqlite(handle: SqliteHandle): void {
  handle.raw.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)'
  )
  const applied = new Set(
    (handle.raw.prepare('SELECT name FROM schema_migrations').all() as { name: string }[]).map(
      (row) => row.name
    )
  )

  for (const name of MIGRATIONS) {
    if (applied.has(name)) continue
    const sql = readFileSync(join(migrationsDir, name), 'utf8')
    handle.raw.transaction(() => {
      handle.raw.exec(sql)
      handle.raw
        .prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)')
        .run(name, new Date().toISOString())
    })()
  }
}

const MIGRATION_ADVISORY_LOCK_KEY = 70646767

async function migratePg(handle: PgHandle): Promise<void> {
  const client = await handle.pool.connect()
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_KEY])
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL)'
    )
    const { rows } = await client.query<{ name: string }>('SELECT name FROM schema_migrations')
    const applied = new Set(rows.map((row) => row.name))

    for (const name of [...MIGRATIONS, ...PG_ONLY_MIGRATIONS]) {
      if (applied.has(name)) continue
      const sql = readFileSync(join(migrationsDir, 'pg', name), 'utf8')
      try {
        await client.query('BEGIN')
        await client.query(sql)
        await client.query('INSERT INTO schema_migrations (name, applied_at) VALUES ($1, $2)', [
          name,
          new Date().toISOString()
        ])
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_KEY]).catch(() => {})
    client.release()
  }
}
