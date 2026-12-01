// SPDX-License-Identifier: GPL-3.0-or-later
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  createAiSettingsStore,
  createIdentityStore,
  dumpDatabase,
  EXPORT_EXCLUDED_TABLES,
  EXPORT_TABLES,
  migrate,
  openSqliteDatabase,
  restoreDatabase,
  WORKSPACE_SHARED_OWNER,
  type AiSettingsStore
} from '../src/index.js'
import { pgFixture, sqliteFixture, type Fixture } from './fixtures.js'

const SECRET_MARKER = 'v1.SECRETIVSECRET.SECRETTAGSECRET.SECRETDATASECRET'

function aiSettingsSuite(name: string, make: () => Promise<Fixture>): void {
  describe(name, () => {
    let fixture: Fixture
    let store: AiSettingsStore

    beforeAll(async () => {
      fixture = await make()
      store = createAiSettingsStore(fixture.handle)
    })
    afterAll(async () => {
      await fixture.close()
    })
    beforeEach(async () => {
      await fixture.reset()
    })

    it('stores workspace policy and resets consent whenever the policy leaves byok_approved', async () => {
      const { workspaceId, principalId } = fixture.scope()
      expect(await store.getWorkspaceSettings(workspaceId)).toBeNull()

      const approved = await store.setWorkspaceSettings({
        workspaceId,
        llmEgressPolicy: 'byok_approved',
        recordConsent: true,
        updatedBy: principalId
      })
      expect(approved).toMatchObject({ llmEgressPolicy: 'byok_approved', consentBy: principalId })
      expect(approved.consentRecordedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)

      const withoutConsent = await store.setWorkspaceSettings({
        workspaceId,
        llmEgressPolicy: 'byok_approved',
        recordConsent: false,
        updatedBy: principalId
      })
      expect(withoutConsent.consentRecordedAt).toBeNull()

      const local = await store.setWorkspaceSettings({
        workspaceId,
        llmEgressPolicy: 'local_only',
        recordConsent: true,
        updatedBy: principalId
      })
      expect(local).toMatchObject({ llmEgressPolicy: 'local_only', consentRecordedAt: null, consentBy: null })
    })

    it('stores, replaces and clears module overrides', async () => {
      const { moduleId, principalId } = fixture.scope()
      expect(await store.getModuleSettings(moduleId)).toBeNull()
      expect((await store.setModuleSettings({ moduleId, llmEgressPolicy: 'disabled', updatedBy: principalId })).llmEgressPolicy).toBe('disabled')
      expect((await store.setModuleSettings({ moduleId, llmEgressPolicy: 'local_only', updatedBy: principalId })).llmEgressPolicy).toBe('local_only')
      expect(await store.clearModuleSettings(moduleId)).toBe(true)
      expect(await store.getModuleSettings(moduleId)).toBeNull()
      expect(await store.clearModuleSettings(moduleId)).toBe(false)
    })

    it('rejects values outside the policy enum at the database layer', async () => {
      const { workspaceId, principalId } = fixture.scope()
      await expect(
        store.setWorkspaceSettings({
          workspaceId,
          llmEgressPolicy: 'anything' as never,
          recordConsent: false,
          updatedBy: principalId
        })
      ).rejects.toThrow()
    })

    it('scopes BYOK keys strictly by workspace and owner; metadata never carries ciphertext', async () => {
      const a = fixture.scope()
      const identity = createIdentityStore(fixture.handle)
      const other = await identity.createWorkspace({ slug: `other-${Date.now()}`, name: 'Other' })

      const meta = await store.putByokKey({
        workspaceId: a.workspaceId,
        ownerPrincipalId: WORKSPACE_SHARED_OWNER,
        provider: 'anthropic',
        model: 'claude-3-5-haiku-latest',
        baseUrl: null,
        ciphertext: SECRET_MARKER,
        createdBy: a.principalId
      })
      expect(meta).toMatchObject({ workspaceId: a.workspaceId, ownerPrincipalId: '', provider: 'anthropic' })
      expect(Object.keys(meta)).not.toContain('ciphertext')
      expect(JSON.stringify(await store.getByokMeta(a.workspaceId, ''))).not.toContain('SECRET')

      expect((await store.getByokSecret(a.workspaceId, ''))?.ciphertext).toBe(SECRET_MARKER)
      // Another workspace, or another owner, can never reach this row.
      expect(await store.getByokSecret(other.id, '')).toBeNull()
      expect(await store.getByokSecret(a.workspaceId, a.principalId)).toBeNull()
      expect(await store.deleteByokKey(other.id, '')).toBe(false)

      // One key per (workspace, owner): replaced in place.
      await store.putByokKey({
        workspaceId: a.workspaceId,
        ownerPrincipalId: WORKSPACE_SHARED_OWNER,
        provider: 'openai',
        model: null,
        baseUrl: null,
        ciphertext: 'v1.second',
        createdBy: a.principalId
      })
      expect((await store.getByokSecret(a.workspaceId, ''))?.provider).toBe('openai')
      expect(await store.deleteByokKey(a.workspaceId, '')).toBe(true)
      expect(await store.getByokMeta(a.workspaceId, '')).toBeNull()
    })

    it('never exports BYOK ciphertext, policy or consent rows', async () => {
      const { workspaceId, principalId, moduleId } = fixture.scope()
      await store.setWorkspaceSettings({ workspaceId, llmEgressPolicy: 'byok_approved', recordConsent: true, updatedBy: principalId })
      await store.setModuleSettings({ moduleId, llmEgressPolicy: 'local_only', updatedBy: principalId })
      await store.putByokKey({
        workspaceId,
        ownerPrincipalId: principalId,
        provider: 'gemini',
        model: null,
        baseUrl: null,
        ciphertext: SECRET_MARKER,
        createdBy: principalId
      })

      const dump = await dumpDatabase(fixture.handle)
      for (const table of EXPORT_EXCLUDED_TABLES) {
        expect(EXPORT_TABLES as readonly string[]).not.toContain(table)
        expect(Object.keys(dump.tables)).not.toContain(table)
      }
      expect(JSON.stringify(dump)).not.toContain('SECRETIVSECRET')
      expect(JSON.stringify(dump)).not.toContain('byok_approved')

      // A restore from the dump succeeds without them and leaves the fail-closed default.
      const target = openSqliteDatabase(':memory:')
      await migrate(target)
      await restoreDatabase(target, dump)
      const restored = createAiSettingsStore(target)
      expect(await restored.getWorkspaceSettings(workspaceId)).toBeNull()
      expect(await restored.getByokSecret(workspaceId, principalId)).toBeNull()
      target.raw.close()
    })
  })
}

aiSettingsSuite('ai settings store (sqlite)', () => sqliteFixture())

const pgUrl = process.env.TEST_POSTGRES_URL
if (pgUrl) {
  aiSettingsSuite('ai settings store (postgres)', () => pgFixture(pgUrl))
}
