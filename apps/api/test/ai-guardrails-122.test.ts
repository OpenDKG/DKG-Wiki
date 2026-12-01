// SPDX-License-Identifier: GPL-3.0-or-later
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  AiProviderConfigError,
  AiProviderRequestError,
  assertSanctionedEndpoint,
  createAiProvidersFromConfig,
  createAiProvidersFromEnv,
  redactHeaders,
  redactSecrets,
  validateAiBaseUrl
} from '../src/ai-provider.js'
import { parseRetryAfter } from '../src/ai-guardrails.js'

const CONSUMER_TOKENS: Record<string, string> = {
  'Claude OAuth token': 'sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUv',
  'Claude web session token': 'sk-ant-sid01-AbCdEfGhIjKlMnOpQrStUv',
  'sessionKey cookie': 'sessionKey=sk-ant-sid01-xyz; other=1',
  'next-auth cookie': '__Secure-next-auth.session-token=abcdef123456',
  'Cookie header': 'Cookie: a=b; c=d',
  'JWT session token': 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'
}

function neverFetch() {
  return vi.fn(async () => {
    throw new Error('network must not be touched')
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init
  })
}

describe('credential shape guardrails (#122)', () => {
  for (const provider of ['openai', 'anthropic', 'gemini'] as const) {
    for (const [label, token] of Object.entries(CONSUMER_TOKENS)) {
      it(`rejects a ${label} as the ${provider} API key before any HTTP call`, () => {
        const fetchImpl = neverFetch()
        let thrown: unknown
        try {
          createAiProvidersFromConfig({ provider, apiKey: token, fetchImpl })
        } catch (error) {
          thrown = error
        }
        expect(thrown).toBeInstanceOf(AiProviderConfigError)
        expect((thrown as Error).message).not.toContain(token)
        expect(fetchImpl).not.toHaveBeenCalled()
      })
    }
  }

  it('rejects a consumer token supplied as the embedding key', () => {
    expect(() =>
      createAiProvidersFromConfig({
        provider: 'openai',
        apiKey: 'sk-proj-validdeveloperkey1234567890',
        embedApiKey: CONSUMER_TOKENS['Claude OAuth token'],
        fetchImpl: neverFetch()
      })
    ).toThrow(AiProviderConfigError)
  })

  it('accepts official developer key shapes', () => {
    expect(
      createAiProvidersFromConfig({ provider: 'anthropic', apiKey: 'sk-ant-api03-abcdefghijklmnop', fetchImpl: neverFetch() }).llm
    ).not.toBeNull()
    expect(
      createAiProvidersFromConfig({ provider: 'openai', apiKey: 'sk-proj-abcdefghijklmnopqrstuv', fetchImpl: neverFetch() }).llm
    ).not.toBeNull()
    expect(
      createAiProvidersFromConfig({ provider: 'gemini', apiKey: 'AIzaSyA1234567890abcdefghijklmnopqrstuv', fetchImpl: neverFetch() })
        .llm
    ).not.toBeNull()
  })

  it('env factory refuses a consumer token, stays offline and reports a redacted reason', () => {
    const token = CONSUMER_TOKENS['Claude OAuth token']!
    const providers = createAiProvidersFromEnv({
      OPENDKG_LLM_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: token
    })
    expect(providers.llm).toBeNull()
    expect(providers.configSummary.configured).toBe(false)
    expect(providers.configSummary.configError).toContain('sk-ant-oat')
    expect(JSON.stringify(providers)).not.toContain(token)
  })
})

describe('sanctioned endpoint allowlist (#122)', () => {
  const key = 'sk-proj-abcdefghijklmnopqrstuv'

  it.each([
    ['openai', 'https://api.openai.com/v1'],
    ['anthropic', 'https://api.anthropic.com'],
    ['gemini', 'https://generativelanguage.googleapis.com'],
    ['openai', 'https://us-central1-aiplatform.googleapis.com/v1'],
    ['openai', 'https://europe.aiplatform.googleapis.com/v1'],
    ['openai', 'https://openrouter.ai/api/v1'],
    ['openai', 'https://my-resource.openai.azure.com/openai'],
    ['openai', 'https://bedrock-runtime.us-east-1.amazonaws.com']
  ] as const)('allows %s at %s as external_byok', (provider, baseUrl) => {
    const providers = createAiProvidersFromConfig({ provider, apiKey: key, baseUrl, fetchImpl: neverFetch() })
    expect(providers.llm?.endpointClass).toBe('external_byok')
    expect(providers.configSummary.endpointClass).toBe('external_byok')
  })

  it.each([
    'https://claude.ai/api',
    'https://www.claude.ai/v1',
    'https://chatgpt.com/backend-api',
    'https://chat.openai.com/v1',
    'https://gemini.google.com/app',
    'https://aistudio.google.com/prompts',
    'https://api.chatgpt.com/v1'
  ])('rejects consumer web domain %s unconditionally, even with the gateway opt-in', (baseUrl) => {
    expect(() => validateAiBaseUrl(baseUrl, { allowPrivateUrl: true })).toThrow(AiProviderConfigError)
    expect(() =>
      createAiProvidersFromConfig({
        provider: 'openai',
        apiKey: key,
        baseUrl,
        allowCustomGateway: true,
        allowPrivateUrl: true,
        fetchImpl: neverFetch()
      })
    ).toThrow(AiProviderConfigError)
  })

  it('rejects an unofficial public proxy unless the enterprise gateway opt-in is set', () => {
    const baseUrl = 'https://chatgpt-bridge.example.com/v1'
    expect(() => createAiProvidersFromConfig({ provider: 'openai', apiKey: key, baseUrl, fetchImpl: neverFetch() })).toThrow(
      /not a sanctioned provider endpoint/
    )
    const gateway = createAiProvidersFromConfig({
      provider: 'openai',
      apiKey: key,
      baseUrl,
      allowCustomGateway: true,
      fetchImpl: neverFetch()
    })
    expect(gateway.llm?.endpointClass).toBe('external_byok')
  })

  it('does not match lookalike hosts', () => {
    for (const baseUrl of [
      'https://api.openai.com.evil.example/v1',
      'https://evil-api.openai.com.example/v1',
      'https://notgenerativelanguage.googleapis.com.example',
      'https://bedrock-runtime.us-east-1.amazonaws.com.evil.example'
    ]) {
      expect(() => assertSanctionedEndpoint(validateAiBaseUrl(baseUrl))).toThrow(AiProviderConfigError)
    }
  })

  it('keeps local runtimes allowed without the allowlist and classifies them as local', () => {
    const ollama = createAiProvidersFromConfig({ provider: 'ollama', fetchImpl: neverFetch() })
    expect(ollama.llm?.endpointClass).toBe('local')
    const lan = createAiProvidersFromConfig({
      provider: 'openai',
      baseUrl: 'http://10.0.0.8:8000/v1',
      allowPrivateUrl: true,
      fetchImpl: neverFetch()
    })
    expect(lan.llm?.endpointClass).toBe('local')
  })

  it('still enforces the existing SSRF / metadata / TLS checks', () => {
    expect(() => validateAiBaseUrl('http://169.254.169.254/latest', { allowPrivateUrl: true })).toThrow(AiProviderConfigError)
    expect(() => validateAiBaseUrl('http://metadata.google.internal/', { allowPrivateUrl: true })).toThrow(AiProviderConfigError)
    expect(() => validateAiBaseUrl('http://[fd00:ec2::254]/', { allowPrivateUrl: true })).toThrow(AiProviderConfigError)
    expect(() => validateAiBaseUrl('https://user:pw@api.openai.com/v1')).toThrow(AiProviderConfigError)
    expect(() => validateAiBaseUrl('https://api.openai.com/v1?x=1')).toThrow(AiProviderConfigError)
    expect(() => validateAiBaseUrl('http://api.openai.com/v1')).toThrow(AiProviderConfigError)
    expect(() => validateAiBaseUrl('http://10.0.0.5:11434')).toThrow(AiProviderConfigError)
    // A public host over plaintext HTTP is never sanctioned, even with the private-URL opt-in.
    expect(() =>
      createAiProvidersFromConfig({
        provider: 'openai',
        apiKey: key,
        baseUrl: 'http://api.openai.com/v1',
        allowPrivateUrl: true,
        allowCustomGateway: true,
        fetchImpl: neverFetch()
      })
    ).toThrow(AiProviderConfigError)
  })

  it('env flag OPENDKG_LLM_ALLOW_CUSTOM_GATEWAY enables an enterprise gateway', () => {
    const base = {
      OPENDKG_LLM_PROVIDER: 'openai',
      OPENDKG_LLM_API_KEY: key,
      OPENDKG_LLM_BASE_URL: 'https://llm-gateway.corp.example/v1'
    }
    expect(createAiProvidersFromEnv(base).llm).toBeNull()
    expect(createAiProvidersFromEnv({ ...base, OPENDKG_LLM_ALLOW_CUSTOM_GATEWAY: 'true' }).llm?.endpointClass).toBe('external_byok')
  })
})

describe('Gemini Developer API adapter (#122)', () => {
  it('uses x-goog-api-key against generativelanguage.googleapis.com and parses text + usage', async () => {
    const seen: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push({
        url: String(url),
        headers: init.headers as Record<string, string>,
        body: JSON.parse(String(init.body)) as Record<string, unknown>
      })
      if (String(url).endsWith(':batchEmbedContents')) {
        return jsonResponse({ embeddings: [{ values: [3, 4] }, { values: [0, 2] }] })
      }
      return jsonResponse({
        candidates: [{ content: { parts: [{ text: 'Gemini says ' }, { text: 'hello [1]' }] } }],
        usageMetadata: { promptTokenCount: 21, candidatesTokenCount: 5 },
        modelVersion: 'gemini-2.0-flash-001'
      })
    }) as unknown as typeof fetch

    const key = 'AIzaSyA1234567890abcdefghijklmnopqrstuv'
    const providers = createAiProvidersFromConfig({ provider: 'gemini', apiKey: key, fetchImpl })
    expect(providers.llm?.kind).toBe('gemini')
    expect(providers.embedding?.kind).toBe('gemini')

    const res = await providers.llm!.complete({
      system: 'Be brief',
      messages: [
        { role: 'user', content: 'Q1' },
        { role: 'assistant', content: 'A1' },
        { role: 'user', content: 'Q2' }
      ],
      temperature: 0.2,
      maxTokens: 64,
      jsonMode: true
    })
    expect(res).toMatchObject({
      text: 'Gemini says hello [1]',
      provider: 'gemini',
      model: 'gemini-2.0-flash-001',
      usage: { inputTokens: 21, outputTokens: 5 }
    })
    expect(seen[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent')
    expect(seen[0]!.headers['x-goog-api-key']).toBe(key)
    expect(seen[0]!.headers.authorization).toBeUndefined()
    expect(seen[0]!.body).toMatchObject({
      systemInstruction: { parts: [{ text: 'Be brief' }] },
      contents: [
        { role: 'user', parts: [{ text: 'Q1' }] },
        { role: 'model', parts: [{ text: 'A1' }] },
        { role: 'user', parts: [{ text: 'Q2' }] }
      ],
      generationConfig: { temperature: 0.2, maxOutputTokens: 64, responseMimeType: 'application/json' }
    })

    const vectors = await providers.embedding!.embed(['a', 'b'])
    expect(seen[1]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:batchEmbedContents')
    expect(vectors[0]).toEqual([0.6, 0.8])
    expect(vectors[1]).toEqual([0, 1])
    expect(JSON.stringify(providers.configSummary)).not.toContain(key)
  })
})

describe('error / log redaction (#122)', () => {
  it('scrubs credential headers, key prefixes and env names', () => {
    const samples = [
      'x-api-key: sk-ant-api03-SECRETSECRETSECRET',
      'x-goog-api-key=AIzaSyA1234567890abcdefghijklmnopqrstuv',
      'Authorization: Bearer sk-proj-SECRETSECRETSECRET',
      '{"authorization":"Bearer abcdefghijklmnop1234"}',
      'OPENDKG_LLM_API_KEY=sk-live-SECRETSECRETSECRET',
      'sk-ant-api03-SECRETSECRETSECRET and sk-SECRETSECRET1234',
      'AIzaSyA1234567890abcdefghijklmnopqrstuv',
      'sessionKey=abc123def456'
    ]
    for (const sample of samples) {
      const out = redactSecrets(sample)
      expect(out, sample).toContain('[REDACTED]')
      expect(out, sample).not.toMatch(/SECRETSECRET|AIzaSyA1234|abcdefghijklmnop1234|abc123def456/)
    }
    expect(redactSecrets('plain text stays')).toBe('plain text stays')
  })

  it('masks sensitive headers when logging', () => {
    expect(
      redactHeaders({
        'content-type': 'application/json',
        'x-api-key': 'sk-ant-api03-SECRETSECRET',
        'X-Goog-Api-Key': 'AIzaSyA1234567890abcdefghijklmnopqrstuv',
        Authorization: 'Bearer abc'
      })
    ).toEqual({
      'content-type': 'application/json',
      'x-api-key': '[REDACTED]',
      'X-Goog-Api-Key': '[REDACTED]',
      Authorization: '[REDACTED]'
    })
  })

  it('redacts secrets inside typed provider errors on every path', async () => {
    expect(new AiProviderConfigError('bad key sk-ant-api03-SECRETSECRETSECRET').message).not.toContain('SECRETSECRET')
    expect(new AiProviderRequestError('x', 'x-api-key: AIzaSyA1234567890abcdefghijklmnopqrstuv').message).not.toContain('AIzaSyA')

    const key = 'sk-proj-SECRETSECRETSECRET123456'
    const providers = createAiProvidersFromConfig({
      provider: 'openai',
      apiKey: key,
      fetchImpl: (async () =>
        jsonResponse({ error: `invalid key ${key}`, headers: { authorization: `Bearer ${key}` } }, { status: 401 })) as unknown as typeof fetch
    })
    let message = ''
    try {
      await providers.llm!.complete({ messages: [{ role: 'user', content: 'hi' }] })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('HTTP 401')
    expect(message).not.toContain('SECRETSECRET')
  })
})

describe('429/503 backoff honours Retry-After and caps (#122)', () => {
  const key = 'sk-proj-abcdefghijklmnopqrstuv'
  const messages = [{ role: 'user' as const, content: 'hi' }]
  const okBody = { choices: [{ message: { content: 'ok' } }] }

  function make(responses: Array<Response | (() => Response)>, extra: Parameters<typeof createAiProvidersFromConfig>[0] extends infer C ? Partial<C> : never = {}) {
    const calls: number[] = []
    const sleeps: number[] = []
    let i = 0
    const fetchImpl = (async () => {
      calls.push(Date.now())
      const next = responses[Math.min(i, responses.length - 1)]!
      i += 1
      return typeof next === 'function' ? next() : next
    }) as unknown as typeof fetch
    const providers = createAiProvidersFromConfig({
      provider: 'openai',
      apiKey: key,
      fetchImpl,
      sleepImpl: async (ms) => {
        sleeps.push(ms)
      },
      ...extra
    })
    return { llm: providers.llm!, calls, sleeps }
  }

  it('waits for Retry-After seconds then succeeds', async () => {
    const { llm, calls, sleeps } = make([
      new Response('{}', { status: 429, headers: { 'retry-after': '2' } }),
      jsonResponse(okBody)
    ])
    await expect(llm.complete({ messages })).resolves.toMatchObject({ text: 'ok' })
    expect(sleeps).toEqual([2000])
    expect(calls).toHaveLength(2)
  })

  it('parses HTTP-date Retry-After and retries 503', async () => {
    const at = new Date(Date.now() + 3000).toUTCString()
    expect(parseRetryAfter(at)).toBeGreaterThan(1000)
    expect(parseRetryAfter('abc')).toBeNull()
    const { llm, sleeps } = make([new Response('{}', { status: 503, headers: { 'retry-after': at } }), jsonResponse(okBody)])
    await llm.complete({ messages })
    expect(sleeps).toHaveLength(1)
    expect(sleeps[0]).toBeGreaterThan(1000)
    expect(sleeps[0]).toBeLessThanOrEqual(3000)
  })

  it('uses bounded exponential backoff without a hint and stops after maxRetries', async () => {
    const { llm, calls, sleeps } = make([new Response('{}', { status: 429 })], { maxRetries: 3 })
    await expect(llm.complete({ messages })).rejects.toMatchObject({ code: 'http_429', status: 429 })
    expect(calls).toHaveLength(4)
    expect(sleeps).toEqual([500, 1000, 2000])
    expect(Math.min(...sleeps)).toBeGreaterThanOrEqual(250)
  })

  it('caps each wait at maxRetryDelayMs', async () => {
    const { llm, sleeps } = make([new Response('{}', { status: 429 })], { maxRetries: 5, maxRetryDelayMs: 1200 })
    await expect(llm.complete({ messages })).rejects.toBeInstanceOf(AiProviderRequestError)
    expect(Math.max(...sleeps)).toBeLessThanOrEqual(1200)
    expect(sleeps).toEqual([500, 1000, 1200, 1200, 1200])
  })

  it('does not wait out an unreasonable Retry-After; surfaces it instead', async () => {
    const { llm, calls, sleeps } = make([new Response('{}', { status: 429, headers: { 'retry-after': '3600' } })])
    await expect(llm.complete({ messages })).rejects.toMatchObject({ code: 'http_429', retryAfterMs: 3_600_000 })
    expect(sleeps).toEqual([])
    expect(calls).toHaveLength(1)
  })

  it('maxRetries: 0 disables retries and never retries other statuses', async () => {
    const zero = make([new Response('{}', { status: 429 })], { maxRetries: 0 })
    await expect(zero.llm.complete({ messages })).rejects.toMatchObject({ code: 'http_429' })
    expect(zero.calls).toHaveLength(1)
    const server = make([new Response('{}', { status: 500 })])
    await expect(server.llm.complete({ messages })).rejects.toMatchObject({ code: 'http_500' })
    expect(server.calls).toHaveLength(1)
  })

  it('the request timeout bounds the whole retry sequence', async () => {
    const calls: number[] = []
    const providers = createAiProvidersFromConfig({
      provider: 'openai',
      apiKey: key,
      timeoutMs: 1000,
      maxRetryDelayMs: 10_000,
      fetchImpl: (async () => {
        calls.push(1)
        return new Response('{}', { status: 429, headers: { 'retry-after': '5' } })
      }) as unknown as typeof fetch
    })
    const started = Date.now()
    await expect(providers.llm!.complete({ messages })).rejects.toMatchObject({ code: 'timeout' })
    expect(Date.now() - started).toBeLessThan(4000)
    expect(calls).toHaveLength(1)
  })
})

describe('no consumer CLI subprocesses (#122)', () => {
  const root = fileURLToPath(new URL('../../..', import.meta.url))

  function sourceFiles(dir: string): string[] {
    const out: string[] = []
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === 'dist') continue
      const full = join(dir, entry)
      if (statSync(full).isDirectory()) out.push(...sourceFiles(full))
      else if (/\.(ts|tsx|mts|js|mjs)$/.test(entry)) out.push(full)
    }
    return out
  }

  it('apps/api, apps/cli and packages never import child_process or spawn a CLI', () => {
    const dirs = [join(root, 'apps/api/src'), join(root, 'apps/cli/src')]
    for (const pkg of readdirSync(join(root, 'packages'))) dirs.push(join(root, 'packages', pkg, 'src'))
    const offenders: string[] = []
    for (const dir of dirs) {
      let files: string[]
      try {
        files = sourceFiles(dir)
      } catch {
        continue
      }
      for (const file of files) {
        const text = readFileSync(file, 'utf8')
        if (/child_process|\bexecFile(Sync)?\(|\bspawn(Sync)?\(|\bexecSync\(|\bfork\(/.test(text)) offenders.push(file)
      }
    }
    expect(offenders).toEqual([])
  })
})
