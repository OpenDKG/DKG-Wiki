// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { rdfLiteralBytes, DKG_RDF_LITERAL_SAFE_MUTF8_BYTES } from '@opendkg/core'
import {
  createGithubStore,
  createIdentityStore,
  createLedgerStore,
  createMemoryStore,
  createNodeStore,
  createNotebookStore,
  createNoteStore,
  createProposalStore,
  createTaskStore,
  createTeamStore,
  migrate,
  openSqliteDatabase,
  type DbHandle,
  type IdentityStore,
  type NodeStore,
  type NotebookStore,
  type NoteStore
} from '@opendkg/db'
import { FakeDkgAdapter, MemoryService, type DkgAdapter } from '@opendkg/dkg-memory'
import { generateToken, hashToken } from '@opendkg/identity'
import { createApiServer } from '../src/server.js'
import {
  chunkSourceMarkdown,
  computeLocalEmbedding,
  cosineSimilarity,
  EMBEDDING_DIMS,
  generateStudioArtifact,
  synthesizeGroundedAnswer
} from '../src/notebook-engine.js'

interface Ctx {
  base: string
  handle: DbHandle
  store: NodeStore
  identity: IdentityStore
  notes: NoteStore
  notebooks: NotebookStore
  tokens: Record<'admin' | 'member' | 'viewer' | 'agent' | 'stranger', string>
  ids: {
    workspaceId: string
    projectId: string
    moduleId: string
    otherWorkspaceId: string
    otherProjectId: string
    memberId: string
    agentId: string
  }
  close(): Promise<void>
}

async function startNotebookApi(opts: { omitMemory?: boolean; dkgAdapter?: DkgAdapter } = {}): Promise<Ctx> {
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
  const notebooks = createNotebookStore(handle)
  const memoryStore = createMemoryStore(handle)
  const memory = opts.omitMemory ? undefined : new MemoryService(memoryStore, opts.dkgAdapter ?? new FakeDkgAdapter())

  const workspace = await identity.createWorkspace({ slug: 'team', name: 'Team' })
  const project = await identity.createProject({ workspaceId: workspace.id, slug: 'core', name: 'Core' })
  const module = await identity.createModule({ projectId: project.id, slug: 'api', name: 'API' })
  const other = await identity.createWorkspace({ slug: 'other', name: 'Other' })
  const otherProject = await identity.createProject({ workspaceId: other.id, slug: 'other-proj', name: 'Other' })

  const admin = await identity.createPrincipal({ kind: 'human', displayName: 'Admin' })
  const member = await identity.createPrincipal({ kind: 'human', displayName: 'Member' })
  const viewer = await identity.createPrincipal({ kind: 'human', displayName: 'Viewer' })
  const stranger = await identity.createPrincipal({ kind: 'human', displayName: 'Stranger' })
  const agent = await identity.createPrincipal({
    kind: 'agent',
    displayName: 'Agent',
    ownerPrincipalId: member.id
  })

  await identity.createMembership({ workspaceId: workspace.id, principalId: admin.id, role: 'admin' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: member.id, role: 'member' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: viewer.id, role: 'viewer' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: agent.id, role: 'member' })
  await identity.createMembership({ workspaceId: other.id, principalId: stranger.id, role: 'admin' })

  const tokens = {} as Ctx['tokens']
  for (const [name, principal] of Object.entries({ admin, member, viewer, agent, stranger })) {
    const token = generateToken()
    await identity.createToken({ principalId: principal.id, tokenHash: hashToken(token), label: name })
    tokens[name as keyof Ctx['tokens']] = token
  }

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
    notebooks,
    memory,
    memoryStore
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  return {
    base: `http://127.0.0.1:${port}`,
    handle,
    store,
    identity,
    notes,
    notebooks,
    tokens,
    ids: {
      workspaceId: workspace.id,
      projectId: project.id,
      moduleId: module.id,
      otherWorkspaceId: other.id,
      otherProjectId: otherProject.id,
      memberId: member.id,
      agentId: agent.id
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await store.close()
    }
  }
}

async function req(
  ctx: Ctx,
  method: string,
  path: string,
  token?: string,
  body?: unknown
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = {}
  if (token) headers.authorization = `Bearer ${token}`
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${ctx.base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const json = (await res.json()) as Record<string, unknown>
  return { status: res.status, json }
}

describe('Notebook engine: chunking, embeddings, grounded synthesis & studio (#51)', () => {
  it('chunks markdown preserving headingPath, paragraph boundaries, and RDF literal size ceiling', () => {
    const md = [
      '# Auth Architecture',
      '',
      '## Token Flow',
      '',
      '```ts',
      '# comment inside code fence is not a heading',
      'const token = "opd_123"',
      '```',
      '',
      '### Refresh Policy',
      '',
      'Refresh tokens expire after 14 days and rotate on every use.',
      '',
      '## Revocation',
      '',
      'Revoking a token immediately invalidates active sessions.'
    ].join('\n')

    const chunks = chunkSourceMarkdown(md)
    expect(chunks.length).toBeGreaterThanOrEqual(2)
    expect(chunks[0]!.headingPath).toBe('Auth Architecture > Token Flow')
    expect(chunks.some((c) => c.headingPath === 'Auth Architecture > Token Flow > Refresh Policy')).toBe(true)
    expect(chunks.some((c) => c.headingPath === 'Auth Architecture > Revocation')).toBe(true)

    for (const chunk of chunks) {
      expect(chunk.contentHash).toMatch(/^[0-9a-f]{64}$/)
      expect(chunk.embedding).toHaveLength(EMBEDDING_DIMS)
      const norm = Math.sqrt(chunk.embedding.reduce((acc, v) => acc + v * v, 0))
      expect(norm).toBeCloseTo(1, 3)
      expect(rdfLiteralBytes(chunk.content)).toBeLessThanOrEqual(DKG_RDF_LITERAL_SAFE_MUTF8_BYTES)
    }

    // Large section respects budget ceiling via @opendkg/core chunkMarkdown
    const huge = `# Huge\n\n${'alpha '.repeat(12_000)}`
    const hugeChunks = chunkSourceMarkdown(huge, { maxChunkChars: 100_000, budgetBytes: 8 * 1024 })
    expect(hugeChunks.length).toBeGreaterThan(1)
    for (const chunk of hugeChunks) {
      expect(rdfLiteralBytes(chunk.content)).toBeLessThanOrEqual(8 * 1024)
    }
  })

  it('produces deterministic L2-normalized embeddings and hybrid grounded citations', () => {
    const e1 = computeLocalEmbedding('Bearer token revocation flow')
    const e2 = computeLocalEmbedding('Bearer token revocation flow')
    const e3 = computeLocalEmbedding('PostgreSQL vacuum tuning')
    expect(e1).toEqual(e2)
    expect(cosineSimilarity(e1, e3)).toBeLessThan(0.9)

    const emptyRes = synthesizeGroundedAnswer({ question: 'Any tokens?', selectedChunks: [] })
    expect(emptyRes.citations).toEqual([])
    expect(emptyRes.answer).toMatch(/No sources are selected/i)

    const result = synthesizeGroundedAnswer({
      question: 'How does token revocation work?',
      selectedChunks: [
        {
          id: 'c1',
          sourceId: 's1',
          notebookId: 'nb1',
          chunkIndex: 0,
          headingPath: 'Database',
          content: 'PostgreSQL stores event hashes in JSONB.',
          contentHash: 'h1',
          embedding: computeLocalEmbedding('Database PostgreSQL stores event hashes in JSONB.'),
          createdAt: '2026-11-25T00:00:00.000Z',
          sourceTitle: 'Storage Spec',
          sourceType: 'page',
          sourceNodeId: null,
          dkgUal: null
        },
        {
          id: 'c2',
          sourceId: 's2',
          notebookId: 'nb1',
          chunkIndex: 0,
          headingPath: 'Auth > Revocation',
          content: 'Revoking a bearer token immediately blocks API requests.',
          contentHash: 'h2',
          embedding: computeLocalEmbedding('Auth > Revocation Revoking a bearer token immediately blocks API requests.'),
          createdAt: '2026-11-25T00:00:00.000Z',
          sourceTitle: 'Auth Spec',
          sourceType: 'page',
          sourceNodeId: null,
          dkgUal: null
        }
      ]
    })
    expect(result.citations.length).toBeGreaterThan(0)
    expect(result.citations[0]!.sourceId).toBe('s2')
    expect(result.citations[0]!.marker).toBe(1)
    expect(result.answer).toContain('[1]')
  })

  it('generates all 4 studio artifacts from selected sources and chunks', () => {
    const sources = [
      {
        id: 's1',
        notebookId: 'nb1',
        workspaceId: 'ws1',
        sourceNodeId: null,
        sourceType: 'page',
        title: 'Auth Contract',
        dkgUal: null,
        contentHash: 'h1',
        isSelected: true,
        syncStatus: 'indexed' as const,
        syncError: null,
        createdBy: 'u1',
        createdAt: '2026-11-25T00:00:00.000Z',
        updatedAt: '2026-11-25T00:00:00.000Z'
      }
    ]
    const chunks = [
      {
        id: 'c1',
        sourceId: 's1',
        notebookId: 'nb1',
        chunkIndex: 0,
        headingPath: 'Overview > Phase 1',
        content: '2026-11-25 Bearer auth implemented with SHA-256 token hashes.',
        contentHash: 'ch1',
        embedding: computeLocalEmbedding('Bearer auth implemented'),
        createdAt: '2026-11-25T00:00:00.000Z',
        sourceTitle: 'Auth Contract',
        sourceType: 'page',
        sourceNodeId: null,
        dkgUal: null
      }
    ]

    for (const kind of ['briefing', 'architecture', 'timeline', 'mindmap'] as const) {
      const artifact = generateStudioArtifact({ kind, selectedSources: sources, selectedChunks: chunks })
      expect(artifact.kind).toBe(kind)
      expect(artifact.citations.length).toBe(1)
      expect(artifact.body).toContain('[1]')
    }
  })
})

describe('Notebook HTTP API end-to-end (#51)', () => {
  let ctx: Ctx

  beforeEach(async () => {
    ctx = await startNotebookApi()
  })

  afterEach(async () => {
    await ctx.close()
  })

  it('enforces auth/RBAC, indexes node + raw sources, restricts chat strictly to selected sources, supports studio & promotion gates', async () => {
    // 1. Auth & RBAC checks
    const unauth = await req(ctx, 'GET', `/api/v1/notebooks?workspaceId=${ctx.ids.workspaceId}`)
    expect(unauth.status).toBe(401)

    const viewerCreate = await req(ctx, 'POST', '/api/v1/notebooks', ctx.tokens.viewer, {
      workspaceId: ctx.ids.workspaceId,
      projectId: ctx.ids.projectId,
      title: 'Blocked'
    })
    expect(viewerCreate.status).toBe(403)

    // 2. Create notebook & update editorDraft
    const created = await req(ctx, 'POST', '/api/v1/notebooks', ctx.tokens.member, {
      workspaceId: ctx.ids.workspaceId,
      projectId: ctx.ids.projectId,
      moduleId: ctx.ids.moduleId,
      title: 'Auth Research Notebook'
    })
    expect(created.status).toBe(201)
    const nbId = String(created.json.id)

    const patched = await req(ctx, 'PATCH', `/api/v1/notebooks/${nbId}`, ctx.tokens.member, {
      editorDraft: 'Initial research draft'
    })
    expect(patched.status).toBe(200)
    expect(patched.json.editorDraft).toBe('Initial research draft')

    // 3. Seed a page node and a note node, plus a foreign workspace node
    const authPage = await ctx.store.create({
      type: 'page',
      workspaceId: ctx.ids.workspaceId,
      projectId: ctx.ids.projectId,
      moduleId: ctx.ids.moduleId,
      key: 'architecture/auth',
      title: 'Auth Contract',
      body: '# Auth Contract\n\n## Bearer Tokens\n\nEvery API call uses a hashed bearer token.',
      status: 'published',
      createdBy: ctx.ids.memberId
    })
    const securityNote = await ctx.store.create({
      type: 'note',
      workspaceId: ctx.ids.workspaceId,
      projectId: ctx.ids.projectId,
      moduleId: ctx.ids.moduleId,
      key: 'note/security-reminder',
      title: 'Security Note',
      body: 'Zero privilege escalation is permitted across modules.',
      status: 'active',
      createdBy: ctx.ids.memberId
    })
    const foreignPage = await ctx.store.create({
      type: 'page',
      workspaceId: ctx.ids.otherWorkspaceId,
      projectId: ctx.ids.otherProjectId,
      key: 'secret/other',
      title: 'Other WS Secret',
      body: 'Secret cross-workspace content',
      status: 'draft',
      createdBy: ctx.ids.memberId
    })

    // Cross-workspace source blocked
    const crossWs = await req(ctx, 'POST', `/api/v1/notebooks/${nbId}/sources`, ctx.tokens.member, {
      sourceNodeId: foreignPage.id
    })
    expect(crossWs.status).toBe(403)

    // Add source from page node, note node, and raw markdown
    const addPage = await req(ctx, 'POST', `/api/v1/notebooks/${nbId}/sources`, ctx.tokens.member, {
      sourceNodeId: authPage.id
    })
    expect(addPage.status).toBe(201)
    const pageSrcId = String((addPage.json.source as Record<string, unknown>).id)
    expect((addPage.json.source as Record<string, unknown>).syncStatus).toBe('indexed')

    const addNoteSrc = await req(ctx, 'POST', `/api/v1/notebooks/${nbId}/sources`, ctx.tokens.member, {
      sourceNodeId: securityNote.id
    })
    expect(addNoteSrc.status).toBe(201)
    const noteSrcId = String((addNoteSrc.json.source as Record<string, unknown>).id)

    const addRaw = await req(ctx, 'POST', `/api/v1/notebooks/${nbId}/sources`, ctx.tokens.member, {
      title: 'Billing Spec',
      rawContent: '# Billing\n\nInvoices are generated on the first of each month.',
      sourceType: 'markdown'
    })
    expect(addRaw.status).toBe(201)
    const billingSrcId = String((addRaw.json.source as Record<string, unknown>).id)

    // 4. Deselect Billing Spec & Security Note -> Chat strictly excludes unchecked sources
    await req(ctx, 'PATCH', `/api/v1/notebooks/${nbId}/sources/${billingSrcId}`, ctx.tokens.member, {
      isSelected: false
    })
    await req(ctx, 'PATCH', `/api/v1/notebooks/${nbId}/sources/${noteSrcId}`, ctx.tokens.member, {
      isSelected: false
    })

    const chat1 = await req(ctx, 'POST', `/api/v1/notebooks/${nbId}/chat`, ctx.tokens.member, {
      question: 'How are invoices and bearer tokens handled?'
    })
    expect(chat1.status).toBe(201)
    const citations1 = chat1.json.citations as Array<Record<string, unknown>>
    expect(citations1.length).toBe(1)
    expect(citations1[0]!.sourceId).toBe(pageSrcId)
    expect(String((chat1.json.assistantMessage as Record<string, unknown>).body)).not.toContain('Invoices')

    // Fetch cited chunk details
    const chunkRes = await req(
      ctx,
      'GET',
      `/api/v1/notebooks/${nbId}/chunks/${String(citations1[0]!.chunkId)}`,
      ctx.tokens.viewer
    )
    expect(chunkRes.status).toBe(200)
    expect(chunkRes.json.headingPath).toContain('Bearer Tokens')

    // Re-select Security Note and ask about privilege escalation -> touches lastCitedAt
    await req(ctx, 'PATCH', `/api/v1/notebooks/${nbId}/sources/${noteSrcId}`, ctx.tokens.member, {
      isSelected: true
    })
    const chat2 = await req(ctx, 'POST', `/api/v1/notebooks/${nbId}/chat`, ctx.tokens.member, {
      question: 'What is the privilege escalation policy?'
    })
    expect(chat2.status).toBe(201)
    const citations2 = chat2.json.citations as Array<Record<string, unknown>>
    expect(citations2.some((c) => c.sourceId === noteSrcId)).toBe(true)
    const noteProfile = await ctx.notes.getProfile(securityNote.id)
    expect(noteProfile?.lastCitedAt).not.toBeNull()

    // Deselect ALL sources -> honest empty message & citations: []
    await req(ctx, 'PATCH', `/api/v1/notebooks/${nbId}/sources/${pageSrcId}`, ctx.tokens.member, { isSelected: false })
    await req(ctx, 'PATCH', `/api/v1/notebooks/${nbId}/sources/${noteSrcId}`, ctx.tokens.member, { isSelected: false })
    const chatEmpty = await req(ctx, 'POST', `/api/v1/notebooks/${nbId}/chat`, ctx.tokens.member, {
      question: 'Anything?'
    })
    expect(chatEmpty.status).toBe(201)
    expect(chatEmpty.json.citations).toEqual([])

    // Re-select Auth Contract for studio
    await req(ctx, 'PATCH', `/api/v1/notebooks/${nbId}/sources/${pageSrcId}`, ctx.tokens.member, { isSelected: true })

    // 5. Pin to Note
    const pinRes = await req(ctx, 'POST', `/api/v1/notebooks/${nbId}/notes`, ctx.tokens.member, {
      title: 'Auth Decision Summary',
      body: 'Bearer tokens are SHA-256 hashed before lookup.',
      originType: 'ai_pinned',
      citations: citations1
    })
    expect(pinRes.status).toBe(201)
    const pinnedNoteId = String((pinRes.json.notebookNote as Record<string, unknown>).id)
    const pinnedNodeId = String((pinRes.json.node as Record<string, unknown>).id)
    expect((await ctx.store.get(pinnedNodeId))?.type).toBe('note')

    // 6. All 4 Studio Generators
    for (const kind of ['briefing', 'architecture', 'timeline', 'mindmap']) {
      const studioRes = await req(ctx, 'POST', `/api/v1/notebooks/${nbId}/studio`, ctx.tokens.member, { kind })
      expect(studioRes.status).toBe(201)
      expect(studioRes.json.kind).toBe(kind)
      expect((studioRes.json.citations as unknown[]).length).toBeGreaterThan(0)
    }

    // 7. Promote note -> agent blocked if publishToArchive=true (403 human_approval_required)
    const agentPublish = await req(
      ctx,
      'POST',
      `/api/v1/notebooks/${nbId}/notes/${pinnedNoteId}/promote`,
      ctx.tokens.agent,
      { publishToArchive: true }
    )
    expect(agentPublish.status).toBe(403)
    expect(agentPublish.json.code).toBe('human_approval_required')

    // Promote as human with publishToArchive=true succeeds & indexes as note_promoted with real confirmed dkgRef
    const promoteRes = await req(
      ctx,
      'POST',
      `/api/v1/notebooks/${nbId}/notes/${pinnedNoteId}/promote`,
      ctx.tokens.member,
      { publishToArchive: true }
    )
    expect(promoteRes.status).toBe(201)
    expect(promoteRes.json.publishedToArchive).toBe(true)
    expect(typeof promoteRes.json.dkgRef).toBe('string')
    expect((promoteRes.json.source as Record<string, unknown>).sourceType).toBe('note_promoted')
    expect((promoteRes.json.source as Record<string, unknown>).dkgUal).toBe(promoteRes.json.dkgRef)
    expect((promoteRes.json.notebookNote as Record<string, unknown>).promotedSourceId).toBe(
      (promoteRes.json.source as Record<string, unknown>).id
    )
    expect((await ctx.store.get(pinnedNodeId))?.status).toBe('published')
    expect((await ctx.store.get(pinnedNodeId))?.dkgRef).toBe(promoteRes.json.dkgRef)
    expect((await ctx.notes.getProfile(pinnedNodeId))?.verificationStatus).toBe('dkg_verified')

    // Hydrate notebook shows persisted messages, sources, notes, and editorDraft
    const hydrated = await req(ctx, 'GET', `/api/v1/notebooks/${nbId}`, ctx.tokens.viewer)
    expect(hydrated.status).toBe(200)
    expect((hydrated.json.notebook as Record<string, unknown>).editorDraft).toBe('Initial research draft')
    expect((hydrated.json.messages as unknown[]).length).toBe(6)
    expect((hydrated.json.notes as unknown[]).length).toBe(5)
    expect((hydrated.json.sources as unknown[]).length).toBe(4)

    // Delete source removes it
    const delRes = await req(
      ctx,
      'DELETE',
      `/api/v1/notebooks/${nbId}/sources/${billingSrcId}`,
      ctx.tokens.member
    )
    expect(delRes.status).toBe(200)
  })

  it('fails closed on archive promotion when memory is unconfigured (503) or archive adapter fails (502) (#106)', async () => {
    // 1. Missing memory service -> 503 memory_unavailable, zero false verified/published state
    const noMem = await startNotebookApi({ omitMemory: true })
    try {
      const nbRes = await req(noMem, 'POST', '/api/v1/notebooks', noMem.tokens.member, {
        workspaceId: noMem.ids.workspaceId,
        projectId: noMem.ids.projectId,
        moduleId: noMem.ids.moduleId,
        title: 'No Memory NB'
      })
      const nbId = String(nbRes.json.id)
      const noteRes = await req(noMem, 'POST', `/api/v1/notebooks/${nbId}/notes`, noMem.tokens.member, {
        title: 'Unarchived Note',
        body: 'Should remain local draft if archive unavailable'
      })
      const nbNoteId = String((noteRes.json.notebookNote as { id: string }).id)
      const noteNodeId = String((noteRes.json.node as { id: string }).id)

      const fail503 = await req(
        noMem,
        'POST',
        `/api/v1/notebooks/${nbId}/notes/${nbNoteId}/promote`,
        noMem.tokens.member,
        { publishToArchive: true }
      )
      expect(fail503.status).toBe(503)
      expect(fail503.json.code).toBe('memory_unavailable')
      expect((await noMem.store.get(noteNodeId))?.status).toBe('active')
      const noMemVerif = (await noMem.notes.getProfile(noteNodeId))?.verificationStatus
      expect(noMemVerif).not.toBe('dkg_verified')
      expect(['local_draft', 'indexed']).toContain(noMemVerif)
    } finally {
      await noMem.close()
    }

    // 2. Failing DKG archive adapter -> 502 archive_failed, never marks dkg_verified or published
    const failingAdapter = new FakeDkgAdapter()
    failingAdapter.archive = async () => {
      throw new Error('DKG archive edge node offline')
    }
    const failMem = await startNotebookApi({ dkgAdapter: failingAdapter })
    try {
      const nbRes = await req(failMem, 'POST', '/api/v1/notebooks', failMem.tokens.member, {
        workspaceId: failMem.ids.workspaceId,
        projectId: failMem.ids.projectId,
        moduleId: failMem.ids.moduleId,
        title: 'Fail Archive NB'
      })
      const nbId = String(nbRes.json.id)
      const noteRes = await req(failMem, 'POST', `/api/v1/notebooks/${nbId}/notes`, failMem.tokens.member, {
        title: 'Failing Archive Note',
        body: 'Must fail closed'
      })
      const nbNoteId = String((noteRes.json.notebookNote as { id: string }).id)
      const noteNodeId = String((noteRes.json.node as { id: string }).id)

      const fail502 = await req(
        failMem,
        'POST',
        `/api/v1/notebooks/${nbId}/notes/${nbNoteId}/promote`,
        failMem.tokens.member,
        { publishToArchive: true }
      )
      expect(fail502.status).toBe(502)
      expect(fail502.json.code).toBe('archive_failed')
      expect((await failMem.store.get(noteNodeId))?.status).toBe('active')
      expect((await failMem.store.get(noteNodeId))?.dkgRef).toBeNull()
      const failMemVerif = (await failMem.notes.getProfile(noteNodeId))?.verificationStatus
      expect(failMemVerif).not.toBe('dkg_verified')
      expect(['local_draft', 'indexed']).toContain(failMemVerif)
    } finally {
      await failMem.close()
    }
  })
})
