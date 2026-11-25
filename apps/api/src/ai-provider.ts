import { isIP } from 'node:net'

export type AiProviderKind = 'openai' | 'anthropic' | 'ollama' | 'none'
export type ActiveAiProviderKind = Exclude<AiProviderKind, 'none'>
export type SynthesisMode = 'llm_synthesized' | 'extractive_fallback'

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface LlmCompleteInput {
  system?: string
  messages: LlmMessage[]
  maxTokens?: number
  temperature?: number
  jsonMode?: boolean
}

export interface LlmCompleteResult {
  text: string
  provider: ActiveAiProviderKind
  model: string
  usage?: {
    inputTokens?: number
    outputTokens?: number
  }
}

export interface LlmProvider {
  readonly kind: ActiveAiProviderKind
  readonly model: string
  complete(input: LlmCompleteInput): Promise<LlmCompleteResult>
}

export interface EmbeddingProvider {
  readonly kind: ActiveAiProviderKind
  readonly model: string
  embed(texts: string[]): Promise<number[][]>
}

export interface AiProviderConfig {
  provider: AiProviderKind
  model?: string
  embedProvider?: AiProviderKind
  embedModel?: string
  apiKey?: string
  embedApiKey?: string
  baseUrl?: string
  embedBaseUrl?: string
  timeoutMs?: number
  allowPrivateUrl?: boolean
  fetchImpl?: typeof fetch
}

export interface AiProviders {
  readonly llm: LlmProvider | null
  readonly embedding: EmbeddingProvider | null
  readonly configSummary: {
    provider: AiProviderKind
    llmModel: string | null
    embedModel: string | null
    configured: boolean
  }
}

export class AiProviderConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AiProviderConfigError'
  }
}

export class AiProviderRequestError extends Error {
  readonly code: string
  readonly status?: number

  constructor(code: string, message: string, status?: number) {
    super(message)
    this.name = 'AiProviderRequestError'
    this.code = code
    this.status = status
  }
}

const DEFAULT_TIMEOUT_MS = 20_000
const MIN_TIMEOUT_MS = 1_000
const MAX_TIMEOUT_MS = 120_000

const DEFAULT_URLS: Record<ActiveAiProviderKind, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  ollama: 'http://127.0.0.1:11434'
}

const DEFAULT_LLM_MODELS: Record<ActiveAiProviderKind, string> = {
  openai: 'gpt-4o-mini',
  anthropic: 'claude-3-5-haiku-latest',
  ollama: 'llama3.2'
}

const DEFAULT_EMBED_MODELS: Partial<Record<ActiveAiProviderKind, string>> = {
  openai: 'text-embedding-3-small',
  ollama: 'nomic-embed-text'
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1))
  if (nums.some((n) => n < 0 || n > 255)) return null
  return nums as [number, number, number, number]
}

function isCloudMetadataIpv4(octets: [number, number, number, number]): boolean {
  return octets[0] === 169 && octets[1] === 254 && octets[2] === 169 && octets[3] === 254
}

function classifyIpv4(octets: [number, number, number, number]): {
  isLoopback: boolean
  isPrivateOrReserved: boolean
  isMetadata: boolean
} {
  const [a, b, c] = octets
  const isMetadata = isCloudMetadataIpv4(octets)
  const isLoopback = a === 127
  const isPrivateOrReserved =
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  return { isLoopback, isPrivateOrReserved, isMetadata }
}

function expandIpv6(raw: string): number[] | null {
  const withoutZone = raw.split('%')[0]!.toLowerCase()
  const parts = withoutZone.split('::')
  if (parts.length > 2) return null

  const parseSegmentList = (segStr: string): number[] | null => {
    if (!segStr) return []
    const items = segStr.split(':')
    const out: number[] = []
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!
      if (item.includes('.')) {
        if (i !== items.length - 1) return null
        const octets = parseIpv4Octets(item)
        if (!octets) return null
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(item)) return null
        out.push(Number.parseInt(item, 16))
      }
    }
    return out
  }

  const head = parseSegmentList(parts[0]!)
  if (!head) return null
  if (parts.length === 1) {
    return head.length === 8 ? head : null
  }
  const tail = parseSegmentList(parts[1]!)
  if (!tail) return null
  const missing = 8 - head.length - tail.length
  if (missing < 0) return null
  return [...head, ...new Array<number>(missing).fill(0), ...tail]
}

function classifyHost(rawHostname: string): {
  isLoopback: boolean
  isPrivateOrReserved: boolean
  isMetadata: boolean
} {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (host === 'metadata.google.internal') {
    return { isLoopback: false, isPrivateOrReserved: true, isMetadata: true }
  }
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return { isLoopback: true, isPrivateOrReserved: true, isMetadata: false }
  }
  if (host.endsWith('.local') || host.endsWith('.internal')) {
    return { isLoopback: false, isPrivateOrReserved: true, isMetadata: false }
  }

  const ipVersion = isIP(host)
  if (ipVersion === 4) {
    const octets = parseIpv4Octets(host)
    if (!octets) return { isLoopback: false, isPrivateOrReserved: true, isMetadata: false }
    return classifyIpv4(octets)
  }

  if (ipVersion === 6) {
    const h = expandIpv6(host)
    if (!h) return { isLoopback: false, isPrivateOrReserved: true, isMetadata: false }

    const isUnspecified = h.every((v) => v === 0)
    const isLoopback = h.slice(0, 7).every((v) => v === 0) && h[7] === 1
    if (isLoopback) return { isLoopback: true, isPrivateOrReserved: true, isMetadata: false }
    if (isUnspecified) return { isLoopback: false, isPrivateOrReserved: true, isMetadata: false }

    // ::ffff:0:0/96 IPv4-mapped IPv6
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
      return classifyIpv4([(h[6]! >> 8) & 0xff, h[6]! & 0xff, (h[7]! >> 8) & 0xff, h[7]! & 0xff])
    }

    // AWS EC2 IPv6 metadata fd00:ec2::254
    if (h[0] === 0xfd00 && h[1] === 0x0ec2 && h.slice(2, 7).every((v) => v === 0) && h[7] === 0x0254) {
      return { isLoopback: false, isPrivateOrReserved: true, isMetadata: true }
    }

    const isUla = (h[0]! & 0xfe00) === 0xfc00 // fc00::/7
    const isLinkLocal = (h[0]! & 0xffc0) === 0xfe80 // fe80::/10
    const isDiscard = h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0 // 100::/64
    const isDoc = h[0] === 0x2001 && h[1] === 0x0db8 // 2001:db8::/32
    const is6to4 = h[0] === 0x2002 // 2002::/16
    const isNat64 = h[0] === 0x0064 && h[1] === 0xff9b && (h[2] === 0x0001 || (h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0))
    const isMulticast = (h[0]! & 0xff00) === 0xff00

    return {
      isLoopback: false,
      isPrivateOrReserved: isUla || isLinkLocal || isDiscard || isDoc || is6to4 || isNat64 || isMulticast,
      isMetadata: false
    }
  }

  return { isLoopback: false, isPrivateOrReserved: false, isMetadata: false }
}

/**
 * Validate AI provider base URLs against SSRF, query/hash smuggling, credentials, and insecure remote HTTP.
 */
export function validateAiBaseUrl(
  raw: string,
  options: { allowLoopbackHttp?: boolean; allowPrivateUrl?: boolean } = {}
): URL {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new AiProviderConfigError('Invalid AI provider base URL')
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AiProviderConfigError('AI provider base URL must use http or https')
  }
  if (parsed.username || parsed.password) {
    throw new AiProviderConfigError('AI provider base URL must not embed credentials')
  }
  if (parsed.search || parsed.hash) {
    throw new AiProviderConfigError('AI provider base URL must not contain query or hash fragments')
  }

  const hostClass = classifyHost(parsed.hostname)
  if (hostClass.isMetadata) {
    throw new AiProviderConfigError('AI provider base URL cannot target metadata services')
  }

  const allowPrivate = options.allowPrivateUrl === true
  const allowLoopbackHttp = options.allowLoopbackHttp === true || allowPrivate

  if (parsed.protocol === 'http:') {
    if (hostClass.isLoopback) {
      if (!allowLoopbackHttp) {
        throw new AiProviderConfigError('Loopback HTTP AI URL requires local provider or private URL opt-in')
      }
    } else if (!allowPrivate) {
      throw new AiProviderConfigError('Remote AI provider base URL must use HTTPS')
    }
  }

  if (!hostClass.isLoopback && hostClass.isPrivateOrReserved && !allowPrivate) {
    throw new AiProviderConfigError('AI provider base URL cannot target private or reserved networks')
  }

  parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/'
  return parsed
}

function resolveJoinUrl(base: URL, suffix: string): string {
  const prefix = base.pathname === '/' ? '' : base.pathname
  const normalizedSuffix = suffix.startsWith('/') ? suffix : `/${suffix}`
  return `${base.origin}${prefix}${normalizedSuffix}`
}

function clampTimeout(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_TIMEOUT_MS
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(raw)))
}

function l2NormalizeVector(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new AiProviderRequestError('invalid_vector', 'Provider returned an invalid embedding vector')
  }
  const vec: number[] = []
  let sqSum = 0
  for (const val of raw) {
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      throw new AiProviderRequestError('invalid_vector', 'Provider embedding contains non-finite values')
    }
    vec.push(val)
    sqSum += val * val
  }
  const norm = Math.sqrt(sqSum)
  if (norm === 0) return vec
  return vec.map((v) => Number((v / norm).toFixed(6)))
}

async function postJson(input: {
  url: string
  headers: Record<string, string>
  body: unknown
  timeoutMs: number
  fetchImpl: typeof fetch
  providerName: string
}): Promise<Record<string, unknown>> {
  let response: Response
  try {
    response = await input.fetchImpl(input.url, {
      method: 'POST',
      headers: input.headers,
      body: JSON.stringify(input.body),
      redirect: 'error',
      signal: AbortSignal.timeout(input.timeoutMs)
    })
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new AiProviderRequestError('timeout', `${input.providerName} request timed out`)
    }
    throw new AiProviderRequestError('network_error', `${input.providerName} request failed`)
  }

  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    throw new AiProviderRequestError('redirect_blocked', `${input.providerName} redirect was blocked`, response.status)
  }

  if (!response.ok) {
    throw new AiProviderRequestError(
      `http_${response.status}`,
      `${input.providerName} returned HTTP ${response.status}`,
      response.status
    )
  }

  let parsed: unknown
  try {
    parsed = await response.json()
  } catch {
    throw new AiProviderRequestError('invalid_json', `${input.providerName} returned invalid JSON`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AiProviderRequestError('invalid_response', `${input.providerName} returned malformed response`)
  }
  return parsed as Record<string, unknown>
}

function buildMessages(input: LlmCompleteInput): LlmMessage[] {
  const out: LlmMessage[] = []
  if (input.system?.trim()) {
    out.push({ role: 'system', content: input.system.trim() })
  }
  out.push(...input.messages)
  return out
}

function createOpenAiLlm(opts: {
  baseUrl: URL
  model: string
  apiKey?: string
  timeoutMs: number
  fetchImpl: typeof fetch
}): LlmProvider {
  const endpoint = resolveJoinUrl(opts.baseUrl, '/chat/completions')
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json'
  }
  if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`

  return {
    kind: 'openai',
    model: opts.model,
    async complete(input) {
      const payload = {
        model: opts.model,
        messages: buildMessages(input),
        ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
        ...(input.maxTokens !== undefined ? { max_tokens: input.maxTokens } : {}),
        ...(input.jsonMode ? { response_format: { type: 'json_object' } } : {})
      }
      const res = await postJson({
        url: endpoint,
        headers,
        body: payload,
        timeoutMs: opts.timeoutMs,
        fetchImpl: opts.fetchImpl,
        providerName: 'openai'
      })
      const choices = Array.isArray(res.choices) ? res.choices : []
      const first = choices[0] as Record<string, unknown> | undefined
      const msg = first?.message as Record<string, unknown> | undefined
      const text = typeof msg?.content === 'string' ? msg.content.trim() : ''
      if (!text) {
        throw new AiProviderRequestError('empty_response', 'OpenAI provider returned empty completion')
      }
      const usageRec = res.usage as Record<string, unknown> | undefined
      return {
        text,
        provider: 'openai',
        model: typeof res.model === 'string' && res.model.trim() ? res.model : opts.model,
        ...(usageRec
          ? {
              usage: {
                ...(typeof usageRec.prompt_tokens === 'number' ? { inputTokens: usageRec.prompt_tokens } : {}),
                ...(typeof usageRec.completion_tokens === 'number'
                  ? { outputTokens: usageRec.completion_tokens }
                  : {})
              }
            }
          : {})
      }
    }
  }
}

function createOpenAiEmbedding(opts: {
  baseUrl: URL
  model: string
  apiKey?: string
  timeoutMs: number
  fetchImpl: typeof fetch
}): EmbeddingProvider {
  const endpoint = resolveJoinUrl(opts.baseUrl, '/embeddings')
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json'
  }
  if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`

  return {
    kind: 'openai',
    model: opts.model,
    async embed(texts) {
      if (texts.length === 0) return []
      const res = await postJson({
        url: endpoint,
        headers,
        body: { model: opts.model, input: texts },
        timeoutMs: opts.timeoutMs,
        fetchImpl: opts.fetchImpl,
        providerName: 'openai'
      })
      const items = Array.isArray(res.data) ? [...(res.data as Record<string, unknown>[])] : []
      if (items.length !== texts.length) {
        throw new AiProviderRequestError('invalid_vector', 'OpenAI embeddings count did not match input count')
      }
      items.sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0))
      return items.map((item) => l2NormalizeVector(item.embedding))
    }
  }
}

function createAnthropicLlm(opts: {
  baseUrl: URL
  model: string
  apiKey: string
  timeoutMs: number
  fetchImpl: typeof fetch
}): LlmProvider {
  const pathSuffix = opts.baseUrl.pathname.endsWith('/v1') ? '/messages' : '/v1/messages'
  const endpoint = resolveJoinUrl(opts.baseUrl, pathSuffix)
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
    'x-api-key': opts.apiKey,
    'anthropic-version': '2023-06-01'
  }

  return {
    kind: 'anthropic',
    model: opts.model,
    async complete(input) {
      const systemMessages = input.messages
        .filter((m) => m.role === 'system')
        .map((m) => m.content.trim())
        .filter(Boolean)
      const combinedSystem = [input.system?.trim(), ...systemMessages].filter(Boolean).join('\n\n')
      const chatMessages = input.messages
        .filter((m) => m.role !== 'system')
        .map((m) => ({ role: m.role, content: m.content }))

      const payload = {
        model: opts.model,
        max_tokens: input.maxTokens ?? 1024,
        ...(combinedSystem ? { system: combinedSystem } : {}),
        messages: chatMessages,
        ...(input.temperature !== undefined ? { temperature: input.temperature } : {})
      }

      const res = await postJson({
        url: endpoint,
        headers,
        body: payload,
        timeoutMs: opts.timeoutMs,
        fetchImpl: opts.fetchImpl,
        providerName: 'anthropic'
      })

      const contentBlocks = Array.isArray(res.content) ? res.content : []
      const text = contentBlocks
        .map((block) => {
          const rec = block as Record<string, unknown> | null
          return rec?.type === 'text' && typeof rec.text === 'string' ? rec.text : ''
        })
        .filter(Boolean)
        .join('\n')
        .trim()
      if (!text) {
        throw new AiProviderRequestError('empty_response', 'Anthropic provider returned empty completion')
      }
      const usageRec = res.usage as Record<string, unknown> | undefined
      return {
        text,
        provider: 'anthropic',
        model: typeof res.model === 'string' && res.model.trim() ? res.model : opts.model,
        ...(usageRec
          ? {
              usage: {
                ...(typeof usageRec.input_tokens === 'number' ? { inputTokens: usageRec.input_tokens } : {}),
                ...(typeof usageRec.output_tokens === 'number' ? { outputTokens: usageRec.output_tokens } : {})
              }
            }
          : {})
      }
    }
  }
}

function createOllamaLlm(opts: {
  baseUrl: URL
  model: string
  timeoutMs: number
  fetchImpl: typeof fetch
}): LlmProvider {
  const endpoint = resolveJoinUrl(opts.baseUrl, '/api/chat')
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json'
  }

  return {
    kind: 'ollama',
    model: opts.model,
    async complete(input) {
      const payload = {
        model: opts.model,
        stream: false,
        messages: buildMessages(input),
        ...(input.jsonMode ? { format: 'json' } : {}),
        ...(input.temperature !== undefined || input.maxTokens !== undefined
          ? {
              options: {
                ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
                ...(input.maxTokens !== undefined ? { num_predict: input.maxTokens } : {})
              }
            }
          : {})
      }

      const res = await postJson({
        url: endpoint,
        headers,
        body: payload,
        timeoutMs: opts.timeoutMs,
        fetchImpl: opts.fetchImpl,
        providerName: 'ollama'
      })
      const message = res.message as Record<string, unknown> | undefined
      const text =
        (typeof message?.content === 'string' ? message.content.trim() : '') ||
        (typeof res.response === 'string' ? res.response.trim() : '')
      if (!text) {
        throw new AiProviderRequestError('empty_response', 'Ollama provider returned empty completion')
      }
      return {
        text,
        provider: 'ollama',
        model: typeof res.model === 'string' && res.model.trim() ? res.model : opts.model
      }
    }
  }
}

function createOllamaEmbedding(opts: {
  baseUrl: URL
  model: string
  timeoutMs: number
  fetchImpl: typeof fetch
}): EmbeddingProvider {
  const batchEndpoint = resolveJoinUrl(opts.baseUrl, '/api/embed')
  const legacyEndpoint = resolveJoinUrl(opts.baseUrl, '/api/embeddings')
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json'
  }

  return {
    kind: 'ollama',
    model: opts.model,
    async embed(texts) {
      if (texts.length === 0) return []
      try {
        const res = await postJson({
          url: batchEndpoint,
          headers,
          body: { model: opts.model, input: texts },
          timeoutMs: opts.timeoutMs,
          fetchImpl: opts.fetchImpl,
          providerName: 'ollama'
        })
        const vectors = Array.isArray(res.embeddings) ? res.embeddings : []
        if (vectors.length !== texts.length) {
          throw new AiProviderRequestError('invalid_vector', 'Ollama embeddings count did not match input count')
        }
        return vectors.map((vec) => l2NormalizeVector(vec))
      } catch (err) {
        if (!(err instanceof AiProviderRequestError) || err.status !== 404) {
          throw err
        }
        const out: number[][] = []
        for (const text of texts) {
          const single = await postJson({
            url: legacyEndpoint,
            headers,
            body: { model: opts.model, prompt: text },
            timeoutMs: opts.timeoutMs,
            fetchImpl: opts.fetchImpl,
            providerName: 'ollama'
          })
          out.push(l2NormalizeVector(single.embedding))
        }
        return out
      }
    }
  }
}

function buildEmbeddingProvider(input: {
  kind: AiProviderKind
  model?: string
  baseUrl?: string
  apiKey?: string
  timeoutMs: number
  allowPrivateUrl?: boolean
  fetchImpl: typeof fetch
}): EmbeddingProvider | null {
  if (input.kind === 'none' || input.kind === 'anthropic') return null
  if (input.model?.trim().toLowerCase() === 'none') return null

  const defaultModel = DEFAULT_EMBED_MODELS[input.kind]
  const model = input.model?.trim() || defaultModel
  if (!model) return null

  if (input.kind === 'ollama') {
    const url = validateAiBaseUrl(input.baseUrl?.trim() || DEFAULT_URLS.ollama, {
      allowLoopbackHttp: true,
      allowPrivateUrl: input.allowPrivateUrl
    })
    return createOllamaEmbedding({ baseUrl: url, model, timeoutMs: input.timeoutMs, fetchImpl: input.fetchImpl })
  }

  const key = input.apiKey?.trim()
  if (!key && !input.allowPrivateUrl) {
    return null
  }
  const url = validateAiBaseUrl(input.baseUrl?.trim() || DEFAULT_URLS.openai, {
    allowPrivateUrl: input.allowPrivateUrl
  })
  return createOpenAiEmbedding({
    baseUrl: url,
    model,
    apiKey: key,
    timeoutMs: input.timeoutMs,
    fetchImpl: input.fetchImpl
  })
}

/**
 * Construct pluggable `LlmProvider` and `EmbeddingProvider` instances from explicit config.
 */
export function createAiProvidersFromConfig(config: AiProviderConfig): AiProviders {
  const timeoutMs = clampTimeout(config.timeoutMs)
  const fetchImpl = config.fetchImpl ?? fetch

  if (config.provider === 'none') {
    return {
      llm: null,
      embedding: null,
      configSummary: { provider: 'none', llmModel: null, embedModel: null, configured: false }
    }
  }

  let llm: LlmProvider
  if (config.provider === 'openai') {
    const key = config.apiKey?.trim()
    if (!key && !config.allowPrivateUrl) {
      throw new AiProviderConfigError('OPENDKG_LLM_API_KEY (or OPENAI_API_KEY) is required for OpenAI provider')
    }
    const baseUrl = validateAiBaseUrl(config.baseUrl?.trim() || DEFAULT_URLS.openai, {
      allowPrivateUrl: config.allowPrivateUrl
    })
    llm = createOpenAiLlm({
      baseUrl,
      model: config.model?.trim() || DEFAULT_LLM_MODELS.openai,
      apiKey: key,
      timeoutMs,
      fetchImpl
    })
  } else if (config.provider === 'anthropic') {
    const key = config.apiKey?.trim()
    if (!key) {
      throw new AiProviderConfigError('OPENDKG_LLM_API_KEY (or ANTHROPIC_API_KEY) is required for Anthropic provider')
    }
    const baseUrl = validateAiBaseUrl(config.baseUrl?.trim() || DEFAULT_URLS.anthropic, {
      allowPrivateUrl: config.allowPrivateUrl
    })
    llm = createAnthropicLlm({
      baseUrl,
      model: config.model?.trim() || DEFAULT_LLM_MODELS.anthropic,
      apiKey: key,
      timeoutMs,
      fetchImpl
    })
  } else {
    const baseUrl = validateAiBaseUrl(config.baseUrl?.trim() || DEFAULT_URLS.ollama, {
      allowLoopbackHttp: true,
      allowPrivateUrl: config.allowPrivateUrl
    })
    llm = createOllamaLlm({
      baseUrl,
      model: config.model?.trim() || DEFAULT_LLM_MODELS.ollama,
      timeoutMs,
      fetchImpl
    })
  }

  const embedKind = config.embedProvider ?? config.provider
  const embedding = buildEmbeddingProvider({
    kind: embedKind,
    model: config.embedModel,
    baseUrl: config.embedBaseUrl ?? config.baseUrl,
    apiKey: config.embedApiKey ?? config.apiKey,
    timeoutMs,
    allowPrivateUrl: config.allowPrivateUrl,
    fetchImpl
  })

  return {
    llm,
    embedding,
    configSummary: {
      provider: llm.kind,
      llmModel: llm.model,
      embedModel: embedding?.model ?? null,
      configured: true
    }
  }
}

function normalizeProviderKind(raw: string | undefined): AiProviderKind {
  const val = (raw ?? '').trim().toLowerCase()
  if (!val || val === 'none' || val === 'off' || val === 'disabled') return 'none'
  if (val === 'openai' || val === 'openai-compatible' || val === 'openrouter') return 'openai'
  if (val === 'anthropic') return 'anthropic'
  if (val === 'ollama') return 'ollama'
  return 'none'
}

/**
 * Construct AI providers from environment variables (`OPENDKG_LLM_PROVIDER`, `OPENDKG_LLM_MODEL`,
 * `OPENDKG_EMBED_MODEL`, API keys, and base URLs). Degrades safely to unconfigured fallback if unset/invalid.
 */
export function createAiProvidersFromEnv(env: NodeJS.ProcessEnv = process.env): AiProviders {
  const provider = normalizeProviderKind(env.OPENDKG_LLM_PROVIDER)
  if (provider === 'none') {
    return {
      llm: null,
      embedding: null,
      configSummary: { provider: 'none', llmModel: null, embedModel: null, configured: false }
    }
  }

  const allowPrivateRaw = (env.OPENDKG_LLM_ALLOW_PRIVATE_URL ?? '').trim().toLowerCase()
  const allowPrivateUrl = allowPrivateRaw === '1' || allowPrivateRaw === 'true'
  const apiKey =
    env.OPENDKG_LLM_API_KEY ??
    (provider === 'openai' ? env.OPENAI_API_KEY : provider === 'anthropic' ? env.ANTHROPIC_API_KEY : undefined)
  const embedProviderRaw = normalizeProviderKind(env.OPENDKG_EMBED_PROVIDER)
  const embedProvider = env.OPENDKG_EMBED_PROVIDER ? embedProviderRaw : provider
  const embedApiKey =
    env.OPENDKG_EMBED_API_KEY ??
    (embedProvider === 'openai' ? env.OPENAI_API_KEY ?? apiKey : apiKey)
  const baseUrl = env.OPENDKG_LLM_BASE_URL ?? (provider === 'ollama' ? env.OLLAMA_HOST : undefined)
  const parsedTimeout = env.OPENDKG_LLM_TIMEOUT_MS ? Number(env.OPENDKG_LLM_TIMEOUT_MS) : undefined

  try {
    return createAiProvidersFromConfig({
      provider,
      model: env.OPENDKG_LLM_MODEL,
      embedProvider,
      embedModel: env.OPENDKG_EMBED_MODEL,
      apiKey,
      embedApiKey,
      baseUrl,
      embedBaseUrl: env.OPENDKG_EMBED_BASE_URL ?? baseUrl,
      timeoutMs: parsedTimeout,
      allowPrivateUrl
    })
  } catch {
    return {
      llm: null,
      embedding: null,
      configSummary: { provider: 'none', llmModel: null, embedModel: null, configured: false }
    }
  }
}
