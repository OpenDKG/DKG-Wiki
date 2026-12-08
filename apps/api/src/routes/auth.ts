// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  DuplicateUsernameError,
  type IdentityStore,
  type NodeStore,
  type PrincipalRow
} from '@opendkg/db'
import { generateToken, hashToken } from '@opendkg/identity'

export interface AuthRouteContext {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly segments: readonly string[]
  readonly principal: PrincipalRow | null
  readonly identity: IdentityStore
  readonly store: NodeStore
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

export function hashPassword(password: string): string {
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

function buildDkgIdentityAnchor(username: string, principalId: string): string {
  const digest = createHash('sha256').update(`opendkg:user:${username}:${principalId}`).digest('hex').slice(0, 24)
  return `did:opendkg:user:${digest}`
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

export async function handleAuthRoutes(ctx: AuthRouteContext): Promise<boolean> {
  const { request, response, segments, principal, identity, store, sendJson, sendProblem, readJsonBody } = ctx
  if (segments[0] !== 'api' || segments[1] !== 'v1' || segments[2] !== 'auth') {
    return false
  }

  // POST /api/v1/auth/register — Standalone user registration (persisted & DKG-anchored, no Sidekick required)
  if (segments.length === 4 && segments[3] === 'register' && request.method === 'POST') {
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

    const workspaces = await identity.listWorkspaces()
    let targetWorkspace = workspaces[0] ?? null
    let role: 'admin' | 'member' = 'member'

    if (!targetWorkspace) {
      const wsName = workspaceNameRaw || 'OpenDKG Workspace'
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
    }

    const displayName = displayNameRaw || `@${username}`
    const createdPrincipal = await identity.createPrincipal({
      kind: 'human',
      displayName
    })
    await identity.createMembership({
      workspaceId: targetWorkspace.id,
      principalId: createdPrincipal.id,
      role
    })

    const dkgIdentityAnchor = buildDkgIdentityAnchor(username, createdPrincipal.id)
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

    // Record permanent, auditable registration event (zero secrets) for DKG identity provenance
    await store
      .recordEvent({
        workspaceId: targetWorkspace.id,
        type: 'identity.registered',
        principalId: createdPrincipal.id,
        payload: {
          username,
          displayName,
          role,
          dkgIdentityAnchor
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
    const dkgIdentityAnchor = buildDkgIdentityAnchor(username, principal.id)
    const saved = await identity.setCredential({
      principalId: principal.id,
      username,
      passwordHash: hashPassword(password),
      dkgIdentityAnchor
    })
    sendJson(response, 200, {
      ok: true,
      username: saved.username,
      dkgIdentityAnchor: saved.dkgIdentityAnchor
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
