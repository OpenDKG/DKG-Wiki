// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import path from 'node:path'
import type { IdentityStore } from '@opendkg/db'
import { generateToken, hashToken, principalForToken } from '@opendkg/identity'
import { handleMcpHttpRequest } from '@opendkg/mcp'
import { readRawBody, sendJson } from '../http.js'

const OAUTH_CLIENTS_FILENAME = 'mcp-oauth-clients.json'
const OAUTH_REFRESH_TOKENS_FILENAME = 'mcp-oauth-refresh-tokens.json'
const CODE_TTL_MS = 5 * 60 * 1000
const ACCESS_TOKEN_TTL_SEC = 3600
const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000
const MAX_REFRESH_TOKENS = 1000
const MAX_PENDING_CODES = 1000
const MAX_REGISTERED_CLIENTS = 500
const REGISTER_WINDOW_MS = 60 * 60 * 1000
const REGISTER_MAX_ATTEMPTS = 20
const AUTH_WINDOW_MS = 15 * 60 * 1000
const AUTH_MAX_FAILURES = 10
const MAX_STATE_LENGTH = 8192
const MAX_REDIRECT_URI_LENGTH = 2048
const DEFAULT_SCOPE = 'mcp:tools'
const FORBIDDEN_REDIRECT_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'file:', 'about:', 'blob:'])
// Omit `form-action` because Chromium enforces it across the entire 302 redirect chain
// (e.g. /oauth/authorize -> oauth-redirect.googleusercontent.com -> client callback),
// silently aborting OAuth redirects. Server-side validation still enforces exact
// registered redirect_uri matching, and `default-src 'none'; base-uri 'none'` blocks scripts
// and relative-URL hijacking.
const AUTHORIZE_HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"

interface RegisteredOAuthClient {
  client_id: string
  client_name: string
  redirect_uris: string[]
  token_endpoint_auth_method: 'none' | 'client_secret_post' | 'client_secret_basic'
  client_secret_hash?: string
  created_at: string
}

interface StoredRefreshToken {
  token_hash: string
  client_id: string
  principal_id: string
  client_name: string
  scope: string
  expires_at: number
  created_at: string
}

interface PendingAuthCode {
  clientId: string
  redirectUri: string
  codeChallenge: string
  principalId: string
  clientName: string
  scope: string
  expiresAt: number
}

interface RateBucket {
  count: number
  resetAt: number
}

export interface McpOAuthControllerOptions {
  readonly identity: IdentityStore
  readonly dataDir?: string
  readonly publicUrl?: string
  readonly publicAllowedHosts?: readonly string[]
}

export interface McpOAuthController {
  resolvePublicBaseUrl(request: IncomingMessage, fallbackLocalUrl: string): string
  handleRegister(request: IncomingMessage, response: ServerResponse): Promise<void>
  handleAuthorizeGet(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void>
  handleAuthorizePost(request: IncomingMessage, response: ServerResponse, url: URL, issuerBase?: string): Promise<void>
  handleToken(request: IncomingMessage, response: ServerResponse): Promise<void>
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase()
  return h === '127.0.0.1' || h === 'localhost' || h === '::1'
}

function parseHostHeader(rawHost: string | undefined): { host: string; hostname: string } | null {
  const host = String(rawHost ?? '').trim()
  if (!host || /[\s/\\@#?]/.test(host)) return null
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    if (end < 0) return null
    const hostname = host.slice(1, end).toLowerCase()
    const rest = host.slice(end + 1)
    if (rest && !/^:\d{1,5}$/.test(rest)) return null
    return { host, hostname }
  }
  const colon = host.lastIndexOf(':')
  if (colon >= 0) {
    const portPart = host.slice(colon + 1)
    if (!/^\d{1,5}$/.test(portPart)) return null
    return { host, hostname: host.slice(0, colon).toLowerCase() }
  }
  return { host, hostname: host.toLowerCase() }
}

function normalizeConfiguredPublicUrl(rawUrl: string | undefined): string | null {
  const trimmed = rawUrl?.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    const isLoopback = isLoopbackHostname(parsed.hostname)
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
      return null
    }
    return parsed.origin
  } catch {
    return null
  }
}

function isAllowedRedirectUri(rawUri: string): boolean {
  if (typeof rawUri !== 'string' || !rawUri.trim() || rawUri.length > MAX_REDIRECT_URI_LENGTH) return false
  if (/[\s<>]/.test(rawUri) || rawUri.includes('#')) return false
  let parsed: URL
  try {
    parsed = new URL(rawUri)
  } catch {
    return false
  }
  if (parsed.username || parsed.password) return false
  if (FORBIDDEN_REDIRECT_SCHEMES.has(parsed.protocol)) return false
  if (parsed.protocol === 'https:') return true
  if (parsed.protocol === 'http:') return isLoopbackHostname(parsed.hostname)
  return false
}

function safeEqualText(a: string, b: string): boolean {
  if (!a || a.length !== b.length) return false
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

function getClientIp(request: IncomingMessage): string {
  const remote = request.socket?.remoteAddress || 'local'
  if (remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1') {
    const cfIp = request.headers['cf-connecting-ip']
    if (typeof cfIp === 'string' && cfIp.trim().length > 0) {
      return cfIp.trim()
    }
  }
  return remote
}

function checkRateLimit(buckets: Map<string, RateBucket>, key: string, windowMs: number, max: number): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now()
  if (buckets.size > 2000) {
    for (const [k, b] of buckets) {
      if (b.resetAt <= now) buckets.delete(k)
    }
  }
  const existing = buckets.get(key)
  if (!existing || existing.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs })
    return { allowed: true, retryAfterSec: 0 }
  }
  if (existing.count >= max) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)) }
  }
  existing.count += 1
  return { allowed: true, retryAfterSec: 0 }
}

function isRateLimited(buckets: Map<string, RateBucket>, key: string): { limited: boolean; retryAfterSec: number } {
  const now = Date.now()
  const existing = buckets.get(key)
  if (!existing || existing.resetAt <= now) return { limited: false, retryAfterSec: 0 }
  if (existing.count >= AUTH_MAX_FAILURES) {
    return { limited: true, retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)) }
  }
  return { limited: false, retryAfterSec: 0 }
}

function recordFailure(buckets: Map<string, RateBucket>, key: string): void {
  checkRateLimit(buckets, key, AUTH_WINDOW_MS, AUTH_MAX_FAILURES)
}

function sendHtml(response: ServerResponse, status: number, html: string): void {
  const buf = Buffer.from(html, 'utf8')
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': buf.length,
    'content-security-policy': AUTHORIZE_HTML_CSP,
    'cache-control': 'no-store',
    pragma: 'no-cache'
  })
  response.end(buf)
}

function sendOAuthError(
  response: ServerResponse,
  status: number,
  error: string,
  errorDescription: string,
  extraHeaders: Record<string, string> = {}
): void {
  if (!process.env.VITEST) {
    console.error(`[mcp-oauth] ${status} ${error}: ${errorDescription}`)
  }
  sendJson(
    response,
    status,
    { error, error_description: errorDescription },
    { 'cache-control': 'no-store', pragma: 'no-cache', ...extraHeaders }
  )
}

function parseFormOrJsonBody(raw: string, contentType: string | undefined): Record<string, string> {
  const ct = (contentType ?? '').toLowerCase()
  const out: Record<string, string> = {}
  if (ct.includes('application/json')) {
    const parsed = JSON.parse(raw || '{}') as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'string') out[k] = v
      }
    }
    return out
  }
  const params = new URLSearchParams(raw)
  for (const [k, v] of params.entries()) {
    out[k] = v
  }
  return out
}

function parseBasicClientCredentials(
  authHeader: string | undefined
): { clientId: string; clientSecret: string } | null {
  if (!authHeader || !/^Basic\s+/i.test(authHeader)) return null
  try {
    const decoded = Buffer.from(authHeader.replace(/^Basic\s+/i, '').trim(), 'base64').toString('utf8')
    const idx = decoded.indexOf(':')
    const rawId = idx >= 0 ? decoded.slice(0, idx) : decoded
    const rawSecret = idx >= 0 ? decoded.slice(idx + 1) : ''
    const clientId = decodeURIComponent(rawId)
    const clientSecret = rawSecret ? decodeURIComponent(rawSecret) : ''
    return clientId ? { clientId, clientSecret } : null
  } catch {
    return null
  }
}

function renderAuthorizeHtml(input: {
  clientName: string
  clientId: string
  redirectUri: string
  scope: string
  codeChallenge: string
  codeChallengeMethod: string
  state: string
  errorMessage?: string
}): string {
  let redirectHost = input.redirectUri
  try {
    redirectHost = new URL(input.redirectUri).origin
  } catch {
    // Keep validated URI text.
  }

  const errorBlock = input.errorMessage
    ? `<p class="err" role="alert">${escapeHtml(input.errorMessage)}</p>`
    : ''

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize MCP Connector</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 16px; }
    .card { width: 100%; max-width: 440px; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; box-sizing: border-box; }
    h1 { margin: 0 0 8px; font-size: 20px; color: #f8fafc; }
    p { margin: 0 0 14px; font-size: 14px; line-height: 1.5; color: #cbd5e1; }
    .meta { background: #0f172a; border: 1px solid #334155; border-radius: 8px; padding: 12px; margin-bottom: 16px; font-size: 13px; }
    .meta div { margin: 4px 0; word-break: break-all; }
    .err { background: #450a0a; border: 1px solid #b91c1c; color: #fecaca; border-radius: 8px; padding: 10px 12px; font-size: 13px; }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; color: #f1f5f9; }
    input[type="password"] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 14px; margin-bottom: 14px; }
    button { width: 100%; padding: 11px 16px; border: 0; border-radius: 8px; background: #14b8a6; color: #042f2e; font-weight: 700; font-size: 14px; cursor: pointer; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Authorize MCP Access</h1>
    <p>Enter an existing workspace or agent access token (<code>opd_...</code>) to grant this connector access.</p>
    <div class="meta">
      <div><strong>Client:</strong> ${escapeHtml(input.clientName)}</div>
      <div><strong>Redirect:</strong> ${escapeHtml(redirectHost)}</div>
      <div><strong>Scope:</strong> ${escapeHtml(input.scope)}</div>
    </div>
    ${errorBlock}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="response_type" value="code" />
      <input type="hidden" name="client_id" value="${escapeHtml(input.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(input.redirectUri)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(input.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(input.codeChallengeMethod)}" />
      <input type="hidden" name="scope" value="${escapeHtml(input.scope)}" />
      <input type="hidden" name="state" value="${escapeHtml(input.state)}" />
      <label for="access_token">Workspace / Agent Access Token</label>
      <input id="access_token" name="access_token" type="password" required autocomplete="off" placeholder="opd_..." />
      <button type="submit">Approve &amp; Connect</button>
    </form>
  </main>
</body>
</html>`
}

export function createMcpOAuthController(options: McpOAuthControllerOptions): McpOAuthController {
  const { identity } = options
  const configuredPublicUrl = normalizeConfiguredPublicUrl(options.publicUrl)
  const allowedHostSet = new Set(
    (options.publicAllowedHosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean)
  )
  const clientsPath = options.dataDir ? path.join(options.dataDir, OAUTH_CLIENTS_FILENAME) : undefined
  const refreshTokensPath = options.dataDir ? path.join(options.dataDir, OAUTH_REFRESH_TOKENS_FILENAME) : undefined
  const clients = new Map<string, RegisteredOAuthClient>()
  const codes = new Map<string, PendingAuthCode>()
  const refreshTokens = new Map<string, StoredRefreshToken>()
  const registerBuckets = new Map<string, RateBucket>()
  const authFailureBuckets = new Map<string, RateBucket>()

  if (clientsPath && fs.existsSync(clientsPath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(clientsPath, 'utf8')) as unknown
      if (Array.isArray(saved)) {
        for (const item of saved) {
          if (
            item &&
            typeof item === 'object' &&
            typeof (item as RegisteredOAuthClient).client_id === 'string' &&
            Array.isArray((item as RegisteredOAuthClient).redirect_uris)
          ) {
            const rec = item as RegisteredOAuthClient
            clients.set(rec.client_id, rec)
          }
        }
      }
    } catch {
      // Ignore corrupt local OAuth client cache; start fresh.
    }
  }

  if (refreshTokensPath && fs.existsSync(refreshTokensPath)) {
    try {
      const now = Date.now()
      const saved = JSON.parse(fs.readFileSync(refreshTokensPath, 'utf8')) as unknown
      if (Array.isArray(saved)) {
        for (const item of saved) {
          if (
            item &&
            typeof item === 'object' &&
            typeof (item as StoredRefreshToken).token_hash === 'string' &&
            typeof (item as StoredRefreshToken).client_id === 'string' &&
            typeof (item as StoredRefreshToken).principal_id === 'string' &&
            typeof (item as StoredRefreshToken).client_name === 'string' &&
            typeof (item as StoredRefreshToken).scope === 'string' &&
            typeof (item as StoredRefreshToken).expires_at === 'number' &&
            (item as StoredRefreshToken).expires_at > now
          ) {
            const rec = item as StoredRefreshToken
            refreshTokens.set(rec.token_hash, rec)
          }
        }
      }
    } catch {
      // Ignore corrupt local OAuth refresh token cache; start fresh.
    }
  }

  const persistJsonCache = (filePath: string | undefined, value: unknown) => {
    if (!filePath) return
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      const tmp = `${filePath}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(value, null, 2), {
        encoding: 'utf8',
        mode: 0o600
      })
      fs.renameSync(tmp, filePath)
    } catch {
      // Best-effort persistence.
    }
  }

  const persistClients = () => persistJsonCache(clientsPath, Array.from(clients.values()))
  const persistRefreshTokens = () => persistJsonCache(refreshTokensPath, Array.from(refreshTokens.values()))

  const pruneExpiredRefreshTokens = (): boolean => {
    const now = Date.now()
    let changed = false
    for (const [k, v] of refreshTokens) {
      if (v.expires_at <= now) {
        refreshTokens.delete(k)
        changed = true
      }
    }
    return changed
  }

  const issueOAuthAccessToken = async (
    principalId: string,
    clientName: string
  ): Promise<string | null> => {
    const principal = await identity.getPrincipal(principalId)
    if (!principal || principal.status !== 'active') return null

    const accessToken = generateToken()
    const label = `oauth-mcp:${clientName.slice(0, 40)}`
    await identity.createToken({
      principalId: principal.id,
      tokenHash: hashToken(accessToken),
      label,
      expiresAt: new Date(Date.now() + ACCESS_TOKEN_TTL_SEC * 1000).toISOString()
    })
    return accessToken
  }

  const pruneExpiredCodes = () => {
    const now = Date.now()
    for (const [k, v] of codes) {
      if (v.expiresAt <= now) codes.delete(k)
    }
  }

  const validateAuthRequestParams = (params: {
    responseType: string
    clientId: string
    redirectUri: string
    codeChallenge: string
    codeChallengeMethod: string
    scope: string
    state: string
  }):
    | {
        ok: true
        client: RegisteredOAuthClient
        redirectUri: string
        codeChallenge: string
        scope: string
        state: string
      }
    | { ok: false; error: string; description: string } => {
    if (params.responseType !== 'code') {
      return { ok: false, error: 'unsupported_response_type', description: 'response_type must be code' }
    }
    const client = clients.get(params.clientId)
    if (!client) {
      return { ok: false, error: 'invalid_client', description: 'Unknown client_id' }
    }
    if (!params.redirectUri || !client.redirect_uris.includes(params.redirectUri)) {
      return { ok: false, error: 'invalid_request', description: 'redirect_uri does not match registered client' }
    }
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(params.codeChallenge)) {
      return { ok: false, error: 'invalid_request', description: 'Invalid PKCE code_challenge' }
    }
    if (params.codeChallengeMethod !== 'S256') {
      return { ok: false, error: 'invalid_request', description: 'code_challenge_method must be S256' }
    }
    if (params.state.length > MAX_STATE_LENGTH) {
      return { ok: false, error: 'invalid_request', description: 'state exceeds maximum length' }
    }
    return {
      ok: true,
      client,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      scope: params.scope.trim() || DEFAULT_SCOPE,
      state: params.state
    }
  }

  return {
    resolvePublicBaseUrl(request, fallbackLocalUrl) {
      if (configuredPublicUrl) return configuredPublicUrl
      const parsedHost = parseHostHeader(request.headers.host)
      if (parsedHost) {
        if (isLoopbackHostname(parsedHost.hostname)) {
          return `http://${parsedHost.host}`
        }
        if (allowedHostSet.has(parsedHost.hostname) && !isIP(parsedHost.hostname)) {
          return `https://${parsedHost.host}`
        }
      }
      return fallbackLocalUrl
    },

    async handleRegister(request, response) {
      const limit = checkRateLimit(registerBuckets, getClientIp(request), REGISTER_WINDOW_MS, REGISTER_MAX_ATTEMPTS)
      if (!limit.allowed) {
        sendOAuthError(response, 429, 'too_many_requests', 'Client registration rate limit exceeded', {
          'retry-after': String(limit.retryAfterSec)
        })
        return
      }

      let rawBody: unknown
      try {
        const text = await readRawBody(request)
        rawBody = JSON.parse(text || '{}')
      } catch {
        sendOAuthError(response, 400, 'invalid_client_metadata', 'Malformed JSON body')
        return
      }

      if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
        sendOAuthError(response, 400, 'invalid_client_metadata', 'Request body must be a JSON object')
        return
      }

      const body = rawBody as Record<string, unknown>
      const redirectUrisRaw = body.redirect_uris
      if (
        !Array.isArray(redirectUrisRaw) ||
        redirectUrisRaw.length === 0 ||
        redirectUrisRaw.length > 10 ||
        redirectUrisRaw.some((u) => typeof u !== 'string' || !isAllowedRedirectUri(u))
      ) {
        sendOAuthError(
          response,
          400,
          'invalid_redirect_uri',
          'redirect_uris must be a non-empty array of up to 10 valid https:// or loopback http:// URLs'
        )
        return
      }

      const authMethodRaw = typeof body.token_endpoint_auth_method === 'string' ? body.token_endpoint_auth_method : 'none'
      const authMethod: RegisteredOAuthClient['token_endpoint_auth_method'] =
        authMethodRaw === 'client_secret_post' || authMethodRaw === 'client_secret_basic' ? authMethodRaw : 'none'

      const clientName =
        typeof body.client_name === 'string' && body.client_name.trim().length > 0
          ? body.client_name.trim().slice(0, 120)
          : 'MCP Client'

      if (clients.size >= MAX_REGISTERED_CLIENTS) {
        const oldestKey = clients.keys().next().value
        if (oldestKey !== undefined) clients.delete(oldestKey)
      }

      const clientId = `mcp_${randomBytes(16).toString('hex')}`
      const needsSecret = authMethod === 'client_secret_post' || authMethod === 'client_secret_basic'
      const clientSecret = needsSecret ? randomBytes(32).toString('base64url') : undefined
      const issuedAt = Math.floor(Date.now() / 1000)
      const record: RegisteredOAuthClient = {
        client_id: clientId,
        client_name: clientName,
        redirect_uris: Array.from(new Set(redirectUrisRaw as string[])),
        token_endpoint_auth_method: authMethod,
        ...(clientSecret ? { client_secret_hash: hashToken(clientSecret) } : {}),
        created_at: new Date(issuedAt * 1000).toISOString()
      }
      clients.set(clientId, record)
      persistClients()

      sendJson(
        response,
        201,
        {
          client_id: record.client_id,
          ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
          client_name: record.client_name,
          redirect_uris: record.redirect_uris,
          token_endpoint_auth_method: record.token_endpoint_auth_method,
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          client_id_issued_at: issuedAt
        },
        { 'cache-control': 'no-store', pragma: 'no-cache' }
      )
    },

    async handleAuthorizeGet(_request, response, url) {
      const checked = validateAuthRequestParams({
        responseType: url.searchParams.get('response_type') ?? '',
        clientId: url.searchParams.get('client_id') ?? '',
        redirectUri: url.searchParams.get('redirect_uri') ?? '',
        codeChallenge: url.searchParams.get('code_challenge') ?? '',
        codeChallengeMethod: url.searchParams.get('code_challenge_method') ?? '',
        scope: url.searchParams.get('scope') ?? DEFAULT_SCOPE,
        state: url.searchParams.get('state') ?? ''
      })

      if (!checked.ok) {
        sendOAuthError(response, 400, checked.error, checked.description)
        return
      }

      sendHtml(
        response,
        200,
        renderAuthorizeHtml({
          clientName: checked.client.client_name,
          clientId: checked.client.client_id,
          redirectUri: checked.redirectUri,
          scope: checked.scope,
          codeChallenge: checked.codeChallenge,
          codeChallengeMethod: 'S256',
          state: checked.state
        })
      )
    },

    async handleAuthorizePost(request, response, url, issuerBase) {
      const ip = getClientIp(request)
      const limited = isRateLimited(authFailureBuckets, ip)
      if (limited.limited) {
        sendOAuthError(response, 429, 'too_many_requests', 'Too many failed authorization attempts', {
          'retry-after': String(limited.retryAfterSec)
        })
        return
      }

      let form: Record<string, string>
      try {
        const raw = await readRawBody(request)
        form = parseFormOrJsonBody(raw, request.headers['content-type'])
      } catch {
        sendOAuthError(response, 400, 'invalid_request', 'Malformed authorization request body')
        return
      }

      const checked = validateAuthRequestParams({
        responseType: form.response_type ?? url.searchParams.get('response_type') ?? '',
        clientId: form.client_id ?? url.searchParams.get('client_id') ?? '',
        redirectUri: form.redirect_uri ?? url.searchParams.get('redirect_uri') ?? '',
        codeChallenge: form.code_challenge ?? url.searchParams.get('code_challenge') ?? '',
        codeChallengeMethod: form.code_challenge_method ?? url.searchParams.get('code_challenge_method') ?? '',
        scope: form.scope ?? url.searchParams.get('scope') ?? DEFAULT_SCOPE,
        state: form.state ?? url.searchParams.get('state') ?? ''
      })

      if (!checked.ok) {
        sendOAuthError(response, 400, checked.error, checked.description)
        return
      }

      const submittedToken = (form.access_token ?? form.token ?? '').trim()
      const principal = submittedToken ? await principalForToken(identity, hashToken(submittedToken)) : null
      const wantsJson = (request.headers['content-type'] ?? '').toLowerCase().includes('application/json')

      if (!principal) {
        recordFailure(authFailureBuckets, ip)
        if (wantsJson) {
          sendOAuthError(response, 401, 'access_denied', 'Invalid or expired workspace/agent access token')
          return
        }
        sendHtml(
          response,
          401,
          renderAuthorizeHtml({
            clientName: checked.client.client_name,
            clientId: checked.client.client_id,
            redirectUri: checked.redirectUri,
            scope: checked.scope,
            codeChallenge: checked.codeChallenge,
            codeChallengeMethod: 'S256',
            state: checked.state,
            errorMessage: 'Invalid or expired access token.'
          })
        )
        return
      }

      pruneExpiredCodes()
      if (codes.size >= MAX_PENDING_CODES) {
        const oldestCode = codes.keys().next().value
        if (oldestCode !== undefined) codes.delete(oldestCode)
      }

      const code = randomBytes(32).toString('base64url')
      codes.set(code, {
        clientId: checked.client.client_id,
        redirectUri: checked.redirectUri,
        codeChallenge: checked.codeChallenge,
        principalId: principal.id,
        clientName: checked.client.client_name,
        scope: checked.scope,
        expiresAt: Date.now() + CODE_TTL_MS
      })

      const redirectTarget = new URL(checked.redirectUri)
      redirectTarget.searchParams.set('code', code)
      if (checked.state) redirectTarget.searchParams.set('state', checked.state)
      if (issuerBase) redirectTarget.searchParams.set('iss', issuerBase)

      response.writeHead(302, {
        location: redirectTarget.toString(),
        'cache-control': 'no-store',
        pragma: 'no-cache'
      })
      response.end()
    },

    async handleToken(request, response) {
      let form: Record<string, string>
      try {
        const raw = await readRawBody(request)
        form = parseFormOrJsonBody(raw, request.headers['content-type'])
      } catch {
        sendOAuthError(response, 400, 'invalid_request', 'Malformed token request body')
        return
      }

      if (form.grant_type !== 'authorization_code' && form.grant_type !== 'refresh_token') {
        sendOAuthError(
          response,
          400,
          'unsupported_grant_type',
          'Only authorization_code and refresh_token grant_type are supported'
        )
        return
      }

      const basicCreds = parseBasicClientCredentials(request.headers.authorization)
      const clientId = (form.client_id || basicCreds?.clientId) ?? ''
      const submittedSecret = (form.client_secret || basicCreds?.clientSecret) ?? ''
      const registeredClient = clientId ? clients.get(clientId) : undefined
      if (registeredClient?.client_secret_hash) {
        if (!submittedSecret || !safeEqualText(hashToken(submittedSecret), registeredClient.client_secret_hash)) {
          sendOAuthError(response, 401, 'invalid_client', 'Client authentication failed')
          return
        }
      }

      if (form.grant_type === 'refresh_token') {
        const submittedRefresh = (form.refresh_token ?? '').trim()
        const refreshHash = submittedRefresh ? hashToken(submittedRefresh) : ''
        const stored = refreshHash ? refreshTokens.get(refreshHash) : undefined
        if (!stored || stored.expires_at <= Date.now() || stored.client_id !== clientId) {
          let changed = pruneExpiredRefreshTokens()
          if (stored && stored.expires_at <= Date.now() && refreshTokens.delete(refreshHash)) {
            changed = true
          }
          if (changed) persistRefreshTokens()
          sendOAuthError(response, 400, 'invalid_grant', 'Invalid or expired refresh token')
          return
        }

        const accessToken = await issueOAuthAccessToken(stored.principal_id, stored.client_name)
        if (!accessToken) {
          sendOAuthError(response, 400, 'invalid_grant', 'Authorizing principal is no longer active')
          return
        }

        // Rolling TTL without rotating avoids races if distributed clients refresh concurrently.
        stored.expires_at = Date.now() + REFRESH_TOKEN_TTL_MS
        pruneExpiredRefreshTokens()
        persistRefreshTokens()

        sendJson(
          response,
          200,
          {
            access_token: accessToken,
            token_type: 'Bearer',
            expires_in: ACCESS_TOKEN_TTL_SEC,
            scope: stored.scope
          },
          { 'cache-control': 'no-store', pragma: 'no-cache' }
        )
        return
      }

      const code = form.code ?? ''
      const record = code ? codes.get(code) : undefined
      if (code) codes.delete(code)
      pruneExpiredCodes()

      const redirectUri = form.redirect_uri ?? ''
      const codeVerifier = form.code_verifier ?? ''

      if (
        !record ||
        record.expiresAt <= Date.now() ||
        record.clientId !== clientId ||
        record.redirectUri !== redirectUri ||
        !/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)
      ) {
        sendOAuthError(response, 400, 'invalid_grant', 'Invalid or expired authorization code')
        return
      }

      const derivedChallenge = createHash('sha256').update(codeVerifier, 'utf8').digest('base64url')
      if (!safeEqualText(derivedChallenge, record.codeChallenge)) {
        sendOAuthError(response, 400, 'invalid_grant', 'PKCE code_verifier verification failed')
        return
      }

      const accessToken = await issueOAuthAccessToken(record.principalId, record.clientName)
      if (!accessToken) {
        sendOAuthError(response, 400, 'invalid_grant', 'Authorizing principal is no longer active')
        return
      }

      pruneExpiredRefreshTokens()
      while (refreshTokens.size >= MAX_REFRESH_TOKENS) {
        const oldestKey = refreshTokens.keys().next().value
        if (oldestKey === undefined) break
        refreshTokens.delete(oldestKey)
      }
      const refreshToken = `opdr_${randomBytes(32).toString('base64url')}`
      const refreshTokenHash = hashToken(refreshToken)
      const nowMs = Date.now()
      refreshTokens.set(refreshTokenHash, {
        token_hash: refreshTokenHash,
        client_id: clientId,
        principal_id: record.principalId,
        client_name: record.clientName,
        scope: record.scope,
        expires_at: nowMs + REFRESH_TOKEN_TTL_MS,
        created_at: new Date(nowMs).toISOString()
      })
      persistRefreshTokens()

      sendJson(
        response,
        200,
        {
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: ACCESS_TOKEN_TTL_SEC,
          refresh_token: refreshToken,
          scope: record.scope
        },
        { 'cache-control': 'no-store', pragma: 'no-cache' }
      )
    }
  }
}

const PUBLIC_MCP_ONLY_PATHS = new Set([
  '/mcp',
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/oauth-authorization-server',
  '/oauth/register',
  '/oauth/authorize',
  '/oauth/token',
  '/healthz'
])

export function isAllowedPublicMcpPath(pathname: string): boolean {
  return PUBLIC_MCP_ONLY_PATHS.has(pathname)
}

export function isPublicForwardedRequest(request: IncomingMessage): boolean {
  if (
    request.headers['cf-connecting-ip'] !== undefined ||
    request.headers['x-forwarded-for'] !== undefined ||
    request.headers.forwarded !== undefined
  ) {
    return true
  }
  const parsedHost = parseHostHeader(request.headers.host)
  if (parsedHost && !isLoopbackHostname(parsedHost.hostname)) {
    return true
  }
  return false
}

const MCP_CORS_PATHS = new Set([
  '/mcp',
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/oauth-authorization-server',
  '/oauth/register',
  '/oauth/token'
])

function applyMcpCorsHeaders(response: ServerResponse): void {
  response.setHeader('access-control-allow-origin', '*')
  response.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS')
  response.setHeader('access-control-allow-headers', 'authorization, content-type, accept, mcp-session-id')
  response.setHeader('access-control-expose-headers', 'mcp-session-id, www-authenticate')
}

export async function handleMcpHttpRoutes(input: {
  request: IncomingMessage
  response: ServerResponse
  url: URL
  identity: IdentityStore
  controller: McpOAuthController
  getLocalApiBaseUrl: () => string
  version: string
}): Promise<boolean> {
  const { request, response, url, identity, controller, getLocalApiBaseUrl, version } = input
  const pathname = url.pathname

  if (MCP_CORS_PATHS.has(pathname)) {
    applyMcpCorsHeaders(response)
    if (request.method === 'OPTIONS') {
      response.writeHead(204)
      response.end()
      return true
    }
  }

  const base = controller.resolvePublicBaseUrl(request, getLocalApiBaseUrl())

  if (
    request.method === 'GET' &&
    (pathname === '/.well-known/oauth-protected-resource' ||
      pathname === '/.well-known/oauth-protected-resource/mcp')
  ) {
    sendJson(response, 200, {
      resource: `${base}/mcp`,
      authorization_servers: [base],
      bearer_methods_supported: ['header'],
      scopes_supported: [DEFAULT_SCOPE]
    })
    return true
  }

  if (request.method === 'GET' && pathname === '/.well-known/oauth-authorization-server') {
    sendJson(response, 200, {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      scopes_supported: [DEFAULT_SCOPE],
      authorization_response_iss_parameter_supported: true
    })
    return true
  }

  if (pathname === '/oauth/register' && request.method === 'POST') {
    await controller.handleRegister(request, response)
    return true
  }

  if (pathname === '/oauth/authorize') {
    if (request.method === 'GET') {
      await controller.handleAuthorizeGet(request, response, url)
      return true
    }
    if (request.method === 'POST') {
      await controller.handleAuthorizePost(request, response, url, base)
      return true
    }
  }

  if (pathname === '/oauth/token' && request.method === 'POST') {
    await controller.handleToken(request, response)
    return true
  }

  if (pathname === '/mcp') {
    const authHeader = request.headers.authorization
    const token =
      typeof authHeader === 'string' && /^Bearer\s+/i.test(authHeader)
        ? authHeader.replace(/^Bearer\s+/i, '').trim()
        : ''
    const principal = token ? await principalForToken(identity, hashToken(token)) : null
    if (!principal) {
      sendJson(
        response,
        401,
        { error: 'unauthorized', message: 'A valid Bearer access token is required' },
        {
          'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource", scope="${DEFAULT_SCOPE}"`,
          'cache-control': 'no-store'
        }
      )
      return true
    }

    await handleMcpHttpRequest(request, response, {
      baseUrl: getLocalApiBaseUrl(),
      token,
      version
    })
    return true
  }

  return false
}
