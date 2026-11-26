// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import {
  createGithubStore,
  createIdentityStore,
  createLedgerStore,
  createNodeStore,
  createNoteStore,
  createProposalStore,
  createTaskStore,
  createTeamStore,
  migrate,
  openSqliteDatabase,
  type DbHandle,
  type EnrichedNoteItem,
  type NodeStore
} from '@opendkg/db'
import { generateToken, hashToken } from '@opendkg/identity'
import { createNoteEnrichmentWorker, type NoteEnricher } from '../src/enrichment.js'
import { createApiServer } from '../src/server.js'
import { createEventBus } from '../src/ws.js'

interface TestContext {
  base: string
  handle: DbHandle
  store: NodeStore
  notes: ReturnType<typeof createNoteStore>
  workspaceId: string
  projectId: string
  token: string
  authorId: string
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

async function setupServer(noteEnricher?: NoteEnricher): Promise<TestContext> {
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
  const bus = createEventBus()

  const workspace = await identity.createWorkspace({ slug: 'notes-ws', name: 'Notes WS' })
  const project = await identity.createProject({ workspaceId: workspace.id, slug: 'core', name: 'Core' })
  const admin = await identity.createPrincipal({ kind: 'human', displayName: 'Alice' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: admin.id, role: 'admin' })

  const token = generateToken()
  await identity.createToken({ principalId: admin.id, tokenHash: hashToken(token), label: 'alice' })

  const server: Server = createApiServer({
    version: '0.1.0',
    store,
    identity,
    teams,
    proposals,
    tasks,
    github,
    ledger,
    notes,
    noteEnricher,
    bus
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    handle.raw.close()
  })

  return {
    base: `http://127.0.0.1:${port}`,
    handle,
    store,
    notes,
    workspaceId: workspace.id,
    projectId: project.id,
    token,
    authorId: admin.id
  }
}

async function api<T>(base: string, method: string, path: string, token: string, body?: unknown): Promise<T> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  })
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${await res.text()}`)
  }
  return (await res.json()) as T
}

describe('Smart Notes enrichment, cosine relevance & fractional pin order (#42)', () => {
  it('merges pluggable enricher output, falls back on failure, and never mutates raw body', async () => {
    const ctx = await setupServer()
    const rawBody = '# Release Plan\n\n- [ ] Ship @alice checkpoint before Friday\n\nInitial markdown preserved verbatim.'

    const note = await ctx.store.create({
      type: 'note',
      workspaceId: ctx.workspaceId,
      projectId: ctx.projectId,
      key: 'note/release-plan',
      title: 'Release Plan',
      body: rawBody,
      status: 'active',
      createdBy: ctx.authorId,
      meta: { tags: ['release'] }
    })

    const worker = createNoteEnrichmentWorker({
      store: ctx.store,
      notes: ctx.notes,
      enricher: async () => ({
        tldr: 'Custom model summary for Release Plan',
        auto_tags: ['release', 'checkpoint']
      })
    })
    const meta = await worker.enrichNow(note.id)
    expect(meta?.tldr).toBe('Custom model summary for Release Plan')
    expect(meta?.auto_tags).toEqual(['release', 'checkpoint'])
    expect(meta?.semantic_terms).toBeTruthy()
    expect(meta?.action_items?.[0]?.assignee).toBe('alice')

    const persisted = await ctx.store.get(note.id)
    expect(persisted?.body).toBe(rawBody)
    expect(persisted?.version).toBe(1)

    const failingWorker = createNoteEnrichmentWorker({
      store: ctx.store,
      notes: ctx.notes,
      enricher: async () => {
        throw new Error('upstream LLM unavailable')
      }
    })
    const fallbackMeta = await failingWorker.enrichNow(note.id)
    expect(fallbackMeta?.tldr).toContain('Ship @alice checkpoint')
    expect((await ctx.store.get(note.id))?.body).toBe(rawBody)
  })

  it('ranks relevance using cosine similarity + FTS + graph links and preserves zero-collision fractional pin ordering', async () => {
    const ctx = await setupServer()

    const contextDoc = await api<{ id: string }>(ctx.base, 'POST', '/api/v1/nodes', ctx.token, {
      type: 'page',
      workspaceId: ctx.workspaceId,
      projectId: ctx.projectId,
      key: 'docs/dkg-sync',
      title: 'OriginTrail Replication Protocol',
      body: 'Ed25519 signed acknowledgements verify shared working memory replication.',
      status: 'draft'
    })

    const noteSemanticallyClose = await api<{ id: string }>(ctx.base, 'POST', '/api/v1/nodes', ctx.token, {
      type: 'note',
      workspaceId: ctx.workspaceId,
      projectId: ctx.projectId,
      key: 'note/signing-checks',
      title: 'Signature Handling',
      body: 'Verify peer acknowledgements and shared working memory replication digests.',
      status: 'active',
      meta: { tags: ['security'], colorToken: 'blue' }
    })

    const noteUnrelated = await api<{ id: string }>(ctx.base, 'POST', '/api/v1/nodes', ctx.token, {
      type: 'note',
      workspaceId: ctx.workspaceId,
      projectId: ctx.projectId,
      key: 'note/design-tokens',
      title: 'UI Palette',
      body: 'Dark graphite surface variables and spacing tokens.',
      status: 'active',
      meta: { tags: ['ui'], colorToken: 'amber' }
    })

    await api(ctx.base, 'POST', `/api/v1/notes/${noteSemanticallyClose.id}/enrich`, ctx.token, {})
    await api(ctx.base, 'POST', `/api/v1/notes/${noteUnrelated.id}/enrich`, ctx.token, {})

    // Relevance search via contextNodeId + query should rank semantically similar note first
    const ranked = await api<{ items: EnrichedNoteItem[] }>(
      ctx.base,
      'GET',
      `/api/v1/notes?workspaceId=${ctx.workspaceId}&sort=relevance&contextNodeId=${contextDoc.id}&q=${encodeURIComponent('replication acknowledgements')}`,
      ctx.token
    )
    expect(ranked.items.map((n) => n.id)).toEqual([noteSemanticallyClose.id, noteUnrelated.id])

    // Concurrent fractional pin reordering: place B after A, then move B before A via beforeOrder/afterOrder
    const pinnedA = await api<EnrichedNoteItem>(ctx.base, 'POST', `/api/v1/notes/${noteSemanticallyClose.id}/pin`, ctx.token, {
      pinned: true
    })
    const pinnedB = await api<EnrichedNoteItem>(ctx.base, 'POST', `/api/v1/notes/${noteUnrelated.id}/pin`, ctx.token, {
      pinned: true,
      beforeOrder: pinnedA.pinKey,
      afterOrder: null
    })
    expect(pinnedA.pinKey! < pinnedB.pinKey!).toBe(true)

    const movedBBeforeA = await api<EnrichedNoteItem>(
      ctx.base,
      'POST',
      `/api/v1/notes/${noteUnrelated.id}/pin`,
      ctx.token,
      { pinned: true, beforeOrder: null, afterOrder: pinnedA.pinKey }
    )
    expect(movedBBeforeA.pinKey! < pinnedA.pinKey!).toBe(true)

    const listedPinned = await api<{ items: EnrichedNoteItem[] }>(
      ctx.base,
      'GET',
      `/api/v1/notes?workspaceId=${ctx.workspaceId}&sort=pinned&pinned=true`,
      ctx.token
    )
    expect(listedPinned.items.map((n) => n.id)).toEqual([noteUnrelated.id, noteSemanticallyClose.id])
  })
})
