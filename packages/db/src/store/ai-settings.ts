// SPDX-License-Identifier: GPL-3.0-or-later
import { uuidv7 } from '@opendkg/core'
import type { DbHandle } from '../client.js'
import { normalizeTimestamp } from './contract.js'

export const LLM_EGRESS_POLICIES = ['local_only', 'byok_approved', 'disabled'] as const
export type LlmEgressPolicy = (typeof LLM_EGRESS_POLICIES)[number]
export const BYOK_PROVIDERS = ['openai', 'anthropic', 'gemini'] as const
export type ByokProvider = (typeof BYOK_PROVIDERS)[number]

/** Workspace owner id used for the workspace-shared BYOK key. */
export const WORKSPACE_SHARED_OWNER = ''

export interface WorkspaceAiSettings {
  workspaceId: string
  llmEgressPolicy: LlmEgressPolicy
  /** Set only while the policy is `byok_approved` and a human recorded consent to external transmission. */
  consentRecordedAt: string | null
  consentBy: string | null
  updatedBy: string
  updatedAt: string
}

export interface ModuleAiSettings {
  moduleId: string
  llmEgressPolicy: LlmEgressPolicy
  updatedBy: string
  updatedAt: string
}

/** Public metadata of a stored key. The ciphertext is only returned by `getByokSecret`. */
export interface ByokKeyMeta {
  id: string
  workspaceId: string
  /** `''` = workspace-shared. */
  ownerPrincipalId: string
  provider: ByokProvider
  model: string | null
  baseUrl: string | null
  createdBy: string
  createdAt: string
  updatedAt: string
}

export interface ByokKeySecret extends ByokKeyMeta {
  ciphertext: string
}

export interface AiSettingsStore {
  getWorkspaceSettings(workspaceId: string): Promise<WorkspaceAiSettings | null>
  /** Policy changes reset consent unless the new policy is `byok_approved` and `recordConsent` is true. */
  setWorkspaceSettings(input: {
    workspaceId: string
    llmEgressPolicy: LlmEgressPolicy
    recordConsent: boolean
    updatedBy: string
  }): Promise<WorkspaceAiSettings>
  getModuleSettings(moduleId: string): Promise<ModuleAiSettings | null>
  setModuleSettings(input: {
    moduleId: string
    llmEgressPolicy: LlmEgressPolicy
    updatedBy: string
  }): Promise<ModuleAiSettings>
  clearModuleSettings(moduleId: string): Promise<boolean>

  putByokKey(input: {
    workspaceId: string
    ownerPrincipalId: string
    provider: ByokProvider
    model: string | null
    baseUrl: string | null
    ciphertext: string
    createdBy: string
  }): Promise<ByokKeyMeta>
  getByokMeta(workspaceId: string, ownerPrincipalId: string): Promise<ByokKeyMeta | null>
  /** Only exact `(workspaceId, ownerPrincipalId)` matches; there is no cross-workspace lookup. */
  getByokSecret(workspaceId: string, ownerPrincipalId: string): Promise<ByokKeySecret | null>
  deleteByokKey(workspaceId: string, ownerPrincipalId: string): Promise<boolean>
}

type Row = Record<string, unknown>

interface Executor {
  all(sql: string, params: unknown[]): Promise<Row[]>
  run(sql: string, params: unknown[]): Promise<number>
}

function createExecutor(handle: DbHandle): Executor {
  if (handle.dialect === 'sqlite') {
    return {
      async all(sql, params) {
        return handle.raw.prepare(sql).all(...params) as Row[]
      },
      async run(sql, params) {
        return handle.raw.prepare(sql).run(...params).changes
      }
    }
  }
  const toPg = (sql: string) => {
    let n = 0
    return sql.replace(/\?/g, () => `$${(n += 1)}`)
  }
  return {
    async all(sql, params) {
      const { rows } = await handle.pool.query(toPg(sql), params)
      return rows as Row[]
    },
    async run(sql, params) {
      const result = await handle.pool.query(toPg(sql), params)
      return result.rowCount ?? 0
    }
  }
}

function ts(value: unknown): string {
  if (value instanceof Date) return value.toISOString()
  return normalizeTimestamp(String(value)) ?? String(value)
}

function tsOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : ts(value)
}

function asPolicy(value: unknown): LlmEgressPolicy {
  return (LLM_EGRESS_POLICIES as readonly string[]).includes(String(value))
    ? (value as LlmEgressPolicy)
    : 'local_only'
}

function mapWorkspace(row: Row): WorkspaceAiSettings {
  return {
    workspaceId: String(row.workspace_id),
    llmEgressPolicy: asPolicy(row.llm_egress_policy),
    consentRecordedAt: tsOrNull(row.consent_recorded_at),
    consentBy: (row.consent_by as string | null) ?? null,
    updatedBy: String(row.updated_by),
    updatedAt: ts(row.updated_at)
  }
}

function mapModule(row: Row): ModuleAiSettings {
  return {
    moduleId: String(row.module_id),
    llmEgressPolicy: asPolicy(row.llm_egress_policy),
    updatedBy: String(row.updated_by),
    updatedAt: ts(row.updated_at)
  }
}

const KEY_META_COLUMNS =
  'id, workspace_id, owner_principal_id, provider, model, base_url, created_by, created_at, updated_at'

function mapKeyMeta(row: Row): ByokKeyMeta {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    ownerPrincipalId: String(row.owner_principal_id ?? ''),
    provider: String(row.provider) as ByokProvider,
    model: (row.model as string | null) ?? null,
    baseUrl: (row.base_url as string | null) ?? null,
    createdBy: String(row.created_by),
    createdAt: ts(row.created_at),
    updatedAt: ts(row.updated_at)
  }
}

/** One implementation for both dialects (plain parameterized SQL, `ON CONFLICT` upserts). */
export function createAiSettingsStore(handle: DbHandle): AiSettingsStore {
  const db = createExecutor(handle)

  const getWorkspaceSettings = async (workspaceId: string) => {
    const rows = await db.all('SELECT * FROM workspace_ai_settings WHERE workspace_id = ?', [workspaceId])
    return rows[0] ? mapWorkspace(rows[0]) : null
  }
  const getModuleSettings = async (moduleId: string) => {
    const rows = await db.all('SELECT * FROM module_ai_settings WHERE module_id = ?', [moduleId])
    return rows[0] ? mapModule(rows[0]) : null
  }

  return {
    getWorkspaceSettings,

    async setWorkspaceSettings(input) {
      const now = new Date().toISOString()
      const consent = input.llmEgressPolicy === 'byok_approved' && input.recordConsent
      await db.run(
        `INSERT INTO workspace_ai_settings
           (workspace_id, llm_egress_policy, consent_recorded_at, consent_by, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id) DO UPDATE SET
           llm_egress_policy = excluded.llm_egress_policy,
           consent_recorded_at = excluded.consent_recorded_at,
           consent_by = excluded.consent_by,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
        [
          input.workspaceId,
          input.llmEgressPolicy,
          consent ? now : null,
          consent ? input.updatedBy : null,
          input.updatedBy,
          now
        ]
      )
      return (await getWorkspaceSettings(input.workspaceId))!
    },

    getModuleSettings,

    async setModuleSettings(input) {
      await db.run(
        `INSERT INTO module_ai_settings (module_id, llm_egress_policy, updated_by, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (module_id) DO UPDATE SET
           llm_egress_policy = excluded.llm_egress_policy,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
        [input.moduleId, input.llmEgressPolicy, input.updatedBy, new Date().toISOString()]
      )
      return (await getModuleSettings(input.moduleId))!
    },

    async clearModuleSettings(moduleId) {
      return (await db.run('DELETE FROM module_ai_settings WHERE module_id = ?', [moduleId])) > 0
    },

    async putByokKey(input) {
      const now = new Date().toISOString()
      await db.run(
        `INSERT INTO ai_byok_keys
           (id, workspace_id, owner_principal_id, provider, model, base_url, ciphertext, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id, owner_principal_id) DO UPDATE SET
           provider = excluded.provider,
           model = excluded.model,
           base_url = excluded.base_url,
           ciphertext = excluded.ciphertext,
           updated_at = excluded.updated_at`,
        [
          uuidv7(),
          input.workspaceId,
          input.ownerPrincipalId,
          input.provider,
          input.model,
          input.baseUrl,
          input.ciphertext,
          input.createdBy,
          now,
          now
        ]
      )
      return (await this.getByokMeta(input.workspaceId, input.ownerPrincipalId))!
    },

    async getByokMeta(workspaceId, ownerPrincipalId) {
      const rows = await db.all(
        `SELECT ${KEY_META_COLUMNS} FROM ai_byok_keys WHERE workspace_id = ? AND owner_principal_id = ?`,
        [workspaceId, ownerPrincipalId]
      )
      return rows[0] ? mapKeyMeta(rows[0]) : null
    },

    async getByokSecret(workspaceId, ownerPrincipalId) {
      const rows = await db.all(
        'SELECT * FROM ai_byok_keys WHERE workspace_id = ? AND owner_principal_id = ?',
        [workspaceId, ownerPrincipalId]
      )
      const row = rows[0]
      return row ? { ...mapKeyMeta(row), ciphertext: String(row.ciphertext) } : null
    },

    async deleteByokKey(workspaceId, ownerPrincipalId) {
      return (
        (await db.run('DELETE FROM ai_byok_keys WHERE workspace_id = ? AND owner_principal_id = ?', [
          workspaceId,
          ownerPrincipalId
        ])) > 0
      )
    }
  }
}
