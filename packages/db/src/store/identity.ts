// SPDX-License-Identifier: GPL-3.0-or-later
import { uuidv7 } from '@opendkg/core'
import type { DbHandle } from '../client.js'

export type Role = 'viewer' | 'member' | 'maintainer' | 'admin'

export class DuplicateMembershipError extends Error {
  constructor() {
    super('principal already holds this membership in the workspace and scope')
    this.name = 'DuplicateMembershipError'
  }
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

export interface PrincipalRow {
  id: string
  kind: 'human' | 'agent' | 'system'
  displayName: string
  ownerPrincipalId: string | null
  status: 'active' | 'suspended' | 'revoked'
  capabilities: string[]
}

export interface MembershipRow {
  id: string
  workspaceId: string
  principalId: string
  role: Role
  moduleId: string | null
}

export interface TokenRow {
  id: string
  principalId: string
  tokenHash: string
  label: string
  createdAt: string
  expiresAt: string | null
  revokedAt: string | null
}

export interface WorkspaceRow {
  id: string
  slug: string
  name: string
  createdAt: string
}

export class DuplicateUsernameError extends Error {
  constructor() {
    super('username is already taken')
    this.name = 'DuplicateUsernameError'
  }
}

export interface CredentialRow {
  principalId: string
  username: string
  passwordHash: string
  dkgIdentityAnchor: string | null
  createdAt: string
  updatedAt: string
}

export interface ModuleRow {
  id: string
  projectId: string
  slug: string
  name: string
}

export interface IdentityStore {
  getPrincipal(id: string): Promise<PrincipalRow | null>
  listMemberships(principalId: string, workspaceId: string): Promise<MembershipRow[]>
  listMembershipsForPrincipal(principalId: string): Promise<MembershipRow[]>
  findToken(tokenHash: string): Promise<TokenRow | null>

  getWorkspace(id: string): Promise<WorkspaceRow | null>
  listWorkspaces(): Promise<WorkspaceRow[]>
  hasAnyWorkspace(): Promise<boolean>
  createWorkspace(input: { slug: string; name: string }): Promise<WorkspaceRow>
  createProject(input: { workspaceId: string; slug: string; name: string }): Promise<{ id: string }>
  createModule(input: { projectId: string; slug: string; name: string }): Promise<ModuleRow>
  createPrincipal(input: {
    kind: PrincipalRow['kind']
    displayName: string
    ownerPrincipalId?: string | null
    capabilities?: string[]
  }): Promise<PrincipalRow>
  revokePrincipal(id: string): Promise<void>
  createMembership(input: {
    workspaceId: string
    principalId: string
    role: Role
    moduleId?: string | null
  }): Promise<MembershipRow>
  createToken(input: {
    principalId: string
    tokenHash: string
    label?: string
    expiresAt?: string | null
  }): Promise<TokenRow>
  revokeToken(id: string): Promise<void>
  setCredential(input: {
    principalId: string
    username: string
    passwordHash: string
    dkgIdentityAnchor?: string | null
  }): Promise<CredentialRow>
  findCredentialByUsername(username: string): Promise<CredentialRow | null>
  findCredentialByPrincipal(principalId: string): Promise<CredentialRow | null>
}

type Raw = string | Date | null

function iso(value: Raw): string | null {
  if (value === null) return null
  if (value instanceof Date) return value.toISOString()
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString()
}

function readCapabilities(value: unknown): string[] {
  if (Array.isArray(value)) return value as string[]
  if (typeof value === 'string') return JSON.parse(value) as string[]
  return []
}

function mapPrincipal(row: Record<string, unknown>): PrincipalRow {
  return {
    id: String(row.id),
    kind: row.kind as PrincipalRow['kind'],
    displayName: String(row.display_name ?? row.displayName),
    ownerPrincipalId: (row.owner_principal_id ?? row.ownerPrincipalId ?? null) as string | null,
    status: row.status as PrincipalRow['status'],
    capabilities: readCapabilities(row.capabilities_json ?? row.capabilitiesJson ?? row.capabilities)
  }
}

function mapMembership(row: Record<string, unknown>): MembershipRow {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id ?? row.workspaceId),
    principalId: String(row.principal_id ?? row.principalId),
    role: row.role as Role,
    moduleId: (row.module_id ?? row.moduleId ?? null) as string | null
  }
}

function mapToken(row: Record<string, unknown>): TokenRow {
  return {
    id: String(row.id),
    principalId: String(row.principal_id ?? row.principalId),
    tokenHash: String(row.token_hash ?? row.tokenHash),
    label: String(row.label ?? ''),
    createdAt: iso(row.created_at as Raw ?? row.createdAt as Raw)!,
    expiresAt: iso((row.expires_at ?? row.expiresAt ?? null) as Raw),
    revokedAt: iso((row.revoked_at ?? row.revokedAt ?? null) as Raw)
  }
}

function mapCredential(row: Record<string, unknown>): CredentialRow {
  return {
    principalId: String(row.principal_id ?? row.principalId),
    username: String(row.username),
    passwordHash: String(row.password_hash ?? row.passwordHash),
    dkgIdentityAnchor: (row.dkg_identity_anchor ?? row.dkgIdentityAnchor ?? null) as string | null,
    createdAt: iso((row.created_at ?? row.createdAt) as Raw)!,
    updatedAt: iso((row.updated_at ?? row.updatedAt) as Raw)!
  }
}

function createPgIdentityStore(handle: Extract<DbHandle, { dialect: 'postgres' }>): IdentityStore {
  const { pool } = handle
  let credTableReady = false
  const ensureCredTable = async () => {
    if (credTableReady) return
    await pool.query(
      `CREATE TABLE IF NOT EXISTS principal_credentials (
        principal_id TEXT PRIMARY KEY REFERENCES principals(id),
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        dkg_identity_anchor TEXT,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      )`
    )
    credTableReady = true
  }
  const now = () => new Date().toISOString()

  return {
    async getPrincipal(id) {
      const { rows } = await pool.query('SELECT * FROM principals WHERE id = $1', [id])
      return rows[0] ? mapPrincipal(rows[0] as Record<string, unknown>) : null
    },

    async listMemberships(principalId, workspaceId) {
      const { rows } = await pool.query(
        'SELECT * FROM memberships WHERE principal_id = $1 AND workspace_id = $2',
        [principalId, workspaceId]
      )
      return rows.map((row) => mapMembership(row as Record<string, unknown>))
    },

    async listMembershipsForPrincipal(principalId) {
      const { rows } = await pool.query('SELECT * FROM memberships WHERE principal_id = $1', [principalId])
      return rows.map((row) => mapMembership(row as Record<string, unknown>))
    },

    async findToken(tokenHash) {
      const { rows } = await pool.query('SELECT * FROM principal_tokens WHERE token_hash = $1', [tokenHash])
      return rows[0] ? mapToken(rows[0] as Record<string, unknown>) : null
    },

    async getWorkspace(id) {
      const { rows } = await pool.query('SELECT * FROM workspaces WHERE id = $1', [id])
      const row = rows[0]
      if (!row) return null
      return {
        id: String(row.id),
        slug: String(row.slug),
        name: String(row.name),
        createdAt: iso(row.created_at as Raw)!
      }
    },

    async createWorkspace(input) {
      const row: WorkspaceRow = { id: uuidv7(), slug: input.slug, name: input.name, createdAt: now() }
      await pool.query('INSERT INTO workspaces (id, slug, name, created_at) VALUES ($1,$2,$3,$4)', [
        row.id,
        row.slug,
        row.name,
        row.createdAt
      ])
      return row
    },

    async createProject(input) {
      const id = uuidv7()
      await pool.query('INSERT INTO projects (id, workspace_id, slug, name, created_at) VALUES ($1,$2,$3,$4,$5)', [
        id,
        input.workspaceId,
        input.slug,
        input.name,
        now()
      ])
      return { id }
    },

    async createModule(input) {
      const row: ModuleRow = { id: uuidv7(), projectId: input.projectId, slug: input.slug, name: input.name }
      await pool.query(
        'INSERT INTO modules (id, project_id, slug, name, description, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
        [row.id, row.projectId, row.slug, row.name, '', now()]
      )
      return row
    },

    async createPrincipal(input) {
      const row: PrincipalRow = {
        id: uuidv7(),
        kind: input.kind,
        displayName: input.displayName,
        ownerPrincipalId: input.ownerPrincipalId ?? null,
        status: 'active',
        capabilities: input.capabilities ?? []
      }
      await pool.query(
        'INSERT INTO principals (id, kind, display_name, owner_principal_id, status, capabilities_json, created_at) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)',
        [row.id, row.kind, row.displayName, row.ownerPrincipalId, row.status, JSON.stringify(row.capabilities), now()]
      )
      return row
    },

    async createMembership(input) {
      const moduleId = input.moduleId ?? null
      const existing =
        moduleId === null
          ? await pool.query(
              'SELECT id FROM memberships WHERE workspace_id = $1 AND principal_id = $2 AND role = $3 AND module_id IS NULL LIMIT 1',
              [input.workspaceId, input.principalId, input.role]
            )
          : await pool.query(
              'SELECT id FROM memberships WHERE workspace_id = $1 AND principal_id = $2 AND role = $3 AND module_id = $4 LIMIT 1',
              [input.workspaceId, input.principalId, input.role, moduleId]
            )
      if (existing.rows.length > 0) throw new DuplicateMembershipError()

      const row: MembershipRow = {
        id: uuidv7(),
        workspaceId: input.workspaceId,
        principalId: input.principalId,
        role: input.role,
        moduleId
      }
      try {
        await pool.query(
          'INSERT INTO memberships (id, workspace_id, principal_id, role, module_id, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
          [row.id, row.workspaceId, row.principalId, row.role, row.moduleId, now()]
        )
      } catch (error) {
        if (isPgUnique(error)) throw new DuplicateMembershipError()
        throw error
      }
      return row
    },

    async revokePrincipal(id) {
      await pool.query("UPDATE principals SET status = 'revoked' WHERE id = $1", [id])
    },

    async createToken(input) {
      const row: TokenRow = {
        id: uuidv7(),
        principalId: input.principalId,
        tokenHash: input.tokenHash,
        label: input.label ?? '',
        createdAt: now(),
        expiresAt: input.expiresAt ?? null,
        revokedAt: null
      }
      await pool.query(
        'INSERT INTO principal_tokens (id, principal_id, token_hash, label, created_at, expires_at, revoked_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [row.id, row.principalId, row.tokenHash, row.label, row.createdAt, row.expiresAt, row.revokedAt]
      )
      return row
    },

    async revokeToken(id) {
      await pool.query('UPDATE principal_tokens SET revoked_at = $2 WHERE id = $1', [id, now()])
    },

    async listWorkspaces() {
      const { rows } = await pool.query('SELECT * FROM workspaces ORDER BY created_at ASC')
      return rows.map((row) => ({
        id: String(row.id),
        slug: String(row.slug),
        name: String(row.name),
        createdAt: iso(row.created_at as Raw)!
      }))
    },

    async hasAnyWorkspace() {
      const { rows } = await pool.query('SELECT 1 FROM workspaces LIMIT 1')
      return rows.length > 0
    },

    async setCredential(input) {
      await ensureCredTable()
      const ts = new Date().toISOString()
      try {
        await pool.query(
          `INSERT INTO principal_credentials (principal_id, username, password_hash, dkg_identity_anchor, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (principal_id) DO UPDATE SET
             username = EXCLUDED.username,
             password_hash = EXCLUDED.password_hash,
             dkg_identity_anchor = COALESCE(EXCLUDED.dkg_identity_anchor, principal_credentials.dkg_identity_anchor),
             updated_at = EXCLUDED.updated_at`,
          [input.principalId, input.username, input.passwordHash, input.dkgIdentityAnchor ?? null, ts, ts]
        )
      } catch (error) {
        if (isPgUnique(error)) throw new DuplicateUsernameError()
        throw error
      }
      return {
        principalId: input.principalId,
        username: input.username,
        passwordHash: input.passwordHash,
        dkgIdentityAnchor: input.dkgIdentityAnchor ?? null,
        createdAt: ts,
        updatedAt: ts
      }
    },

    async findCredentialByUsername(username) {
      await ensureCredTable()
      const { rows } = await pool.query('SELECT * FROM principal_credentials WHERE username = $1', [username])
      return rows[0] ? mapCredential(rows[0] as Record<string, unknown>) : null
    },

    async findCredentialByPrincipal(principalId) {
      await ensureCredTable()
      const { rows } = await pool.query('SELECT * FROM principal_credentials WHERE principal_id = $1', [principalId])
      return rows[0] ? mapCredential(rows[0] as Record<string, unknown>) : null
    }
  }
}

function createSqliteIdentityStore(handle: Extract<DbHandle, { dialect: 'sqlite' }>): IdentityStore {
  const { raw } = handle
  const now = () => new Date().toISOString()
  let credTableReady = false
  const ensureCredTable = () => {
    if (credTableReady) return
    raw.exec(
      `CREATE TABLE IF NOT EXISTS principal_credentials (
        principal_id TEXT PRIMARY KEY REFERENCES principals(id),
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        dkg_identity_anchor TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`
    )
    credTableReady = true
  }

  return {
    async getPrincipal(id) {
      const row = raw.prepare('SELECT * FROM principals WHERE id = ?').get(id)
      return row ? mapPrincipal(row as Record<string, unknown>) : null
    },

    async listMemberships(principalId, workspaceId) {
      const rows = raw
        .prepare('SELECT * FROM memberships WHERE principal_id = ? AND workspace_id = ?')
        .all(principalId, workspaceId)
      return rows.map((row) => mapMembership(row as Record<string, unknown>))
    },

    async listMembershipsForPrincipal(principalId) {
      const rows = raw.prepare('SELECT * FROM memberships WHERE principal_id = ?').all(principalId)
      return rows.map((row) => mapMembership(row as Record<string, unknown>))
    },

    async findToken(tokenHash) {
      const row = raw.prepare('SELECT * FROM principal_tokens WHERE token_hash = ?').get(tokenHash)
      return row ? mapToken(row as Record<string, unknown>) : null
    },

    async getWorkspace(id) {
      const row = raw.prepare('SELECT * FROM workspaces WHERE id = ?').get(id) as Record<string, unknown> | undefined
      if (!row) return null
      return {
        id: String(row.id),
        slug: String(row.slug),
        name: String(row.name),
        createdAt: iso(row.created_at as Raw)!
      }
    },

    async createWorkspace(input) {
      const row: WorkspaceRow = { id: uuidv7(), slug: input.slug, name: input.name, createdAt: now() }
      raw
        .prepare('INSERT INTO workspaces (id, slug, name, created_at) VALUES (?,?,?,?)')
        .run(row.id, row.slug, row.name, row.createdAt)
      return row
    },

    async createProject(input) {
      const id = uuidv7()
      raw
        .prepare('INSERT INTO projects (id, workspace_id, slug, name, created_at) VALUES (?,?,?,?,?)')
        .run(id, input.workspaceId, input.slug, input.name, now())
      return { id }
    },

    async createModule(input) {
      const row: ModuleRow = { id: uuidv7(), projectId: input.projectId, slug: input.slug, name: input.name }
      raw
        .prepare('INSERT INTO modules (id, project_id, slug, name, description, created_at) VALUES (?,?,?,?,?,?)')
        .run(row.id, row.projectId, row.slug, row.name, '', now())
      return row
    },

    async createPrincipal(input) {
      const row: PrincipalRow = {
        id: uuidv7(),
        kind: input.kind,
        displayName: input.displayName,
        ownerPrincipalId: input.ownerPrincipalId ?? null,
        status: 'active',
        capabilities: input.capabilities ?? []
      }
      raw
        .prepare(
          'INSERT INTO principals (id, kind, display_name, owner_principal_id, status, capabilities_json, created_at) VALUES (?,?,?,?,?,?,?)'
        )
        .run(row.id, row.kind, row.displayName, row.ownerPrincipalId, row.status, JSON.stringify(row.capabilities), now())
      return row
    },

    async createMembership(input) {
      const moduleId = input.moduleId ?? null
      const existing =
        moduleId === null
          ? raw
              .prepare(
                'SELECT id FROM memberships WHERE workspace_id = ? AND principal_id = ? AND role = ? AND module_id IS NULL LIMIT 1'
              )
              .get(input.workspaceId, input.principalId, input.role)
          : raw
              .prepare(
                'SELECT id FROM memberships WHERE workspace_id = ? AND principal_id = ? AND role = ? AND module_id = ? LIMIT 1'
              )
              .get(input.workspaceId, input.principalId, input.role, moduleId)
      if (existing) throw new DuplicateMembershipError()

      const row: MembershipRow = {
        id: uuidv7(),
        workspaceId: input.workspaceId,
        principalId: input.principalId,
        role: input.role,
        moduleId
      }
      try {
        raw
          .prepare(
            'INSERT INTO memberships (id, workspace_id, principal_id, role, module_id, created_at) VALUES (?,?,?,?,?,?)'
          )
          .run(row.id, row.workspaceId, row.principalId, row.role, row.moduleId, now())
      } catch (error) {
        if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
          throw new DuplicateMembershipError()
        }
        throw error
      }
      return row
    },

    async revokePrincipal(id) {
      raw.prepare("UPDATE principals SET status = 'revoked' WHERE id = ?").run(id)
    },

    async createToken(input) {
      const row: TokenRow = {
        id: uuidv7(),
        principalId: input.principalId,
        tokenHash: input.tokenHash,
        label: input.label ?? '',
        createdAt: now(),
        expiresAt: input.expiresAt ?? null,
        revokedAt: null
      }
      raw
        .prepare(
          'INSERT INTO principal_tokens (id, principal_id, token_hash, label, created_at, expires_at, revoked_at) VALUES (?,?,?,?,?,?,?)'
        )
        .run(row.id, row.principalId, row.tokenHash, row.label, row.createdAt, row.expiresAt, row.revokedAt)
      return row
    },

    async revokeToken(id) {
      raw.prepare('UPDATE principal_tokens SET revoked_at = ? WHERE id = ?').run(now(), id)
    },

    async listWorkspaces() {
      const rows = raw.prepare('SELECT * FROM workspaces ORDER BY created_at ASC').all() as Array<Record<string, unknown>>
      return rows.map((row) => ({
        id: String(row.id),
        slug: String(row.slug),
        name: String(row.name),
        createdAt: iso(row.created_at as Raw)!
      }))
    },

    async hasAnyWorkspace() {
      const row = raw.prepare('SELECT 1 FROM workspaces LIMIT 1').get()
      return row !== undefined
    },

    async setCredential(input) {
      ensureCredTable()
      const ts = now()
      try {
        raw
          .prepare(
            `INSERT INTO principal_credentials (principal_id, username, password_hash, dkg_identity_anchor, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(principal_id) DO UPDATE SET
               username = excluded.username,
               password_hash = excluded.password_hash,
               dkg_identity_anchor = COALESCE(excluded.dkg_identity_anchor, principal_credentials.dkg_identity_anchor),
               updated_at = excluded.updated_at`
          )
          .run(input.principalId, input.username, input.passwordHash, input.dkgIdentityAnchor ?? null, ts, ts)
      } catch (error) {
        if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
          throw new DuplicateUsernameError()
        }
        throw error
      }
      return {
        principalId: input.principalId,
        username: input.username,
        passwordHash: input.passwordHash,
        dkgIdentityAnchor: input.dkgIdentityAnchor ?? null,
        createdAt: ts,
        updatedAt: ts
      }
    },

    async findCredentialByUsername(username) {
      ensureCredTable()
      const row = raw.prepare('SELECT * FROM principal_credentials WHERE username = ?').get(username)
      return row ? mapCredential(row as Record<string, unknown>) : null
    },

    async findCredentialByPrincipal(principalId) {
      ensureCredTable()
      const row = raw.prepare('SELECT * FROM principal_credentials WHERE principal_id = ?').get(principalId)
      return row ? mapCredential(row as Record<string, unknown>) : null
    }
  }
}

export function createIdentityStore(handle: DbHandle): IdentityStore {
  return handle.dialect === 'sqlite' ? createSqliteIdentityStore(handle) : createPgIdentityStore(handle)
}
