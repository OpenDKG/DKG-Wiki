// SPDX-License-Identifier: GPL-3.0-or-later
import { uuidv7 } from '@opendkg/core'
import {
  createNodeStore,
  migrate,
  openPgDatabase,
  openSqliteDatabase,
  type DbHandle,
  type NodeStore
} from '../src/index.js'

export interface Scope {
  workspaceId: string
  projectId: string
  moduleId: string
  principalId: string
}

export interface Fixture {
  handle: DbHandle
  store: NodeStore
  scope(): Scope
  reset(): Promise<Scope>
  close(): Promise<void>
}

const TABLES = [
  'ai_byok_keys',
  'module_ai_settings',
  'workspace_ai_settings',
  'federation_node_identity',
  'document_extractions',
  'document_chunks',
  'document_versions',
  'documents',
  'federation_bundles',
  'federation_conflicts',
  'federation_queue',
  'federation_peers',
  'whiteboard_cards',
  'whiteboard_updates',
  'whiteboard_snapshots',
  'whiteboards',
  'notebook_messages',
  'notebook_notes',
  'source_chunks',
  'notebook_sources',
  'notebooks',
  'note_profiles',
  'module_subscriptions',
  'github_deliveries',
  'github_objects',
  'github_repositories',
  'proposals',
  'module_summaries',
  'invitations',
  'principal_tokens',
  'archive_manifests',
  'peer_acks',
  'memory_receipts',
  'peers',
  'outbox',
  'events',
  'node_links',
  'node_revisions',
  'nodes',
  'memberships',
  'modules',
  'projects',
  'principals',
  'workspaces'
]

export async function wipeDatabase(handle: DbHandle): Promise<void> {
  if (handle.dialect === 'sqlite') {
    for (const table of TABLES) handle.raw.exec(`DELETE FROM ${table}`)
    handle.raw.exec('DELETE FROM node_search')
    handle.raw.exec('DELETE FROM document_chunk_search')
    return
  }
  await handle.pool.query(`TRUNCATE ${TABLES.join(', ')}, node_search, document_chunk_search CASCADE`)
}

async function wipe(handle: DbHandle): Promise<void> {
  return wipeDatabase(handle)
}

async function seed(handle: DbHandle): Promise<Scope> {
  const now = new Date().toISOString()
  const scope: Scope = {
    workspaceId: uuidv7(),
    projectId: uuidv7(),
    moduleId: uuidv7(),
    principalId: uuidv7()
  }

  if (handle.dialect === 'sqlite') {
    const run = (sql: string, ...params: unknown[]) => handle.raw.prepare(sql).run(...params)
    run(
      'INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)',
      scope.workspaceId,
      `ws-${scope.workspaceId.slice(0, 6)}`,
      'Test workspace',
      now
    )
    run(
      'INSERT INTO projects (id, workspace_id, slug, name, created_at) VALUES (?, ?, ?, ?, ?)',
      scope.projectId,
      scope.workspaceId,
      'core',
      'Core',
      now
    )
    run(
      'INSERT INTO modules (id, project_id, slug, name, description, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      scope.moduleId,
      scope.projectId,
      'api',
      'API',
      '',
      now
    )
    run(
      'INSERT INTO principals (id, kind, display_name, owner_principal_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      scope.principalId,
      'human',
      'Founder',
      null,
      'active',
      now
    )
    return scope
  }

  const query = (sql: string, params: unknown[]) => handle.pool.query(sql, params)
  await query('INSERT INTO workspaces (id, slug, name, created_at) VALUES ($1, $2, $3, $4)', [
    scope.workspaceId,
    `ws-${scope.workspaceId.slice(0, 6)}`,
    'Test workspace',
    now
  ])
  await query('INSERT INTO projects (id, workspace_id, slug, name, created_at) VALUES ($1, $2, $3, $4, $5)', [
    scope.projectId,
    scope.workspaceId,
    'core',
    'Core',
    now
  ])
  await query(
    'INSERT INTO modules (id, project_id, slug, name, description, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [scope.moduleId, scope.projectId, 'api', 'API', '', now]
  )
  await query(
    'INSERT INTO principals (id, kind, display_name, owner_principal_id, status, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [scope.principalId, 'human', 'Founder', null, 'active', now]
  )
  return scope
}

async function makeFixture(handle: DbHandle): Promise<Fixture> {
  await migrate(handle)
  await wipe(handle)
  let scope = await seed(handle)
  const store = createNodeStore(handle)

  return {
    handle,
    store,
    scope: () => scope,
    async reset() {
      await wipe(handle)
      scope = await seed(handle)
      return scope
    },
    async close() {
      if (handle.dialect === 'sqlite') handle.raw.close()
      else await handle.pool.end()
    }
  }
}

export function sqliteFixture(): Promise<Fixture> {
  return makeFixture(openSqliteDatabase(':memory:'))
}

export function pgFixture(connectionString: string): Promise<Fixture> {
  return makeFixture(openPgDatabase(connectionString))
}
