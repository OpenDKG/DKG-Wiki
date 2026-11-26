// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync, writeFileSync } from 'node:fs'
import { dumpDatabase, migrate, restoreDatabase, type Dump } from '@opendkg/db'
import { countWorkspaces, openFromUrl } from './init.js'

export async function exportToFile(databaseUrl: string, outPath: string): Promise<{ rows: number; path: string }> {
  const handle = openFromUrl(databaseUrl)
  try {
    const dump = await dumpDatabase(handle)
    writeFileSync(outPath, JSON.stringify(dump, null, 2), 'utf8')
    const rows = Object.values(dump.tables).reduce((total, table) => total + table.length, 0)
    return { rows, path: outPath }
  } finally {
    if (handle.dialect === 'sqlite') handle.raw.close()
    else await handle.pool.end()
  }
}

export async function importFromFile(databaseUrl: string, inPath: string): Promise<{ rows: number }> {
  const dump = JSON.parse(readFileSync(inPath, 'utf8')) as Dump
  const handle = openFromUrl(databaseUrl)
  try {
    await migrate(handle)
    if ((await countWorkspaces(handle)) > 0) {
      throw new Error('target database is not empty; import requires an empty database')
    }
    return await restoreDatabase(handle, dump)
  } finally {
    if (handle.dialect === 'sqlite') handle.raw.close()
    else await handle.pool.end()
  }
}
