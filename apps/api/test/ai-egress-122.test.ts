// SPDX-License-Identifier: GPL-3.0-or-later
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createAiSettingsStore,
  createGithubStore,
  createIdentityStore,
  createLedgerStore,
  createNodeStore,
  createNotebookStore,
  createNoteStore,
  createProposalStore,
  createTaskStore,
  createTeamStore,
  migrate,
  openSqliteDatabase,
  type SqliteHandle
} from '@opendkg/db'
import { generateToken, hashToken } from '@opendkg/identity'
import { createByokVault } from '../src/ai-byok.js'
import type { EmbeddingProvider, EndpointClass, LlmCompleteInput, LlmProvider } from '../src/ai-provider.js'
import { createAiRuntime } from '../src/ai-runtime.js'
import { createApiServer } from '../src/server.js'

const MASTER = 'test-master-secret-0123456789abcdef-0123456789'
const KEY_A = 'sk-ant-api03-WORKSPACEAAAAAAAAAAAAAAAA'
const KEY_BOB = 'sk-proj-BOBPERSONALKEYbbbbbbbbbbbbbb'
const QUESTION = 'How are bearer tokens stored at rest?'
const DOC = '# Tokens\n\nBearer tokens are hashed at rest and never stored in plaintext.'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

interface Calls {
  llm: LlmCompleteInput[]
  embed: string[][]
}

function mockLlm(kind: LlmProvider['kind'], endpointClass: EndpointClass, calls: Calls): LlmProvider {
  return {
    kind,
    model: `${kind}-mock`,
    endpointClass,
    async complete(input) {
      calls.llm.push(input)
      return {
        text: input.jsonMode ? '{"tldr":"LLM tldr","auto_tags":["llmtag"]}' : 'LLM answer [1]',
        provider: kind,
        model: `${kind}-mock`,
        usage: { inputTokens: 11, outputTokens: 4 }
      }
    }
  }
}

function mockEmbedding(kind: EmbeddingProvider['kind'], endpointClass: EndpointClass, calls: Calls): EmbeddingProvider {
  return {
    kind,
    model: `${kind}-embed`,
    endpointClass,
    async embed(texts) {
      calls.embed.push(texts)
      return texts.map(() => [1, 0, 0, 0])
    }
  }
}

interface Boot {
  llm?: LlmProvider | null
  embedding?: EmbeddingProvider | null
  runtime?: (settings: ReturnType<typeof createAiSettingsStore>) => ReturnType<typeof createAiRuntime>
  noSettings?: boolean
}

async function boot(options: Boot = {}) {
  const handle: SqliteHandle = openSqliteDatabase(':memory:')
  await migrate(handle)
  const store = createNodeStore(handle)
  const identity = createIdentityStore(handle)
  const notes = createNoteStore(handle)
  const notebooks = createNotebookStore(handle)
  const settings = createAiSettingsStore(handle)

  const mkScope = async (slug: string) => {
    const ws = await identity.createWorkspace({ slug, name: slug })
    const project = await identity.createProject({ workspaceId: ws.id, slug: 'core', name: 'Core' })
    const mod = await identity.createModule({ projectId: project.id, slug: 'mod', name: 'Mod' })
    return { ws: ws.id, projectId: project.id, moduleId: mod.id }
  }
  const A = await mkScope('team-a')
  const B = await mkScope('team-b')

  const people: Record<string, { id: string; token: string }> = {}
  const mkPerson = async (
    name: string,
    kind: 'human' | 'agent',
    workspaceId: string,
    role: 'admin' | 'member',
    ownerPrincipalId?: string
  ) => {
    const principal = await identity.createPrincipal({ kind, displayName: name, ownerPrincipalId })
    await identity.createMembership({ workspaceId, principalId: principal.id, role })
    const token = generateToken()
    await identity.createToken({ principalId: principal.id, tokenHash: hashToken(token), label: name })
    people[name] = { id: principal.id, token }
    return principal
  }
  const alice = await mkPerson('alice', 'human', A.ws, 'admin')
  await mkPerson('bob', 'human', A.ws, 'member')
  await mkPerson('agent', 'agent', A.ws, 'member', alice.id)
  await mkPerson('dave', 'human', B.ws, 'admin')

  const server = createApiServer({
    version: '0.0.0',
    store,
    identity,
    teams: createTeamStore(handle),
    proposals: createProposalStore(handle),
    tasks: createTaskStore(handle),
    github: createGithubStore(handle),
    ledger: createLedgerStore(handle),
    notes,
    notebooks,
    ...(options.noSettings ? {} : { aiSettings: settings }),
    ...(options.runtime
      ? { aiRuntime: options.runtime(settings) }
      : { llmProvider: options.llm ?? null, embeddingProvider: options.embedding ?? null })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await store.close()
  })

  const call = async (method: string, path: string, who: string | null, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(who ? { authorization: `Bearer ${people[who]!.token}` } : {}),
        'content-type': 'application/json'
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const text = await res.text()
    return { status: res.status, text, json: (text ? JSON.parse(text) : null) as Record<string, any> }
  }

  const notebookIn = async (scope: typeof A, who: string, title = 'NB') => {
    const created = await call('POST', '/api/v1/notebooks', who, {
      workspaceId: scope.ws,
      projectId: scope.projectId,
      moduleId: scope.moduleId,
      title
    })
    expect(created.status).toBe(201)
    const id = created.json.id as string
    const source = await call('POST', `/api/v1/notebooks/${id}/sources`, who, { title: 'Spec', rawContent: DOC })
    expect(source.status).toBe(201)
    return id
  }

  const chat = (id: string, who: string) => call('POST', `/api/v1/notebooks/${id}/chat`, who, { question: QUESTION })
  const policy = (who: string, body: Record<string, unknown>) => call('PUT', '/api/v1/ai/settings', who, body)

  return { A, B, people, handle, store, notes, settings, call, notebookIn, chat, policy, base }
}

describe('llm_egress_policy enforcement (#122)', () => {
  let calls: Calls
  beforeEach(() => {
    calls = { llm: [], embed: [] }
  })

  it('defaults to local_only: an external provider with server env keys is never called', async () => {
    const w = await boot({ llm: mockLlm('anthropic', 'external_byok', calls), embedding: mockEmbedding('openai', 'external_byok', calls) })
    const nb = await w.notebookIn(w.A, 'alice')

    const res = await w.chat(nb, 'alice')
    expect(res.status).toBe(201)
    expect(res.json).toMatchObject({
      mode: 'extractive_fallback',
      egressPolicy: 'local_only',
      endpointClass: 'offline_fallback',
      blockedReason: 'policy_local_only'
    })

    const studio = await w.call('POST', `/api/v1/notebooks/${nb}/studio`, 'alice', { kind: 'briefing' })
    expect(studio.json).toMatchObject({ mode: 'extractive_fallback', endpointClass: 'offline_fallback' })

    const note = await w.store.create({
      type: 'note',
      workspaceId: w.A.ws,
      projectId: w.A.projectId,
      moduleId: w.A.moduleId,
      key: 'note/n1',
      title: 'Plan',
      body: 'Ship the thing. TODO: write docs',
      status: 'active',
      createdBy: w.people.alice!.id
    })
    const enriched = await w.call('POST', `/api/v1/notes/${note.id}/enrich`, 'alice')
    expect(enriched.status).toBe(200)
    expect(enriched.json.structuredMeta.enrichment_mode).toBe('extractive_fallback')

    expect(calls.llm).toHaveLength(0)
    expect(calls.embed).toHaveLength(0)

    const status = await w.call('GET', `/api/v1/notebooks/${nb}`, 'alice')
    expect(status.json.aiStatus).toMatchObject({
      configured: true,
      mode: 'extractive_fallback',
      egressPolicy: 'local_only',
      endpointClass: 'offline_fallback',
      blockedReason: 'policy_local_only'
    })
  })

  it('local_only allows a local model for chat, studio, enrichment and embeddings', async () => {
    const w = await boot({ llm: mockLlm('ollama', 'local', calls), embedding: mockEmbedding('ollama', 'local', calls) })
    const nb = await w.notebookIn(w.A, 'alice')
    expect(calls.embed.length).toBeGreaterThan(0)

    const res = await w.chat(nb, 'alice')
    expect(res.json).toMatchObject({ mode: 'llm_synthesized', provider: 'ollama', endpointClass: 'local', egressPolicy: 'local_only' })

    const studio = await w.call('POST', `/api/v1/notebooks/${nb}/studio`, 'alice', { kind: 'briefing' })
    expect(studio.json).toMatchObject({ mode: 'llm_synthesized', endpointClass: 'local' })

    const note = await w.store.create({
      type: 'note',
      workspaceId: w.A.ws,
      projectId: w.A.projectId,
      moduleId: w.A.moduleId,
      key: 'note/n2',
      title: 'Plan',
      body: 'Ship the thing',
      status: 'active',
      createdBy: w.people.alice!.id
    })
    const enriched = await w.call('POST', `/api/v1/notes/${note.id}/enrich`, 'alice')
    expect(enriched.json.structuredMeta).toMatchObject({ enrichment_mode: 'llm_synthesized', enrichment_provider: 'ollama', tldr: 'LLM tldr' })
  })

  it('byok_approved needs recorded consent before any external call', async () => {
    const w = await boot({ llm: mockLlm('anthropic', 'external_byok', calls), embedding: mockEmbedding('openai', 'external_byok', calls) })
    const nb = await w.notebookIn(w.A, 'alice')

    const noConsent = await w.policy('alice', { workspaceId: w.A.ws, llmEgressPolicy: 'byok_approved' })
    expect(noConsent.status).toBe(200)
    expect(noConsent.json).toMatchObject({ egressPolicy: 'byok_approved', consentRecorded: false })
    expect((await w.chat(nb, 'alice')).json).toMatchObject({ mode: 'extractive_fallback', blockedReason: 'consent_required' })
    expect(calls.llm).toHaveLength(0)

    const consented = await w.policy('alice', { workspaceId: w.A.ws, llmEgressPolicy: 'byok_approved', consent: true })
    expect(consented.json).toMatchObject({ consentRecorded: true })
    expect(consented.json.consentRecordedAt).toBeTruthy()
    const res = await w.chat(nb, 'alice')
    expect(res.json).toMatchObject({ mode: 'llm_synthesized', provider: 'anthropic', endpointClass: 'external_byok', egressPolicy: 'byok_approved' })
    expect(calls.llm).toHaveLength(1)

    // Leaving byok_approved revokes the recorded consent; returning to it does not resurrect it.
    await w.policy('alice', { workspaceId: w.A.ws, llmEgressPolicy: 'local_only' })
    const back = await w.policy('alice', { workspaceId: w.A.ws, llmEgressPolicy: 'byok_approved' })
    expect(back.json.consentRecorded).toBe(false)
    expect((await w.chat(nb, 'alice')).json.mode).toBe('extractive_fallback')
    expect(calls.llm).toHaveLength(1)
  })

  it('disabled blocks both local and external LLM and embedding calls', async () => {
    for (const cls of ['local', 'external_byok'] as const) {
      calls = { llm: [], embed: [] }
      const w = await boot({
        llm: mockLlm(cls === 'local' ? 'ollama' : 'openai', cls, calls),
        embedding: mockEmbedding(cls === 'local' ? 'ollama' : 'openai', cls, calls)
      })
      await w.policy('alice', { workspaceId: w.A.ws, llmEgressPolicy: 'disabled' })
      const nb = await w.notebookIn(w.A, 'alice')
      const res = await w.chat(nb, 'alice')
      expect(res.json).toMatchObject({ mode: 'extractive_fallback', egressPolicy: 'disabled', blockedReason: 'policy_disabled' })
      const note = await w.store.create({
        type: 'note',
        workspaceId: w.A.ws,
        projectId: w.A.projectId,
        moduleId: w.A.moduleId,
        key: 'note/n3',
        title: 'Plan',
        body: 'Body text here',
        status: 'active',
        createdBy: w.people.alice!.id
      })
      const enriched = await w.call('POST', `/api/v1/notes/${note.id}/enrich`, 'alice')
      expect(enriched.json.structuredMeta.enrichment_mode).toBe('extractive_fallback')
      expect(calls.llm).toHaveLength(0)
      expect(calls.embed).toHaveLength(0)
    }
  })

  it('module policy intersects with workspace policy (most restrictive wins)', async () => {
    const w = await boot({ llm: mockLlm('anthropic', 'external_byok', calls) })
    const nb = await w.notebookIn(w.A, 'alice')
    await w.policy('alice', { workspaceId: w.A.ws, llmEgressPolicy: 'byok_approved', consent: true })
    expect((await w.chat(nb, 'alice')).json.mode).toBe('llm_synthesized')

    const narrowed = await w.policy('alice', { workspaceId: w.A.ws, moduleId: w.A.moduleId, llmEgressPolicy: 'local_only' })
    expect(narrowed.json).toMatchObject({ workspacePolicy: 'byok_approved', modulePolicy: 'local_only', egressPolicy: 'local_only' })
    const blocked = await w.chat(nb, 'alice')
    expect(blocked.json).toMatchObject({ mode: 'extractive_fallback', egressPolicy: 'local_only', blockedReason: 'policy_local_only' })
    expect(calls.llm).toHaveLength(1)

    // A module override can never widen a stricter workspace policy.
    await w.policy('alice', { workspaceId: w.A.ws, llmEgressPolicy: 'local_only' })
    const widened = await w.policy('alice', { workspaceId: w.A.ws, moduleId: w.A.moduleId, llmEgressPolicy: 'byok_approved' })
    expect(widened.json).toMatchObject({ modulePolicy: 'byok_approved', egressPolicy: 'local_only' })
    expect((await w.chat(nb, 'alice')).json.mode).toBe('extractive_fallback')

    // Clearing the override restores the workspace policy.
    await w.policy('alice', { workspaceId: w.A.ws, llmEgressPolicy: 'byok_approved', consent: true })
    const cleared = await w.policy('alice', { workspaceId: w.A.ws, moduleId: w.A.moduleId, llmEgressPolicy: null })
    expect(cleared.json).toMatchObject({ modulePolicy: null, egressPolicy: 'byok_approved' })
    expect((await w.chat(nb, 'alice')).json.mode).toBe('llm_synthesized')
  })

  it('only a human workspace admin changes policy; agents and members cannot', async () => {
    const w = await boot({ llm: mockLlm('anthropic', 'external_byok', calls) })
    const body = { workspaceId: w.A.ws, llmEgressPolicy: 'byok_approved', consent: true }
    expect((await w.policy('agent', body)).status).toBe(403)
    expect((await w.policy('agent', body)).json.code).toBe('human_required')
    expect((await w.policy('bob', body)).status).toBe(403)
    expect((await w.policy('dave', body)).status).toBe(403)
    expect((await w.call('PUT', '/api/v1/ai/settings', null, body)).status).toBe(401)
    expect((await w.policy('alice', { workspaceId: w.A.ws, llmEgressPolicy: 'everything' })).status).toBe(400)
    expect((await w.policy('alice', { workspaceId: w.A.ws, llmEgressPolicy: 'local_only', consent: true })).json.code).toBe(
      'consent_requires_byok_approved'
    )
    expect((await w.policy('alice', { workspaceId: w.A.ws, moduleId: w.A.moduleId, llmEgressPolicy: 'disabled', consent: true })).status).toBe(400)
    // A module of another workspace cannot be targeted.
    expect((await w.policy('alice', { workspaceId: w.A.ws, moduleId: w.B.moduleId, llmEgressPolicy: 'disabled' })).status).toBe(400)
    // Members can read the disclosure.
    expect((await w.call('GET', `/api/v1/ai/settings?workspaceId=${w.A.ws}`, 'bob')).status).toBe(200)
    expect((await w.call('GET', `/api/v1/ai/settings?workspaceId=${w.A.ws}`, 'dave')).status).toBe(403)
  })

  it('without an AI settings store the deployment stays local_only', async () => {
    const w = await boot({ llm: mockLlm('anthropic', 'external_byok', calls), noSettings: true })
    const nb = await w.notebookIn(w.A, 'alice')
    expect((await w.chat(nb, 'alice')).json).toMatchObject({ mode: 'extractive_fallback', blockedReason: 'policy_local_only' })
    expect((await w.policy('alice', { workspaceId: w.A.ws, llmEgressPolicy: 'byok_approved', consent: true })).status).toBe(503)
    expect(calls.llm).toHaveLength(0)
  })
})

describe('enrichment webhook obeys the egress policy (#122)', () => {
  const original = { url: process.env.OPENDKG_ENRICH_URL, allow: process.env.OPENDKG_LLM_ALLOW_PRIVATE_URL }
  afterEach(() => {
    for (const [key, value] of [
      ['OPENDKG_ENRICH_URL', original.url],
      ['OPENDKG_LLM_ALLOW_PRIVATE_URL', original.allow]
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  async function webhook(): Promise<{ url: string; hits: () => number }> {
    let hits = 0
    const hook = createServer((_req: IncomingMessage, res: ServerResponse) => {
      hits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ tldr: 'from webhook' }))
    })
    await new Promise<void>((resolve) => hook.listen(0, '127.0.0.1', resolve))
    cleanups.push(async () => {
      await new Promise<void>((resolve) => hook.close(() => resolve()))
    })
    return { url: `http://127.0.0.1:${(hook.address() as AddressInfo).port}`, hits: () => hits }
  }

  it('calls a loopback webhook under local_only and skips it when disabled', async () => {
    const hook = await webhook()
    process.env.OPENDKG_ENRICH_URL = hook.url
    process.env.OPENDKG_LLM_ALLOW_PRIVATE_URL = 'true'
    const w = await boot()
    const note = await w.store.create({
      type: 'note',
      workspaceId: w.A.ws,
      projectId: w.A.projectId,
      moduleId: w.A.moduleId,
      key: 'note/hook',
      title: 'Hook',
      body: 'Webhook body',
      status: 'active',
      createdBy: w.people.alice!.id
    })
    const first = await w.call('POST', `/api/v1/notes/${note.id}/enrich`, 'alice')
    expect(first.json.structuredMeta).toMatchObject({ enrichment_mode: 'llm_synthesized', enrichment_provider: 'webhook', tldr: 'from webhook' })
    expect(hook.hits()).toBe(1)

    await w.policy('alice', { workspaceId: w.A.ws, llmEgressPolicy: 'disabled' })
    const second = await w.call('POST', `/api/v1/notes/${note.id}/enrich`, 'alice')
    expect(second.json.structuredMeta.enrichment_mode).toBe('extractive_fallback')
    expect(hook.hits()).toBe(1)
  })

  it('refuses an unsanctioned public webhook host without any request', async () => {
    process.env.OPENDKG_ENRICH_URL = 'https://enrich.example.com/hook'
    const w = await boot()
    const note = await w.store.create({
      type: 'note',
      workspaceId: w.A.ws,
      projectId: w.A.projectId,
      moduleId: w.A.moduleId,
      key: 'note/hook2',
      title: 'Hook',
      body: 'Webhook body',
      status: 'active',
      createdBy: w.people.alice!.id
    })
    const res = await w.call('POST', `/api/v1/notes/${note.id}/enrich`, 'alice')
    expect(res.json.structuredMeta.enrichment_mode).toBe('extractive_fallback')
  })
})

describe('encrypted BYOK isolation (#122)', () => {
  interface Outbound {
    url: string
    headers: Record<string, string>
  }

  function bootByok(outbound: Outbound[], options: { vault?: boolean; env?: NodeJS.ProcessEnv } = {}) {
    const fetchImpl = (async (url: string, init: RequestInit) => {
      outbound.push({ url: String(url), headers: { ...(init.headers as Record<string, string>) } })
      if (String(url).includes('anthropic.com')) {
        return new Response(
          JSON.stringify({ model: 'claude-3-5-haiku-latest', content: [{ type: 'text', text: 'Anthropic BYOK answer [1]' }], usage: { input_tokens: 9, output_tokens: 3 } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response(
        JSON.stringify({ model: 'gpt-4o-mini', choices: [{ message: { content: 'OpenAI BYOK answer [1]' } }], usage: { prompt_tokens: 7, completion_tokens: 2 } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }) as unknown as typeof fetch
    return boot({
      runtime: (settings) =>
        createAiRuntime({
          settings,
          vault: options.vault === false ? null : createByokVault(MASTER),
          fetchImpl,
          env: options.env ?? {}
        })
    })
  }

  async function approve(w: Awaited<ReturnType<typeof boot>>, who: string, scope: { ws: string }) {
    const res = await w.policy(who, { workspaceId: scope.ws, llmEgressPolicy: 'byok_approved', consent: true })
    expect(res.status).toBe(200)
  }

  it('stores keys as AES-GCM ciphertext and never returns them', async () => {
    const outbound: Outbound[] = []
    const w = await bootByok(outbound)
    const put = await w.call('PUT', '/api/v1/ai/byok', 'alice', { workspaceId: w.A.ws, scope: 'workspace', provider: 'anthropic', apiKey: KEY_A })
    expect(put.status).toBe(200)
    expect(put.json).toMatchObject({ scope: 'workspace', configured: true, provider: 'anthropic' })

    const row = w.handle.raw.prepare('SELECT * FROM ai_byok_keys').get() as { ciphertext: string; owner_principal_id: string; workspace_id: string }
    expect(row.ciphertext.startsWith('v1.')).toBe(true)
    expect(row.ciphertext).not.toContain(KEY_A)
    expect(row.ciphertext).not.toContain(KEY_A.slice(0, 12))
    expect(row.workspace_id).toBe(w.A.ws)
    expect(row.owner_principal_id).toBe('')

    const get = await w.call('GET', `/api/v1/ai/settings?workspaceId=${w.A.ws}`, 'alice')
    for (const text of [put.text, get.text]) {
      expect(text).not.toContain(KEY_A)
      expect(text).not.toContain(row.ciphertext)
      expect(text).not.toMatch(/ciphertext|apiKey/i)
    }
    expect(get.json.byok).toMatchObject({ enabled: true, workspace: { configured: true, provider: 'anthropic' }, user: null })
  })

  it("workspace A's key is invoked only for workspace A", async () => {
    const outbound: Outbound[] = []
    const w = await bootByok(outbound)
    await approve(w, 'alice', w.A)
    await approve(w, 'dave', w.B)
    await w.call('PUT', '/api/v1/ai/byok', 'alice', { workspaceId: w.A.ws, scope: 'workspace', provider: 'anthropic', apiKey: KEY_A })
    const nbA = await w.notebookIn(w.A, 'alice')
    const nbB = await w.notebookIn(w.B, 'dave')
    outbound.length = 0

    const a = await w.chat(nbA, 'alice')
    expect(a.json).toMatchObject({ mode: 'llm_synthesized', provider: 'anthropic', endpointClass: 'external_byok' })
    expect(outbound).toHaveLength(1)
    expect(outbound[0]!.url).toBe('https://api.anthropic.com/v1/messages')
    expect(outbound[0]!.headers['x-api-key']).toBe(KEY_A)
    expect((await w.call('GET', `/api/v1/notebooks/${nbA}`, 'alice')).json.aiStatus.keySource).toBe('workspace_byok')

    outbound.length = 0
    const b = await w.chat(nbB, 'dave')
    expect(b.json).toMatchObject({ mode: 'extractive_fallback', endpointClass: 'offline_fallback' })
    expect(outbound).toHaveLength(0)

    // Workspace B cannot read, replace or delete A's key through the API.
    const forbidden = [
      await w.call('GET', `/api/v1/ai/settings?workspaceId=${w.A.ws}`, 'dave'),
      await w.call('PUT', '/api/v1/ai/byok', 'dave', { workspaceId: w.A.ws, scope: 'workspace', provider: 'openai', apiKey: KEY_BOB }),
      await w.call('DELETE', `/api/v1/ai/byok?workspaceId=${w.A.ws}&scope=workspace`, 'dave')
    ]
    expect(forbidden.map((r) => r.status)).toEqual([403, 403, 403])
    expect(w.handle.raw.prepare('SELECT COUNT(*) AS n FROM ai_byok_keys').get()).toEqual({ n: 1 })
  })

  it('a ciphertext copied into another workspace row does not decrypt (AAD binding)', async () => {
    const outbound: Outbound[] = []
    const w = await bootByok(outbound)
    await approve(w, 'dave', w.B)
    await w.call('PUT', '/api/v1/ai/byok', 'alice', { workspaceId: w.A.ws, scope: 'workspace', provider: 'anthropic', apiKey: KEY_A })
    const stolen = (w.handle.raw.prepare('SELECT ciphertext FROM ai_byok_keys').get() as { ciphertext: string }).ciphertext
    w.handle.raw
      .prepare(
        `INSERT INTO ai_byok_keys (id, workspace_id, owner_principal_id, provider, ciphertext, created_by, created_at, updated_at)
         VALUES ('stolen', ?, '', 'anthropic', ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run(w.B.ws, stolen, w.people.dave!.id)

    const nbB = await w.notebookIn(w.B, 'dave')
    outbound.length = 0
    const res = await w.chat(nbB, 'dave')
    expect(res.json.mode).toBe('extractive_fallback')
    expect(outbound).toHaveLength(0)
    const status = await w.call('GET', `/api/v1/notebooks/${nbB}`, 'dave')
    expect(status.json.aiStatus.configError).toMatch(/could not be decrypted/)
    expect(status.text).not.toContain(KEY_A)
  })

  it('personal keys are used only by their owner; agents never use BYOK and cannot manage it', async () => {
    const outbound: Outbound[] = []
    const w = await bootByok(outbound)
    await approve(w, 'alice', w.A)
    await w.call('PUT', '/api/v1/ai/byok', 'alice', { workspaceId: w.A.ws, scope: 'workspace', provider: 'anthropic', apiKey: KEY_A })
    const bobPut = await w.call('PUT', '/api/v1/ai/byok', 'bob', { workspaceId: w.A.ws, scope: 'user', provider: 'openai', apiKey: KEY_BOB, model: 'gpt-4o-mini' })
    expect(bobPut.status).toBe(200)
    // A member cannot set the shared key.
    expect((await w.call('PUT', '/api/v1/ai/byok', 'bob', { workspaceId: w.A.ws, scope: 'workspace', provider: 'openai', apiKey: KEY_BOB })).status).toBe(403)

    const nb = await w.notebookIn(w.A, 'alice')
    outbound.length = 0

    const bob = await w.chat(nb, 'bob')
    expect(bob.json).toMatchObject({ provider: 'openai', mode: 'llm_synthesized' })
    expect(outbound.at(-1)!.url).toBe('https://api.openai.com/v1/chat/completions')
    expect(outbound.at(-1)!.headers.authorization).toBe(`Bearer ${KEY_BOB}`)

    const alice = await w.chat(nb, 'alice')
    expect(alice.json.provider).toBe('anthropic')
    expect(outbound.at(-1)!.headers['x-api-key']).toBe(KEY_A)
    expect(JSON.stringify(outbound.filter((o) => o.headers['x-api-key'] === KEY_A))).not.toContain(KEY_BOB)

    outbound.length = 0
    const agent = await w.chat(nb, 'agent')
    expect(agent.json).toMatchObject({ mode: 'extractive_fallback', endpointClass: 'offline_fallback' })
    expect(outbound).toHaveLength(0)

    const agentPut = await w.call('PUT', '/api/v1/ai/byok', 'agent', { workspaceId: w.A.ws, scope: 'user', provider: 'openai', apiKey: KEY_BOB })
    expect(agentPut.status).toBe(403)
    expect(agentPut.json.code).toBe('human_required')
    expect((await w.call('DELETE', `/api/v1/ai/byok?workspaceId=${w.A.ws}&scope=workspace`, 'agent')).status).toBe(403)
    const agentView = await w.call('GET', `/api/v1/ai/settings?workspaceId=${w.A.ws}`, 'agent')
    expect(agentView.text).not.toContain(KEY_A)
    expect(agentView.json.byok.user).toBeNull()

    // Deleting the workspace key stops its use immediately.
    expect((await w.call('DELETE', `/api/v1/ai/byok?workspaceId=${w.A.ws}&scope=workspace`, 'alice')).json).toEqual({ removed: true })
    outbound.length = 0
    expect((await w.chat(nb, 'alice')).json.mode).toBe('extractive_fallback')
    expect(outbound).toHaveLength(0)
  })

  it('the egress policy gates BYOK keys too', async () => {
    const outbound: Outbound[] = []
    const w = await bootByok(outbound)
    await w.call('PUT', '/api/v1/ai/byok', 'alice', { workspaceId: w.A.ws, scope: 'workspace', provider: 'anthropic', apiKey: KEY_A })
    const nb = await w.notebookIn(w.A, 'alice')
    outbound.length = 0
    const res = await w.chat(nb, 'alice')
    expect(res.json).toMatchObject({ mode: 'extractive_fallback', blockedReason: 'policy_local_only' })
    expect(outbound).toHaveLength(0)
  })

  it('rejects consumer tokens, unsanctioned hosts and unknown providers at write time', async () => {
    const outbound: Outbound[] = []
    const w = await bootByok(outbound)
    const put = (body: Record<string, unknown>) =>
      w.call('PUT', '/api/v1/ai/byok', 'alice', { workspaceId: w.A.ws, scope: 'workspace', provider: 'anthropic', apiKey: KEY_A, ...body })

    const oauth = await put({ apiKey: 'sk-ant-oat01-ConsumerOAuthTokenValue123' })
    expect(oauth.status).toBe(400)
    expect(oauth.json.code).toBe('invalid_credential')
    expect(oauth.text).not.toContain('ConsumerOAuthTokenValue')
    expect((await put({ apiKey: 'sessionKey=abc; other=1' })).status).toBe(400)
    expect((await put({ baseUrl: 'https://claude.ai/api' })).status).toBe(400)
    expect((await put({ baseUrl: 'https://chatgpt-proxy.example.com/v1' })).status).toBe(400)
    expect((await put({ provider: 'ollama' })).status).toBe(400)
    expect((await put({ model: 'bad model;rm -rf' })).status).toBe(400)
    expect(w.handle.raw.prepare('SELECT COUNT(*) AS n FROM ai_byok_keys').get()).toEqual({ n: 0 })
    expect(outbound).toHaveLength(0)
  })

  it('refuses BYOK storage when no master secret is configured', async () => {
    const w = await bootByok([], { vault: false })
    const res = await w.call('PUT', '/api/v1/ai/byok', 'alice', { workspaceId: w.A.ws, scope: 'workspace', provider: 'anthropic', apiKey: KEY_A })
    expect(res.status).toBe(503)
    expect(res.json.code).toBe('byok_unavailable')
    expect((await w.call('GET', `/api/v1/ai/settings?workspaceId=${w.A.ws}`, 'alice')).json.byok.enabled).toBe(false)
  })

  it('rejects loopback and private baseUrls for user-scoped BYOK even when OPENDKG_LLM_ALLOW_PRIVATE_URL=true', async () => {
    const outbound: Outbound[] = []
    const w = await bootByok(outbound, { env: { OPENDKG_LLM_ALLOW_PRIVATE_URL: 'true' } })

    for (const badUrl of [
      'http://127.0.0.1:11434/v1',
      'https://127.0.0.1:8443/v1',
      'https://localhost:8443/v1',
      'https://[::1]:8443/v1',
      'http://10.0.0.5:8080/v1',
      'https://192.168.1.20/v1'
    ]) {
      const res = await w.call('PUT', '/api/v1/ai/byok', 'bob', {
        workspaceId: w.A.ws,
        scope: 'user',
        provider: 'openai',
        apiKey: KEY_BOB,
        baseUrl: badUrl
      })
      expect(res.status).toBe(400)
      expect(res.json.code).toBe('invalid_credential')
    }

    // Sanctioned external HTTPS baseUrl is still accepted for user-scoped BYOK, and respects local_only policy.
    const validUser = await w.call('PUT', '/api/v1/ai/byok', 'bob', {
      workspaceId: w.A.ws,
      scope: 'user',
      provider: 'openai',
      apiKey: KEY_BOB,
      baseUrl: 'https://api.openai.com/v1'
    })
    expect(validUser.status).toBe(200)
    const nb = await w.notebookIn(w.A, 'alice')
    const blockedChat = await w.chat(nb, 'bob')
    expect(blockedChat.json).toMatchObject({ mode: 'extractive_fallback', blockedReason: 'policy_local_only' })
    expect(outbound).toHaveLength(0)

    // Workspace admins can still configure private LAN endpoints when deployment allows private URLs.
    const adminPrivate = await w.call('PUT', '/api/v1/ai/byok', 'alice', {
      workspaceId: w.A.ws,
      scope: 'workspace',
      provider: 'openai',
      apiKey: KEY_A,
      baseUrl: 'http://10.0.0.5:8080/v1'
    })
    expect(adminPrivate.status).toBe(200)
  })
})

describe('sanitized Activity Ledger audit (#122)', () => {
  it('records provider/model/policy/mode/tokens and nothing else', async () => {
    const calls: Calls = { llm: [], embed: [] }
    const w = await boot({ llm: mockLlm('anthropic', 'external_byok', calls), embedding: mockEmbedding('openai', 'external_byok', calls) })
    await w.policy('alice', { workspaceId: w.A.ws, llmEgressPolicy: 'byok_approved', consent: true })
    const nb = await w.notebookIn(w.A, 'alice')
    await w.chat(nb, 'alice')
    await w.call('POST', `/api/v1/notebooks/${nb}/studio`, 'alice', { kind: 'briefing' })
    const note = await w.store.create({
      type: 'note',
      workspaceId: w.A.ws,
      projectId: w.A.projectId,
      moduleId: w.A.moduleId,
      key: 'note/audit',
      title: 'Audit me',
      body: 'Confidential plan body',
      status: 'active',
      createdBy: w.people.alice!.id
    })
    await w.call('POST', `/api/v1/notes/${note.id}/enrich`, 'alice')

    const ledger = await w.call('GET', `/api/v1/ledger?workspaceId=${w.A.ws}&limit=200`, 'alice')
    expect(ledger.status).toBe(200)
    const items = ledger.json.items as Array<{ type: string; payload: Record<string, unknown> }>
    const inference = items.filter((e) => e.type === 'ai.inference')
    // Studio saves its artifact as a note, which is enriched in the background as well.
    const operations = [...new Set(inference.map((e) => e.payload.operation))].sort()
    expect(operations).toEqual(['note_enrichment', 'notebook_chat', 'studio_artifact'])
    for (const event of inference) {
      expect(event.payload).toMatchObject({
        provider: 'anthropic',
        model: 'anthropic-mock',
        egressPolicy: 'byok_approved',
        endpointClass: 'external_byok',
        mode: 'llm_synthesized',
        inputTokens: 11,
        outputTokens: 4
      })
    }
    const embeddings = items.filter((e) => e.type === 'ai.embedding')
    expect(embeddings.length).toBeGreaterThan(0)
    expect(embeddings[0]!.payload).toMatchObject({ operation: 'embedding', provider: 'openai', model: 'openai-embed' })
    expect(embeddings[0]!.payload.inputCount).toBeGreaterThan(0)

    // No prompts, completions, source text or credentials in any audit payload.
    const serialized = JSON.stringify([...inference, ...embeddings])
    for (const secret of [QUESTION, 'LLM answer', 'hashed at rest', 'Confidential plan body', 'Audit me', 'tldr', 'sk-', 'x-api-key']) {
      expect(serialized).not.toContain(secret)
    }
    expect(Object.keys(inference[0]!.payload).sort()).toEqual(
      ['endpointClass', 'egressPolicy', 'inputTokens', 'keySource', 'mode', 'model', 'moduleId', 'operation', 'outputTokens', 'provider'].sort()
    )
  })

  it('wires default aiRuntime from aiSettings when aiRuntime is omitted', async () => {
    vi.stubEnv('OPENDKG_MASTER_SECRET', MASTER)
    cleanups.push(async () => {
      vi.unstubAllEnvs()
    })

    const w = await boot()
    const settingsRes = await w.policy('alice', {
      workspaceId: w.A.ws,
      llmEgressPolicy: 'byok_approved',
      consent: true
    })
    expect(settingsRes.status).toBe(200)
    expect(settingsRes.json.byok.enabled).toBe(true)

    const byokRes = await w.call('PUT', '/api/v1/ai/byok', 'alice', {
      workspaceId: w.A.ws,
      scope: 'workspace',
      provider: 'anthropic',
      apiKey: KEY_A
    })
    expect(byokRes.status).toBe(200)
    expect(byokRes.json).toMatchObject({ scope: 'workspace', configured: true, provider: 'anthropic' })
  })

  it('does not audit calls that never reached a provider', async () => {
    const calls: Calls = { llm: [], embed: [] }
    const w = await boot({ llm: mockLlm('anthropic', 'external_byok', calls) })
    const nb = await w.notebookIn(w.A, 'alice')
    await w.chat(nb, 'alice')
    const ledger = await w.call('GET', `/api/v1/ledger?workspaceId=${w.A.ws}&limit=200`, 'alice')
    expect((ledger.json.items as Array<{ type: string }>).filter((e) => e.type.startsWith('ai.'))).toEqual([])
  })
})
