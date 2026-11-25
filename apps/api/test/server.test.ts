import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import {
  createIdentityStore,
  createNodeStore,
  createTeamStore,
  migrate,
  openSqliteDatabase,
  type DbHandle,
  type IdentityStore,
  type NodeStore,
  type TeamStore
} from '@opendkg/db'
import { generateToken, hashToken } from '@opendkg/identity'
import type { NodeEnvelope } from '@opendkg/shared'
import { createApiServer } from '../src/server.js'

interface Ctx {
  base: string
  handle: DbHandle
  store: NodeStore
  identity: IdentityStore
  teams: TeamStore
  tokens: Record<'admin' | 'member' | 'viewer' | 'agent' | 'stranger' | 'invitee', string>
  ids: {
    workspaceId: string
    projectId: string
    moduleId: string
    otherWorkspaceId: string
    memberId: string
    agentId: string
  }
  close(): Promise<void>
}

async function startApi(): Promise<Ctx> {
  const handle = openSqliteDatabase(':memory:')
  await migrate(handle)
  const store = createNodeStore(handle)
  const identity = createIdentityStore(handle)
  const teams = createTeamStore(handle)

  const workspace = await identity.createWorkspace({ slug: 'team', name: 'Team' })
  const project = await identity.createProject({ workspaceId: workspace.id, slug: 'core', name: 'Core' })
  const module = await identity.createModule({ projectId: project.id, slug: 'api', name: 'API' })
  const other = await identity.createWorkspace({ slug: 'other', name: 'Other' })

  const admin = await identity.createPrincipal({ kind: 'human', displayName: 'Admin' })
  const member = await identity.createPrincipal({ kind: 'human', displayName: 'Member' })
  const viewer = await identity.createPrincipal({ kind: 'human', displayName: 'Viewer' })
  const stranger = await identity.createPrincipal({ kind: 'human', displayName: 'Stranger' })
  const invitee = await identity.createPrincipal({ kind: 'human', displayName: 'Invitee' })
  const agent = await identity.createPrincipal({
    kind: 'agent',
    displayName: 'Agent',
    ownerPrincipalId: member.id
  })

  await identity.createMembership({ workspaceId: workspace.id, principalId: admin.id, role: 'admin' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: member.id, role: 'member' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: viewer.id, role: 'viewer' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: agent.id, role: 'member' })

  const tokens = {} as Ctx['tokens']
  for (const [name, principal] of Object.entries({ admin, member, viewer, agent, stranger, invitee })) {
    const token = generateToken()
    await identity.createToken({ principalId: principal.id, tokenHash: hashToken(token), label: name })
    tokens[name as keyof Ctx['tokens']] = token
  }
  await identity.createToken({
    principalId: member.id,
    tokenHash: hashToken('opd_expired'),
    expiresAt: new Date(Date.now() - 60_000).toISOString()
  })

  const server: Server = createApiServer({ version: '0.0.0', store, identity, teams })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  return {
    base: `http://127.0.0.1:${port}`,
    handle,
    store,
    identity,
    teams,
    tokens,
    ids: {
      workspaceId: workspace.id,
      projectId: project.id,
      moduleId: module.id,
      otherWorkspaceId: other.id,
      memberId: member.id,
      agentId: agent.id
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await store.close()
    }
  }
}

let ctx: Ctx

beforeEach(async () => {
  ctx = await startApi()
})

afterEach(async () => {
  await ctx.close()
})

const auth = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' })

function nodeBody(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: 'page',
    workspaceId: ctx.ids.workspaceId,
    projectId: ctx.ids.projectId,
    moduleId: ctx.ids.moduleId,
    key: 'onboarding/getting-started',
    title: 'Getting started',
    status: 'draft',
    ...overrides
  })
}

describe('authentication and authorization', () => {
  it('serves health without a token and refuses the session without one', async () => {
    expect((await fetch(`${ctx.base}/healthz`)).status).toBe(200)
    expect((await fetch(`${ctx.base}/api/v1/session`)).status).toBe(401)
  })

  it('resolves a token to a principal and its memberships', async () => {
    const response = await fetch(`${ctx.base}/api/v1/session`, { headers: auth(ctx.tokens.member) })
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      principal: { id: string }
      memberships: { role: string; workspaceName: string }[]
    }
    expect(body.principal.id).toBe(ctx.ids.memberId)
    expect(body.memberships).toEqual([
      expect.objectContaining({ role: 'member', workspaceName: 'Team' })
    ])
  })

  it('rejects the removed header and any invalid token', async () => {
    const header = await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-principal-id': ctx.ids.memberId },
      body: nodeBody()
    })
    expect(header.status).toBe(401)

    const bogus = await fetch(`${ctx.base}/api/v1/session`, { headers: auth('opd_bogus') })
    expect(bogus.status).toBe(401)
  })

  it('refuses expired and revoked tokens', async () => {
    expect((await fetch(`${ctx.base}/api/v1/session`, { headers: auth('opd_expired') })).status).toBe(401)

    const token = generateToken()
    const created = await ctx.identity.createToken({
      principalId: ctx.ids.memberId,
      tokenHash: hashToken(token)
    })
    await ctx.identity.revokeToken(created.id)
    expect((await fetch(`${ctx.base}/api/v1/session`, { headers: auth(token) })).status).toBe(401)
  })

  it('lets a member write and records the authenticated principal', async () => {
    const response = await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: nodeBody()
    })
    expect(response.status).toBe(201)
    const node = (await response.json()) as NodeEnvelope
    expect(node.createdBy).toBe(ctx.ids.memberId)
  })

  it('refuses a viewer and a principal with no membership', async () => {
    const asViewer = await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(ctx.tokens.viewer),
      body: nodeBody()
    })
    expect(asViewer.status).toBe(403)

    const asStranger = await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(ctx.tokens.stranger),
      body: nodeBody()
    })
    expect(asStranger.status).toBe(403)
  })

  it('lets an agent act with its owner rights, never more', async () => {
    const allowed = await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(ctx.tokens.agent),
      body: nodeBody({ key: 'agent-work' })
    })
    expect(allowed.status).toBe(201)
    const node = (await allowed.json()) as NodeEnvelope
    expect(node.createdBy).toBe(ctx.ids.agentId)

    // The owner is a member, so the agent cannot administer the workspace.
    const adminAttempt = await fetch(`${ctx.base}/api/v1/session`, { headers: auth(ctx.tokens.agent) })
    expect(adminAttempt.status).toBe(200)
    const session = (await adminAttempt.json()) as { memberships: { role: string }[] }
    expect(session.memberships[0]!.role).toBe('member')
  })

  it('scopes reads to the workspace the principal belongs to', async () => {
    const own = await fetch(`${ctx.base}/api/v1/nodes?workspaceId=${ctx.ids.workspaceId}`, {
      headers: auth(ctx.tokens.member)
    })
    expect(own.status).toBe(200)

    const other = await fetch(`${ctx.base}/api/v1/nodes?workspaceId=${ctx.ids.otherWorkspaceId}`, {
      headers: auth(ctx.tokens.member)
    })
    expect(other.status).toBe(403)
  })

  it('requires write for links and read for search', async () => {
    const created = await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: nodeBody()
    })
    const node = (await created.json()) as NodeEnvelope

    const linkAsViewer = await fetch(`${ctx.base}/api/v1/nodes/${node.id}/links`, {
      method: 'POST',
      headers: auth(ctx.tokens.viewer),
      body: JSON.stringify({ toNodeId: node.id, relation: 'references' })
    })
    expect(linkAsViewer.status).toBe(403)

    const searchAsViewer = await fetch(
      `${ctx.base}/api/v1/search?workspaceId=${ctx.ids.workspaceId}&q=getting`,
      { headers: auth(ctx.tokens.viewer) }
    )
    expect(searchAsViewer.status).toBe(200)
    const found = (await searchAsViewer.json()) as { items: NodeEnvelope[] }
    expect(found.items).toHaveLength(1)
  })

  it('keeps optimistic concurrency on authenticated writes', async () => {
    const created = await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: nodeBody()
    })
    const node = (await created.json()) as NodeEnvelope

    const ok = await fetch(`${ctx.base}/api/v1/nodes/${node.id}`, {
      method: 'PATCH',
      headers: { ...auth(ctx.tokens.member), 'if-match': '"1"' },
      body: JSON.stringify({ title: 'Welcome' })
    })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('etag')).toBe('"2"')

    const stale = await fetch(`${ctx.base}/api/v1/nodes/${node.id}`, {
      method: 'PATCH',
      headers: { ...auth(ctx.tokens.member), 'if-match': '"1"' },
      body: JSON.stringify({ title: 'Stale' })
    })
    expect(stale.status).toBe(409)
  })
})

describe('teams, invitations and radar', () => {
  it('lets an admin create projects and modules while a member cannot', async () => {
    const created = await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/projects`, {
      method: 'POST',
      headers: auth(ctx.tokens.admin),
      body: JSON.stringify({ slug: 'second', name: 'Second' })
    })
    expect(created.status).toBe(201)
    const project = (await created.json()) as { id: string }

    const module = await fetch(`${ctx.base}/api/v1/projects/${project.id}/modules`, {
      method: 'POST',
      headers: auth(ctx.tokens.admin),
      body: JSON.stringify({ slug: 'worker', name: 'Worker' })
    })
    expect(module.status).toBe(201)

    const denied = await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/projects`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ slug: 'nope', name: 'Nope' })
    })
    expect(denied.status).toBe(403)
  })

  it('lists members for any reader and lets only an admin change them', async () => {
    const list = await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/members`, {
      headers: auth(ctx.tokens.viewer)
    })
    expect(list.status).toBe(200)
    const body = (await list.json()) as { items: { displayName: string }[] }
    expect(body.items.map((item) => item.displayName)).toContain('Member')

    const session = await fetch(`${ctx.base}/api/v1/session`, { headers: auth(ctx.tokens.admin) })
    const adminSession = (await session.json()) as { principal: { id: string } }

    const denied = await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/members`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ principalId: ctx.ids.memberId, role: 'admin' })
    })
    expect(denied.status).toBe(403)

    const added = await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/members`, {
      method: 'POST',
      headers: auth(ctx.tokens.admin),
      body: JSON.stringify({ principalId: adminSession.principal.id, role: 'maintainer' })
    })
    expect(added.status).toBe(201)
  })

  it('issues an invitation and lets another principal accept it', async () => {
    const before = await fetch(`${ctx.base}/api/v1/workspaces?`, { headers: auth(ctx.tokens.invitee) })
    const beforeBody = (await before.json()) as { items: unknown[] }
    expect(beforeBody.items).toHaveLength(0)

    const created = await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/invitations`, {
      method: 'POST',
      headers: auth(ctx.tokens.admin),
      body: JSON.stringify({ role: 'member', label: 'invite' })
    })
    expect(created.status).toBe(201)
    const invitation = (await created.json()) as { token: string }

    const accepted = await fetch(`${ctx.base}/api/v1/invitations/accept`, {
      method: 'POST',
      headers: auth(ctx.tokens.invitee),
      body: JSON.stringify({ token: invitation.token })
    })
    expect(accepted.status).toBe(200)

    const after = await fetch(`${ctx.base}/api/v1/workspaces`, { headers: auth(ctx.tokens.invitee) })
    const afterBody = (await after.json()) as { items: { id: string }[] }
    expect(afterBody.items).toHaveLength(1)

    const reuse = await fetch(`${ctx.base}/api/v1/invitations/accept`, {
      method: 'POST',
      headers: auth(ctx.tokens.invitee),
      body: JSON.stringify({ token: invitation.token })
    })
    expect(reuse.status).toBe(404)
  })

  it('publishes a module summary to the radar for admins only', async () => {
    const denied = await fetch(`${ctx.base}/api/v1/modules/${ctx.ids.moduleId}/summary`, {
      method: 'PUT',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ summary: 'blocked on auth' })
    })
    expect(denied.status).toBe(403)

    const ok = await fetch(`${ctx.base}/api/v1/modules/${ctx.ids.moduleId}/summary`, {
      method: 'PUT',
      headers: auth(ctx.tokens.admin),
      body: JSON.stringify({ summary: 'auth contract frozen' })
    })
    expect(ok.status).toBe(200)

    const radar = await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/radar`, {
      headers: auth(ctx.tokens.viewer)
    })
    expect(radar.status).toBe(200)
    const body = (await radar.json()) as { items: { module: { id: string }; summary: { summary: string } | null }[] }
    const entry = body.items.find((item) => item.module.id === ctx.ids.moduleId)
    expect(entry?.summary?.summary).toBe('auth contract frozen')
  })
})
