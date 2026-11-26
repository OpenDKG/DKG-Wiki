// SPDX-License-Identifier: GPL-3.0-or-later
import { uuidv7 } from '@opendkg/core'
import type { DbHandle } from '../client.js'

export interface GithubRepositoryRow {
  id: string
  workspaceId: string
  moduleId: string | null
  fullName: string
  defaultBranch: string
  createdAt: string
  lastSyncedAt: string | null
}

export interface GithubObjectRow {
  id: string
  repoId: string
  kind: 'issue' | 'pull_request'
  number: number
  state: string
  title: string
  authorLogin: string
  checks: string
  reviewState: string
  bodyDigest: string
  updatedAt: string
  createdAt: string
}

export interface ProjectedInput {
  kind: 'issue' | 'pull_request'
  number: number
  state: string
  title: string
  authorLogin: string
  checks: string
  reviewState: string
  bodyDigest: string
  updatedAt: string
}

export interface GithubDeliveryRow {
  deliveryId: string
  receivedAt: string
}

export interface GithubStore {
  createRepository(input: {
    workspaceId: string
    moduleId?: string | null
    fullName: string
    defaultBranch?: string
  }): Promise<GithubRepositoryRow>
  getRepository(id: string): Promise<GithubRepositoryRow | null>
  listRepositories(workspaceId: string): Promise<GithubRepositoryRow[]>
  getRepositoryByFullName(fullName: string): Promise<GithubRepositoryRow | null>
  touchRepositorySync(id: string, syncedAt?: string): Promise<GithubRepositoryRow | null>
  upsertObject(repoId: string, object: ProjectedInput): Promise<GithubObjectRow>
  listObjects(workspaceId: string, repoId?: string): Promise<GithubObjectRow[]>
  getObject(id: string): Promise<GithubObjectRow | null>
  recordDelivery(deliveryId: string): Promise<boolean>
  listDeliveries(limit?: number): Promise<GithubDeliveryRow[]>
}

type Raw = string | Date | null

function iso(value: Raw): string | null {
  if (value === null) return null
  if (value instanceof Date) return value.toISOString()
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString()
}

const mapRepo = (row: Record<string, unknown>): GithubRepositoryRow => ({
  id: String(row.id),
  workspaceId: String(row.workspace_id ?? row.workspaceId),
  moduleId: (row.module_id ?? row.moduleId ?? null) as string | null,
  fullName: String(row.full_name ?? row.fullName),
  defaultBranch: String(row.default_branch ?? row.defaultBranch ?? 'main'),
  createdAt: iso(row.created_at as Raw ?? row.createdAt as Raw)!,
  lastSyncedAt: iso((row.last_synced_at ?? row.lastSyncedAt ?? null) as Raw)
})

const mapObject = (row: Record<string, unknown>): GithubObjectRow => ({
  id: String(row.id),
  repoId: String(row.repo_id ?? row.repoId),
  kind: row.kind as GithubObjectRow['kind'],
  number: Number(row.number),
  state: String(row.state),
  title: String(row.title ?? ''),
  authorLogin: String(row.author_login ?? row.authorLogin ?? ''),
  checks: String(row.checks ?? 'unknown'),
  reviewState: String(row.review_state ?? row.reviewState ?? 'none'),
  bodyDigest: String(row.body_digest ?? row.bodyDigest ?? ''),
  updatedAt: iso(row.updated_at as Raw ?? row.updatedAt as Raw)!,
  createdAt: iso(row.created_at as Raw ?? row.createdAt as Raw)!
})

function createPgGithubStore(handle: Extract<DbHandle, { dialect: 'postgres' }>): GithubStore {
  const { pool } = handle
  const now = () => new Date().toISOString()

  return {
    async createRepository(input) {
      const row: GithubRepositoryRow = {
        id: uuidv7(),
        workspaceId: input.workspaceId,
        moduleId: input.moduleId ?? null,
        fullName: input.fullName,
        defaultBranch: input.defaultBranch ?? 'main',
        createdAt: now(),
        lastSyncedAt: null
      }
      await pool.query(
        `INSERT INTO github_repositories (id, workspace_id, module_id, full_name, default_branch, created_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (full_name) DO UPDATE SET module_id = EXCLUDED.module_id`,
        [row.id, row.workspaceId, row.moduleId, row.fullName, row.defaultBranch, row.createdAt]
      )
      return (await this.getRepositoryByFullName(row.fullName)) ?? row
    },

    async getRepository(id) {
      const { rows } = await pool.query('SELECT * FROM github_repositories WHERE id = $1', [id])
      return rows[0] ? mapRepo(rows[0] as Record<string, unknown>) : null
    },

    async listRepositories(workspaceId) {
      const { rows } = await pool.query(
        'SELECT * FROM github_repositories WHERE workspace_id = $1 ORDER BY full_name',
        [workspaceId]
      )
      return rows.map((row) => mapRepo(row as Record<string, unknown>))
    },

    async getRepositoryByFullName(fullName) {
      const { rows } = await pool.query('SELECT * FROM github_repositories WHERE full_name = $1', [fullName])
      return rows[0] ? mapRepo(rows[0] as Record<string, unknown>) : null
    },

    async touchRepositorySync(id, syncedAt = now()) {
      const { rows } = await pool.query(
        'UPDATE github_repositories SET last_synced_at = $2 WHERE id = $1 RETURNING *',
        [id, syncedAt]
      )
      return rows[0] ? mapRepo(rows[0] as Record<string, unknown>) : null
    },

    async upsertObject(repoId, object) {
      const { rows } = await pool.query(
        `INSERT INTO github_objects
           (id, repo_id, kind, number, state, title, author_login, checks, review_state, body_digest, updated_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (repo_id, kind, number) DO UPDATE SET
           state = CASE WHEN EXCLUDED.state = 'open' AND github_objects.state = 'merged'
                        THEN github_objects.state
                        WHEN EXCLUDED.state = 'open' AND github_objects.state = 'closed' AND EXCLUDED.title = ''
                        THEN github_objects.state
                        ELSE EXCLUDED.state END,
           title = CASE WHEN EXCLUDED.title = '' THEN github_objects.title ELSE EXCLUDED.title END,
           author_login = CASE WHEN EXCLUDED.author_login = '' THEN github_objects.author_login ELSE EXCLUDED.author_login END,
           checks = CASE WHEN EXCLUDED.checks = 'unknown' THEN github_objects.checks ELSE EXCLUDED.checks END,
           review_state = CASE WHEN EXCLUDED.review_state = 'none' THEN github_objects.review_state ELSE EXCLUDED.review_state END,
           body_digest = CASE WHEN EXCLUDED.body_digest = '' THEN github_objects.body_digest ELSE EXCLUDED.body_digest END,
           updated_at = EXCLUDED.updated_at
         RETURNING *`,
        [
          uuidv7(),
          repoId,
          object.kind,
          object.number,
          object.state,
          object.title,
          object.authorLogin,
          object.checks,
          object.reviewState,
          object.bodyDigest,
          object.updatedAt,
          now()
        ]
      )
      return mapObject(rows[0] as Record<string, unknown>)
    },

    async listObjects(workspaceId, repoId) {
      const { rows } = repoId
        ? await pool.query(
            `SELECT o.* FROM github_objects o JOIN github_repositories r ON r.id = o.repo_id
              WHERE r.workspace_id = $1 AND o.repo_id = $2 ORDER BY o.updated_at DESC`,
            [workspaceId, repoId]
          )
        : await pool.query(
            `SELECT o.* FROM github_objects o JOIN github_repositories r ON r.id = o.repo_id
              WHERE r.workspace_id = $1 ORDER BY o.updated_at DESC`,
            [workspaceId]
          )
      return rows.map((row) => mapObject(row as Record<string, unknown>))
    },

    async getObject(id) {
      const { rows } = await pool.query('SELECT * FROM github_objects WHERE id = $1', [id])
      return rows[0] ? mapObject(rows[0] as Record<string, unknown>) : null
    },

    async recordDelivery(deliveryId) {
      const { rowCount } = await pool.query(
        'INSERT INTO github_deliveries (delivery_id, received_at) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [deliveryId, now()]
      )
      return (rowCount ?? 0) > 0
    },

    async listDeliveries(limit = 25) {
      const { rows } = await pool.query(
        'SELECT delivery_id, received_at FROM github_deliveries ORDER BY received_at DESC LIMIT $1',
        [limit]
      )
      return rows.map((row) => ({
        deliveryId: String((row as Record<string, unknown>).delivery_id),
        receivedAt: iso((row as Record<string, unknown>).received_at as Raw)!
      }))
    }
  }
}

function createSqliteGithubStore(handle: Extract<DbHandle, { dialect: 'sqlite' }>): GithubStore {
  const { raw } = handle
  const now = () => new Date().toISOString()
  const all = (sql: string, ...params: unknown[]) => raw.prepare(sql).all(...params) as Record<string, unknown>[]

  return {
    async createRepository(input) {
      raw
        .prepare(
          `INSERT INTO github_repositories (id, workspace_id, module_id, full_name, default_branch, created_at)
           VALUES (?,?,?,?,?,?)
           ON CONFLICT (full_name) DO UPDATE SET module_id = excluded.module_id`
        )
        .run(uuidv7(), input.workspaceId, input.moduleId ?? null, input.fullName, input.defaultBranch ?? 'main', now())
      const row = raw.prepare('SELECT * FROM github_repositories WHERE full_name = ?').get(input.fullName)
      return mapRepo(row as Record<string, unknown>)
    },

    async getRepository(id) {
      const row = raw.prepare('SELECT * FROM github_repositories WHERE id = ?').get(id)
      return row ? mapRepo(row as Record<string, unknown>) : null
    },

    async listRepositories(workspaceId) {
      return all('SELECT * FROM github_repositories WHERE workspace_id = ? ORDER BY full_name', workspaceId).map(mapRepo)
    },

    async getRepositoryByFullName(fullName) {
      const row = raw.prepare('SELECT * FROM github_repositories WHERE full_name = ?').get(fullName)
      return row ? mapRepo(row as Record<string, unknown>) : null
    },

    async touchRepositorySync(id, syncedAt = now()) {
      raw.prepare('UPDATE github_repositories SET last_synced_at = ? WHERE id = ?').run(syncedAt, id)
      const row = raw.prepare('SELECT * FROM github_repositories WHERE id = ?').get(id)
      return row ? mapRepo(row as Record<string, unknown>) : null
    },

    async upsertObject(repoId, object) {
      raw
        .prepare(
          `INSERT INTO github_objects
             (id, repo_id, kind, number, state, title, author_login, checks, review_state, body_digest, updated_at, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT (repo_id, kind, number) DO UPDATE SET
             state = CASE WHEN excluded.state = 'open' AND github_objects.state = 'merged'
                          THEN github_objects.state
                          WHEN excluded.state = 'open' AND github_objects.state = 'closed' AND excluded.title = ''
                          THEN github_objects.state
                          ELSE excluded.state END,
             title = CASE WHEN excluded.title = '' THEN github_objects.title ELSE excluded.title END,
             author_login = CASE WHEN excluded.author_login = '' THEN github_objects.author_login ELSE excluded.author_login END,
             checks = CASE WHEN excluded.checks = 'unknown' THEN github_objects.checks ELSE excluded.checks END,
             review_state = CASE WHEN excluded.review_state = 'none' THEN github_objects.review_state ELSE excluded.review_state END,
             body_digest = CASE WHEN excluded.body_digest = '' THEN github_objects.body_digest ELSE excluded.body_digest END,
             updated_at = excluded.updated_at`
        )
        .run(
          uuidv7(),
          repoId,
          object.kind,
          object.number,
          object.state,
          object.title,
          object.authorLogin,
          object.checks,
          object.reviewState,
          object.bodyDigest,
          object.updatedAt,
          now()
        )
      const row = raw
        .prepare('SELECT * FROM github_objects WHERE repo_id = ? AND kind = ? AND number = ?')
        .get(repoId, object.kind, object.number)
      return mapObject(row as Record<string, unknown>)
    },

    async listObjects(workspaceId, repoId) {
      const rows = repoId
        ? all(
            `SELECT o.* FROM github_objects o JOIN github_repositories r ON r.id = o.repo_id
              WHERE r.workspace_id = ? AND o.repo_id = ? ORDER BY o.updated_at DESC`,
            workspaceId,
            repoId
          )
        : all(
            `SELECT o.* FROM github_objects o JOIN github_repositories r ON r.id = o.repo_id
              WHERE r.workspace_id = ? ORDER BY o.updated_at DESC`,
            workspaceId
          )
      return rows.map(mapObject)
    },

    async getObject(id) {
      const row = raw.prepare('SELECT * FROM github_objects WHERE id = ?').get(id)
      return row ? mapObject(row as Record<string, unknown>) : null
    },

    async recordDelivery(deliveryId) {
      const info = raw
        .prepare('INSERT INTO github_deliveries (delivery_id, received_at) VALUES (?, ?) ON CONFLICT DO NOTHING')
        .run(deliveryId, now())
      return info.changes > 0
    },

    async listDeliveries(limit = 25) {
      return all('SELECT delivery_id, received_at FROM github_deliveries ORDER BY received_at DESC LIMIT ?', limit).map(
        (row) => ({
          deliveryId: String(row.delivery_id),
          receivedAt: iso(row.received_at as Raw)!
        })
      )
    }
  }
}

export function createGithubStore(handle: DbHandle): GithubStore {
  return handle.dialect === 'sqlite' ? createSqliteGithubStore(handle) : createPgGithubStore(handle)
}
