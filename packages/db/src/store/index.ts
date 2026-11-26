// SPDX-License-Identifier: GPL-3.0-or-later
import type { DbHandle } from '../client.js'
import { createPgStore } from './pg.js'
import { createSqliteStore } from './sqlite.js'
import type { NodeStore } from './contract.js'

export * from './contract.js'

/** One entry point; the API never branches on the dialect. */
export function createNodeStore(handle: DbHandle): NodeStore {
  return handle.dialect === 'sqlite' ? createSqliteStore(handle) : createPgStore(handle)
}
