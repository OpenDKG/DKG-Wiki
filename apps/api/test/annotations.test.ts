// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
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
  type DbHandle,
  type NodeStore
} from '@opendkg/db'
import { generateToken, hashToken } from '@opendkg/identity'
import type { NodeEnvelope } from '@opendkg/shared'
import { createApiServer } from '../src/server.js'
import { createEventBus } from '../src/ws.js'

interface TestContext {
  base: string
  handle: DbHandle
  store: NodeStore
  workspaceId: string
  projectId: string
  moduleAId: string
  moduleBId: string
  tokens: {
    admin: string
    member: string
    viewer: string
    stranger: string
    modMember: string
  }
  ids: {
    adminId: string
  }
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

async function startTestServer(): Promise<TestContext> {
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
  const bus = createEventBus()

  const workspace = await identity.createWorkspace({ slug: 'team', name: 'Team' })
  const project = await identity.createProject({ workspaceId: workspace.id, slug: 'core', name: 'Core' })
  const moduleA = await identity.createModule({ projectId: project.id, slug: 'mod-a', name: 'Module A' })
  const moduleB = await identity.createModule({ projectId: project.id, slug: 'mod-b', name: 'Module B' })

  const admin = await identity.createPrincipal({ kind: 'human', displayName: 'Admin' })
  const member = await identity.createPrincipal({ kind: 'human', displayName: 'Member' })
  const viewer = await identity.createPrincipal({ kind: 'human', displayName: 'Viewer' })
  const stranger = await identity.createPrincipal({ kind: 'human', displayName: 'Stranger' })
  const modMember = await identity.createPrincipal({ kind: 'human', displayName: 'ModMember' })

  await identity.createMembership({ workspaceId: workspace.id, principalId: admin.id, role: 'admin' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: member.id, role: 'member' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: viewer.id, role: 'viewer' })
  await identity.createMembership({
    workspaceId: workspace.id,
    principalId: modMember.id,
    role: 'member',
    moduleId: moduleA.id
  })

  const tokens = {} as TestContext['tokens']
  for (const [name, p] of Object.entries({ admin, member, viewer, stranger, modMember })) {
    const token = generateToken()
    await identity.createToken({ principalId: p.id, tokenHash: hashToken(token), label: name })
    tokens[name as keyof TestContext['tokens']] = token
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
    bus
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    handle.raw.close()
  })

  return {
    base: `http://127.0.0.1:${port}`,
    handle,
    store,
    workspaceId: workspace.id,
    projectId: project.id,
    moduleAId: moduleA.id,
    moduleBId: moduleB.id,
    tokens,
    ids: { adminId: admin.id }
  }
}

async function req<T = unknown>(
  base: string,
  path: string,
  opts: { method?: string; token?: string; body?: unknown } = {}
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {}
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  if (opts.body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${base}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
  })
  const data = (await res.json()) as T
  return { status: res.status, data }
}

describe('Page Comments & Inline Annotations API (#42)', () => {
  it('enforces RBAC on list, create, and update annotations', async () => {
    const ctx = await startTestServer()
    const pageA = await ctx.store.create({
      type: 'page',
      workspaceId: ctx.workspaceId,
      projectId: ctx.projectId,
      moduleId: ctx.moduleAId,
      key: 'guide/auth',
      title: 'Auth Guide',
      body: 'Line 1\nLine 2\nLine 3',
      status: 'draft',
      createdBy: ctx.ids.adminId
    })
    const pageB = await ctx.store.create({
      type: 'page',
      workspaceId: ctx.workspaceId,
      projectId: ctx.projectId,
      moduleId: ctx.moduleBId,
      key: 'guide/billing',
      title: 'Billing Guide',
      body: 'Billing details',
      status: 'draft',
      createdBy: ctx.ids.adminId
    })

    // Unauthenticated
    const unauth = await req(ctx.base, `/api/v1/nodes/${pageA.id}/annotations`)
    expect(unauth.status).toBe(401)

    // Stranger cannot read or write
    const strangerRead = await req(ctx.base, `/api/v1/nodes/${pageA.id}/annotations`, {
      token: ctx.tokens.stranger
    })
    expect(strangerRead.status).toBe(403)

    const strangerWrite = await req(ctx.base, `/api/v1/nodes/${pageA.id}/annotations`, {
      method: 'POST',
      token: ctx.tokens.stranger,
      body: { body: 'Unauthorized note' }
    })
    expect(strangerWrite.status).toBe(403)

    // Viewer can read but cannot create or patch
    const viewerRead = await req<{ items: NodeEnvelope[] }>(
      ctx.base,
      `/api/v1/nodes/${pageA.id}/annotations`,
      { token: ctx.tokens.viewer }
    )
    expect(viewerRead.status).toBe(200)
    expect(viewerRead.data.items).toEqual([])

    const viewerWrite = await req(ctx.base, `/api/v1/nodes/${pageA.id}/annotations`, {
      method: 'POST',
      token: ctx.tokens.viewer,
      body: { body: 'Viewer note' }
    })
    expect(viewerWrite.status).toBe(403)

    // Member creates annotation on pageA
    const created = await req<NodeEnvelope>(ctx.base, `/api/v1/nodes/${pageA.id}/annotations`, {
      method: 'POST',
      token: ctx.tokens.member,
      body: { body: 'Clarify token expiry' }
    })
    expect(created.status).toBe(201)

    // Viewer cannot resolve/patch annotation
    const viewerPatch = await req(
      ctx.base,
      `/api/v1/nodes/${pageA.id}/annotations/${created.data.id}`,
      { method: 'PATCH', token: ctx.tokens.viewer, body: { resolved: true } }
    )
    expect(viewerPatch.status).toBe(403)

    // Module-scoped member cannot read or write pageB in moduleB
    const modDenyRead = await req(ctx.base, `/api/v1/nodes/${pageB.id}/annotations`, {
      token: ctx.tokens.modMember
    })
    expect(modDenyRead.status).toBe(403)

    const modDenyWrite = await req(ctx.base, `/api/v1/nodes/${pageB.id}/annotations`, {
      method: 'POST',
      token: ctx.tokens.modMember,
      body: { body: 'Cross module' }
    })
    expect(modDenyWrite.status).toBe(403)
  })

  it('creates annotations with anchorQuote/lines + references link, lists in created_asc order, and toggles resolved', async () => {
    const ctx = await startTestServer()
    const page = await ctx.store.create({
      type: 'page',
      workspaceId: ctx.workspaceId,
      projectId: ctx.projectId,
      moduleId: ctx.moduleAId,
      key: 'specs/api',
      title: 'API Spec',
      body: 'Line 1\nTokens expire after 1 hour\nLine 3',
      status: 'published',
      createdBy: ctx.ids.adminId
    })

    // Validation checks
    const emptyBody = await req(ctx.base, `/api/v1/nodes/${page.id}/annotations`, {
      method: 'POST',
      token: ctx.tokens.member,
      body: { body: '   ' }
    })
    expect(emptyBody.status).toBe(400)

    const badRange = await req(ctx.base, `/api/v1/nodes/${page.id}/annotations`, {
      method: 'POST',
      token: ctx.tokens.member,
      body: { body: 'Range check', lineStart: 5, lineEnd: 2 }
    })
    expect(badRange.status).toBe(400)

    // Create first annotation with anchorQuote and line numbers
    const first = await req<NodeEnvelope>(ctx.base, `/api/v1/nodes/${page.id}/annotations`, {
      method: 'POST',
      token: ctx.tokens.member,
      body: {
        body: 'Should we support refresh tokens?',
        anchorQuote: 'Tokens expire after 1 hour',
        lineStart: 2,
        lineEnd: 2
      }
    })
    expect(first.status).toBe(201)
    expect(first.data.type).toBe('message')
    expect(first.data.key.startsWith(`annotation/${page.id}/`)).toBe(true)
    expect(first.data.meta).toEqual({
      threadNodeId: page.id,
      kind: 'annotation',
      anchorQuote: 'Tokens expire after 1 hour',
      lineStart: 2,
      lineEnd: 2,
      resolved: false
    })

    // Verify node_links references edge was created
    const links = await ctx.store.links(first.data.id)
    expect(links.outgoing.some((l) => l.toNodeId === page.id && l.relation === 'references')).toBe(true)

    // Create regular chat message (must not appear in annotations list)
    const chat = await req<NodeEnvelope>(ctx.base, `/api/v1/nodes/${page.id}/chat`, {
      method: 'POST',
      token: ctx.tokens.member,
      body: { body: 'Regular thread chat' }
    })
    expect(chat.status).toBe(201)

    // Create second annotation
    const second = await req<NodeEnvelope>(ctx.base, `/api/v1/nodes/${page.id}/annotations`, {
      method: 'POST',
      token: ctx.tokens.admin,
      body: {
        body: 'Add error code table',
        lineStart: 3,
        lineEnd: 5
      }
    })
    expect(second.status).toBe(201)

    // List ordered created_asc, excluding chat messages
    const listed = await req<{ items: NodeEnvelope[] }>(
      ctx.base,
      `/api/v1/nodes/${page.id}/annotations`,
      { token: ctx.tokens.member }
    )
    expect(listed.status).toBe(200)
    expect(listed.data.items.map((a) => a.id)).toEqual([first.data.id, second.data.id])

    // Resolve first annotation
    const resolved = await req<NodeEnvelope>(
      ctx.base,
      `/api/v1/nodes/${page.id}/annotations/${first.data.id}`,
      {
        method: 'PATCH',
        token: ctx.tokens.member,
        body: { resolved: true }
      }
    )
    expect(resolved.status).toBe(200)
    expect(resolved.data.meta.resolved).toBe(true)
    expect(resolved.data.body).toBe('Should we support refresh tokens?')

    // Reopen + edit body
    const reopened = await req<NodeEnvelope>(
      ctx.base,
      `/api/v1/nodes/${page.id}/annotations/${first.data.id}`,
      {
        method: 'PATCH',
        token: ctx.tokens.admin,
        body: { resolved: false, body: 'Reopened: confirm 24h refresh TTL' }
      }
    )
    expect(reopened.status).toBe(200)
    expect(reopened.data.meta.resolved).toBe(false)
    expect(reopened.data.body).toBe('Reopened: confirm 24h refresh TTL')
  })

  it('returns 404 for nonexistent node, wrong parent node, or non-annotation message', async () => {
    const ctx = await startTestServer()
    const pageA = await ctx.store.create({
      type: 'page',
      workspaceId: ctx.workspaceId,
      projectId: ctx.projectId,
      moduleId: ctx.moduleAId,
      key: 'page/a',
      title: 'Page A',
      body: 'A',
      status: 'draft',
      createdBy: ctx.ids.adminId
    })
    const pageB = await ctx.store.create({
      type: 'page',
      workspaceId: ctx.workspaceId,
      projectId: ctx.projectId,
      moduleId: ctx.moduleAId,
      key: 'page/b',
      title: 'Page B',
      body: 'B',
      status: 'draft',
      createdBy: ctx.ids.adminId
    })

    const annA = await req<NodeEnvelope>(ctx.base, `/api/v1/nodes/${pageA.id}/annotations`, {
      method: 'POST',
      token: ctx.tokens.member,
      body: { body: 'On page A' }
    })
    expect(annA.status).toBe(201)

    const chatA = await req<NodeEnvelope>(ctx.base, `/api/v1/nodes/${pageA.id}/chat`, {
      method: 'POST',
      token: ctx.tokens.member,
      body: { body: 'Chat on page A' }
    })
    expect(chatA.status).toBe(201)

    // Missing node
    const missingNode = await req(ctx.base, '/api/v1/nodes/does-not-exist/annotations', {
      token: ctx.tokens.member
    })
    expect(missingNode.status).toBe(404)

    // Annotation belongs to pageA, patched via pageB
    const wrongParent = await req(
      ctx.base,
      `/api/v1/nodes/${pageB.id}/annotations/${annA.data.id}`,
      { method: 'PATCH', token: ctx.tokens.member, body: { resolved: true } }
    )
    expect(wrongParent.status).toBe(404)

    // Chat message cannot be patched via annotations endpoint
    const nonAnnotation = await req(
      ctx.base,
      `/api/v1/nodes/${pageA.id}/annotations/${chatA.data.id}`,
      { method: 'PATCH', token: ctx.tokens.member, body: { resolved: true } }
    )
    expect(nonAnnotation.status).toBe(404)
  })
})
