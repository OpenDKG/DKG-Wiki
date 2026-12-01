// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Pure guardrails for outbound AI inference (ADR-0019, docs/architecture/PROVIDER_TOS_COMPLIANCE.md).
 *
 * Nothing here performs I/O except `withRateLimitRetry`, which wraps a caller-supplied `fetch`.
 * OpenDKG never spawns consumer CLIs and never reuses consumer OAuth/session credentials:
 * outbound inference goes to local open-model runtimes or official developer APIs with a developer key.
 */

// ---------------------------------------------------------------------------
// Secret redaction
// ---------------------------------------------------------------------------

const REDACTED = '[REDACTED]'

const REDACTION_RULES: Array<[RegExp, string]> = [
  // Header / JSON-field / env-style assignments. Value runs to the next delimiter.
  [
    /(["']?(?:x-api-key|x-goog-api-key|api-key|authorization|proxy-authorization|cookie|set-cookie)["']?\s*[:=]\s*["']?)(?:bearer\s+)?[^\s"',;}]+/gi,
    `$1${REDACTED}`
  ],
  [/(\bOPENDKG_(?:LLM|EMBED|ENRICH)_API_KEY\s*[:=]\s*["']?)[^\s"',;}]+/g, `$1${REDACTED}`],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${REDACTED}`],
  [/\bsk-ant-[A-Za-z0-9_-]{4,}/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{16,}/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, REDACTED],
  [/\b(sessionKey|__Secure-next-auth\.session-token|__Host-next-auth\.csrf-token)\s*=\s*[^\s;"']+/gi, `$1=${REDACTED}`]
]

/** Scrub provider credentials, session cookies and bearer tokens from any string (errors, logs, audit text). */
export function redactSecrets(input: string): string {
  let out = input
  for (const [pattern, replacement] of REDACTION_RULES) {
    out = out.replace(pattern, replacement)
  }
  return out
}

const SENSITIVE_HEADERS = new Set([
  'x-api-key',
  'x-goog-api-key',
  'api-key',
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie'
])

/** Copy of `headers` that is safe to log: credential-bearing headers are masked. */
export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    out[name] = SENSITIVE_HEADERS.has(name.toLowerCase()) ? REDACTED : redactSecrets(value)
  }
  return out
}

// ---------------------------------------------------------------------------
// Credential shape validation
// ---------------------------------------------------------------------------

/**
 * Returns a human-readable reason when `key` is not a plausible developer API key, else `null`.
 * The reason never echoes the key.
 */
export function describeInvalidApiKey(key: string): string | null {
  const trimmed = key.trim()
  if (!trimmed) return 'API key is empty'
  if (/^cookie\s*:/i.test(trimmed) || /\b(sessionKey|__Secure-next-auth\.session-token|__Host-next-auth\.[a-z-]+)\s*=/i.test(trimmed)) {
    return 'looks like a browser session cookie; consumer web sessions are not API credentials'
  }
  if (/^sk-ant-oat/i.test(trimmed)) {
    return 'looks like a Claude consumer OAuth token (sk-ant-oat*); use an Anthropic developer API key'
  }
  if (/^sk-ant-sid/i.test(trimmed)) {
    return 'looks like a Claude web session token (sk-ant-sid*); use an Anthropic developer API key'
  }
  if (/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(trimmed)) {
    return 'looks like a JWT session token; a provider API key is required'
  }
  if (/^bearer\s/i.test(trimmed)) {
    return 'must not include a "Bearer " prefix'
  }
  // eslint-disable-next-line no-control-regex
  if (/[\s;,"'<>\u0000-\u001f\u007f]/.test(trimmed)) {
    return 'contains whitespace, separators or control characters'
  }
  if (trimmed.length > 512) return 'is unreasonably long'
  return null
}

// ---------------------------------------------------------------------------
// Sanctioned provider endpoints
// ---------------------------------------------------------------------------

/** Hosts of the official developer APIs / enterprise gateways OpenDKG may call (`*` = exactly one DNS label). */
export const SANCTIONED_PROVIDER_HOSTS: readonly string[] = [
  'api.openai.com',
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
  'aiplatform.googleapis.com',
  '*.aiplatform.googleapis.com',
  '*-aiplatform.googleapis.com',
  'openrouter.ai',
  '*.openai.azure.com',
  'bedrock-runtime.*.amazonaws.com'
]

/** Consumer web products. Never valid inference endpoints; rejected even with the gateway opt-in. */
export const CONSUMER_WEB_DOMAINS: readonly string[] = [
  'claude.ai',
  'chatgpt.com',
  'chat.openai.com',
  'gemini.google.com',
  'bard.google.com',
  'aistudio.google.com',
  'copilot.microsoft.com'
]

function hostPatternToRegExp(pattern: string): RegExp {
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('[a-z0-9-]+')
  return new RegExp(`^${source}$`)
}

const SANCTIONED_MATCHERS = SANCTIONED_PROVIDER_HOSTS.map(hostPatternToRegExp)

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
}

export function isSanctionedProviderHost(host: string): boolean {
  const h = normalizeHost(host)
  return SANCTIONED_MATCHERS.some((re) => re.test(h))
}

export function isConsumerWebHost(host: string): boolean {
  const h = normalizeHost(host)
  return CONSUMER_WEB_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`))
}

/** Unofficial bridges commonly expose the consumer web backend under this path. */
export function isConsumerBackendPath(pathname: string): boolean {
  return /^\/backend-api(\/|$)/i.test(pathname)
}

// ---------------------------------------------------------------------------
// Rate limits: Retry-After + bounded exponential backoff
// ---------------------------------------------------------------------------

export interface RetryPolicy {
  maxRetries: number
  baseDelayMs: number
  maxDelayMs: number
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
}

export const DEFAULT_RETRY_POLICY: Omit<RetryPolicy, 'sleep'> = {
  maxRetries: 2,
  baseDelayMs: 500,
  maxDelayMs: 10_000
}

const MIN_RETRY_DELAY_MS = 250

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal!.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** `Retry-After` is either delta-seconds or an HTTP date. Returns milliseconds or `null`. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (!value) return null
  const trimmed = value.trim()
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000)
  const at = Date.parse(trimmed)
  if (Number.isNaN(at)) return null
  return Math.max(0, at - now)
}

/**
 * Wrap `fetchImpl` so HTTP 429 / 503 are retried with the server's `Retry-After` (or exponential
 * backoff), never in a tight loop. A hint longer than `maxDelayMs` is not waited out: the response is
 * returned so the caller surfaces the rate limit. The caller's `AbortSignal` bounds the whole sequence.
 */
export function withRateLimitRetry(fetchImpl: typeof fetch, policy: RetryPolicy): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    let attempt = 0
    for (;;) {
      const response = await fetchImpl(input, init)
      if ((response.status !== 429 && response.status !== 503) || attempt >= policy.maxRetries) {
        return response
      }
      const hinted = parseRetryAfter(response.headers.get('retry-after'))
      const backoff = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** attempt)
      const delay = Math.max(MIN_RETRY_DELAY_MS, hinted !== null && hinted > 0 ? hinted : backoff)
      if (delay > policy.maxDelayMs) return response
      await response.body?.cancel().catch(() => undefined)
      await policy.sleep(delay, init?.signal ?? undefined)
      attempt += 1
    }
  }) as typeof fetch
}
