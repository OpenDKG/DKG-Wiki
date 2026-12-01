// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createGithubStore,
  createIdentityStore,
  createLedgerStore,
  createMemoryStore,
  createNodeStore,
  createNoteStore,
  createProposalStore,
  createTaskStore,
  createTeamStore,
  migrate,
  openSqliteDatabase
} from '@opendkg/db'
import { FakeDkgAdapter, MemoryService } from '@opendkg/dkg-memory'
import { generateToken, hashToken } from '@opendkg/identity'
import {
  createApiServer,
  createObjectStorageFromEnv,
  findMonorepoRoot,
  LocalFsObjectStorage,
  resolveDatabaseUrl,
  resolveRuntimeBaseDir,
  resolveStoragePath
} from '../src/index.js'
import { rewriteWikiLinkKeys } from '../src/mentions.js'

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

describe('DX path resolution (#110)', () => {
  it('resolves relative DATABASE_URL and STORAGE_PATH against INIT_CWD or monorepo root when run inside apps/*', () => {
    const monorepoRoot = findMonorepoRoot()
    expect(monorepoRoot).not.toBeNull()
    const apiDir = resolve(monorepoRoot!, 'apps/api')

    // 1. Explicit INIT_CWD (as set by pnpm dev:api from repo root) wins
    const initBase = resolveRuntimeBaseDir({ INIT_CWD: monorepoRoot! }, apiDir, monorepoRoot)
    expect(initBase).toBe(monorepoRoot)
    expect(resolveDatabaseUrl('./opendkg.db', { INIT_CWD: monorepoRoot! }, apiDir, monorepoRoot)).toBe(
      resolve(monorepoRoot!, 'opendkg.db')
    )
    expect(resolveDatabaseUrl('file:./opendkg.db', { INIT_CWD: monorepoRoot! }, apiDir, monorepoRoot)).toBe(
      resolve(monorepoRoot!, 'opendkg.db')
    )
    expect(resolveStoragePath(undefined, { INIT_CWD: monorepoRoot! }, apiDir, monorepoRoot)).toBe(
      resolve(monorepoRoot!, 'data/objects')
    )

    // 2. Without INIT_CWD, running inside apps/api falls back to monorepo root
    expect(resolveRuntimeBaseDir({}, apiDir, monorepoRoot)).toBe(monorepoRoot)
    expect(resolveDatabaseUrl(undefined, {}, apiDir, monorepoRoot)).toBe(resolve(monorepoRoot!, 'opendkg.db'))
    expect(resolveStoragePath('./data/objects', {}, apiDir, monorepoRoot)).toBe(
      resolve(monorepoRoot!, 'data/objects')
    )

    // 3. Outside the monorepo (e.g. `opendkg serve`), caller CWD is preserved
    const externalDir = resolve('/tmp/opendkg-external-run')
    expect(resolveRuntimeBaseDir({}, externalDir, monorepoRoot)).toBe(externalDir)
    expect(resolveDatabaseUrl('./opendkg.db', {}, externalDir, monorepoRoot)).toBe(
      resolve(externalDir, 'opendkg.db')
    )

    // 4. Postgres URLs, :memory:, and absolute paths remain untouched
    expect(resolveDatabaseUrl('postgres://user:pass@localhost:5432/opendkg', {}, apiDir, monorepoRoot)).toBe(
      'postgres://user:pass@localhost:5432/opendkg'
    )
    expect(resolveDatabaseUrl(':memory:', {}, apiDir, monorepoRoot)).toBe(':memory:')
    expect(resolveDatabaseUrl('/var/lib/opendkg/wiki.db', {}, apiDir, monorepoRoot)).toBe('/var/lib/opendkg/wiki.db')
    expect(resolveStoragePath('/var/lib/opendkg/objects', {}, apiDir, monorepoRoot)).toBe('/var/lib/opendkg/objects')
  })

  it('wires createObjectStorageFromEnv through INIT_CWD-resolved STORAGE_PATH', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'opendkg-path-110-'))
    cleanups.push(() => rmSync(tmpRoot, { recursive: true, force: true }))

    const storage = createObjectStorageFromEnv({
      STORAGE_KIND: 'local',
      STORAGE_PATH: './data/objects',
      INIT_CWD: tmpRoot
    })
    expect(storage).toBeInstanceOf(LocalFsObjectStorage)
    const saved = await storage.put('hello.txt', Buffer.from('world', 'utf8'))
    expect((await storage.get(saved.key))?.toString('utf8')).toBe('world')
  })
})

describe('Page key rename & [[entity]] link rewrite (#110)', () => {
  it('rewrites [[oldKey]] wiki links with labels/anchors while preserving code spans verbatim', () => {
    const input = [
      'See [[docs/old-spec]] and [[docs/old-spec|Architecture Spec]] and [[DOCS/OLD-SPEC#api|API]].',
      'Keep [[docs/other]] untouched.',
      'Inline code `[[docs/old-spec]]` stays literal.',
      '```markdown',
      '[[docs/old-spec|Inside Fence]]',
      '```',
      '~~~',
      '[[docs/old-spec]]',
      '~~~'
    ].join('\n')

    const output = rewriteWikiLinkKeys(input, 'docs/old-spec', 'guides/new-spec')
    expect(output).toContain('See [[guides/new-spec]] and [[guides/new-spec|Architecture Spec]] and [[guides/new-spec#api|API]].')
    expect(output).toContain('Keep [[docs/other]] untouched.')
    expect(output).toContain('Inline code `[[docs/old-spec]]` stays literal.')
    expect(output).toContain('```markdown\n[[docs/old-spec|Inside Fence]]\n```')
    expect(output).toContain('~~~\n[[docs/old-spec]]\n~~~')
  })

  it('propagates PATCH key rename to referencing workspace pages/notes while enforcing RBAC & human approval gates, and exposes latestRevision.id in provenance', async () => {
    const handle = openSqliteDatabase(':memory:')
    await migrate(handle)

    const store = createNodeStore(handle)
    const identity = createIdentityStore(handle)
    const teams = createTeamStore(handle)
    const proposals = createProposalStore(handle)
    const tasks = createTaskStore(handle)
    const github = createGithubStore(handle)
    const ledger = createLedgerStore(handle)
    const notes = createNoteStore(handle)
    const memoryStore = createMemoryStore(handle)
    const memory = new MemoryService(memoryStore, new FakeDkgAdapter())

    const ws = await identity.createWorkspace({ slug: 'team', name: 'Team' })
    const proj = await identity.createProject({ workspaceId: ws.id, slug: 'core', name: 'Core' })
    const modA = await identity.createModule({ projectId: proj.id, slug: 'alpha', name: 'Alpha' })
    const modB = await identity.createModule({ projectId: proj.id, slug: 'beta', name: 'Beta' })

    const humanAdmin = await identity.createPrincipal({ kind: 'human', displayName: 'Alice' })
    const agentA = await identity.createPrincipal({
      kind: 'agent',
      displayName: 'Alpha Bot',
      ownerPrincipalId: humanAdmin.id
    })

    await identity.createMembership({ workspaceId: ws.id, principalId: humanAdmin.id, role: 'admin' })
    await identity.createMembership({ workspaceId: ws.id, principalId: agentA.id, role: 'member', moduleId: modA.id })

    const adminTok = generateToken()
    const agentTok = generateToken()
    await identity.createToken({ principalId: humanAdmin.id, tokenHash: hashToken(adminTok), label: 'admin' })
    await identity.createToken({ principalId: agentA.id, tokenHash: hashToken(agentTok), label: 'agent' })

    const server: Server = createApiServer({
      version: '0.0.0',
      store,
      identity,
      teams,
      proposals,
      tasks,
      github,
      ledger,
      notes,
      memory,
      memoryStore
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const { port } = server.address() as AddressInfo
    const base = `http://127.0.0.1:${port}`
    cleanups.push(async () => {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      handle.raw.close()
    })

    const target = await store.create({
      type: 'page',
      workspaceId: ws.id,
      projectId: proj.id,
      moduleId: modA.id,
      key: 'docs/old-spec',
      title: 'Old Spec',
      body: '# Spec',
      status: 'draft',
      createdBy: humanAdmin.id
    })
    const draftRefPage = await store.create({
      type: 'page',
      workspaceId: ws.id,
      projectId: proj.id,
      moduleId: modA.id,
      key: 'docs/overview',
      title: 'Overview',
      body: 'Read [[docs/old-spec]] and [[docs/old-spec|Full Spec]] and `[[docs/old-spec]]`.',
      status: 'draft',
      createdBy: humanAdmin.id
    })
    const publishedRefPage = await store.create({
      type: 'page',
      workspaceId: ws.id,
      projectId: proj.id,
      moduleId: modA.id,
      key: 'docs/published-index',
      title: 'Published Index',
      body: 'Canonical: [[docs/old-spec]]',
      status: 'published',
      createdBy: humanAdmin.id
    })
    const refNote = await store.create({
      type: 'note',
      workspaceId: ws.id,
      projectId: proj.id,
      moduleId: modA.id,
      key: 'note/spec-pointer',
      title: 'Spec Pointer',
      body: 'Check [[docs/old-spec#limits|Limits]].',
      status: 'active',
      createdBy: humanAdmin.id
    })
    const modBPage = await store.create({
      type: 'page',
      workspaceId: ws.id,
      projectId: proj.id,
      moduleId: modB.id,
      key: 'docs/beta-ref',
      title: 'Beta Ref',
      body: 'Cross-module [[docs/old-spec]].',
      status: 'draft',
      createdBy: humanAdmin.id
    })
    await store.link({
      fromNodeId: refNote.id,
      toNodeId: target.id,
      relation: 'references',
      createdBy: humanAdmin.id
    })

    // 1. Agent renames draft target from docs/old-spec -> docs/v2-spec
    const agentRename = await fetch(`${base}/api/v1/nodes/${target.id}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${agentTok}`,
        'content-type': 'application/json',
        'if-match': `"${target.version}"`
      },
      body: JSON.stringify({ key: 'docs/v2-spec' })
    })
    expect(agentRename.status).toBe(200)
    const renamedV2 = (await agentRename.json()) as { version: number; key: string }
    expect(renamedV2.key).toBe('docs/v2-spec')

    // Draft page & active note in authorized modA are updated and preserve links
    const updatedOverview = await store.get(draftRefPage.id)
    expect(updatedOverview?.body).toBe(
      'Read [[docs/v2-spec]] and [[docs/v2-spec|Full Spec]] and `[[docs/old-spec]]`.'
    )
    const updatedNote = await store.get(refNote.id)
    expect(updatedNote?.body).toBe('Check [[docs/v2-spec#limits|Limits]].')
    const noteLinks = await store.links(refNote.id)
    expect(noteLinks.outgoing.some((l) => l.toNodeId === target.id && l.relation === 'references')).toBe(true)
    expect(noteLinks.outgoing.some((l) => l.toNodeId === target.id && l.relation === 'mentions')).toBe(true)

    // Published page & unauthorized modB page are NOT mutated by agent
    expect((await store.get(publishedRefPage.id))?.body).toBe('Canonical: [[docs/old-spec]]')
    expect((await store.get(modBPage.id))?.body).toBe('Cross-module [[docs/old-spec]].')

    // 2. Human admin renames docs/v2-spec -> docs/v3-spec and updates a published page linking to docs/v2-spec
    await store.update({
      id: publishedRefPage.id,
      expectedVersion: 1,
      authorPrincipalId: humanAdmin.id,
      patch: { body: 'Canonical: [[docs/v2-spec]]' }
    })
    const humanRename = await fetch(`${base}/api/v1/nodes/${target.id}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${adminTok}`,
        'content-type': 'application/json',
        'if-match': `"${renamedV2.version}"`
      },
      body: JSON.stringify({ key: 'docs/v3-spec' })
    })
    expect(humanRename.status).toBe(200)
    const renamedV3 = (await humanRename.json()) as { version: number; key: string }
    expect((await store.get(publishedRefPage.id))?.body).toBe('Canonical: [[docs/v3-spec]]')
    expect((await store.get(modBPage.id))?.body).toBe('Cross-module [[docs/old-spec]].')

    // 3. Provenance endpoint returns latestRevision.id so UI can invoke /api/v1/memory/rehydrate
    const provRes = await fetch(`${base}/api/v1/nodes/${target.id}/provenance`, {
      headers: { authorization: `Bearer ${adminTok}` }
    })
    expect(provRes.status).toBe(200)
    const prov = (await provRes.json()) as { latestRevision: { id?: string; version: number } | null }
    expect(typeof prov.latestRevision?.id).toBe('string')
    expect(prov.latestRevision?.id?.length).toBeGreaterThan(0)

    // 4. PATCH node key trims whitespace and rejects wikilink metacharacters / blank keys
    for (const badKey of ['   ', 'docs/bad#frag', 'docs/bad|pipe', 'docs/[[bad', 'docs/bad]]']) {
      const badRes = await fetch(`${base}/api/v1/nodes/${target.id}`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${adminTok}`,
          'content-type': 'application/json',
          'if-match': `"${renamedV3.version}"`
        },
        body: JSON.stringify({ key: badKey })
      })
      expect(badRes.status).toBe(400)
    }

    const trimmedRes = await fetch(`${base}/api/v1/nodes/${target.id}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${adminTok}`,
        'content-type': 'application/json',
        'if-match': `"${renamedV3.version}"`
      },
      body: JSON.stringify({ key: '  docs/trimmed-spec  ' })
    })
    expect(trimmedRes.status).toBe(200)
    const renamedTrimmed = (await trimmedRes.json()) as { version: number; key: string }
    expect(renamedTrimmed.key).toBe('docs/trimmed-spec')
  })
})
