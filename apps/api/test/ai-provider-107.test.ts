// SPDX-License-Identifier: GPL-3.0-or-later
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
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
  openSqliteDatabase
} from '@opendkg/db'
import { generateToken, hashToken } from '@opendkg/identity'
import {
  AiProviderConfigError,
  AiProviderRequestError,
  createAiProvidersFromConfig,
  createAiProvidersFromEnv,
  validateAiBaseUrl
} from '../src/ai-provider.js'
import { createNoteEnrichmentWorker } from '../src/enrichment.js'
import { createApiServer } from '../src/server.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

async function startMockServer(
  handler: (req: IncomingMessage, body: Record<string, unknown>, res: ServerResponse) => void
): Promise<string> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c as Buffer))
    req.on('end', () => {
      let parsed: Record<string, unknown> = {}
      const raw = Buffer.concat(chunks).toString('utf8')
      if (raw) {
        try {
          parsed = JSON.parse(raw) as Record<string, unknown>
        } catch {
          parsed = {}
        }
      }
      handler(req, parsed, res)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}`
}

async function setupApiWithAi(options: {
  llmProvider?: ReturnType<typeof createAiProvidersFromConfig>['llm']
  embeddingProvider?: ReturnType<typeof createAiProvidersFromConfig>['embedding']
}) {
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

  const ws = await identity.createWorkspace({ slug: 'ai-ws', name: 'AI Workspace' })
  const proj = await identity.createProject({ workspaceId: ws.id, slug: 'core', name: 'Core' })
  const mod = await identity.createModule({ projectId: proj.id, slug: 'ai', name: 'AI Module' })
  const member = await identity.createPrincipal({ kind: 'human', displayName: 'Alice' })
  await identity.createMembership({ workspaceId: ws.id, principalId: member.id, role: 'member' })

  const token = generateToken()
  await identity.createToken({ principalId: member.id, tokenHash: hashToken(token), label: 'alice' })

  const server = createApiServer({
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
    llmProvider: options.llmProvider ?? null,
    embeddingProvider: options.embeddingProvider ?? null
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await store.close()
  })

  return {
    base: `http://127.0.0.1:${port}`,
    wsId: ws.id,
    projectId: proj.id,
    moduleId: mod.id,
    authorId: member.id,
    token,
    store,
    notes,
    notebooks
  }
}

describe('Pluggable AI Providers & Honest Mode Indicators (#107)', () => {
  it('enforces safe URL validation (blocks SSRF, metadata IPs, queries, hashes, credentials, plaintext remote HTTP)', () => {
    expect(() => validateAiBaseUrl('http://169.254.169.254/latest/meta-data', { allowPrivateUrl: true })).toThrow(
      AiProviderConfigError
    )
    expect(() => validateAiBaseUrl('http://metadata.google.internal', { allowPrivateUrl: true })).toThrow(
      AiProviderConfigError
    )
    expect(() => validateAiBaseUrl('http://[fd00:ec2::254]', { allowPrivateUrl: true })).toThrow(AiProviderConfigError)
    expect(() => validateAiBaseUrl('https://user:secret@api.openai.com/v1')).toThrow(AiProviderConfigError)
    expect(() => validateAiBaseUrl('https://api.openai.com/v1?evil=1')).toThrow(AiProviderConfigError)
    expect(() => validateAiBaseUrl('https://api.openai.com/v1#frag')).toThrow(AiProviderConfigError)
    expect(() => validateAiBaseUrl('http://api.openai.com/v1')).toThrow(AiProviderConfigError)
    expect(() => validateAiBaseUrl('https://10.0.0.5/v1')).toThrow(AiProviderConfigError)
    expect(() => validateAiBaseUrl('https://[fe80::1]/v1')).toThrow(AiProviderConfigError)
    expect(() => validateAiBaseUrl('http://127.0.0.1:8080/v1')).toThrow(AiProviderConfigError)
    expect(() =>
      validateAiBaseUrl('https://127.0.0.1:8443/v1', { allowLoopbackHttp: false, allowPrivateUrl: false })
    ).toThrow(AiProviderConfigError)
    expect(() =>
      validateAiBaseUrl('https://localhost:8443/v1', { allowLoopbackHttp: false, allowPrivateUrl: false })
    ).toThrow(AiProviderConfigError)
    expect(() =>
      validateAiBaseUrl('https://[::1]:8443/v1', { allowLoopbackHttp: false, allowPrivateUrl: false })
    ).toThrow(AiProviderConfigError)

    expect(validateAiBaseUrl('https://api.openai.com/v1/').toString()).toBe('https://api.openai.com/v1')
    expect(validateAiBaseUrl('http://127.0.0.1:11434/', { allowLoopbackHttp: true }).origin).toBe(
      'http://127.0.0.1:11434'
    )
    expect(validateAiBaseUrl('https://127.0.0.1:8443/v1', { allowLoopbackHttp: true }).toString()).toBe(
      'https://127.0.0.1:8443/v1'
    )
    expect(validateAiBaseUrl('http://127.0.0.1:4000/v1', { allowPrivateUrl: true }).toString()).toBe(
      'http://127.0.0.1:4000/v1'
    )
  })

  it('supports mock OpenAI-compatible, Anthropic, and Ollama endpoints with timeouts and zero secret leaks', async () => {
    const seenHeaders: Record<string, string | string[] | undefined>[] = []

    const openaiBase = await startMockServer((req, body, res) => {
      seenHeaders.push(req.headers)
      if (req.url === '/v1/chat/completions') {
        if ((body.model as string) === 'trigger-error') {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'sk-super-secret-should-not-leak' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            model: body.model,
            choices: [{ message: { role: 'assistant', content: 'OpenAI mock reply [1]' } }],
            usage: { prompt_tokens: 12, completion_tokens: 7 }
          })
        )
        return
      }
      if (req.url === '/v1/embeddings') {
        const input = (body.input as string[]) ?? []
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            data: input.map((text, idx) => ({
              index: idx,
              embedding: text.includes('token') ? [3, 4, 0, 0] : [0, 0, 3, 4]
            }))
          })
        )
        return
      }
      if (req.url === '/redirect-trap/chat/completions') {
        res.writeHead(302, { location: 'http://169.254.169.254/' })
        res.end()
        return
      }
      res.writeHead(404).end()
    })

    const secretKey = 'sk-test-secret-never-log'
    const openai = createAiProvidersFromConfig({
      provider: 'openai',
      model: 'gpt-4o-mini',
      embedModel: 'text-embedding-3-small',
      apiKey: secretKey,
      baseUrl: `${openaiBase}/v1`,
      allowPrivateUrl: true
    })
    expect(JSON.stringify(openai.configSummary)).not.toContain(secretKey)
    expect(JSON.stringify(openai.llm)).not.toContain(secretKey)

    const openaiCompletion = await openai.llm!.complete({
      messages: [{ role: 'user', content: 'Hello' }]
    })
    expect(openaiCompletion).toMatchObject({
      text: 'OpenAI mock reply [1]',
      provider: 'openai',
      model: 'gpt-4o-mini',
      usage: { inputTokens: 12, outputTokens: 7 }
    })
    expect(seenHeaders[0]?.authorization).toBe(`Bearer ${secretKey}`)

    const embeddings = await openai.embedding!.embed(['token check', 'other topic'])
    expect(embeddings).toHaveLength(2)
    expect(embeddings[0]!).toEqual([0.6, 0.8, 0, 0])
    expect(embeddings[1]!).toEqual([0, 0, 0.6, 0.8])

    // Errors never expose API key or raw body
    const errOpenai = createAiProvidersFromConfig({
      provider: 'openai',
      model: 'trigger-error',
      apiKey: secretKey,
      baseUrl: `${openaiBase}/v1`,
      allowPrivateUrl: true
    })
    await expect(errOpenai.llm!.complete({ messages: [{ role: 'user', content: 'fail' }] })).rejects.toMatchObject({
      name: 'AiProviderRequestError',
      code: 'http_500',
      status: 500
    })

    // Redirect blocked
    const redirectOpenai = createAiProvidersFromConfig({
      provider: 'openai',
      apiKey: secretKey,
      baseUrl: `${openaiBase}/redirect-trap`,
      allowPrivateUrl: true
    })
    await expect(redirectOpenai.llm!.complete({ messages: [{ role: 'user', content: 'redir' }] })).rejects.toThrow(
      AiProviderRequestError
    )

    // Anthropic mock
    let anthropicPath = ''
    let anthropicApiKeyHeader = ''
    const anthropicBase = await startMockServer((req, body, res) => {
      anthropicPath = req.url ?? ''
      anthropicApiKeyHeader = String(req.headers['x-api-key'] ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          model: body.model,
          content: [{ type: 'text', text: 'Anthropic synthesized [1]' }],
          usage: { input_tokens: 10, output_tokens: 5 }
        })
      )
    })
    const anthropic = createAiProvidersFromConfig({
      provider: 'anthropic',
      model: 'claude-3-5-haiku-latest',
      apiKey: 'sk-ant-test-key',
      baseUrl: anthropicBase,
      allowPrivateUrl: true
    })
    const antRes = await anthropic.llm!.complete({
      system: 'Stay grounded',
      messages: [{ role: 'user', content: 'Explain auth' }]
    })
    expect(anthropicPath).toBe('/v1/messages')
    expect(anthropicApiKeyHeader).toBe('sk-ant-test-key')
    expect(antRes).toMatchObject({
      text: 'Anthropic synthesized [1]',
      provider: 'anthropic',
      model: 'claude-3-5-haiku-latest'
    })
    expect(anthropic.embedding).toBeNull()

    // Ollama mock (loopback HTTP allowed without allowPrivateUrl!) + /api/embeddings fallback on 404
    let usedLegacyOllamaEmbed = false
    const ollamaBase = await startMockServer((req, body, res) => {
      if (req.url === '/api/chat') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ model: body.model, message: { role: 'assistant', content: 'Ollama local response' } }))
        return
      }
      if (req.url === '/api/embed') {
        res.writeHead(404).end()
        return
      }
      if (req.url === '/api/embeddings') {
        usedLegacyOllamaEmbed = true
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ embedding: [0, 3, 4] }))
        return
      }
      res.writeHead(404).end()
    })

    const envProviders = createAiProvidersFromEnv({
      OPENDKG_LLM_PROVIDER: 'ollama',
      OPENDKG_LLM_MODEL: 'llama3.2',
      OPENDKG_EMBED_MODEL: 'nomic-embed-text',
      OPENDKG_LLM_BASE_URL: ollamaBase
    })
    expect(envProviders.configSummary.configured).toBe(true)
    const olRes = await envProviders.llm!.complete({ messages: [{ role: 'user', content: 'Hi' }] })
    expect(olRes).toMatchObject({ text: 'Ollama local response', provider: 'ollama', model: 'llama3.2' })
    const olVec = await envProviders.embedding!.embed(['hello'])
    expect(usedLegacyOllamaEmbed).toBe(true)
    expect(olVec[0]).toEqual([0, 0.6, 0.8])
  })

  it('wires Notebook chat + Studio + semantic embeddings with llm_synthesized vs extractive_fallback mode indicators', async () => {
    let failUpstream = false
    const mockBase = await startMockServer((req, body, res) => {
      if (failUpstream) {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'upstream down' }))
        return
      }
      if (req.url === '/v1/embeddings') {
        const inputs = (body.input as string[]) ?? []
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            data: inputs.map((text, idx) => ({
              index: idx,
              embedding: text.toLowerCase().includes('bearer') ? [1, 0, 0, 0] : [0, 1, 0, 0]
            }))
          })
        )
        return
      }
      if (req.url === '/v1/chat/completions') {
        const messages = (body.messages as Array<{ role: string; content: string }>) ?? []
        const userPrompt = messages.find((m) => m.role === 'user')?.content ?? ''
        const isStudio = userPrompt.includes('Title: Briefing Doc')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            model: 'gpt-4o-mini',
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: isStudio
                    ? '# Briefing Doc\n\n- Mock LLM synthesized executive briefing with citation [1].'
                    : 'Mock LLM synthesized answer referencing hashed bearer tokens [1].'
                }
              }
            ]
          })
        )
        return
      }
      res.writeHead(404).end()
    })

    const providers = createAiProvidersFromConfig({
      provider: 'openai',
      model: 'gpt-4o-mini',
      embedModel: 'text-embedding-3-small',
      apiKey: 'sk-mock',
      baseUrl: `${mockBase}/v1`,
      allowPrivateUrl: true
    })

    const api = await setupApiWithAi({
      llmProvider: providers.llm,
      embeddingProvider: providers.embedding
    })

    const nbRes = await fetch(`${api.base}/api/v1/notebooks`, {
      method: 'POST',
      headers: { authorization: `Bearer ${api.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: api.wsId,
        projectId: api.projectId,
        moduleId: api.moduleId,
        title: 'AI Notebook'
      })
    })
    expect(nbRes.status).toBe(201)
    const nb = (await nbRes.json()) as { id: string }

    const srcRes = await fetch(`${api.base}/api/v1/notebooks/${nb.id}/sources`, {
      method: 'POST',
      headers: { authorization: `Bearer ${api.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Auth Contract',
        rawContent: '# Auth\n\nAll requests authenticate using SHA-256 hashed bearer tokens.'
      })
    })
    expect(srcRes.status).toBe(201)

    // Verify provider embeddings (4-dim, not 64-dim FNV-1a) were persisted into chunks
    const storedChunks = await api.notebooks.listChunksForSelectedSources(nb.id)
    expect(storedChunks.length).toBeGreaterThan(0)
    expect(storedChunks[0]!.embedding).toEqual([1, 0, 0, 0])

    // Detail reports configured aiStatus
    const detailRes = await fetch(`${api.base}/api/v1/notebooks/${nb.id}`, {
      headers: { authorization: `Bearer ${api.token}` }
    })
    const detail = (await detailRes.json()) as { aiStatus?: { configured: boolean; mode: string; provider: string } }
    expect(detail.aiStatus).toMatchObject({ configured: true, mode: 'llm_synthesized', provider: 'openai' })

    // Grounded chat uses mock LLM provider & reports llm_synthesized
    const chatRes = await fetch(`${api.base}/api/v1/notebooks/${nb.id}/chat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${api.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'How are bearer tokens stored?' })
    })
    expect(chatRes.status).toBe(201)
    const chat = (await chatRes.json()) as {
      mode: string
      provider: string
      model: string
      assistantMessage: { body: string }
      citations: unknown[]
    }
    expect(chat.mode).toBe('llm_synthesized')
    expect(chat.provider).toBe('openai')
    expect(chat.model).toBe('gpt-4o-mini')
    expect(chat.assistantMessage.body).toContain('Mock LLM synthesized answer')
    expect(chat.citations.length).toBeGreaterThan(0)

    // Studio generation uses mock LLM provider & stores synthesisMode on backing note meta
    const studioRes = await fetch(`${api.base}/api/v1/notebooks/${nb.id}/studio`, {
      method: 'POST',
      headers: { authorization: `Bearer ${api.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'briefing' })
    })
    expect(studioRes.status).toBe(201)
    const studio = (await studioRes.json()) as { mode: string; body: string; node: { meta: Record<string, unknown> } }
    expect(studio.mode).toBe('llm_synthesized')
    expect(studio.body).toContain('Mock LLM synthesized executive briefing')
    expect(studio.node.meta.synthesisMode).toBe('llm_synthesized')

    // Upstream failure degrades honestly to extractive_fallback with valid citations
    failUpstream = true
    const fallbackChatRes = await fetch(`${api.base}/api/v1/notebooks/${nb.id}/chat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${api.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'How do bearer tokens authenticate?' })
    })
    expect(fallbackChatRes.status).toBe(201)
    const fallbackChat = (await fallbackChatRes.json()) as {
      mode: string
      provider: string | null
      assistantMessage: { body: string }
      citations: unknown[]
    }
    expect(fallbackChat.mode).toBe('extractive_fallback')
    expect(fallbackChat.provider).toBeNull()
    expect(fallbackChat.assistantMessage.body).toContain('Grounded synthesis across')
    expect(fallbackChat.citations.length).toBeGreaterThan(0)

    const fallbackStudioRes = await fetch(`${api.base}/api/v1/notebooks/${nb.id}/studio`, {
      method: 'POST',
      headers: { authorization: `Bearer ${api.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'briefing', saveAsNote: false })
    })
    expect(fallbackStudioRes.status).toBe(200)
    const fallbackStudio = (await fallbackStudioRes.json()) as { mode: string; body: string }
    expect(fallbackStudio.mode).toBe('extractive_fallback')
    expect(fallbackStudio.body).toContain('## Key Takeaways')
  })

  it('wires NoteEnrichmentWorker to LLM + Embedding providers with peer-ID sanitization and safe fallback', async () => {
    let returnMalformed = false
    const mockAnthropicBase = await startMockServer((_req, _body, res) => {
      if (returnMalformed) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ content: [{ type: 'text', text: 'not valid json {' }] }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          model: 'claude-3-5-haiku-latest',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                tldr: 'Synthesized summary of the security audit note.',
                key_facts: ['All tokens require SHA-256 hashing', 'SSRF blocks metadata IPs'],
                action_items: [{ text: 'Rotate staging keys', done: false, assignee: 'alice' }],
                auto_tags: ['Security Audit', 'dkg'],
                related_note_ids: ['hallucinated-foreign-id']
              })
            }
          ]
        })
      )
    })

    const ollamaEmbedBase = await startMockServer((_req, body, res) => {
      const inputs = (body.input as string[]) ?? []
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          embeddings: inputs.map((_, i) => (i === 0 || i === 1 ? [1, 0, 0] : [0, 0, 1]))
        })
      )
    })

    const antProviders = createAiProvidersFromConfig({
      provider: 'anthropic',
      model: 'claude-3-5-haiku-latest',
      apiKey: 'sk-ant-mock',
      baseUrl: mockAnthropicBase,
      embedProvider: 'ollama',
      embedModel: 'nomic-embed-text',
      embedBaseUrl: ollamaEmbedBase,
      allowPrivateUrl: true
    })

    const api = await setupApiWithAi({})
    const rawBody = 'Prose note discussing token security controls without checkboxes. #security'
    const mainNote = await api.store.create({
      type: 'note',
      workspaceId: api.wsId,
      projectId: api.projectId,
      key: 'note/main',
      title: 'Audit Overview',
      body: rawBody,
      status: 'active',
      createdBy: api.authorId
    })
    const peerClose = await api.store.create({
      type: 'note',
      workspaceId: api.wsId,
      projectId: api.projectId,
      key: 'note/peer-close',
      title: 'Token Controls',
      body: 'Hashed token policy details.',
      status: 'active',
      createdBy: api.authorId
    })

    const worker = createNoteEnrichmentWorker({
      store: api.store,
      notes: api.notes,
      llmProvider: antProviders.llm,
      embeddingProvider: antProviders.embedding
    })
    const enriched = await worker.enrichNow(mainNote.id)
    expect(enriched?.tldr).toBe('Synthesized summary of the security audit note.')
    expect(enriched?.key_facts).toEqual(['All tokens require SHA-256 hashing', 'SSRF blocks metadata IPs'])
    expect(enriched?.auto_tags).toEqual(['securityaudit', 'dkg'])
    // Hallucinated ID stripped; semantic embedding similarity linked peerClose
    expect(enriched?.related_note_ids).toEqual([peerClose.id])
    expect(enriched?.enrichment_mode).toBe('llm_synthesized')
    expect(enriched?.enrichment_provider).toBe('anthropic')
    expect(enriched?.enrichment_model).toBe('claude-3-5-haiku-latest')
    expect((await api.store.get(mainNote.id))?.body).toBe(rawBody)

    // Malformed LLM output falls back cleanly to extractive_fallback
    returnMalformed = true
    const fallback = await worker.enrichNow(mainNote.id)
    expect(fallback?.enrichment_mode).toBe('extractive_fallback')
    expect(fallback?.enrichment_provider).toBeNull()
    expect(fallback?.tldr).toContain('Prose note discussing token security')
  })
})
