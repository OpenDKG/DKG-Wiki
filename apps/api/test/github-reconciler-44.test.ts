import { generateKeyPairSync } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createGithubStore,
  createIdentityStore,
  createLedgerStore,
  createNodeStore,
  createNoteStore,
  createProposalStore,
  createTaskStore,
  createTeamStore,
  migrate,
  openSqliteDatabase,
  type GithubStore
} from '@opendkg/db'
import { GithubRateLimitBudget, GithubReconciler } from '@opendkg/github'
import { generateToken, hashToken } from '@opendkg/identity'
import { createApiServer, type ApiOptions } from '../src/server.js'

interface TestContext {
  base: string
  github: GithubStore
  workspaceId: string
  moduleAId: string
  moduleBId: string
  tokens: {
    admin: string
    member: string
    viewer: string
    stranger: string
    modAMember: string
    modBMember: string
  }
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

async function startServer(extraOptions: Partial<ApiOptions> = {}): Promise<TestContext> {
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

  const workspace = await identity.createWorkspace({ slug: 'team', name: 'Team' })
  const project = await identity.createProject({ workspaceId: workspace.id, slug: 'core', name: 'Core' })
  const moduleA = await identity.createModule({ projectId: project.id, slug: 'mod-a', name: 'Module A' })
  const moduleB = await identity.createModule({ projectId: project.id, slug: 'mod-b', name: 'Module B' })

  const admin = await identity.createPrincipal({ kind: 'human', displayName: 'Admin' })
  const member = await identity.createPrincipal({ kind: 'human', displayName: 'Member' })
  const viewer = await identity.createPrincipal({ kind: 'human', displayName: 'Viewer' })
  const stranger = await identity.createPrincipal({ kind: 'human', displayName: 'Stranger' })
  const modAMember = await identity.createPrincipal({ kind: 'human', displayName: 'ModAMember' })
  const modBMember = await identity.createPrincipal({ kind: 'human', displayName: 'ModBMember' })

  await identity.createMembership({ workspaceId: workspace.id, principalId: admin.id, role: 'admin' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: member.id, role: 'member' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: viewer.id, role: 'viewer' })
  await identity.createMembership({
    workspaceId: workspace.id,
    principalId: modAMember.id,
    role: 'member',
    moduleId: moduleA.id
  })
  await identity.createMembership({
    workspaceId: workspace.id,
    principalId: modBMember.id,
    role: 'member',
    moduleId: moduleB.id
  })

  const tokens = {} as TestContext['tokens']
  for (const [key, principal] of Object.entries({ admin, member, viewer, stranger, modAMember, modBMember })) {
    const raw = generateToken()
    await identity.createToken({ principalId: principal.id, tokenHash: hashToken(raw), label: key })
    tokens[key as keyof TestContext['tokens']] = raw
  }

  const server: Server = createApiServer({
    version: '0.0.0',
    store,
    identity,
    teams,
    proposals,
    tasks,
    github,
    ledger,
    notes,
    ...extraOptions
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    handle.raw.close()
  })

  return {
    base: `http://127.0.0.1:${port}`,
    github,
    workspaceId: workspace.id,
    moduleAId: moduleA.id,
    moduleBId: moduleB.id,
    tokens
  }
}

const auth = (token: string) => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json'
})

describe('#44 GitHub reconciler, status, and untrusted details endpoints', () => {
  it('enforces auth, RBAC, 503 not_configured, 429 budget pause, and untrusted framing on object details', async () => {
    const unconfigured = await startServer()
    const repo = await unconfigured.github.createRepository({
      workspaceId: unconfigured.workspaceId,
      moduleId: unconfigured.moduleAId,
      fullName: 'OpenDKG/DKG-Wiki'
    })
    const obj = await unconfigured.github.upsertObject(repo.id, {
      kind: 'issue',
      number: 44,
      state: 'open',
      title: 'Details check',
      authorLogin: 'alice',
      checks: 'unknown',
      reviewState: 'none',
      bodyDigest: 'b'.repeat(64),
      updatedAt: '2026-11-25T00:00:00Z'
    })

    const unauth = await fetch(`${unconfigured.base}/api/v1/github/objects/${obj.id}/details`)
    expect(unauth.status).toBe(401)

    const strangerRes = await fetch(`${unconfigured.base}/api/v1/github/objects/${obj.id}/details`, {
      headers: auth(unconfigured.tokens.stranger)
    })
    expect(strangerRes.status).toBe(403)

    const wrongModRes = await fetch(`${unconfigured.base}/api/v1/github/objects/${obj.id}/details`, {
      headers: auth(unconfigured.tokens.modBMember)
    })
    expect(wrongModRes.status).toBe(403)

    const notConfigured = await fetch(`${unconfigured.base}/api/v1/github/objects/${obj.id}/details`, {
      headers: auth(unconfigured.tokens.modAMember)
    })
    expect(notConfigured.status).toBe(503)
    expect((await notConfigured.json()) as { code: string }).toMatchObject({ code: 'not_configured' })

    const configured = await startServer({
      githubDetailsProvider: async () => ({
        body: 'Raw body\u001b[31m with control\u0007',
        comments: [
          {
            id: 7,
            author: 'bob\u0000',
            body: 'Comment\u001b[1m text',
            createdAt: '2026-11-25T01:00:00Z'
          }
        ]
      })
    })
    const repo2 = await configured.github.createRepository({
      workspaceId: configured.workspaceId,
      moduleId: configured.moduleAId,
      fullName: 'OpenDKG/DKG-Wiki'
    })
    const obj2 = await configured.github.upsertObject(repo2.id, {
      kind: 'issue',
      number: 44,
      state: 'open',
      title: 'Details check',
      authorLogin: 'alice',
      checks: 'unknown',
      reviewState: 'none',
      bodyDigest: 'b'.repeat(64),
      updatedAt: '2026-11-25T00:00:00Z'
    })

    const okRes = await fetch(`${configured.base}/api/v1/github/objects/${obj2.id}/details`, {
      headers: auth(configured.tokens.viewer)
    })
    expect(okRes.status).toBe(200)
    const okJson = (await okRes.json()) as {
      untrusted: boolean
      source: string
      trustLevel: string
      sanitizeNotice: string
      content: { body: string; comments: { id: number; author: string; body: string; createdAt: string }[] }
    }
    expect(okJson).toMatchObject({
      untrusted: true,
      source: 'github',
      trustLevel: 'external_untrusted',
      content: {
        body: 'Raw body with control',
        comments: [
          {
            id: 7,
            author: 'bob',
            body: 'Comment text',
            createdAt: '2026-11-25T01:00:00Z'
          }
        ]
      }
    })
    expect(okJson.sanitizeNotice).toMatch(/untrusted/i)

    // Paused budget -> 429 rate_limit_budget_exhausted
    const pausedBudget = new GithubRateLimitBudget({ minRemaining: 50 })
    const now = Date.now()
    pausedBudget.recordResponse(
      new Headers({
        'x-ratelimit-remaining': '5',
        'x-ratelimit-reset': String(Math.floor((now + 120_000) / 1000))
      }),
      200,
      now
    )
    const pausedServer = await startServer({
      githubReconciler: new GithubReconciler({ budget: pausedBudget }),
      githubDetailsProvider: async () => ({ body: 'should not run', comments: [] })
    })
    const repo3 = await pausedServer.github.createRepository({
      workspaceId: pausedServer.workspaceId,
      fullName: 'OpenDKG/DKG-Wiki'
    })
    const obj3 = await pausedServer.github.upsertObject(repo3.id, {
      kind: 'issue',
      number: 44,
      state: 'open',
      title: 'Details check',
      authorLogin: 'alice',
      checks: 'unknown',
      reviewState: 'none',
      bodyDigest: 'b'.repeat(64),
      updatedAt: '2026-11-25T00:00:00Z'
    })

    const rateLimited = await fetch(`${pausedServer.base}/api/v1/github/objects/${obj3.id}/details`, {
      headers: auth(pausedServer.tokens.viewer)
    })
    expect(rateLimited.status).toBe(429)
    expect((await rateLimited.json()) as { code: string }).toMatchObject({
      code: 'rate_limit_budget_exhausted'
    })
  })

  it('serves reconciler status and reconciles workspace repositories with RBAC, 503, 429, and 304 skipping', async () => {
    const unconfigured = await startServer()

    const statusDenied = await fetch(
      `${unconfigured.base}/api/v1/github/reconciler/status?workspaceId=${unconfigured.workspaceId}`,
      { headers: auth(unconfigured.tokens.stranger) }
    )
    expect(statusDenied.status).toBe(403)

    const statusOk = await fetch(
      `${unconfigured.base}/api/v1/github/reconciler/status?workspaceId=${unconfigured.workspaceId}`,
      { headers: auth(unconfigured.tokens.viewer) }
    )
    expect(statusOk.status).toBe(200)
    expect(await statusOk.json()).toMatchObject({
      workspaceId: unconfigured.workspaceId,
      etagCount: 0,
      lastRunAt: null,
      budget: {
        limit: 5000,
        remaining: 5000,
        paused: false,
        minRemaining: 50
      }
    })

    const memberDenied = await fetch(`${unconfigured.base}/api/v1/github/reconcile`, {
      method: 'POST',
      headers: auth(unconfigured.tokens.member),
      body: JSON.stringify({ workspaceId: unconfigured.workspaceId })
    })
    expect(memberDenied.status).toBe(403)

    const unconfiguredReconcile = await fetch(`${unconfigured.base}/api/v1/github/reconcile`, {
      method: 'POST',
      headers: auth(unconfigured.tokens.admin),
      body: JSON.stringify({ workspaceId: unconfigured.workspaceId })
    })
    expect(unconfiguredReconcile.status).toBe(503)
    expect((await unconfiguredReconcile.json()) as { code: string }).toMatchObject({ code: 'not_configured' })

    // Live GitHub App flow with ETag 304 on second reconcile
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    })

    const origEnv = {
      id: process.env.GITHUB_APP_ID,
      key: process.env.GITHUB_APP_PRIVATE_KEY,
      inst: process.env.GITHUB_APP_INSTALLATION_ID
    }
    const origFetch = globalThis.fetch

    process.env.GITHUB_APP_ID = '123456'
    process.env.GITHUB_APP_PRIVATE_KEY = privateKey
    process.env.GITHUB_APP_INSTALLATION_ID = '999'

    let round = 1
    globalThis.fetch = (async (input, init) => {
      const url = String(input)
      if (url.startsWith('http://127.0.0.1:')) {
        return origFetch(input, init)
      }
      if (url.endsWith('/app/installations/999/access_tokens')) {
        return new Response(JSON.stringify({ token: 'ghs_live_mock' }), { status: 201 })
      }
      const rlHeaders = {
        'x-ratelimit-limit': '5000',
        'x-ratelimit-remaining': '4950',
        'x-ratelimit-reset': String(Math.floor((Date.now() + 3_600_000) / 1000))
      }
      if (round === 2) {
        return new Response(null, { status: 304, headers: rlHeaders })
      }
      if (url.includes('/issues')) {
        return new Response(
          JSON.stringify([
            {
              number: 44,
              state: 'open',
              title: 'Live issue',
              body: 'sensitive body',
              user: { login: 'alice' },
              updated_at: '2026-11-25T00:00:00Z'
            }
          ]),
          { status: 200, headers: { ...rlHeaders, etag: '"e-issues"' } }
        )
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { ...rlHeaders, etag: '"e-pulls"' }
      })
    }) as typeof fetch

    try {
      const ctx = await startServer()
      const repo = await ctx.github.createRepository({
        workspaceId: ctx.workspaceId,
        fullName: 'OpenDKG/DKG-Wiki'
      })

      const res1 = await fetch(`${ctx.base}/api/v1/github/reconcile`, {
        method: 'POST',
        headers: auth(ctx.tokens.admin),
        body: JSON.stringify({ workspaceId: ctx.workspaceId })
      })
      expect(res1.status).toBe(200)
      expect(await res1.json()).toMatchObject({
        syncedRepos: 1,
        skippedRepos: 0,
        objectsUpserted: 1,
        budget: { remaining: 4950, paused: false }
      })

      const updatedRepo = await ctx.github.getRepository(repo.id)
      expect(updatedRepo?.lastSyncedAt).toBeTruthy()

      round = 2
      const res2 = await fetch(`${ctx.base}/api/v1/github/reconcile`, {
        method: 'POST',
        headers: auth(ctx.tokens.admin),
        body: JSON.stringify({ workspaceId: ctx.workspaceId })
      })
      expect(res2.status).toBe(200)
      expect(await res2.json()).toMatchObject({
        syncedRepos: 0,
        skippedRepos: 1,
        objectsUpserted: 0
      })

      const statusAfter = await fetch(
        `${ctx.base}/api/v1/github/reconciler/status?workspaceId=${ctx.workspaceId}`,
        { headers: auth(ctx.tokens.viewer) }
      )
      expect(statusAfter.status).toBe(200)
      const statusBody = (await statusAfter.json()) as {
        etagCount: number
        lastRunAt: string | null
        budget: { remaining: number }
      }
      expect(statusBody.etagCount).toBe(2)
      expect(statusBody.lastRunAt).toBeTruthy()
      expect(statusBody.budget.remaining).toBe(4950)
    } finally {
      globalThis.fetch = origFetch
      if (origEnv.id === undefined) delete process.env.GITHUB_APP_ID
      else process.env.GITHUB_APP_ID = origEnv.id
      if (origEnv.key === undefined) delete process.env.GITHUB_APP_PRIVATE_KEY
      else process.env.GITHUB_APP_PRIVATE_KEY = origEnv.key
      if (origEnv.inst === undefined) delete process.env.GITHUB_APP_INSTALLATION_ID
      else process.env.GITHUB_APP_INSTALLATION_ID = origEnv.inst
    }
  })
})
