// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, generateKeyPairSync, randomBytes, scryptSync, sign, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  DuplicateUsernameError,
  type IdentityStore,
  type NodeStore,
  type PrincipalRow
} from '@opendkg/db'
import { generateToken, hashToken } from '@opendkg/identity'

const DEFAULT_AUTH_REGISTRY_URL = (process.env.OPENDKG_AUTH_URL?.trim() || 'https://auth.opendkg.org').replace(/\/+$/, '')

export type RegistrationMode = 'personal_workspace' | 'community_viewer' | 'closed' | 'legacy_join_first'

export interface AuthRouteContext {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly segments: readonly string[]
  readonly principal: PrincipalRow | null
  readonly identity: IdentityStore
  readonly store: NodeStore
  readonly registrationMode?: RegistrationMode
  readonly communityWorkspaceId?: string
  readonly sendJson: (response: ServerResponse, status: number, body: unknown) => void
  readonly sendProblem: (
    response: ServerResponse,
    status: number,
    code: string,
    title: string,
    detail?: string
  ) => void
  readonly readJsonBody: (request: IncomingMessage) => Promise<unknown>
}

export function normalizeUsername(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.trim().replace(/^@+/, '').toLowerCase()
}

export function isValidUsername(username: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{2,31}$/.test(username)
}

export const AUTH_RATE_WINDOW_MS = 15 * 60 * 1000
const LOGIN_MAX_ATTEMPTS = 10
const REGISTER_MAX_ATTEMPTS = 5
const authRateBuckets = new Map<string, { count: number; resetAt: number }>()

function checkAuthRateLimit(key: string, maxAttempts: number): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now()
  if (authRateBuckets.size > 2000) {
    for (const [k, v] of authRateBuckets) {
      if (v.resetAt <= now) authRateBuckets.delete(k)
    }
  }
  const bucket = authRateBuckets.get(key)
  if (!bucket || bucket.resetAt <= now) {
    authRateBuckets.set(key, { count: 1, resetAt: now + AUTH_RATE_WINDOW_MS })
    return { allowed: true, retryAfterSec: 0 }
  }
  if (bucket.count >= maxAttempts) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) }
  }
  bucket.count += 1
  return { allowed: true, retryAfterSec: 0 }
}

function getClientIp(request: { socket?: { remoteAddress?: string } }): string {
  return request.socket?.remoteAddress || 'local'
}

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex')
  const derived = scryptSync(password, salt, 64).toString('hex')
  return `scrypt$${salt}$${derived}`
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$')
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false
  const [, salt, hex] = parts
  if (!salt || !hex) return false
  try {
    const expected = Buffer.from(hex, 'hex')
    const actual = scryptSync(password, salt, expected.length)
    return expected.length === actual.length && timingSafeEqual(expected, actual)
  } catch {
    return false
  }
}

function buildLocalDkgAnchor(username: string, principalId: string): string {
  const digest = createHash('sha256').update(`opendkg:user:${username}:${principalId}`).digest('hex').slice(0, 24)
  return `did:opendkg:user:${digest}`
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 4500): Promise<Response> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: ac.signal })
  } finally {
    clearTimeout(timer)
  }
}

export interface GlobalHandleCheckResult {
  reachable: boolean
  available: boolean
  reason?: string
}

async function checkGlobalHandleAvailability(username: string): Promise<GlobalHandleCheckResult> {
  try {
    const res = await fetchWithTimeout(
      `${DEFAULT_AUTH_REGISTRY_URL}/v1/handles/check?handle=${encodeURIComponent(username)}`,
      { method: 'GET', headers: { accept: 'application/json' } }
    )
    const data = (await res.json().catch(() => null)) as {
      available?: boolean
      valid?: boolean
      reason?: string
      error?: string
    } | null
    if (!res.ok || !data) {
      return { reachable: false, available: true }
    }
    if (data.valid === false || data.available === false) {
      return {
        reachable: true,
        available: false,
        reason: data.reason ?? data.error ?? `Handle "@${username}" is already registered globally on OpenDKG.`
      }
    }
    return { reachable: true, available: true }
  } catch {
    return { reachable: false, available: true }
  }
}

interface GlobalRegisterOutcome {
  status: 'registered_globally' | 'already_taken' | 'offline_local_only'
  globalActorId?: string
  publicKeyHex?: string
  error?: string
}

/**
 * Permanently claims @username in the shared OpenDKG global handle registry (auth.opendkg.org),
 * using the exact same Ed25519 v2 challenge-response protocol as DKG Sidekick so handles
 * stay globally unique and permanent across both DKG-Wiki and DKG-Sidekick.
 */
async function registerGlobalHandle(username: string, displayName: string): Promise<GlobalRegisterOutcome> {
  try {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const spkiDer = publicKey.export({ type: 'spki', format: 'der' })
    const rawPubBytes = spkiDer.subarray(spkiDer.length - 32)
    const publicKeyHex = rawPubBytes.toString('hex')

    const chRes = await fetchWithTimeout(`${DEFAULT_AUTH_REGISTRY_URL}/v1/key/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ purpose: 'register', publicKey: publicKeyHex })
    })
    if (!chRes.ok) {
      return { status: 'offline_local_only', error: `Challenge HTTP ${chRes.status}` }
    }
    const chData = (await chRes.json()) as { challengeId?: string; nonce?: string }
    if (!chData.challengeId || !chData.nonce) {
      return { status: 'offline_local_only', error: 'Invalid challenge payload' }
    }

    const message = `opendkg-auth:v2:register:${JSON.stringify({
      challengeId: chData.challengeId,
      nonce: chData.nonce,
      publicKey: publicKeyHex,
      handle: username,
      displayName,
      email: null
    })}`
    const sigHex = sign(null, Buffer.from(message, 'utf8'), privateKey).toString('hex')

    const regRes = await fetchWithTimeout(`${DEFAULT_AUTH_REGISTRY_URL}/v1/key/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        challengeId: chData.challengeId,
        publicKey: publicKeyHex,
        signature: sigHex,
        signatureVersion: 2,
        handle: username,
        displayName
      })
    })
    const regData = (await regRes.json().catch(() => null)) as {
      code?: string
      error?: string
      account?: { actorId?: string; handle?: string; publicKey?: string }
    } | null

    if (regRes.status === 409 || regData?.code === 'HANDLE_TAKEN' || regData?.code === 'HANDLE_RESERVED') {
      return {
        status: 'already_taken',
        error: regData?.error ?? `Handle "@${username}" is already registered globally on OpenDKG.`
      }
    }
    if (!regRes.ok || !regData?.account?.actorId) {
      return { status: 'offline_local_only', error: regData?.error ?? `Registry HTTP ${regRes.status}` }
    }
    return {
      status: 'registered_globally',
      globalActorId: regData.account.actorId,
      publicKeyHex
    }
  } catch (err) {
    return { status: 'offline_local_only', error: err instanceof Error ? err.message : 'Registry unreachable' }
  }
}

export async function handleAuthRoutes(ctx: AuthRouteContext): Promise<boolean> {
  const { request, response, segments, principal, identity, store, sendJson, sendProblem, readJsonBody } = ctx
  if (segments[0] !== 'api' || segments[1] !== 'v1' || segments[2] !== 'auth') {
    return false
  }

  // GET /api/v1/auth/check-handle?username=... — Live local + global (auth.opendkg.org) availability check
  if (segments.length === 4 && segments[3] === 'check-handle' && request.method === 'GET') {
    const reqUrl = new URL(request.url ?? '/', 'http://127.0.0.1')
    const username = normalizeUsername(reqUrl.searchParams.get('username'))
    if (!isValidUsername(username)) {
      sendJson(response, 200, {
        valid: false,
        available: false,
        globalChecked: false,
        reason: 'Username must be 3–32 characters (letters, numbers, ., _, -).'
      })
      return true
    }
    const localExisting = await identity.findCredentialByUsername(username)
    if (localExisting) {
      sendJson(response, 200, {
        valid: true,
        available: false,
        globalChecked: false,
        reason: `Username "@${username}" is already registered on this workspace.`
      })
      return true
    }
    const globalCheck = await checkGlobalHandleAvailability(username)
    sendJson(response, 200, {
      valid: true,
      available: globalCheck.available,
      globalChecked: globalCheck.reachable,
      reason: globalCheck.available ? undefined : globalCheck.reason
    })
    return true
  }

  // POST /api/v1/auth/register — Standalone user registration (permanently claimed globally on auth.opendkg.org + local DKG provenance)
  if (segments.length === 4 && segments[3] === 'register' && request.method === 'POST') {
    const regLimit = checkAuthRateLimit(`register:${getClientIp(request)}`, REGISTER_MAX_ATTEMPTS)
    if (!regLimit.allowed) {
      response.setHeader('retry-after', String(regLimit.retryAfterSec))
      sendProblem(response, 429, 'rate_limited', 'Too many registration attempts. Please try again later.')
      return true
    }
    const body = asRecord(await readJsonBody(request))
    const username = normalizeUsername(body.username)
    const password = typeof body.password === 'string' ? body.password : ''
    const displayNameRaw = typeof body.displayName === 'string' ? body.displayName.trim() : ''
    const workspaceNameRaw = typeof body.workspaceName === 'string' ? body.workspaceName.trim() : ''

    if (!isValidUsername(username)) {
      sendProblem(
        response,
        400,
        'invalid_username',
        'Username must be 3–32 characters (letters, numbers, ., _, -).'
      )
      return true
    }
    if (password.length < 6) {
      sendProblem(response, 400, 'weak_password', 'Password must be at least 6 characters long.')
      return true
    }

    const existing = await identity.findCredentialByUsername(username)
    if (existing) {
      sendProblem(response, 409, 'username_taken', `Username "@${username}" is already registered.`)
      return true
    }

    const displayName = displayNameRaw || `@${username}`

    // Permanently claim @username in the shared OpenDKG global registry (Wiki + Sidekick)
    const globalReg = await registerGlobalHandle(username, displayName)
    if (globalReg.status === 'already_taken') {
      sendProblem(
        response,
        409,
        'username_taken_globally',
        globalReg.error ?? `Username "@${username}" is already permanently registered on OpenDKG (Wiki / Sidekick).`
      )
      return true
    }

    const workspaces = await identity.listWorkspaces()
    const rawMode = ctx.registrationMode ?? (process.env.OPENDKG_REGISTRATION_MODE?.trim() as RegistrationMode | undefined)
    const registrationMode: RegistrationMode =
      rawMode === 'community_viewer' || rawMode === 'closed' || rawMode === 'legacy_join_first'
        ? rawMode
        : 'personal_workspace'

    let targetWorkspace = workspaces[0] ?? null
    let role: 'admin' | 'member' | 'viewer' = 'member'

    if (workspaces.length === 0) {
      const wsName = workspaceNameRaw || 'DKG Swarm'
      const slug =
        wsName
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '') || 'default'
      targetWorkspace = await identity.createWorkspace({ slug, name: wsName })
      const project = await identity.createProject({
        workspaceId: targetWorkspace.id,
        slug: 'core',
        name: 'Core'
      })
      await identity.createModule({
        projectId: project.id,
        slug: 'workspace',
        name: 'Workspace'
      })
      role = 'admin'
    } else if (registrationMode === 'closed') {
      sendProblem(response, 403, 'registration_disabled', 'Public self-registration is disabled on this server.')
      return true
    } else if (registrationMode === 'community_viewer') {
      const communityWsId = ctx.communityWorkspaceId ?? process.env.OPENDKG_COMMUNITY_WORKSPACE_ID?.trim()
      const communityWs = communityWsId ? workspaces.find((ws) => ws.id === communityWsId) ?? null : null
      if (!communityWs) {
        sendProblem(
          response,
          403,
          'registration_disabled',
          'Community viewer registration is unavailable because no community workspace is configured.'
        )
        return true
      }
      targetWorkspace = communityWs
      role = 'viewer'
    } else if (registrationMode === 'personal_workspace') {
      const shortId = randomBytes(3).toString('hex')
      const baseSlug = username.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'user'
      const wsName = workspaceNameRaw || `${displayName}'s Workspace`
      targetWorkspace = await identity.createWorkspace({
        slug: `user-${baseSlug}-${shortId}`,
        name: wsName
      })
      const project = await identity.createProject({
        workspaceId: targetWorkspace.id,
        slug: 'core',
        name: 'Core'
      })
      await identity.createModule({
        projectId: project.id,
        slug: 'workspace',
        name: 'Workspace'
      })
      role = 'admin'
    } else {
      // legacy_join_first: explicit opt-in single-team LAN mode
      targetWorkspace = workspaces[0]!
      role = 'member'
    }

    if (!targetWorkspace) {
      sendProblem(response, 500, 'workspace_create_failed', 'Failed to assign workspace for new account.')
      return true
    }

    const createdPrincipal = await identity.createPrincipal({
      kind: 'human',
      displayName
    })
    await identity.createMembership({
      workspaceId: targetWorkspace.id,
      principalId: createdPrincipal.id,
      role
    })

    const dkgIdentityAnchor =
      globalReg.status === 'registered_globally' && globalReg.globalActorId
        ? `did:opendkg:global:${globalReg.globalActorId}`
        : buildLocalDkgAnchor(username, createdPrincipal.id)

    try {
      await identity.setCredential({
        principalId: createdPrincipal.id,
        username,
        passwordHash: hashPassword(password),
        dkgIdentityAnchor
      })
    } catch (err) {
      if (err instanceof DuplicateUsernameError) {
        sendProblem(response, 409, 'username_taken', `Username "@${username}" is already registered.`)
        return true
      }
      throw err
    }

    await store
      .recordEvent({
        workspaceId: targetWorkspace.id,
        type: 'identity.registered',
        principalId: createdPrincipal.id,
        payload: {
          username,
          displayName,
          role,
          dkgIdentityAnchor,
          globalRegistryStatus: globalReg.status,
          globalActorId: globalReg.globalActorId ?? null
        }
      })
      .catch(() => undefined)

    const token = generateToken()
    await identity.createToken({
      principalId: createdPrincipal.id,
      tokenHash: hashToken(token),
      label: `login:${username}`
    })

    sendJson(response, 201, {
      token,
      username,
      dkgIdentityAnchor,
      globalRegistryStatus: globalReg.status,
      principal: createdPrincipal,
      workspace: targetWorkspace,
      role
    })
    return true
  }

  // POST /api/v1/auth/login — Sign in with username & password
  if (segments.length === 4 && segments[3] === 'login' && request.method === 'POST') {
    const body = asRecord(await readJsonBody(request))
    const username = normalizeUsername(body.username)
    const password = typeof body.password === 'string' ? body.password : ''

    const loginLimit = checkAuthRateLimit(`login:${getClientIp(request)}:${username || '_'}`, LOGIN_MAX_ATTEMPTS)
    if (!loginLimit.allowed) {
      response.setHeader('retry-after', String(loginLimit.retryAfterSec))
      sendProblem(response, 429, 'rate_limited', 'Too many login attempts. Please wait a few minutes and try again.')
      return true
    }

    if (!username || !password) {
      sendProblem(response, 400, 'missing_credentials', 'Username and password are required.')
      return true
    }

    const cred = await identity.findCredentialByUsername(username)
    if (!cred || !verifyPassword(password, cred.passwordHash)) {
      sendProblem(response, 401, 'invalid_credentials', 'Invalid username or password.')
      return true
    }

    const user = await identity.getPrincipal(cred.principalId)
    if (!user || user.status !== 'active') {
      sendProblem(response, 403, 'account_disabled', 'This account is no longer active.')
      return true
    }

    const token = generateToken()
    await identity.createToken({
      principalId: user.id,
      tokenHash: hashToken(token),
      label: `login:${username}`
    })

    sendJson(response, 200, {
      token,
      username: cred.username,
      dkgIdentityAnchor: cred.dkgIdentityAnchor,
      principal: user
    })
    return true
  }

  // POST /api/v1/auth/set-password — Authenticated user sets/updates username & password
  if (segments.length === 4 && segments[3] === 'set-password' && request.method === 'POST') {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required.')
      return true
    }
    const body = asRecord(await readJsonBody(request))
    const username = normalizeUsername(body.username)
    const password = typeof body.password === 'string' ? body.password : ''
    if (!isValidUsername(username)) {
      sendProblem(response, 400, 'invalid_username', 'Username must be 3–32 characters (letters, numbers, ., _, -).')
      return true
    }
    if (password.length < 6) {
      sendProblem(response, 400, 'weak_password', 'Password must be at least 6 characters long.')
      return true
    }
    const existing = await identity.findCredentialByUsername(username)
    if (existing && existing.principalId !== principal.id) {
      sendProblem(response, 409, 'username_taken', `Username "@${username}" is already taken.`)
      return true
    }
    const globalReg = await registerGlobalHandle(username, principal.displayName)
    if (globalReg.status === 'already_taken') {
      sendProblem(
        response,
        409,
        'username_taken_globally',
        globalReg.error ?? `Username "@${username}" is already permanently registered globally on OpenDKG.`
      )
      return true
    }
    const dkgIdentityAnchor =
      globalReg.status === 'registered_globally' && globalReg.globalActorId
        ? `did:opendkg:global:${globalReg.globalActorId}`
        : buildLocalDkgAnchor(username, principal.id)
    const saved = await identity.setCredential({
      principalId: principal.id,
      username,
      passwordHash: hashPassword(password),
      dkgIdentityAnchor
    })
    sendJson(response, 200, {
      ok: true,
      username: saved.username,
      dkgIdentityAnchor: saved.dkgIdentityAnchor,
      globalRegistryStatus: globalReg.status
    })
    return true
  }

  // GET /api/v1/auth/me — Returns current user's registered username & DKG identity anchor
  if (segments.length === 4 && segments[3] === 'me' && request.method === 'GET') {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required.')
      return true
    }
    const cred = await identity.findCredentialByPrincipal(principal.id)
    sendJson(response, 200, {
      hasPassword: Boolean(cred),
      username: cred?.username ?? null,
      dkgIdentityAnchor: cred?.dkgIdentityAnchor ?? null
    })
    return true
  }

  return false
}
