// SPDX-License-Identifier: GPL-3.0-or-later
import { uuidv7 } from '@opendkg/core'
import type { DbHandle } from '../client.js'
import type { ModuleRow, Role, WorkspaceRow } from './identity.js'

export interface ProjectRow {
  id: string
  workspaceId: string
  slug: string
  name: string
  createdAt: string
}

export interface MemberRow {
  membershipId: string
  principalId: string
  displayName: string
  kind: 'human' | 'agent' | 'system'
  role: Role
  moduleId: string | null
}

export interface InvitationRow {
  id: string
  workspaceId: string
  role: Role
  moduleId: string | null
  tokenHash: string
  label: string
  createdBy: string
  createdAt: string
  expiresAt: string
  acceptedAt: string | null
  acceptedBy: string | null
  revokedAt: string | null
}

export interface AgentRow {
  id: string
  displayName: string
  ownerPrincipalId: string | null
  status: 'active' | 'suspended' | 'revoked'
  capabilities: string[]
  role: Role
}

export interface ModuleSummaryRow {
  moduleId: string
  workspaceId: string
  summary: string
  completedInterfaces: string[]
  activeBlockers: string[]
  specChanges: string[]
  updatedBy: string
  updatedAt: string
}

export interface ModuleSubscriptionRow {
  id: string
  workspaceId: string
  upstreamModuleId: string
  downstreamModuleId: string
  createdBy: string
  createdAt: string
}

export type PublicInvitationRow = Omit<InvitationRow, 'tokenHash'>

export interface TeamStore {
  listWorkspacesForPrincipal(principalId: string): Promise<WorkspaceRow[]>
  getProject(id: string): Promise<ProjectRow | null>
  listProjects(workspaceId: string): Promise<ProjectRow[]>
  getModule(id: string): Promise<ModuleRow | null>
  listModules(projectId: string): Promise<ModuleRow[]>
  listModulesForWorkspace(workspaceId: string): Promise<ModuleRow[]>
  listMembers(workspaceId: string): Promise<MemberRow[]>
  listAgents(workspaceId: string): Promise<AgentRow[]>
  removeMembership(workspaceId: string, membershipId: string): Promise<boolean>
  createInvitation(input: {
    workspaceId: string
    role: Role
    moduleId?: string | null
    tokenHash: string
    label?: string
    createdBy: string
    expiresAt: string
  }): Promise<InvitationRow>
  listInvitations(workspaceId: string): Promise<PublicInvitationRow[]>
  revokeInvitation(workspaceId: string, invitationId: string): Promise<boolean>
  findInvitation(tokenHash: string): Promise<InvitationRow | null>
  acceptInvitation(id: string, principalId: string): Promise<InvitationRow | null>
  getSummary(moduleId: string): Promise<ModuleSummaryRow | null>
  upsertSummary(input: {
    moduleId: string
    workspaceId: string
    summary: string
    completedInterfaces?: string[]
    activeBlockers?: string[]
    specChanges?: string[]
    updatedBy: string
  }): Promise<ModuleSummaryRow>
  listSummaries(workspaceId: string): Promise<ModuleSummaryRow[]>
  subscribeModule(input: {
    workspaceId: string
    upstreamModuleId: string
    downstreamModuleId: string
    createdBy: string
  }): Promise<ModuleSubscriptionRow>
  unsubscribeModule(workspaceId: string, upstreamModuleId: string, downstreamModuleId: string): Promise<boolean>
  listModuleSubscriptions(workspaceId: string): Promise<ModuleSubscriptionRow[]>
  listDownstreamModules(upstreamModuleId: string): Promise<string[]>
}

type Raw = string | Date | null

function iso(value: Raw): string | null {
  if (value === null) return null
  if (value instanceof Date) return value.toISOString()
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString()
}

const mapProject = (row: Record<string, unknown>): ProjectRow => ({
  id: String(row.id),
  workspaceId: String(row.workspace_id ?? row.workspaceId),
  slug: String(row.slug),
  name: String(row.name),
  createdAt: iso(row.created_at as Raw ?? row.createdAt as Raw)!
})

const mapModule = (row: Record<string, unknown>): ModuleRow => ({
  id: String(row.id),
  projectId: String(row.project_id ?? row.projectId),
  slug: String(row.slug),
  name: String(row.name)
})

const mapMember = (row: Record<string, unknown>): MemberRow => ({
  membershipId: String(row.membership_id ?? row.membershipId),
  principalId: String(row.principal_id ?? row.principalId),
  displayName: String(row.display_name ?? row.displayName),
  kind: (row.kind ?? 'human') as MemberRow['kind'],
  role: row.role as Role,
  moduleId: (row.module_id ?? row.moduleId ?? null) as string | null
})

const mapInvitation = (row: Record<string, unknown>): InvitationRow => ({
  id: String(row.id),
  workspaceId: String(row.workspace_id ?? row.workspaceId),
  role: row.role as Role,
  moduleId: (row.module_id ?? row.moduleId ?? null) as string | null,
  tokenHash: String(row.token_hash ?? row.tokenHash),
  label: String(row.label ?? ''),
  createdBy: String(row.created_by ?? row.createdBy),
  createdAt: iso(row.created_at as Raw ?? row.createdAt as Raw)!,
  expiresAt: iso(row.expires_at as Raw ?? row.expiresAt as Raw)!,
  acceptedAt: iso((row.accepted_at ?? row.acceptedAt ?? null) as Raw),
  acceptedBy: (row.accepted_by ?? row.acceptedBy ?? null) as string | null,
  revokedAt: iso((row.revoked_at ?? row.revokedAt ?? null) as Raw)
})

function parseStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String)
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown
      return Array.isArray(parsed) ? parsed.map(String) : []
    } catch {
      return []
    }
  }
  return []
}

const mapPublicInvitation = (row: Record<string, unknown>): PublicInvitationRow => {
  const full = mapInvitation(row)
  return {
    id: full.id,
    workspaceId: full.workspaceId,
    role: full.role,
    moduleId: full.moduleId,
    label: full.label,
    createdBy: full.createdBy,
    createdAt: full.createdAt,
    expiresAt: full.expiresAt,
    acceptedAt: full.acceptedAt,
    acceptedBy: full.acceptedBy,
    revokedAt: full.revokedAt
  }
}

const mapSummary = (row: Record<string, unknown>): ModuleSummaryRow => ({
  moduleId: String(row.module_id ?? row.moduleId),
  workspaceId: String(row.workspace_id ?? row.workspaceId),
  summary: String(row.summary),
  completedInterfaces: parseStringList(row.completed_interfaces_json ?? row.completedInterfacesJson),
  activeBlockers: parseStringList(row.active_blockers_json ?? row.activeBlockersJson),
  specChanges: parseStringList(row.spec_changes_json ?? row.specChangesJson),
  updatedBy: String(row.updated_by ?? row.updatedBy),
  updatedAt: iso(row.updated_at as Raw ?? row.updatedAt as Raw)!
})

const mapSubscription = (row: Record<string, unknown>): ModuleSubscriptionRow => ({
  id: String(row.id),
  workspaceId: String(row.workspace_id ?? row.workspaceId),
  upstreamModuleId: String(row.upstream_module_id ?? row.upstreamModuleId),
  downstreamModuleId: String(row.downstream_module_id ?? row.downstreamModuleId),
  createdBy: String(row.created_by ?? row.createdBy),
  createdAt: iso(row.created_at as Raw ?? row.createdAt as Raw)!
})

function createPgTeamStore(handle: Extract<DbHandle, { dialect: 'postgres' }>): TeamStore {
  const { pool } = handle

  return {
    async listWorkspacesForPrincipal(principalId) {
      const { rows } = await pool.query(
        `SELECT DISTINCT w.* FROM workspaces w
           JOIN memberships m ON m.workspace_id = w.id
          WHERE m.principal_id = $1
          ORDER BY w.name`,
        [principalId]
      )
      return rows.map((row) => ({
        id: String(row.id),
        slug: String(row.slug),
        name: String(row.name),
        createdAt: iso(row.created_at as Raw)!
      }))
    },

    async getProject(id) {
      const { rows } = await pool.query('SELECT * FROM projects WHERE id = $1', [id])
      return rows[0] ? mapProject(rows[0] as Record<string, unknown>) : null
    },

    async listProjects(workspaceId) {
      const { rows } = await pool.query('SELECT * FROM projects WHERE workspace_id = $1 ORDER BY name', [
        workspaceId
      ])
      return rows.map((row) => mapProject(row as Record<string, unknown>))
    },

    async getModule(id) {
      const { rows } = await pool.query('SELECT * FROM modules WHERE id = $1', [id])
      return rows[0] ? mapModule(rows[0] as Record<string, unknown>) : null
    },

    async listModules(projectId) {
      const { rows } = await pool.query('SELECT * FROM modules WHERE project_id = $1 ORDER BY name', [
        projectId
      ])
      return rows.map((row) => mapModule(row as Record<string, unknown>))
    },

    async listModulesForWorkspace(workspaceId) {
      const { rows } = await pool.query(
        `SELECT m.* FROM modules m JOIN projects p ON p.id = m.project_id
          WHERE p.workspace_id = $1 ORDER BY m.name`,
        [workspaceId]
      )
      return rows.map((row) => mapModule(row as Record<string, unknown>))
    },

    async listMembers(workspaceId) {
      const { rows } = await pool.query(
        `SELECT m.id AS membership_id, m.principal_id, m.role, m.module_id, p.display_name, p.kind
           FROM memberships m JOIN principals p ON p.id = m.principal_id
          WHERE m.workspace_id = $1 ORDER BY p.display_name`,
        [workspaceId]
      )
      return rows.map((row) => mapMember(row as Record<string, unknown>))
    },

    async listAgents(workspaceId) {
      const { rows } = await pool.query(
        `SELECT DISTINCT p.id, p.display_name, p.owner_principal_id, p.status, p.capabilities_json, m.role
           FROM principals p JOIN memberships m ON m.principal_id = p.id
          WHERE m.workspace_id = $1 AND p.kind = 'agent'
          ORDER BY p.display_name`,
        [workspaceId]
      )
      return rows.map((row) => ({
        id: String(row.id),
        displayName: String(row.display_name),
        ownerPrincipalId: (row.owner_principal_id ?? null) as string | null,
        status: row.status as AgentRow['status'],
        capabilities: Array.isArray(row.capabilities_json)
          ? (row.capabilities_json as string[])
          : (JSON.parse(String(row.capabilities_json ?? '[]')) as string[]),
        role: row.role as Role
      }))
    },

    async removeMembership(workspaceId, membershipId) {
      const { rowCount } = await pool.query('DELETE FROM memberships WHERE id = $1 AND workspace_id = $2', [
        membershipId,
        workspaceId
      ])
      return (rowCount ?? 0) > 0
    },

    async createInvitation(input) {
      const row: InvitationRow = {
        id: uuidv7(),
        workspaceId: input.workspaceId,
        role: input.role,
        moduleId: input.moduleId ?? null,
        tokenHash: input.tokenHash,
        label: input.label ?? '',
        createdBy: input.createdBy,
        createdAt: new Date().toISOString(),
        expiresAt: input.expiresAt,
        acceptedAt: null,
        acceptedBy: null,
        revokedAt: null
      }
      await pool.query(
        `INSERT INTO invitations (id, workspace_id, role, module_id, token_hash, label, created_by, created_at, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [row.id, row.workspaceId, row.role, row.moduleId, row.tokenHash, row.label, row.createdBy, row.createdAt, row.expiresAt]
      )
      return row
    },

    async listInvitations(workspaceId) {
      const { rows } = await pool.query(
        `SELECT id, workspace_id, role, module_id, label, created_by, created_at, expires_at, accepted_at, accepted_by, revoked_at
           FROM invitations WHERE workspace_id = $1 ORDER BY created_at DESC`,
        [workspaceId]
      )
      return rows.map((row) => mapPublicInvitation(row as Record<string, unknown>))
    },

    async revokeInvitation(workspaceId, invitationId) {
      const { rowCount } = await pool.query(
        `UPDATE invitations SET revoked_at = $1
          WHERE id = $2 AND workspace_id = $3 AND revoked_at IS NULL AND accepted_at IS NULL`,
        [new Date().toISOString(), invitationId, workspaceId]
      )
      return (rowCount ?? 0) > 0
    },

    async findInvitation(tokenHash) {
      const { rows } = await pool.query('SELECT * FROM invitations WHERE token_hash = $1', [tokenHash])
      return rows[0] ? mapInvitation(rows[0] as Record<string, unknown>) : null
    },

    async acceptInvitation(id, principalId) {
      const now = new Date().toISOString()
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const { rows } = await client.query(
          `UPDATE invitations
              SET accepted_at = $1, accepted_by = $2
            WHERE id = $3
              AND accepted_at IS NULL
              AND revoked_at IS NULL
              AND expires_at > $1
          RETURNING *`,
          [now, principalId, id]
        )
        const claimed = rows[0]
        if (!claimed) {
          await client.query('ROLLBACK')
          return null
        }

        const invitation = mapInvitation(claimed as Record<string, unknown>)
        const existing =
          invitation.moduleId === null
            ? await client.query(
                'SELECT id FROM memberships WHERE workspace_id = $1 AND principal_id = $2 AND role = $3 AND module_id IS NULL LIMIT 1',
                [invitation.workspaceId, principalId, invitation.role]
              )
            : await client.query(
                'SELECT id FROM memberships WHERE workspace_id = $1 AND principal_id = $2 AND role = $3 AND module_id = $4 LIMIT 1',
                [invitation.workspaceId, principalId, invitation.role, invitation.moduleId]
              )
        if (existing.rows.length === 0) {
          await client.query(
            `INSERT INTO memberships (id, workspace_id, principal_id, role, module_id, created_at)
             VALUES ($1,$2,$3,$4,$5,$6)
             ON CONFLICT DO NOTHING`,
            [uuidv7(), invitation.workspaceId, principalId, invitation.role, invitation.moduleId, now]
          )
        }
        await client.query('COMMIT')
        return invitation
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    },

    async getSummary(moduleId) {
      const { rows } = await pool.query('SELECT * FROM module_summaries WHERE module_id = $1', [moduleId])
      return rows[0] ? mapSummary(rows[0] as Record<string, unknown>) : null
    },

    async upsertSummary(input) {
      const row: ModuleSummaryRow = {
        moduleId: input.moduleId,
        workspaceId: input.workspaceId,
        summary: input.summary,
        completedInterfaces: input.completedInterfaces ?? [],
        activeBlockers: input.activeBlockers ?? [],
        specChanges: input.specChanges ?? [],
        updatedBy: input.updatedBy,
        updatedAt: new Date().toISOString()
      }
      await pool.query(
        `INSERT INTO module_summaries (
           module_id, workspace_id, summary, completed_interfaces_json, active_blockers_json, spec_changes_json, updated_by, updated_at
         )
         VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb,$7,$8)
         ON CONFLICT (module_id) DO UPDATE SET
           summary = EXCLUDED.summary,
           completed_interfaces_json = EXCLUDED.completed_interfaces_json,
           active_blockers_json = EXCLUDED.active_blockers_json,
           spec_changes_json = EXCLUDED.spec_changes_json,
           updated_by = EXCLUDED.updated_by,
           updated_at = EXCLUDED.updated_at`,
        [
          row.moduleId,
          row.workspaceId,
          row.summary,
          JSON.stringify(row.completedInterfaces),
          JSON.stringify(row.activeBlockers),
          JSON.stringify(row.specChanges),
          row.updatedBy,
          row.updatedAt
        ]
      )
      return row
    },

    async listSummaries(workspaceId) {
      const { rows } = await pool.query('SELECT * FROM module_summaries WHERE workspace_id = $1', [
        workspaceId
      ])
      return rows.map((row) => mapSummary(row as Record<string, unknown>))
    },

    async subscribeModule(input) {
      const row: ModuleSubscriptionRow = {
        id: uuidv7(),
        workspaceId: input.workspaceId,
        upstreamModuleId: input.upstreamModuleId,
        downstreamModuleId: input.downstreamModuleId,
        createdBy: input.createdBy,
        createdAt: new Date().toISOString()
      }
      await pool.query(
        `INSERT INTO module_subscriptions (id, workspace_id, upstream_module_id, downstream_module_id, created_by, created_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (upstream_module_id, downstream_module_id) DO NOTHING`,
        [row.id, row.workspaceId, row.upstreamModuleId, row.downstreamModuleId, row.createdBy, row.createdAt]
      )
      const { rows } = await pool.query(
        'SELECT * FROM module_subscriptions WHERE upstream_module_id = $1 AND downstream_module_id = $2',
        [input.upstreamModuleId, input.downstreamModuleId]
      )
      return mapSubscription(rows[0] as Record<string, unknown>)
    },

    async unsubscribeModule(workspaceId, upstreamModuleId, downstreamModuleId) {
      const { rowCount } = await pool.query(
        `DELETE FROM module_subscriptions
          WHERE workspace_id = $1 AND upstream_module_id = $2 AND downstream_module_id = $3`,
        [workspaceId, upstreamModuleId, downstreamModuleId]
      )
      return (rowCount ?? 0) > 0
    },

    async listModuleSubscriptions(workspaceId) {
      const { rows } = await pool.query(
        'SELECT * FROM module_subscriptions WHERE workspace_id = $1 ORDER BY created_at ASC',
        [workspaceId]
      )
      return rows.map((row) => mapSubscription(row as Record<string, unknown>))
    },

    async listDownstreamModules(upstreamModuleId) {
      const { rows } = await pool.query<{ downstream_module_id: string }>(
        'SELECT downstream_module_id FROM module_subscriptions WHERE upstream_module_id = $1',
        [upstreamModuleId]
      )
      return rows.map((r) => r.downstream_module_id)
    }
  }
}

function createSqliteTeamStore(handle: Extract<DbHandle, { dialect: 'sqlite' }>): TeamStore {
  const { raw } = handle
  const all = (sql: string, ...params: unknown[]) => raw.prepare(sql).all(...params) as Record<string, unknown>[]

  return {
    async listWorkspacesForPrincipal(principalId) {
      return all(
        `SELECT DISTINCT w.* FROM workspaces w
           JOIN memberships m ON m.workspace_id = w.id
          WHERE m.principal_id = ?
          ORDER BY w.name`,
        principalId
      ).map((row) => ({
        id: String(row.id),
        slug: String(row.slug),
        name: String(row.name),
        createdAt: iso(row.created_at as Raw)!
      }))
    },

    async getProject(id) {
      const row = raw.prepare('SELECT * FROM projects WHERE id = ?').get(id)
      return row ? mapProject(row as Record<string, unknown>) : null
    },

    async listProjects(workspaceId) {
      return all('SELECT * FROM projects WHERE workspace_id = ? ORDER BY name', workspaceId).map(mapProject)
    },

    async getModule(id) {
      const row = raw.prepare('SELECT * FROM modules WHERE id = ?').get(id)
      return row ? mapModule(row as Record<string, unknown>) : null
    },

    async listModules(projectId) {
      return all('SELECT * FROM modules WHERE project_id = ? ORDER BY name', projectId).map(mapModule)
    },

    async listModulesForWorkspace(workspaceId) {
      return all(
        `SELECT m.* FROM modules m JOIN projects p ON p.id = m.project_id
          WHERE p.workspace_id = ? ORDER BY m.name`,
        workspaceId
      ).map(mapModule)
    },

    async listMembers(workspaceId) {
      return all(
        `SELECT m.id AS membership_id, m.principal_id, m.role, m.module_id, p.display_name, p.kind
           FROM memberships m JOIN principals p ON p.id = m.principal_id
          WHERE m.workspace_id = ? ORDER BY p.display_name`,
        workspaceId
      ).map(mapMember)
    },

    async listAgents(workspaceId) {
      const rows = all(
        `SELECT DISTINCT p.id, p.display_name, p.owner_principal_id, p.status, p.capabilities_json, m.role
            FROM principals p JOIN memberships m ON m.principal_id = p.id
           WHERE m.workspace_id = ? AND p.kind = 'agent'
           ORDER BY p.display_name`,
        workspaceId
      )
      return rows.map((row) => ({
        id: String(row.id),
        displayName: String(row.display_name),
        ownerPrincipalId: (row.owner_principal_id ?? null) as string | null,
        status: row.status as AgentRow['status'],
        capabilities: JSON.parse(String(row.capabilities_json ?? '[]')) as string[],
        role: row.role as Role
      }))
    },

    async removeMembership(workspaceId, membershipId) {
      const info = raw.prepare('DELETE FROM memberships WHERE id = ? AND workspace_id = ?').run(membershipId, workspaceId)
      return info.changes > 0
    },

    async createInvitation(input) {
      const row: InvitationRow = {
        id: uuidv7(),
        workspaceId: input.workspaceId,
        role: input.role,
        moduleId: input.moduleId ?? null,
        tokenHash: input.tokenHash,
        label: input.label ?? '',
        createdBy: input.createdBy,
        createdAt: new Date().toISOString(),
        expiresAt: input.expiresAt,
        acceptedAt: null,
        acceptedBy: null,
        revokedAt: null
      }
      raw
        .prepare(
          `INSERT INTO invitations (id, workspace_id, role, module_id, token_hash, label, created_by, created_at, expires_at)
           VALUES (?,?,?,?,?,?,?,?,?)`
        )
        .run(row.id, row.workspaceId, row.role, row.moduleId, row.tokenHash, row.label, row.createdBy, row.createdAt, row.expiresAt)
      return row
    },

    async listInvitations(workspaceId) {
      return all(
        `SELECT id, workspace_id, role, module_id, label, created_by, created_at, expires_at, accepted_at, accepted_by, revoked_at
           FROM invitations WHERE workspace_id = ? ORDER BY created_at DESC`,
        workspaceId
      ).map(mapPublicInvitation)
    },

    async revokeInvitation(workspaceId, invitationId) {
      const info = raw
        .prepare(
          `UPDATE invitations SET revoked_at = ?
            WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL AND accepted_at IS NULL`
        )
        .run(new Date().toISOString(), invitationId, workspaceId)
      return info.changes > 0
    },

    async findInvitation(tokenHash) {
      const row = raw.prepare('SELECT * FROM invitations WHERE token_hash = ?').get(tokenHash)
      return row ? mapInvitation(row as Record<string, unknown>) : null
    },

    async acceptInvitation(id, principalId) {
      const now = new Date().toISOString()
      const claim = raw.transaction(() => {
        const info = raw
          .prepare(
            `UPDATE invitations
                SET accepted_at = ?, accepted_by = ?
              WHERE id = ?
                AND accepted_at IS NULL
                AND revoked_at IS NULL
                AND expires_at > ?`
          )
          .run(now, principalId, id, now)
        if (info.changes !== 1) return null

        const row = raw.prepare('SELECT * FROM invitations WHERE id = ?').get(id) as Record<string, unknown>
        const invitation = mapInvitation(row)
        const existing =
          invitation.moduleId === null
            ? raw
                .prepare(
                  'SELECT id FROM memberships WHERE workspace_id = ? AND principal_id = ? AND role = ? AND module_id IS NULL LIMIT 1'
                )
                .get(invitation.workspaceId, principalId, invitation.role)
            : raw
                .prepare(
                  'SELECT id FROM memberships WHERE workspace_id = ? AND principal_id = ? AND role = ? AND module_id = ? LIMIT 1'
                )
                .get(invitation.workspaceId, principalId, invitation.role, invitation.moduleId)
        if (!existing) {
          raw
            .prepare(
              'INSERT INTO memberships (id, workspace_id, principal_id, role, module_id, created_at) VALUES (?,?,?,?,?,?)'
            )
            .run(uuidv7(), invitation.workspaceId, principalId, invitation.role, invitation.moduleId, now)
        }
        return invitation
      })
      return claim()
    },

    async getSummary(moduleId) {
      const row = raw.prepare('SELECT * FROM module_summaries WHERE module_id = ?').get(moduleId)
      return row ? mapSummary(row as Record<string, unknown>) : null
    },

    async upsertSummary(input) {
      const row: ModuleSummaryRow = {
        moduleId: input.moduleId,
        workspaceId: input.workspaceId,
        summary: input.summary,
        completedInterfaces: input.completedInterfaces ?? [],
        activeBlockers: input.activeBlockers ?? [],
        specChanges: input.specChanges ?? [],
        updatedBy: input.updatedBy,
        updatedAt: new Date().toISOString()
      }
      raw
        .prepare(
          `INSERT INTO module_summaries (
             module_id, workspace_id, summary, completed_interfaces_json, active_blockers_json, spec_changes_json, updated_by, updated_at
           )
           VALUES (?,?,?,?,?,?,?,?)
           ON CONFLICT (module_id) DO UPDATE SET
             summary = excluded.summary,
             completed_interfaces_json = excluded.completed_interfaces_json,
             active_blockers_json = excluded.active_blockers_json,
             spec_changes_json = excluded.spec_changes_json,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at`
        )
        .run(
          row.moduleId,
          row.workspaceId,
          row.summary,
          JSON.stringify(row.completedInterfaces),
          JSON.stringify(row.activeBlockers),
          JSON.stringify(row.specChanges),
          row.updatedBy,
          row.updatedAt
        )
      return row
    },

    async listSummaries(workspaceId) {
      return all('SELECT * FROM module_summaries WHERE workspace_id = ?', workspaceId).map(mapSummary)
    },

    async subscribeModule(input) {
      const row: ModuleSubscriptionRow = {
        id: uuidv7(),
        workspaceId: input.workspaceId,
        upstreamModuleId: input.upstreamModuleId,
        downstreamModuleId: input.downstreamModuleId,
        createdBy: input.createdBy,
        createdAt: new Date().toISOString()
      }
      raw
        .prepare(
          `INSERT INTO module_subscriptions (id, workspace_id, upstream_module_id, downstream_module_id, created_by, created_at)
           VALUES (?,?,?,?,?,?)
           ON CONFLICT (upstream_module_id, downstream_module_id) DO NOTHING`
        )
        .run(row.id, row.workspaceId, row.upstreamModuleId, row.downstreamModuleId, row.createdBy, row.createdAt)
      const saved = raw
        .prepare('SELECT * FROM module_subscriptions WHERE upstream_module_id = ? AND downstream_module_id = ?')
        .get(input.upstreamModuleId, input.downstreamModuleId)
      return mapSubscription(saved as Record<string, unknown>)
    },

    async unsubscribeModule(workspaceId, upstreamModuleId, downstreamModuleId) {
      const info = raw
        .prepare(
          `DELETE FROM module_subscriptions
            WHERE workspace_id = ? AND upstream_module_id = ? AND downstream_module_id = ?`
        )
        .run(workspaceId, upstreamModuleId, downstreamModuleId)
      return info.changes > 0
    },

    async listModuleSubscriptions(workspaceId) {
      return all('SELECT * FROM module_subscriptions WHERE workspace_id = ? ORDER BY created_at ASC', workspaceId).map(
        mapSubscription
      )
    },

    async listDownstreamModules(upstreamModuleId) {
      return all('SELECT downstream_module_id FROM module_subscriptions WHERE upstream_module_id = ?', upstreamModuleId).map(
        (row) => String(row.downstream_module_id)
      )
    }
  }
}

export function createTeamStore(handle: DbHandle): TeamStore {
  return handle.dialect === 'sqlite' ? createSqliteTeamStore(handle) : createPgTeamStore(handle)
}
