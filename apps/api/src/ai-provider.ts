// SPDX-License-Identifier: GPL-3.0-or-later
import { isIP } from 'node:net'
import {
  DEFAULT_RETRY_POLICY,
  defaultSleep,
  parseRetryAfter,
  describeInvalidApiKey,
  isConsumerBackendPath,
  isConsumerWebHost,
  isSanctionedProviderHost,
  redactSecrets,
  withRateLimitRetry
} from './ai-guardrails.js'

export {
  CONSUMER_WEB_DOMAINS,
  SANCTIONED_PROVIDER_HOSTS,
  describeInvalidApiKey,
  redactHeaders,
  redactSecrets
} from './ai-guardrails.js'

export type AiProviderKind = 'openai' | 'anthropic' | 'gemini' | 'ollama' | 'none'
export type ActiveAiProviderKind = Exclude<AiProviderKind, 'none'>
export type SynthesisMode = 'llm_synthesized' | 'extractive_fallback'
/** `local` = loopback / explicitly approved private-LAN runtime; `external_byok` = sanctioned remote developer API. */
export type EndpointClass = 'local' | 'external_byok'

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
  /** Absent on hand-written mocks: treated as `local` for `ollama`, otherwise `external_byok` (fail-closed). */
  readonly endpointClass?: EndpointClass
  complete(input: LlmCompleteInput): Promise<LlmCompleteResult>
}

export interface EmbeddingProvider {
  readonly kind: ActiveAiProviderKind
  readonly model: string
  readonly endpointClass?: EndpointClass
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
  /** Enterprise opt-in: permit a public HTTPS gateway host that is not on the sanctioned allowlist. */
  allowCustomGateway?: boolean
  /** Retries on HTTP 429/503 (0-5, default 2). */
  maxRetries?: number
  /** Upper bound for one backoff / `Retry-After` wait (default 10s). Longer hints are surfaced, not waited out. */
  maxRetryDelayMs?: number
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>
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
    endpointClass?: EndpointClass
    /** Redacted reason a configured provider was refused (never contains the credential). */
    configError?: string
  }
}

export class AiProviderConfigError extends Error {
  constructor(message: string) {
    super(redactSecrets(message))
    this.name = 'AiProviderConfigError'
  }
}

export class AiProviderRequestError extends Error {
  readonly code: string
  readonly status?: number

  readonly retryAfterMs?: number

  constructor(code: string, message: string, status?: number, retryAfterMs?: number) {
    super(redactSecrets(message))
    this.name = 'AiProviderRequestError'
    this.code = code
    this.status = status
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs
  }
}

const DEFAULT_TIMEOUT_MS = 20_000
const MIN_TIMEOUT_MS = 1_000
const MAX_TIMEOUT_MS = 120_000

const DEFAULT_URLS: Record<ActiveAiProviderKind, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com',
  ollama: 'http://127.0.0.1:11434'
}

const DEFAULT_LLM_MODELS: Record<ActiveAiProviderKind, string> = {
  openai: 'gpt-4o-mini',
  anthropic: 'claude-3-5-haiku-latest',
  gemini: 'gemini-2.0-flash',
  ollama: 'llama3.2'
}

const DEFAULT_EMBED_MODELS: Partial<Record<ActiveAiProviderKind, string>> = {
  openai: 'text-embedding-3-small',
  gemini: 'text-embedding-004',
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

  if (isConsumerWebHost(parsed.hostname) || isConsumerBackendPath(parsed.pathname)) {
    throw new AiProviderConfigError(
      'AI provider base URL targets a consumer web product; use an official developer API or a local runtime'
    )
  }

  const hostClass = classifyHost(parsed.hostname)
  if (hostClass.isMetadata) {
    throw new AiProviderConfigError('AI provider base URL cannot target metadata services')
  }

  const allowPrivate = options.allowPrivateUrl === true
  const allowLoopback = options.allowLoopbackHttp === true || allowPrivate

  if (hostClass.isLoopback && !allowLoopback) {
    throw new AiProviderConfigError('Loopback AI URL requires local provider or private URL opt-in')
  }

  if (parsed.protocol === 'http:' && !hostClass.isLoopback && !allowPrivate) {
    throw new AiProviderConfigError('Remote AI provider base URL must use HTTPS')
  }

  if (!hostClass.isLoopback && hostClass.isPrivateOrReserved && !allowPrivate) {
    throw new AiProviderConfigError('AI provider base URL cannot target private or reserved networks')
  }

  parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/'
  return parsed
}

/** Classify an already-validated base URL: loopback / private-LAN literals are `local`, everything else is remote. */
export function classifyEndpoint(url: URL): EndpointClass {
  const host = classifyHost(url.hostname)
  return host.isLoopback || host.isPrivateOrReserved ? 'local' : 'external_byok'
}

/**
 * Enforce the sanctioned-endpoint allowlist on top of `validateAiBaseUrl`. Local runtimes need no allowlist;
 * a remote host must be an official provider/enterprise gateway host unless `allowCustomGateway` is set.
 * Returns the endpoint class used by the egress policy.
 */
export function assertSanctionedEndpoint(
  url: URL,
  options: { allowCustomGateway?: boolean } = {}
): EndpointClass {
  const cls = classifyEndpoint(url)
  if (cls === 'local') return cls
  if (url.protocol !== 'https:') {
    throw new AiProviderConfigError('Remote AI provider base URL must use HTTPS')
  }
  if (isSanctionedProviderHost(url.hostname) || options.allowCustomGateway === true) return cls
  throw new AiProviderConfigError(
    `AI provider host "${url.hostname}" is not a sanctioned provider endpoint; set OPENDKG_LLM_ALLOW_CUSTOM_GATEWAY=true to use an enterprise gateway`
  )
}

/** Validate API key shape for a keyed provider; throws a typed `AiProviderConfigError` before any HTTP call. */
export function assertApiKeyShape(key: string | undefined, label: string): void {
  if (key === undefined) return
  const reason = describeInvalidApiKey(key)
  if (reason) throw new AiProviderConfigError(`${label}: ${reason}`)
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
    const hinted = parseRetryAfter(response.headers.get('retry-after'))
    throw new AiProviderRequestError(
      `http_${response.status}`,
      `${input.providerName} returned HTTP ${response.status}`,
      response.status,
      hinted ?? undefined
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
  endpointClass: EndpointClass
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
    endpointClass: opts.endpointClass,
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
  endpointClass: EndpointClass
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
    endpointClass: opts.endpointClass,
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
  endpointClass: EndpointClass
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
    endpointClass: opts.endpointClass,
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
  endpointClass: EndpointClass
}): LlmProvider {
  const endpoint = resolveJoinUrl(opts.baseUrl, '/api/chat')
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json'
  }

  return {
    kind: 'ollama',
    model: opts.model,
    endpointClass: opts.endpointClass,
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
  endpointClass: EndpointClass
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
    endpointClass: opts.endpointClass,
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


function geminiModelUrl(base: URL, model: string, method: string): string {
  const versioned = /\/v1(beta)?$/.test(base.pathname)
  return resolveJoinUrl(base, `${versioned ? '' : '/v1beta'}/models/${encodeURIComponent(model)}:${method}`)
}

function createGeminiLlm(opts: {
  baseUrl: URL
  model: string
  apiKey: string
  timeoutMs: number
  fetchImpl: typeof fetch
  endpointClass: EndpointClass
}): LlmProvider {
  const endpoint = geminiModelUrl(opts.baseUrl, opts.model, 'generateContent')
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
    'x-goog-api-key': opts.apiKey
  }

  return {
    kind: 'gemini',
    model: opts.model,
    endpointClass: opts.endpointClass,
    async complete(input) {
      const system = [
        input.system?.trim(),
        ...input.messages.filter((m) => m.role === 'system').map((m) => m.content.trim())
      ]
        .filter(Boolean)
        .join('\n\n')
      const contents = input.messages
        .filter((m) => m.role !== 'system')
        .map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }))
      const generationConfig = {
        ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
        ...(input.maxTokens !== undefined ? { maxOutputTokens: input.maxTokens } : {}),
        ...(input.jsonMode ? { responseMimeType: 'application/json' } : {})
      }
      const res = await postJson({
        url: endpoint,
        headers,
        body: {
          ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
          contents,
          ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {})
        },
        timeoutMs: opts.timeoutMs,
        fetchImpl: opts.fetchImpl,
        providerName: 'gemini'
      })

      const candidates = Array.isArray(res.candidates) ? res.candidates : []
      const content = (candidates[0] as Record<string, unknown> | undefined)?.content as
        | Record<string, unknown>
        | undefined
      const parts = Array.isArray(content?.parts) ? (content!.parts as Array<Record<string, unknown>>) : []
      const text = parts
        .map((part) => (typeof part?.text === 'string' ? part.text : ''))
        .join('')
        .trim()
      if (!text) {
        throw new AiProviderRequestError('empty_response', 'Gemini provider returned empty completion')
      }
      const usageRec = res.usageMetadata as Record<string, unknown> | undefined
      return {
        text,
        provider: 'gemini',
        model: typeof res.modelVersion === 'string' && res.modelVersion.trim() ? res.modelVersion : opts.model,
        ...(usageRec
          ? {
              usage: {
                ...(typeof usageRec.promptTokenCount === 'number' ? { inputTokens: usageRec.promptTokenCount } : {}),
                ...(typeof usageRec.candidatesTokenCount === 'number'
                  ? { outputTokens: usageRec.candidatesTokenCount }
                  : {})
              }
            }
          : {})
      }
    }
  }
}

const GEMINI_EMBED_BATCH = 100

function createGeminiEmbedding(opts: {
  baseUrl: URL
  model: string
  apiKey: string
  timeoutMs: number
  fetchImpl: typeof fetch
  endpointClass: EndpointClass
}): EmbeddingProvider {
  const endpoint = geminiModelUrl(opts.baseUrl, opts.model, 'batchEmbedContents')
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
    'x-goog-api-key': opts.apiKey
  }

  return {
    kind: 'gemini',
    model: opts.model,
    endpointClass: opts.endpointClass,
    async embed(texts) {
      const out: number[][] = []
      for (let offset = 0; offset < texts.length; offset += GEMINI_EMBED_BATCH) {
        const batch = texts.slice(offset, offset + GEMINI_EMBED_BATCH)
        const res = await postJson({
          url: endpoint,
          headers,
          body: {
            requests: batch.map((text) => ({
              model: `models/${opts.model}`,
              content: { parts: [{ text }] }
            }))
          },
          timeoutMs: opts.timeoutMs,
          fetchImpl: opts.fetchImpl,
          providerName: 'gemini'
        })
        const items = Array.isArray(res.embeddings) ? (res.embeddings as Array<Record<string, unknown>>) : []
        if (items.length !== batch.length) {
          throw new AiProviderRequestError('invalid_vector', 'Gemini embeddings count did not match input count')
        }
        for (const item of items) out.push(l2NormalizeVector(item.values))
      }
      return out
    }
  }
}

interface ResolvedTransport {
  timeoutMs: number
  fetchImpl: typeof fetch
  allowPrivateUrl: boolean
  allowCustomGateway: boolean
}

function resolveTransport(config: AiProviderConfig): ResolvedTransport {
  const maxRetries = Math.min(5, Math.max(0, Math.round(config.maxRetries ?? DEFAULT_RETRY_POLICY.maxRetries)))
  const maxDelayMs = Math.min(
    60_000,
    Math.max(250, Math.round(config.maxRetryDelayMs ?? DEFAULT_RETRY_POLICY.maxDelayMs))
  )
  return {
    timeoutMs: clampTimeout(config.timeoutMs),
    allowPrivateUrl: config.allowPrivateUrl === true,
    allowCustomGateway: config.allowCustomGateway === true,
    fetchImpl: withRateLimitRetry(config.fetchImpl ?? fetch, {
      maxRetries,
      baseDelayMs: DEFAULT_RETRY_POLICY.baseDelayMs,
      maxDelayMs,
      sleep: config.sleepImpl ?? defaultSleep
    })
  }
}

function resolveEndpoint(
  raw: string | undefined,
  kind: ActiveAiProviderKind,
  transport: ResolvedTransport
): { url: URL; endpointClass: EndpointClass } {
  const url = validateAiBaseUrl(raw?.trim() || DEFAULT_URLS[kind], {
    allowLoopbackHttp: kind === 'ollama',
    allowPrivateUrl: transport.allowPrivateUrl
  })
  const endpointClass = assertSanctionedEndpoint(url, { allowCustomGateway: transport.allowCustomGateway })
  return { url, endpointClass }
}

function buildEmbeddingProvider(input: {
  kind: AiProviderKind
  model?: string
  baseUrl?: string
  apiKey?: string
  transport: ResolvedTransport
}): EmbeddingProvider | null {
  if (input.kind === 'none' || input.kind === 'anthropic') return null
  if (input.model?.trim().toLowerCase() === 'none') return null

  const model = input.model?.trim() || DEFAULT_EMBED_MODELS[input.kind]
  if (!model) return null
  const { timeoutMs, fetchImpl } = input.transport

  if (input.kind === 'ollama') {
    const { url, endpointClass } = resolveEndpoint(input.baseUrl, 'ollama', input.transport)
    return createOllamaEmbedding({ baseUrl: url, model, timeoutMs, fetchImpl, endpointClass })
  }

  const key = input.apiKey?.trim()
  assertApiKeyShape(key, 'Embedding API key')
  if (input.kind === 'gemini') {
    if (!key) return null
    const { url, endpointClass } = resolveEndpoint(input.baseUrl, 'gemini', input.transport)
    return createGeminiEmbedding({ baseUrl: url, model, apiKey: key, timeoutMs, fetchImpl, endpointClass })
  }

  if (!key && !input.transport.allowPrivateUrl) return null
  const { url, endpointClass } = resolveEndpoint(input.baseUrl, 'openai', input.transport)
  return createOpenAiEmbedding({ baseUrl: url, model, apiKey: key, timeoutMs, fetchImpl, endpointClass })
}

const UNCONFIGURED: AiProviders = {
  llm: null,
  embedding: null,
  configSummary: { provider: 'none', llmModel: null, embedModel: null, configured: false }
}

/**
 * Construct pluggable `LlmProvider` and `EmbeddingProvider` instances from explicit config.
 * Every remote endpoint must be on the sanctioned allowlist (or the enterprise gateway opt-in) and every
 * credential must look like a developer API key; violations throw `AiProviderConfigError` before any HTTP call.
 */
export function createAiProvidersFromConfig(config: AiProviderConfig): AiProviders {
  if (config.provider === 'none') return UNCONFIGURED
  const transport = resolveTransport(config)
  const { timeoutMs, fetchImpl } = transport

  let llm: LlmProvider
  if (config.provider === 'ollama') {
    const { url, endpointClass } = resolveEndpoint(config.baseUrl, 'ollama', transport)
    llm = createOllamaLlm({
      baseUrl: url,
      model: config.model?.trim() || DEFAULT_LLM_MODELS.ollama,
      timeoutMs,
      fetchImpl,
      endpointClass
    })
  } else {
    const key = config.apiKey?.trim()
    assertApiKeyShape(key, 'LLM API key')
    if (config.provider === 'openai') {
      if (!key && !transport.allowPrivateUrl) {
        throw new AiProviderConfigError('OPENDKG_LLM_API_KEY (or OPENAI_API_KEY) is required for OpenAI provider')
      }
      const { url, endpointClass } = resolveEndpoint(config.baseUrl, 'openai', transport)
      llm = createOpenAiLlm({
        baseUrl: url,
        model: config.model?.trim() || DEFAULT_LLM_MODELS.openai,
        apiKey: key,
        timeoutMs,
        fetchImpl,
        endpointClass
      })
    } else if (config.provider === 'anthropic') {
      if (!key) {
        throw new AiProviderConfigError('OPENDKG_LLM_API_KEY (or ANTHROPIC_API_KEY) is required for Anthropic provider')
      }
      const { url, endpointClass } = resolveEndpoint(config.baseUrl, 'anthropic', transport)
      llm = createAnthropicLlm({
        baseUrl: url,
        model: config.model?.trim() || DEFAULT_LLM_MODELS.anthropic,
        apiKey: key,
        timeoutMs,
        fetchImpl,
        endpointClass
      })
    } else {
      if (!key) {
        throw new AiProviderConfigError(
          'OPENDKG_LLM_API_KEY (or GEMINI_API_KEY / GOOGLE_API_KEY) is required for Gemini provider'
        )
      }
      const { url, endpointClass } = resolveEndpoint(config.baseUrl, 'gemini', transport)
      llm = createGeminiLlm({
        baseUrl: url,
        model: config.model?.trim() || DEFAULT_LLM_MODELS.gemini,
        apiKey: key,
        timeoutMs,
        fetchImpl,
        endpointClass
      })
    }
  }

  const embedding = buildEmbeddingProvider({
    kind: config.embedProvider ?? config.provider,
    model: config.embedModel,
    baseUrl: config.embedBaseUrl ?? config.baseUrl,
    apiKey: config.embedApiKey ?? config.apiKey,
    transport
  })

  return {
    llm,
    embedding,
    configSummary: {
      provider: llm.kind,
      llmModel: llm.model,
      embedModel: embedding?.model ?? null,
      configured: true,
      endpointClass: llm.endpointClass
    }
  }
}

export function normalizeProviderKind(raw: string | undefined): AiProviderKind {
  const val = (raw ?? '').trim().toLowerCase()
  if (!val || val === 'none' || val === 'off' || val === 'disabled') return 'none'
  if (val === 'openai' || val === 'openai-compatible' || val === 'openrouter') return 'openai'
  if (val === 'anthropic') return 'anthropic'
  if (val === 'gemini' || val === 'google') return 'gemini'
  if (val === 'ollama') return 'ollama'
  return 'none'
}

function envFlag(raw: string | undefined): boolean {
  const v = (raw ?? '').trim().toLowerCase()
  return v === '1' || v === 'true'
}

/** Egress-related env flags shared by the env factory, BYOK key validation and the enrichment webhook. */
export function readAiEnvFlags(env: NodeJS.ProcessEnv = process.env): {
  allowPrivateUrl: boolean
  allowCustomGateway: boolean
} {
  return {
    allowPrivateUrl: envFlag(env.OPENDKG_LLM_ALLOW_PRIVATE_URL),
    allowCustomGateway: envFlag(env.OPENDKG_LLM_ALLOW_CUSTOM_GATEWAY)
  }
}

/**
 * Construct AI providers from environment variables (`OPENDKG_LLM_PROVIDER`, `OPENDKG_LLM_MODEL`,
 * `OPENDKG_EMBED_MODEL`, API keys, and base URLs). Degrades safely to unconfigured fallback if unset/invalid;
 * a refused configuration is reported (redacted) in `configSummary.configError`.
 */
export function createAiProvidersFromEnv(env: NodeJS.ProcessEnv = process.env): AiProviders {
  const provider = normalizeProviderKind(env.OPENDKG_LLM_PROVIDER)
  if (provider === 'none') return UNCONFIGURED

  const { allowPrivateUrl, allowCustomGateway } = readAiEnvFlags(env)
  const providerKey =
    provider === 'openai'
      ? env.OPENAI_API_KEY
      : provider === 'anthropic'
        ? env.ANTHROPIC_API_KEY
        : provider === 'gemini'
          ? (env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY)
          : undefined
  const apiKey = env.OPENDKG_LLM_API_KEY ?? providerKey
  const embedProviderRaw = normalizeProviderKind(env.OPENDKG_EMBED_PROVIDER)
  const embedProvider = env.OPENDKG_EMBED_PROVIDER ? embedProviderRaw : provider
  const embedApiKey =
    env.OPENDKG_EMBED_API_KEY ??
    (embedProvider === 'openai'
      ? (env.OPENAI_API_KEY ?? apiKey)
      : embedProvider === 'gemini'
        ? (env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY ?? apiKey)
        : apiKey)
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
      allowPrivateUrl,
      allowCustomGateway
    })
  } catch (error) {
    return {
      ...UNCONFIGURED,
      configSummary: {
        ...UNCONFIGURED.configSummary,
        configError: redactSecrets(error instanceof Error ? error.message : 'invalid AI provider configuration')
      }
    }
  }
}
