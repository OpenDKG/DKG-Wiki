// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * DKG Swarm Community Hub — Cloudflare Worker + D1 ($0/mo Free Tier).
 *
 * Preserves the full OpenDKG/dkgswarm remote MCP & OAuth 2.1 contract at `/mcp`
 * (12 legacy tools + 3 additive Community Mission tools, zero-form auto-reader OAuth,
 * preloaded client_id "grok", 7d single-use writer codes, SHA-256 pinned policy)
 * while supporting an optional `UPSTREAM_DKG_URL` hybrid bridge to a live DKG V10 node.
 */
import {
  MissionSanitizationError,
  WRITER_INVITATION_TTL_MS,
  constantTimeEqualHex,
  handleCommunityMcpJsonRpc,
  isMissionActive,
  isWriterInvitationActive,
  policyDigest,
  policyReadinessFromPin,
  sanitizeMissionForCommunity,
  sha256HexAsync,
  type CommunityContextGraphId,
  type CommunityMission,
  type MissionContribution,
  type PolicyPin,
  type SwarmBackend,
  type SwarmPolicyDocument
} from '@opendkg/swarm'

export interface D1Meta {
  changes?: number
}
export interface D1RunResult {
  success: boolean
  meta?: D1Meta
}
export interface D1AllResult<T = Record<string, unknown>> {
  results: T[]
  success: boolean
}
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement
  first<T = Record<string, unknown>>(): Promise<T | null>
  all<T = Record<string, unknown>>(): Promise<D1AllResult<T>>
  run(): Promise<D1RunResult>
}
export interface D1Database {
  prepare(query: string): D1PreparedStatement
}

export interface SwarmWorkerEnv {
  DB: D1Database
  PUBLIC_URL?: string
  DEFAULT_GRAPH_ID?: string
  OAUTH_REDIRECT_HOSTS?: string
  CORS_ORIGINS?: string
  /** Optional secret authenticating one-way dispatch from the private Admin Pipeline. */
  SWARM_DISPATCH_SECRET?: string
  /** Optional admin token managing writer codes, policy pins, and curator approvals. */
  SWARM_ADMIN_TOKEN?: string
  /** Optional upstream OriginTrail DKG V10 node (e.g. via free Cloudflare Tunnel). */
  UPSTREAM_DKG_URL?: string
  UPSTREAM_DKG_TOKEN?: string
  /** Optional OpenDKG Thin Relay base URL (e.g. https://relay.opendkg.org) for SWM mirroring. */
  RELAY_URL?: string
  /** Optional Cloudflare Service Binding to same-account OpenDKG Thin Relay worker (avoids Error 1042 on *.workers.dev). */
  RELAY?: { fetch(request: Request): Promise<Response> }
  /** Optional bearer token for private OpenDKG Thin Relay deployments. */
  RELAY_WRITE_TOKEN?: string
  /** Optional external stats JSON endpoint (defaults to public CoinMarketCap / othub fetch in cron). */
  NETWORK_STATS_URL?: string
}

function sanitizeRelayAssetName(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 120) || 'asset'
}

async function mirrorSwmToThinRelay(
  env: SwarmWorkerEnv,
  input: { graphId: string; assetName: string; quads: Array<Record<string, unknown>> }
): Promise<{ mirrored: boolean; error?: string }> {
  const relayUrl = env.RELAY_URL?.trim().replace(/\/+$/, '')
  if (!relayUrl && !env.RELAY) return { mirrored: false }
  const assetName = sanitizeRelayAssetName(input.assetName)
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  const writeToken = env.RELAY_WRITE_TOKEN?.trim()
  if (writeToken) headers.authorization = `Bearer ${writeToken}`
  const baseUrl = relayUrl || 'https://relay.internal'
  const targetUrl = `${baseUrl}/v1/relay/swm/${encodeURIComponent(input.graphId)}/assets/${encodeURIComponent(assetName)}`
  const init: RequestInit = {
    method: 'PUT',
    headers,
    body: JSON.stringify({ quads: input.quads })
  }
  try {
    const res = env.RELAY ? await env.RELAY.fetch(new Request(targetUrl, init)) : await fetch(targetUrl, init)
    if (!res.ok) return { mirrored: false, error: `HTTP ${res.status}` }
    return { mirrored: true }
  } catch (err) {
    return { mirrored: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function relayStatus(env: SwarmWorkerEnv): { configured: boolean; url: string | null } {
  const url = env.RELAY_URL?.trim().replace(/\/+$/, '') || null
  return { configured: Boolean(url || env.RELAY), url }
}

const DEFAULT_PUBLIC_URL = 'https://www.dkgswarm.com'
const DEFAULT_REDIRECT_HOSTS = [
  'grok.com',
  'x.ai',
  'claude.ai',
  'claude.com',
  'chatgpt.com',
  'chat.openai.com',
  'cursor.com',
  'www.cursor.com'
]
const ACCESS_TTL_MS = 3600 * 1000
const REFRESH_TTL_MS = 30 * 24 * 3600 * 1000
const CODE_TTL_MS = 5 * 60 * 1000
const MAX_BODY_BYTES = 100 * 1024

function randomHex(bytes = 32): string {
  const arr = new Uint8Array(bytes)
  crypto.getRandomValues(arr)
  let out = ''
  for (let i = 0; i < arr.length; i += 1) out += arr[i]!.toString(16).padStart(2, '0')
  return out
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

async function pkceS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  return toBase64Url(new Uint8Array(digest))
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return h === '127.0.0.1' || h === 'localhost' || h === '::1'
}

function allowedRedirectHosts(env: SwarmWorkerEnv): Set<string> {
  const raw = env.OAUTH_REDIRECT_HOSTS?.trim()
  const list = raw ? raw.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean) : DEFAULT_REDIRECT_HOSTS
  return new Set(list)
}

function allowedCorsOrigins(env: SwarmWorkerEnv): Set<string> {
  const raw = env.CORS_ORIGINS?.trim()
  const list = raw
    ? raw.split(',').map((o) => o.trim().toLowerCase()).filter(Boolean)
    : DEFAULT_REDIRECT_HOSTS.map((h) => `https://${h}`)
  return new Set(list)
}

function isAllowedOrigin(origin: string | null, env: SwarmWorkerEnv): boolean {
  if (!origin) return true
  try {
    const u = new URL(origin)
    if (isLoopbackHost(u.hostname)) return true
    return allowedCorsOrigins(env).has(u.origin.toLowerCase())
  } catch {
    return false
  }
}

function isAllowedRedirectUri(rawUri: string, env: SwarmWorkerEnv): boolean {
  try {
    const u = new URL(rawUri)
    if (u.username || u.password || u.hash) return false
    if (isLoopbackHost(u.hostname) && (u.protocol === 'http:' || u.protocol === 'https:')) return true
    return u.protocol === 'https:' && allowedRedirectHosts(env).has(u.hostname.toLowerCase())
  } catch {
    return false
  }
}

function jsonResp(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin',
      ...headers
    }
  })
}

function applyMcpCors(origin: string | null, res: Response): Response {
  const h = new Headers(res.headers)
  h.set('vary', 'Origin')
  if (origin) {
    h.set('access-control-allow-origin', origin)
    h.set('access-control-expose-headers', 'WWW-Authenticate, MCP-Protocol-Version, Mcp-Session-Id')
  }
  return new Response(res.body, { status: res.status, headers: h })
}

async function readFormOrJson(request: Request): Promise<Record<string, string>> {
  const text = await request.text()
  if (text.length > MAX_BODY_BYTES) throw new Error('payload_too_large')
  const ct = (request.headers.get('content-type') ?? '').toLowerCase()
  if (ct.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(text)
    const out: Record<string, string> = {}
    params.forEach((v, k) => { out[k] = v })
    return out
  }
  const parsed = JSON.parse(text || '{}') as Record<string, unknown>
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === 'string') out[k] = v
  }
  return out
}

async function matchSecret(authHeader: string | null, expected: string | undefined): Promise<boolean> {
  if (!expected || !authHeader || !/^Bearer\s+/i.test(authHeader)) return false
  const got = authHeader.replace(/^Bearer\s+/i, '').trim()
  if (!got) return false
  const [a, b] = await Promise.all([sha256HexAsync(got), sha256HexAsync(expected)])
  return constantTimeEqualHex(a, b)
}

async function getCurrentPolicyPin(env: SwarmWorkerEnv): Promise<PolicyPin | null> {
  const row = await env.DB.prepare('SELECT value_json FROM cached_kv WHERE key = ?')
    .bind('policy_current_pin')
    .first<{ value_json: string }>()
  if (!row) return null
  try {
    return JSON.parse(row.value_json) as PolicyPin
  } catch {
    return null
  }
}

async function isWriterGrantActive(env: SwarmWorkerEnv, grantId: string | null): Promise<boolean> {
  if (!grantId) return false
  const row = await env.DB.prepare(
    'SELECT revoked_at, used_at FROM writer_codes WHERE grant_id = ?'
  )
    .bind(grantId)
    .first<{ revoked_at: string | null; used_at: string | null }>()
  return Boolean(row && row.used_at && !row.revoked_at)
}

function buildBackend(env: SwarmWorkerEnv, publicUrl: string, defaultGraphId: CommunityContextGraphId): SwarmBackend {
  const upstreamUrl = env.UPSTREAM_DKG_URL?.trim().replace(/\/+$/, '')
  const upstreamToken = env.UPSTREAM_DKG_TOKEN?.trim()

  const dkgQuery: SwarmBackend['dkgQuery'] = upstreamUrl
    ? async ({ contextGraphId, view, sparql }) => {
        const res = await fetch(`${upstreamUrl}/api/query`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(upstreamToken ? { authorization: `Bearer ${upstreamToken}` } : {})
          },
          body: JSON.stringify({ contextGraphId, view, sparql })
        })
        if (!res.ok) throw new Error(`Upstream DKG HTTP ${res.status}`)
        return res.json()
      }
    : undefined

  return {
    publicUrl,
    defaultGraphId,
    dkgQuery,
    async searchLocalSwm({ contextGraphId, query, limit }) {
      const pattern = `%${query.toLowerCase()}%`
      const { results } = await env.DB.prepare(
        `SELECT id, title, text, source_url FROM swm_entries
         WHERE context_graph_id = ? AND (LOWER(text) LIKE ? OR LOWER(title) LIKE ?)
         ORDER BY created_at DESC LIMIT ?`
      )
        .bind(contextGraphId, pattern, pattern, Math.min(limit, 50))
        .all<{ id: string; title: string; text: string; source_url: string | null }>()
      return {
        bindings: results.map((r) => ({
          s: `${publicUrl}/ka/${encodeURIComponent(r.id)}`,
          p: 'http://www.w3.org/2000/01/rdf-schema#comment',
          o: JSON.stringify(r.text),
          source: r.source_url
        }))
      }
    },
    async postingContextRows({ contextGraphId, topic }) {
      const firstWord = topic.toLowerCase().split(/\s+/).find((w) => w.length >= 3) ?? ''
      const { results } = await env.DB.prepare(
        `SELECT id, text, source_url, publisher, source_tier, published_at, created_at
         FROM swm_entries WHERE context_graph_id = ? AND LOWER(text) LIKE ?
         ORDER BY created_at DESC LIMIT 80`
      )
        .bind(contextGraphId, `%${firstWord}%`)
        .all<{
          id: string
          text: string
          source_url: string | null
          publisher: string | null
          source_tier: string | null
          published_at: string | null
          created_at: string
        }>()
      const textRows: Array<{ s: string; p: string; o: string }> = []
      const metaRows: Array<{ s: string; p: string; o: string }> = []
      for (const r of results) {
        const s = `${publicUrl}/ka/${encodeURIComponent(r.id)}`
        textRows.push({ s, p: 'http://www.w3.org/2000/01/rdf-schema#comment', o: JSON.stringify(r.text) })
        if (r.source_url) metaRows.push({ s, p: 'https://schema.org/url', o: r.source_url })
        if (r.publisher) metaRows.push({ s, p: 'https://www.dkgswarm.com/ontology/curator/publisher', o: JSON.stringify(r.publisher) })
        if (r.source_tier) metaRows.push({ s, p: 'https://www.dkgswarm.com/ontology/curator/sourceTier', o: JSON.stringify(r.source_tier) })
        if (r.published_at) metaRows.push({ s, p: 'https://schema.org/datePublished', o: JSON.stringify(r.published_at) })
        metaRows.push({ s, p: 'https://www.dkgswarm.com/ontology/curator/observedAt', o: JSON.stringify(r.created_at) })
      }
      return { textRows, metaRows }
    },
    async listLocalCollectivePushes() {
      const nowIso = new Date().toISOString()
      const { results } = await env.DB.prepare(
        `SELECT mission_json FROM community_missions
         WHERE kind = 'collective_push' AND status = 'active' AND expires_at > ?
         ORDER BY issued_at DESC LIMIT 20`
      )
        .bind(nowIso)
        .all<{ mission_json: string }>()
      return {
        entries: results.map((r) => JSON.parse(r.mission_json)),
        nextCursor: null,
        complete: true
      }
    },
    async getPolicyPin() {
      const pin = await getCurrentPolicyPin(env)
      if (!pin) throw new Error('Owner policy pin not configured')
      return pin
    },
    async getLocalPolicyDocument(version) {
      const row = await env.DB.prepare('SELECT policy_json FROM policy_documents WHERE version = ?')
        .bind(version)
        .first<{ policy_json: string }>()
      return row ? (JSON.parse(row.policy_json) as SwarmPolicyDocument) : null
    },
    async getNetworkStats() {
      const row = await env.DB.prepare('SELECT value_json FROM cached_kv WHERE key = ?')
        .bind('network_stats')
        .first<{ value_json: string }>()
      if (!row) throw new Error('Network stats temporarily unavailable')
      return JSON.parse(row.value_json) as Record<string, unknown>
    },
    async redeemWriterCode({ familyId, oneTimeCode }) {
      const codeHash = await sha256HexAsync(oneTimeCode)
      const row = await env.DB.prepare(
        'SELECT grant_id, created_at, expires_at, used_at, revoked_at FROM writer_codes WHERE code_hash = ?'
      )
        .bind(codeHash)
        .first<{
          grant_id: string
          created_at: string
          expires_at: string
          used_at: string | null
          revoked_at: string | null
        }>()
      if (!row || row.used_at || row.revoked_at) {
        return { ok: false, error: 'Write code is invalid, expired, or already used.' }
      }
      if (!isWriterInvitationActive({ createdAt: row.created_at, expiresAt: row.expires_at })) {
        return { ok: false, error: 'Write code is invalid, expired, or already used.' }
      }
      const nowIso = new Date().toISOString()
      const res = await env.DB.prepare(
        'UPDATE writer_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND revoked_at IS NULL'
      )
        .bind(nowIso, codeHash)
        .run()
      if (!res.meta?.changes) {
        return { ok: false, error: 'Write code is invalid, expired, or already used.' }
      }
      await env.DB.prepare(
        'UPDATE oauth_tokens SET scopes_json = ?, writer_grant_id = ? WHERE token_family_id = ?'
      )
        .bind(JSON.stringify(['dkg:read', 'dkg:write']), row.grant_id, familyId)
        .run()
      return { ok: true }
    },
    async createWorkingMemoryDraft(args) {
      const id = `wm-${args.slug}-${randomHex(4)}`
      const nowIso = new Date().toISOString()
      await env.DB.prepare(
        `INSERT INTO wm_staging_drafts
         (id, kind, context_graph_id, mission_id, contributor_family_hash, slug_or_handle, status, payload_json, created_at)
         VALUES (?, 'wm_draft', ?, NULL, ?, ?, 'staged_wm', ?, ?)`
      )
        .bind(id, args.contextGraphId, args.familyId, args.slug, JSON.stringify(args), nowIso)
        .run()
      return { id, curatorReview: 'queued', delivery: 'staged_wm' }
    },
    async listMissions({ contextGraphId, includeExpired }) {
      const clauses: string[] = []
      const binds: unknown[] = []
      if (contextGraphId) {
        clauses.push('context_graph_id = ?')
        binds.push(contextGraphId)
      }
      if (!includeExpired) {
        clauses.push("status = 'active'")
        clauses.push('expires_at > ?')
        binds.push(new Date().toISOString())
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
      const { results } = await env.DB.prepare(
        `SELECT mission_json FROM community_missions ${where} ORDER BY issued_at DESC LIMIT 100`
      )
        .bind(...binds)
        .all<{ mission_json: string }>()
      return results.map((r) => JSON.parse(r.mission_json) as CommunityMission)
    },
    async getMission(missionId) {
      const row = await env.DB.prepare('SELECT mission_json FROM community_missions WHERE id = ?')
        .bind(missionId)
        .first<{ mission_json: string }>()
      return row ? (JSON.parse(row.mission_json) as CommunityMission) : null
    },
    async stageMissionContribution(args) {
      const id = `contrib-${randomHex(8)}`
      const createdAt = new Date().toISOString()
      const contribution: MissionContribution = {
        id,
        missionId: args.missionId,
        contributorFamilyHash: args.contributorFamilyHash,
        contributorHandle: args.contributorHandle ?? null,
        summary: args.summary,
        draftText: args.draftText ?? null,
        publishedUrl: args.publishedUrl ?? null,
        sourceChecks: args.sourceChecks,
        status: 'staged_wm',
        reviewNotes: null,
        reviewedBy: null,
        reviewedAt: null,
        createdAt
      }
      await env.DB.prepare(
        `INSERT INTO wm_staging_drafts
         (id, kind, context_graph_id, mission_id, contributor_family_hash, slug_or_handle, status, payload_json, created_at)
         VALUES (?, 'mission_contribution', ?, ?, ?, ?, 'staged_wm', ?, ?)`
      )
        .bind(
          id,
          defaultGraphId,
          args.missionId,
          args.contributorFamilyHash,
          args.contributorHandle ?? null,
          JSON.stringify(contribution),
          createdAt
        )
        .run()
      return contribution
    },
    async recordToolCall({ familyId, tool, graph, ok }) {
      await env.DB.prepare(
        'INSERT INTO activity_events (family_hash, tool, graph_id, ok, created_at) VALUES (?, ?, ?, ?, ?)'
      )
        .bind(familyId, tool, graph, ok ? 1 : 0, Date.now())
        .run()
    }
  }
}

export async function handleSwarmWorkerRequest(request: Request, env: SwarmWorkerEnv): Promise<Response> {
  const url = new URL(request.url)
  const pathname = url.pathname
  const publicUrl = (env.PUBLIC_URL?.trim() || DEFAULT_PUBLIC_URL).replace(/\/+$/, '')
  const mcpResource = `${publicUrl}/mcp`
  const defaultGraphId = (env.DEFAULT_GRAPH_ID?.trim() === 'opendkg-community'
    ? 'opendkg-community'
    : 'trac-marketing') as CommunityContextGraphId
  const origin = request.headers.get('origin')

  // Liveness & readiness
  if (request.method === 'GET' && pathname === '/livez') {
    return jsonResp({ ok: true, graph: defaultGraphId, mcp: '/mcp', relay: relayStatus(env) })
  }
  if (request.method === 'GET' && (pathname === '/health' || pathname === '/readyz')) {
    const pin = await getCurrentPolicyPin(env)
    const policy = policyReadinessFromPin(pin)
    return jsonResp(
      { ok: policy.ready, ready: policy.ready, policy, graph: defaultGraphId, mcp: '/mcp', relay: relayStatus(env) },
      policy.ready ? 200 : 503
    )
  }

  // OAuth discovery (RFC 9728 / RFC 8414)
  if (
    request.method === 'GET' &&
    (pathname === '/.well-known/oauth-protected-resource' ||
      pathname === '/.well-known/oauth-protected-resource/mcp')
  ) {
    return jsonResp({
      resource: mcpResource,
      authorization_servers: [`${publicUrl}/`],
      bearer_methods_supported: ['header'],
      scopes_supported: ['dkg:read', 'dkg:write'],
      resource_name: 'TRAC marketing DKG'
    })
  }
  if (request.method === 'GET' && pathname === '/.well-known/oauth-authorization-server') {
    return jsonResp({
      issuer: `${publicUrl}/`,
      authorization_endpoint: `${publicUrl}/authorize`,
      token_endpoint: `${publicUrl}/token`,
      registration_endpoint: `${publicUrl}/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['dkg:read', 'dkg:write']
    })
  }

  // RFC 7591 Dynamic Client Registration
  if (request.method === 'POST' && pathname === '/register') {
    let body: Record<string, unknown>
    try {
      body = (await request.json()) as Record<string, unknown>
    } catch {
      return jsonResp({ error: 'invalid_client_metadata', error_description: 'Invalid JSON' }, 400)
    }
    const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : []
    if (
      redirectUris.length === 0 ||
      redirectUris.length > 10 ||
      redirectUris.some((u) => typeof u !== 'string' || !isAllowedRedirectUri(u, env))
    ) {
      return jsonResp({ error: 'invalid_redirect_uri', error_description: 'Redirect URI host not allowlisted' }, 400)
    }
    const clientId = `dkgs_${randomHex(12)}`
    const clientName = typeof body.client_name === 'string' && body.client_name.trim()
      ? body.client_name.trim().slice(0, 120)
      : 'MCP Client'
    const nowIso = new Date().toISOString()
    await env.DB.prepare(
      `INSERT INTO oauth_clients
       (client_id, client_name, redirect_uris_json, token_endpoint_auth_method, grant_types_json, response_types_json, scope, created_at)
       VALUES (?, ?, ?, 'none', '["authorization_code","refresh_token"]', '["code"]', 'dkg:read dkg:write', ?)`
    )
      .bind(clientId, clientName, JSON.stringify(Array.from(new Set(redirectUris))), nowIso)
      .run()
    return jsonResp(
      {
        client_id: clientId,
        client_name: clientName,
        redirect_uris: Array.from(new Set(redirectUris)),
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        client_id_issued_at: Math.floor(Date.now() / 1000)
      },
      201
    )
  }

  // Zero-form auto-reader /authorize (dkg:read only; dkg:write strictly requires enable_writer_access)
  if (pathname === '/authorize' && (request.method === 'GET' || request.method === 'POST')) {
    const src: Record<string, string> =
      request.method === 'POST'
        ? await readFormOrJson(request).catch(() => ({}))
        : Object.fromEntries(url.searchParams.entries())
    if (src.response_type !== 'code') {
      return jsonResp({ error: 'invalid_request', error_description: 'response_type must be code' }, 400)
    }
    if (!src.client_id || !src.redirect_uri || !src.code_challenge || src.code_challenge_method !== 'S256') {
      return jsonResp({ error: 'invalid_request', error_description: 'Missing required PKCE S256 parameters' }, 400)
    }
    if (src.resource && new URL(src.resource).href !== new URL(mcpResource).href) {
      return jsonResp({ error: 'invalid_request', error_description: 'resource must match MCP endpoint' }, 400)
    }
    const requestedScopes = (src.scope ?? 'dkg:read')
      .split(/\s+/)
      .filter(Boolean)
      .filter((s) => s !== 'offline_access')
    if (requestedScopes.some((s) => s !== 'dkg:read' && s !== 'dkg:write')) {
      return jsonResp({ error: 'invalid_scope', error_description: 'Unsupported scope' }, 400)
    }
    const client = await env.DB.prepare(
      'SELECT redirect_uris_json FROM oauth_clients WHERE client_id = ?'
    )
      .bind(src.client_id)
      .first<{ redirect_uris_json: string }>()
    if (!client) return jsonResp({ error: 'invalid_client' }, 400)
    const uris = JSON.parse(client.redirect_uris_json) as string[]
    if (!uris.includes(src.redirect_uri)) {
      return jsonResp({ error: 'invalid_request', error_description: 'redirect_uri is not registered' }, 400)
    }

    const code = randomHex(24)
    const codeHash = await sha256HexAsync(code)
    await env.DB.prepare(
      `INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, resource, scopes_json, expires_at)
       VALUES (?, ?, ?, ?, ?, '["dkg:read"]', ?)`
    )
      .bind(codeHash, src.client_id, src.redirect_uri, src.code_challenge, mcpResource, Date.now() + CODE_TTL_MS)
      .run()

    const dest = new URL(src.redirect_uri)
    dest.searchParams.set('code', code)
    if (src.state) dest.searchParams.set('state', src.state)
    return new Response(null, {
      status: 302,
      headers: { location: dest.toString(), 'cache-control': 'no-store' }
    })
  }

  // POST /token (authorization_code + rotating refresh_token w/ narrowing only)
  if (request.method === 'POST' && pathname === '/token') {
    let form: Record<string, string>
    try {
      form = await readFormOrJson(request)
    } catch {
      return jsonResp({ error: 'invalid_request' }, 400)
    }
    const now = Date.now()

    if (form.grant_type === 'authorization_code') {
      const code = form.code ?? ''
      const verifier = form.code_verifier ?? ''
      if (!code || !verifier) return jsonResp({ error: 'invalid_grant' }, 400)
      const codeHash = await sha256HexAsync(code)
      const row = await env.DB.prepare(
        'SELECT client_id, redirect_uri, code_challenge, resource, scopes_json, expires_at FROM oauth_codes WHERE code_hash = ?'
      )
        .bind(codeHash)
        .first<{
          client_id: string
          redirect_uri: string
          code_challenge: string
          resource: string
          scopes_json: string
          expires_at: number
        }>()
      await env.DB.prepare('DELETE FROM oauth_codes WHERE code_hash = ?').bind(codeHash).run()
      if (!row || row.expires_at <= now || row.client_id !== form.client_id || row.redirect_uri !== form.redirect_uri) {
        return jsonResp({ error: 'invalid_grant' }, 400)
      }
      if ((await pkceS256(verifier)) !== row.code_challenge) {
        return jsonResp({ error: 'invalid_grant', error_description: 'PKCE verification failed' }, 400)
      }
      const familyId = await sha256HexAsync(`fam:${randomHex(16)}`)
      const accessToken = randomHex(32)
      const refreshToken = randomHex(32)
      const [accessHash, refreshHash] = await Promise.all([sha256HexAsync(accessToken), sha256HexAsync(refreshToken)])
      const nowIso = new Date(now).toISOString()
      await env.DB.prepare(
        `INSERT INTO oauth_tokens (token_hash, token_kind, token_family_id, client_id, resource, scopes_json, writer_grant_id, expires_at, created_at)
         VALUES (?, 'access', ?, ?, ?, ?, NULL, ?, ?)`
      )
        .bind(accessHash, familyId, row.client_id, row.resource, row.scopes_json, now + ACCESS_TTL_MS, nowIso)
        .run()
      await env.DB.prepare(
        `INSERT INTO oauth_tokens (token_hash, token_kind, token_family_id, client_id, resource, scopes_json, writer_grant_id, expires_at, created_at)
         VALUES (?, 'refresh', ?, ?, ?, ?, NULL, ?, ?)`
      )
        .bind(refreshHash, familyId, row.client_id, row.resource, row.scopes_json, now + REFRESH_TTL_MS, nowIso)
        .run()
      return jsonResp({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: refreshToken,
        scope: (JSON.parse(row.scopes_json) as string[]).join(' ')
      })
    }

    if (form.grant_type === 'refresh_token') {
      const rt = form.refresh_token ?? ''
      if (!rt) return jsonResp({ error: 'invalid_grant' }, 400)
      const rtHash = await sha256HexAsync(rt)
      const row = await env.DB.prepare(
        `SELECT token_family_id, client_id, resource, scopes_json, writer_grant_id, expires_at
         FROM oauth_tokens WHERE token_hash = ? AND token_kind = 'refresh'`
      )
        .bind(rtHash)
        .first<{
          token_family_id: string
          client_id: string
          resource: string
          scopes_json: string
          writer_grant_id: string | null
          expires_at: number
        }>()
      await env.DB.prepare('DELETE FROM oauth_tokens WHERE token_hash = ?').bind(rtHash).run()
      if (!row || row.expires_at <= now || row.client_id !== form.client_id) {
        return jsonResp({ error: 'invalid_grant' }, 400)
      }
      const existingScopes = JSON.parse(row.scopes_json) as string[]
      let nextScopes = existingScopes
      let nextFamily = row.token_family_id
      let nextGrant = row.writer_grant_id

      if (existingScopes.includes('dkg:write') && !(await isWriterGrantActive(env, nextGrant))) {
        nextScopes = ['dkg:read']
        nextGrant = null
      }
      if (form.scope) {
        const reqScopes = form.scope.split(/\s+/).filter(Boolean).filter((s) => s !== 'offline_access')
        if (reqScopes.some((s) => !nextScopes.includes(s))) {
          return jsonResp({ error: 'invalid_scope', error_description: 'Cannot widen scope on refresh' }, 400)
        }
        if (existingScopes.includes('dkg:write') && !reqScopes.includes('dkg:write')) {
          nextFamily = await sha256HexAsync(`fam:${randomHex(16)}`)
          nextGrant = null
        }
        nextScopes = reqScopes
      }

      const accessToken = randomHex(32)
      const refreshToken = randomHex(32)
      const [accessHash, refreshHash] = await Promise.all([sha256HexAsync(accessToken), sha256HexAsync(refreshToken)])
      const nowIso = new Date(now).toISOString()
      const scopeJson = JSON.stringify(nextScopes)
      await env.DB.prepare(
        `INSERT INTO oauth_tokens (token_hash, token_kind, token_family_id, client_id, resource, scopes_json, writer_grant_id, expires_at, created_at)
         VALUES (?, 'access', ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(accessHash, nextFamily, row.client_id, row.resource, scopeJson, nextGrant, now + ACCESS_TTL_MS, nowIso)
        .run()
      await env.DB.prepare(
        `INSERT INTO oauth_tokens (token_hash, token_kind, token_family_id, client_id, resource, scopes_json, writer_grant_id, expires_at, created_at)
         VALUES (?, 'refresh', ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(refreshHash, nextFamily, row.client_id, row.resource, scopeJson, nextGrant, now + REFRESH_TTL_MS, nowIso)
        .run()
      return jsonResp({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: refreshToken,
        scope: nextScopes.join(' ')
      })
    }

    return jsonResp({ error: 'unsupported_grant_type' }, 400)
  }

  // /mcp — CORS, 405 GET/DELETE, stateless Streamable HTTP POST
  if (pathname === '/mcp') {
    if (!isAllowedOrigin(origin, env)) {
      return applyMcpCors(origin, jsonResp({ error: 'origin_not_allowed' }, 403))
    }
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          vary: 'Origin',
          'access-control-allow-origin': origin ?? '*',
          'access-control-allow-methods': 'POST, GET, DELETE, OPTIONS',
          'access-control-allow-headers': 'Authorization, Content-Type, MCP-Protocol-Version, Last-Event-ID, Mcp-Session-Id',
          'access-control-expose-headers': 'WWW-Authenticate, MCP-Protocol-Version, Mcp-Session-Id'
        }
      })
    }
    if (request.method === 'GET' || request.method === 'DELETE') {
      return applyMcpCors(
        origin,
        jsonResp(
          { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null },
          405,
          { allow: 'POST' }
        )
      )
    }

    const wwwAuthBase = `resource_metadata="${publicUrl}/.well-known/oauth-protected-resource/mcp", scope="dkg:read"`
    const authHeader = request.headers.get('authorization') ?? ''
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : ''
    if (!bearer) {
      return applyMcpCors(
        origin,
        jsonResp(
          { jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null },
          401,
          { 'www-authenticate': `Bearer ${wwwAuthBase}` }
        )
      )
    }
    const tokenHash = await sha256HexAsync(bearer)
    const tokenRow = await env.DB.prepare(
      `SELECT token_family_id, client_id, resource, scopes_json, writer_grant_id, expires_at
       FROM oauth_tokens WHERE token_hash = ? AND token_kind = 'access'`
    )
      .bind(tokenHash)
      .first<{
        token_family_id: string
        client_id: string
        resource: string
        scopes_json: string
        writer_grant_id: string | null
        expires_at: number
      }>()
    if (!tokenRow || tokenRow.expires_at <= Date.now() || tokenRow.resource !== mcpResource) {
      return applyMcpCors(
        origin,
        jsonResp(
          { jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null },
          401,
          { 'www-authenticate': `Bearer error="invalid_token", ${wwwAuthBase}` }
        )
      )
    }
    let scopes = JSON.parse(tokenRow.scopes_json) as string[]
    if (scopes.includes('dkg:write') && !(await isWriterGrantActive(env, tokenRow.writer_grant_id))) {
      return applyMcpCors(
        origin,
        jsonResp(
          { jsonrpc: '2.0', error: { code: -32001, message: 'Writer access revoked' }, id: null },
          401,
          { 'www-authenticate': `Bearer error="invalid_token", ${wwwAuthBase}` }
        )
      )
    }

    const rawBody = await request.text()
    if (rawBody.length > MAX_BODY_BYTES) {
      return applyMcpCors(origin, jsonResp({ jsonrpc: '2.0', error: { code: -32600, message: 'Payload too large' }, id: null }, 413))
    }
    let rpcPayload: unknown
    try {
      rpcPayload = JSON.parse(rawBody)
    } catch {
      return applyMcpCors(origin, jsonResp({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null }, 400))
    }

    const backend = buildBackend(env, publicUrl, defaultGraphId)
    const rpcResponse = await handleCommunityMcpJsonRpc(
      backend,
      { token: bearer, familyId: tokenRow.token_family_id, scopes, clientId: tokenRow.client_id },
      rpcPayload
    )
    if (rpcResponse === null) {
      return applyMcpCors(origin, new Response(null, { status: 202 }))
    }
    return applyMcpCors(origin, jsonResp(rpcResponse, 200))
  }

  // Public site feeds (dkgswarm/site compatible)
  if (request.method === 'GET' && pathname === '/api/swarm/memory') {
    const offset = Number(url.searchParams.get('offset') ?? 0)
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10000) {
      return jsonResp({ error: 'Invalid offset' }, 400)
    }
    const { results } = await env.DB.prepare(
      'SELECT id, title, text, source_url FROM swm_entries WHERE context_graph_id = ? ORDER BY created_at DESC LIMIT 81 OFFSET ?'
    )
      .bind(defaultGraphId, offset)
      .all<{ id: string; title: string; text: string; source_url: string | null }>()
    const entries = results.slice(0, 80).map((r) => ({
      id: `${publicUrl}/ka/${encodeURIComponent(r.id)}`,
      title: r.title,
      text: r.text,
      source: r.source_url
    }))
    return jsonResp(
      { graph: defaultGraphId, layer: 'shared-working-memory', entries, nextOffset: results.length > 80 ? offset + 80 : null },
      200,
      { 'cache-control': 'public, max-age=60' }
    )
  }

  if (request.method === 'GET' && pathname === '/api/swarm/activity') {
    const since24h = Date.now() - 24 * 3600 * 1000
    const row = await env.DB.prepare(
      `SELECT COUNT(DISTINCT family_hash) AS installations, COUNT(*) AS calls
       FROM activity_events WHERE created_at >= ?`
    )
      .bind(since24h)
      .first<{ installations: number; calls: number }>()
    return jsonResp(
      { window: '24h', connectedInstallations: row?.installations ?? 0, toolCalls: row?.calls ?? 0 },
      200,
      { 'cache-control': 'public, max-age=10' }
    )
  }

  if (request.method === 'GET' && pathname === '/api/swarm/network') {
    const row = await env.DB.prepare('SELECT value_json FROM cached_kv WHERE key = ?')
      .bind('network_stats')
      .first<{ value_json: string }>()
    if (!row) return jsonResp({ error: 'Network stats unavailable', relay: relayStatus(env) }, 503)
    const parsed = JSON.parse(row.value_json) as Record<string, unknown>
    return jsonResp({ ...parsed, relay: relayStatus(env) }, 200, { 'cache-control': 'public, max-age=60' })
  }

  if (request.method === 'GET' && pathname === '/api/swarm/missions') {
    const { results } = await env.DB.prepare(
      `SELECT mission_json FROM community_missions
       WHERE status = 'active' AND expires_at > ? ORDER BY issued_at DESC LIMIT 50`
    )
      .bind(new Date().toISOString())
      .all<{ mission_json: string }>()
    const missions = results.map((r) => JSON.parse(r.mission_json) as CommunityMission).filter((m) => isMissionActive(m))
    return jsonResp({ missions, count: missions.length }, 200, { 'cache-control': 'public, max-age=30' })
  }

  // Admin Pipeline one-way dispatch
  if (request.method === 'POST' && pathname === '/api/v1/swarm/missions/dispatch') {
    const auth = request.headers.get('authorization')
    const okSecret =
      (await matchSecret(auth, env.SWARM_DISPATCH_SECRET)) || (await matchSecret(auth, env.SWARM_ADMIN_TOKEN))
    if (!okSecret) return jsonResp({ error: 'unauthorized' }, 401)
    let raw: unknown
    try {
      raw = await request.json()
    } catch {
      return jsonResp({ error: 'invalid_json' }, 400)
    }
    let mission: CommunityMission
    try {
      mission = sanitizeMissionForCommunity(raw)
    } catch (err) {
      return jsonResp(
        { error: err instanceof MissionSanitizationError ? err.code : 'invalid_mission', message: String(err) },
        400
      )
    }
    await env.DB.prepare(
      `INSERT OR REPLACE INTO community_missions
       (id, kind, context_graph_id, title, status, expires_at, issued_at, mission_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        mission.id,
        mission.kind,
        mission.contextGraphId,
        mission.title,
        mission.status,
        mission.expiresAt,
        mission.issuedAt,
        JSON.stringify(mission)
      )
      .run()
    const relayMirror = await mirrorSwmToThinRelay(env, {
      graphId: mission.contextGraphId,
      assetName: `mission-${mission.id}`,
      quads: [
        {
          subject: `${publicUrl}/missions/${encodeURIComponent(mission.id)}`,
          predicate: 'https://schema.org/name',
          object: mission.title
        },
        {
          subject: `${publicUrl}/missions/${encodeURIComponent(mission.id)}`,
          predicate: 'https://schema.org/description',
          object: mission.summary
        },
        {
          subject: `${publicUrl}/missions/${encodeURIComponent(mission.id)}`,
          predicate: 'https://www.dkgswarm.com/ontology/mission/kind',
          object: mission.kind
        },
        {
          subject: `${publicUrl}/missions/${encodeURIComponent(mission.id)}`,
          predicate: 'https://www.dkgswarm.com/ontology/mission/expiresAt',
          object: mission.expiresAt
        }
      ]
    })
    return jsonResp({ ok: true, mission, relayMirror }, 201)
  }

  // Admin Curator endpoints (contributions, writer codes, policy publish)
  if (pathname.startsWith('/api/v1/swarm/')) {
    const okAdmin = await matchSecret(request.headers.get('authorization'), env.SWARM_ADMIN_TOKEN)
    if (!okAdmin) return jsonResp({ error: 'unauthorized' }, 401)

    if (request.method === 'GET' && pathname === '/api/v1/swarm/contributions') {
      const { results } = await env.DB.prepare(
        'SELECT id, kind, status, payload_json, created_at FROM wm_staging_drafts ORDER BY created_at DESC LIMIT 100'
      ).all<{ id: string; kind: string; status: string; payload_json: string; created_at: string }>()
      return jsonResp({
        items: results.map((r) => ({ id: r.id, kind: r.kind, status: r.status, createdAt: r.created_at, payload: JSON.parse(r.payload_json) }))
      })
    }

    const reviewMatch = /^\/api\/v1\/swarm\/contributions\/([^/]+)\/review$/.exec(pathname)
    if (request.method === 'POST' && reviewMatch) {
      const id = decodeURIComponent(reviewMatch[1]!)
      const body = (await request.json().catch(() => ({}))) as { decision?: string; notes?: string; reviewedBy?: string }
      const status = body.decision === 'approve' ? 'approved' : body.decision === 'reject' ? 'rejected' : null
      if (!status) return jsonResp({ error: 'invalid_decision' }, 400)
      const nowIso = new Date().toISOString()
      const res = await env.DB.prepare(
        'UPDATE wm_staging_drafts SET status = ?, review_notes = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?'
      )
        .bind(status, body.notes?.slice(0, 1000) ?? null, body.reviewedBy?.slice(0, 120) ?? 'admin', nowIso, id)
        .run()
      if (!res.meta?.changes) return jsonResp({ error: 'not_found' }, 404)
      let relayMirror: { mirrored: boolean; error?: string } | undefined
      if (status === 'approved') {
        const draft = await env.DB.prepare(
          'SELECT context_graph_id, payload_json FROM wm_staging_drafts WHERE id = ?'
        )
          .bind(id)
          .first<{ context_graph_id: string; payload_json: string }>()
        if (draft) {
          relayMirror = await mirrorSwmToThinRelay(env, {
            graphId: draft.context_graph_id,
            assetName: `contrib-${id}`,
            quads: [
              {
                subject: `${publicUrl}/contributions/${encodeURIComponent(id)}`,
                predicate: 'https://www.dkgswarm.com/ontology/contribution/payload',
                object: draft.payload_json
              },
              {
                subject: `${publicUrl}/contributions/${encodeURIComponent(id)}`,
                predicate: 'https://www.dkgswarm.com/ontology/contribution/reviewedAt',
                object: nowIso
              }
            ]
          })
        }
      }
      return jsonResp({ ok: true, id, status, reviewedAt: nowIso, ...(relayMirror ? { relayMirror } : {}) })
    }

    if (request.method === 'POST' && pathname === '/api/v1/swarm/writer-codes') {
      const body = (await request.json().catch(() => ({}))) as { memo?: string }
      const code = `swm_${randomHex(16)}`
      const [codeHash, grantId] = await Promise.all([
        sha256HexAsync(code),
        sha256HexAsync(`writer-code:${code}`)
      ])
      const now = Date.now()
      const createdAt = new Date(now).toISOString()
      const expiresAt = new Date(now + WRITER_INVITATION_TTL_MS).toISOString()
      await env.DB.prepare(
        'INSERT INTO writer_codes (code_hash, grant_id, memo, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
      )
        .bind(codeHash, grantId, (body.memo ?? '').slice(0, 120), createdAt, expiresAt)
        .run()
      return jsonResp({ code, grantId, createdAt, expiresAt }, 201)
    }

    const revokeMatch = /^\/api\/v1\/swarm\/writer-codes\/([^/]+)\/revoke$/.exec(pathname)
    if (request.method === 'POST' && revokeMatch) {
      const grantId = decodeURIComponent(revokeMatch[1]!)
      await env.DB.prepare('UPDATE writer_codes SET revoked_at = ? WHERE grant_id = ?')
        .bind(new Date().toISOString(), grantId)
        .run()
      return jsonResp({ ok: true, grantId, revoked: true })
    }

    if (request.method === 'POST' && pathname === '/api/v1/swarm/policy') {
      const policy = (await request.json()) as SwarmPolicyDocument
      if (policy?.kind !== 'swarm-coordination-policy' || !Number.isSafeInteger(policy.version)) {
        return jsonResp({ error: 'invalid_policy' }, 400)
      }
      const sha256 = await policyDigest(policy)
      const nowIso = new Date().toISOString()
      await env.DB.prepare(
        'INSERT OR REPLACE INTO policy_documents (version, context_graph_id, sha256, policy_json, published_at) VALUES (?, ?, ?, ?, ?)'
      )
        .bind(policy.version, policy.contextGraphId, sha256, JSON.stringify(policy), nowIso)
        .run()
      await env.DB.prepare(
        'INSERT OR REPLACE INTO cached_kv (key, value_json, updated_at) VALUES (?, ?, ?)'
      )
        .bind('policy_current_pin', JSON.stringify({ version: policy.version, sha256, contextGraphId: policy.contextGraphId }), nowIso)
        .run()
      return jsonResp({ ok: true, version: policy.version, sha256 })
    }
  }

  return jsonResp({ error: 'not_found' }, 404)
}

export async function runSwarmScheduledCleanup(env: SwarmWorkerEnv): Promise<void> {
  const now = Date.now()
  await env.DB.prepare('DELETE FROM oauth_codes WHERE expires_at <= ?').bind(now).run()
  await env.DB.prepare('DELETE FROM oauth_tokens WHERE expires_at <= ?').bind(now).run()
  await env.DB.prepare(
    "UPDATE community_missions SET status = 'expired' WHERE status = 'active' AND expires_at <= ?"
  )
    .bind(new Date(now).toISOString())
    .run()

  if (env.NETWORK_STATS_URL?.trim()) {
    try {
      const res = await fetch(env.NETWORK_STATS_URL.trim())
      if (res.ok) {
        const snapshot = (await res.json()) as Record<string, unknown>
        if (typeof snapshot.priceUsd === 'number' && typeof snapshot.totalStakeTrac === 'number') {
          await env.DB.prepare(
            'INSERT OR REPLACE INTO cached_kv (key, value_json, updated_at) VALUES (?, ?, ?)'
          )
            .bind('network_stats', JSON.stringify(snapshot), new Date(now).toISOString())
            .run()
        }
      }
    } catch {
      // Keep last cached snapshot on transient error
    }
  }
}

export default {
  fetch(request: Request, env: SwarmWorkerEnv): Promise<Response> {
    return handleSwarmWorkerRequest(request, env)
  },
  scheduled(_event: unknown, env: SwarmWorkerEnv, ctx?: { waitUntil(p: Promise<unknown>): void }): void {
    const work = runSwarmScheduledCleanup(env)
    if (ctx) ctx.waitUntil(work)
  }
}
