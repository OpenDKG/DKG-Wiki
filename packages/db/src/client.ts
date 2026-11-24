import Database from 'better-sqlite3'
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as schema from './schema.js'

export type Db = BetterSQLite3Database<typeof schema>

export interface DatabaseHandle {
  readonly raw: Database.Database
  readonly db: Db
}

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations')

/**
 * Open a SQLite database. `:memory:` is the test default; a path enables WAL.
 * Foreign keys are always enforced: a dangling reference is a bug, not a choice.
 */
export function openDatabase(path = ':memory:'): DatabaseHandle {
  const raw = new Database(path)
  if (path !== ':memory:') raw.pragma('journal_mode = WAL')
  raw.pragma('foreign_keys = ON')
  raw.pragma('busy_timeout = 5000')
  return { raw, db: drizzle(raw, { schema }) }
}

/** Apply every migration in order. Forward-only (ADR-0016). */
export function migrate(handle: DatabaseHandle): void {
  handle.raw.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`)

  const applied = new Set(
    handle.raw.prepare('SELECT name FROM schema_migrations').all().map((row) => (row as { name: string }).name)
  )

  for (const name of ['0001_init.sql']) {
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
