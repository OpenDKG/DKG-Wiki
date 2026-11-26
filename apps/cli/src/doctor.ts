// SPDX-License-Identifier: GPL-3.0-or-later
import { countWorkspaces, openFromUrl } from './init.js'

export interface DoctorReport {
  ok: boolean
  database: {
    dialect: 'sqlite' | 'postgres'
    migrations: number
    workspaces: number
    tables: string[]
  }
  dkg: {
    configured: boolean
    /** Connectivity is not probed yet: a report must not claim what it did not check. */
    reachable: null
  }
  warnings: string[]
}

const REQUIRED_TABLES = ['workspaces', 'principals', 'nodes', 'events', 'outbox']

export async function doctor(databaseUrl?: string): Promise<DoctorReport> {
  const url = databaseUrl ?? process.env.DATABASE_URL ?? './opendkg.db'
  const handle = openFromUrl(url)
  const warnings: string[] = []

  try {
    const migrations =
      handle.dialect === 'sqlite'
        ? ((handle.raw.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get() as { count: number })
            .count ?? 0)
        : ((await handle.pool.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM schema_migrations'))
            .rows[0]?.count ?? 0)

    const tables =
      handle.dialect === 'sqlite'
        ? (handle.raw.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all() as { name: string }[]).map(
            (row) => row.name
          )
        : (await handle.pool.query<{ table_name: string }>('SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()')).rows.map(
            (row) => row.table_name
          )

    for (const table of REQUIRED_TABLES) {
      if (!tables.includes(table)) warnings.push(`missing table: ${table}`)
    }

    const workspaces = await countWorkspaces(handle)
    if (workspaces === 0) warnings.push('no workspace yet; run `opendkg init`')

    const configured = Boolean(process.env.DKG_URL)
    if (!configured) warnings.push('DKG_URL is not set; memory writes have no node to talk to')

    return {
      ok: warnings.every((warning) => warning.startsWith('DKG_URL') || warning.startsWith('no workspace')),
      database: {
        dialect: handle.dialect,
        migrations,
        workspaces,
        tables: tables.filter((table) => !table.startsWith('sqlite_')).sort()
      },
      dkg: { configured, reachable: null },
      warnings
    }
  } finally {
    if (handle.dialect === 'sqlite') handle.raw.close()
    else await handle.pool.end()
  }
}
