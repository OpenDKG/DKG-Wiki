// SPDX-License-Identifier: GPL-3.0-or-later
import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import {
  createGithubStore,
  createIdentityStore,
  createLedgerStore,
  createNodeStore,
  createNotebookStore,
  createNoteStore,
  createProposalStore,
  createTaskStore,
  createTeamStore,
  migrate,
  openSqliteDatabase,
  type DbHandle,
  type IdentityStore,
  type NodeStore,
  type NotebookStore,
  type NoteStore,
  type TeamStore,
  type TaskStore,
  type GithubStore,
  type LedgerStore,
  type ProposalStore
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
  proposals: ProposalStore
  tasks: TaskStore
  github: GithubStore
  ledger: LedgerStore
  notes: NoteStore
  notebooks: NotebookStore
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
  const proposals = createProposalStore(handle)
  const tasks = createTaskStore(handle)
  const github = createGithubStore(handle)
  const ledger = createLedgerStore(handle)
  const notes = createNoteStore(handle)
  const notebooks = createNotebookStore(handle)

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

  const server: Server = createApiServer({ version: '0.0.0', store, identity, teams, proposals, tasks, github, githubSecret: 'test-secret', ledger, notes, notebooks })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  return {
    base: `http://127.0.0.1:${port}`,
    handle,
    store,
    identity,
    teams,
    proposals,
    tasks,
    github,
    ledger,
    notes,
    notebooks,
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

describe('knowledge base', () => {
  async function createNode(token: string, overrides: Record<string, unknown> = {}) {
    const response = await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(token),
      body: nodeBody({ key: `kb/${Math.random().toString(36).slice(2)}`, ...overrides })
    })
    expect(response.status).toBe(201)
    return (await response.json()) as NodeEnvelope
  }

  it('stores a body and keeps it in revisions', async () => {
    const node = await createNode(ctx.tokens.member, { body: '# Start\n\nhello' })
    expect(node.body).toContain('hello')

    const patched = await fetch(`${ctx.base}/api/v1/nodes/${node.id}`, {
      method: 'PATCH',
      headers: { ...auth(ctx.tokens.member), 'if-match': '"1"' },
      body: JSON.stringify({ body: '# Start\n\nhello world' })
    })
    expect(patched.status).toBe(200)
    const updated = (await patched.json()) as NodeEnvelope
    expect(updated.body).toContain('hello world')

    const history = (await (
      await fetch(`${ctx.base}/api/v1/nodes/${node.id}/revisions`, { headers: auth(ctx.tokens.member) })
    ).json()) as { items: { snapshot: { body: string } }[] }
    expect(history.items[0]!.snapshot.body).toContain('hello world')
  })

  it('accepts a human-approved proposal and rejects a stale one', async () => {
    const node = await createNode(ctx.tokens.member, { body: 'original' })

    const proposed = await fetch(`${ctx.base}/api/v1/nodes/${node.id}/proposals`, {
      method: 'POST',
      headers: auth(ctx.tokens.agent),
      body: JSON.stringify({ body: 'agent rewrite', summary: 'tighten intro' })
    })
    expect(proposed.status).toBe(201)
    const proposal = (await proposed.json()) as { id: string }

    const agentDecision = await fetch(`${ctx.base}/api/v1/proposals/${proposal.id}/accept`, {
      method: 'POST',
      headers: auth(ctx.tokens.agent),
      body: JSON.stringify({})
    })
    expect(agentDecision.status).toBe(403)
    expect((await agentDecision.json()) as { code: string }).toMatchObject({
      code: 'human_approval_required'
    })

    const accepted = await fetch(`${ctx.base}/api/v1/proposals/${proposal.id}/accept`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({})
    })
    expect(accepted.status).toBe(200)
    const result = (await accepted.json()) as { node: NodeEnvelope; proposal: { status: string } }
    expect(result.node.body).toBe('agent rewrite')
    expect(result.proposal.status).toBe('accepted')

    const second = await fetch(`${ctx.base}/api/v1/nodes/${node.id}/proposals`, {
      method: 'POST',
      headers: auth(ctx.tokens.agent),
      body: JSON.stringify({ body: 'another', summary: 'again' })
    })
    const staleProposal = (await second.json()) as { id: string }

    await fetch(`${ctx.base}/api/v1/nodes/${node.id}`, {
      method: 'PATCH',
      headers: { ...auth(ctx.tokens.member), 'if-match': '"2"' },
      body: JSON.stringify({ body: 'human edit' })
    })

    const stale = await fetch(`${ctx.base}/api/v1/proposals/${staleProposal.id}/accept`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({})
    })
    expect(stale.status).toBe(409)
    expect((await stale.json()) as { code: string }).toMatchObject({ code: 'stale_proposal' })
  })

  it('supersedes an open proposal when a newer one arrives', async () => {
    const node = await createNode(ctx.tokens.member, { body: 'v1' })
    await fetch(`${ctx.base}/api/v1/nodes/${node.id}/proposals`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ body: 'first' })
    })
    await fetch(`${ctx.base}/api/v1/nodes/${node.id}/proposals`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ body: 'second' })
    })

    const list = (await (
      await fetch(`${ctx.base}/api/v1/nodes/${node.id}/proposals?status=open`, { headers: auth(ctx.tokens.member) })
    ).json()) as { items: { body: string }[] }
    expect(list.items).toHaveLength(1)
    expect(list.items[0]!.body).toBe('second')
  })

  it('reports backlinks', async () => {
    const target = await createNode(ctx.tokens.member)
    const source = await createNode(ctx.tokens.member)

    await fetch(`${ctx.base}/api/v1/nodes/${source.id}/links`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ toNodeId: target.id, relation: 'references' })
    })

    const backlinks = (await (
      await fetch(`${ctx.base}/api/v1/nodes/${target.id}/backlinks`, { headers: auth(ctx.tokens.member) })
    ).json()) as { items: { relation: string; node: NodeEnvelope }[] }
    expect(backlinks.items).toHaveLength(1)
    expect(backlinks.items[0]!.node.id).toBe(source.id)
  })

  it('builds a page tree from slash keys', async () => {
    await createNode(ctx.tokens.member, { key: 'guide' })
    await createNode(ctx.tokens.member, { key: 'guide/setup' })

    const tree = (await (
      await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/tree`, { headers: auth(ctx.tokens.member) })
    ).json()) as { items: { node: { key: string }; children: { node: { key: string } }[] }[] }

    const guide = tree.items.find((entry) => entry.node.key === 'guide')
    expect(guide).toBeDefined()
    expect(guide!.children.map((child) => child.node.key)).toContain('guide/setup')
  })

  it('sorts notes by pin and order, and lets them be pinned', async () => {
    const pinnedLate = await createNode(ctx.tokens.member, {
      type: 'note',
      title: 'late',
      meta: { pinned: true, pinOrder: 2 }
    })
    await createNode(ctx.tokens.member, { type: 'note', title: 'first', meta: { pinned: true, pinOrder: 1 } })
    const loose = await createNode(ctx.tokens.member, { type: 'note', title: 'loose' })

    const list = (await (
      await fetch(`${ctx.base}/api/v1/notes?workspaceId=${ctx.ids.workspaceId}`, { headers: auth(ctx.tokens.member) })
    ).json()) as { items: NodeEnvelope[] }
    expect(list.items.map((note) => note.title)).toEqual(['first', 'late', 'loose'])

    const pinned = await fetch(`${ctx.base}/api/v1/notes/${loose.id}/pin`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ pinned: true, order: 0 })
    })
    expect(pinned.status).toBe(200)
    const updated = (await pinned.json()) as NodeEnvelope
    expect(updated.meta.pinned).toBe(true)
    expect(pinnedLate.id).toBeTruthy()
  })
})

describe('agent hub', () => {
  async function createTask(token: string) {
    const response = await fetch(`${ctx.base}/api/v1/tasks`, {
      method: 'POST',
      headers: auth(token),
      body: JSON.stringify({
        workspaceId: ctx.ids.workspaceId,
        projectId: ctx.ids.projectId,
        moduleId: ctx.ids.moduleId,
        title: 'Ship the memory engine',
        acceptanceCriteria: ['tests pass']
      })
    })
    expect(response.status).toBe(201)
    return (await response.json()) as NodeEnvelope
  }

  it('registers an agent, issues its token and lets only the owner do it', async () => {
    const created = await fetch(`${ctx.base}/api/v1/agents`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ workspaceId: ctx.ids.workspaceId, displayName: 'builder', capabilities: ['task.transition'] })
    })
    expect(created.status).toBe(201)
    const agent = (await created.json()) as { id: string; ownerPrincipalId: string }
    expect(agent.ownerPrincipalId).toBe(ctx.ids.memberId)

    const denied = await fetch(`${ctx.base}/api/v1/agents/${agent.id}/token`, {
      method: 'POST',
      headers: auth(ctx.tokens.viewer),
      body: JSON.stringify({})
    })
    expect(denied.status).toBe(403)

    const issued = await fetch(`${ctx.base}/api/v1/agents/${agent.id}/token`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({})
    })
    expect(issued.status).toBe(201)
    const { token } = (await issued.json()) as { token: string }

    const session = await fetch(`${ctx.base}/api/v1/session`, { headers: auth(token) })
    const body = (await session.json()) as { principal: { kind: string; ownerPrincipalId: string } }
    expect(body.principal.kind).toBe('agent')
    expect(body.principal.ownerPrincipalId).toBe(ctx.ids.memberId)
  })

  it('claims a task under a lease and refuses a second claim', async () => {
    const task = await createTask(ctx.tokens.member)

    const claimed = await fetch(`${ctx.base}/api/v1/tasks/${task.id}/claim`, {
      method: 'POST',
      headers: auth(ctx.tokens.agent),
      body: JSON.stringify({})
    })
    expect(claimed.status).toBe(200)
    const claimedTask = (await claimed.json()) as NodeEnvelope
    expect(claimedTask.status).toBe('in_progress')
    expect(claimedTask.leaseOwner).toBe(ctx.ids.agentId)
    expect(claimedTask.meta.assignee).toBe(ctx.ids.agentId)

    const second = await fetch(`${ctx.base}/api/v1/tasks/${task.id}/claim`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({})
    })
    expect(second.status).toBe(409)
    expect((await second.json()) as { code: string }).toMatchObject({ code: 'lease_held' })
  })

  it('guards review, requires an artifact and a different reviewer', async () => {
    const task = await createTask(ctx.tokens.member)
    await fetch(`${ctx.base}/api/v1/tasks/${task.id}/claim`, {
      method: 'POST',
      headers: auth(ctx.tokens.agent),
      body: JSON.stringify({})
    })

    const tooEarly = await fetch(`${ctx.base}/api/v1/tasks/${task.id}/transition`, {
      method: 'POST',
      headers: auth(ctx.tokens.agent),
      body: JSON.stringify({ to: 'awaiting_review' })
    })
    expect(tooEarly.status).toBe(409)
    expect((await tooEarly.json()) as { code: string }).toMatchObject({ code: 'artifact_required' })

    const artifact = await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: nodeBody({ key: 'artifact/pr-1' })
    })
    const artifactNode = (await artifact.json()) as NodeEnvelope
    await fetch(`${ctx.base}/api/v1/nodes/${task.id}/links`, {
      method: 'POST',
      headers: auth(ctx.tokens.agent),
      body: JSON.stringify({ toNodeId: artifactNode.id, relation: 'produced' })
    })

    const review = await fetch(`${ctx.base}/api/v1/tasks/${task.id}/transition`, {
      method: 'POST',
      headers: auth(ctx.tokens.agent),
      body: JSON.stringify({ to: 'awaiting_review' })
    })
    expect(review.status).toBe(200)

    const selfReview = await fetch(`${ctx.base}/api/v1/tasks/${task.id}/transition`, {
      method: 'POST',
      headers: auth(ctx.tokens.agent),
      body: JSON.stringify({ to: 'done' })
    })
    expect(selfReview.status).toBe(409)
    expect((await selfReview.json()) as { code: string }).toMatchObject({ code: 'reviewer_must_differ' })

    const done = await fetch(`${ctx.base}/api/v1/tasks/${task.id}/transition`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ to: 'done' })
    })
    expect(done.status).toBe(200)
    expect(((await done.json()) as NodeEnvelope).status).toBe('done')
  })

  it('keeps chat bound to a node', async () => {
    const task = await createTask(ctx.tokens.member)
    await fetch(`${ctx.base}/api/v1/nodes/${task.id}/chat`, {
      method: 'POST',
      headers: auth(ctx.tokens.agent),
      body: JSON.stringify({ body: 'which branch?' })
    })

    const list = (await (
      await fetch(`${ctx.base}/api/v1/nodes/${task.id}/chat`, { headers: auth(ctx.tokens.viewer) })
    ).json()) as { items: NodeEnvelope[] }
    expect(list.items).toHaveLength(1)
    expect(list.items[0]!.body).toBe('which branch?')
    expect(list.items[0]!.meta.threadNodeId).toBe(task.id)
  })

  it('sends a handoff, acknowledges it and closes it', async () => {
    const incomplete = await fetch(`${ctx.base}/api/v1/handoffs`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({
        workspaceId: ctx.ids.workspaceId,
        projectId: ctx.ids.projectId,
        toPrincipalId: ctx.ids.memberId,
        summary: 'nothing to do'
      })
    })
    expect(incomplete.status).toBe(400)
    expect((await incomplete.json()) as { code: string }).toMatchObject({ code: 'work_required' })

    const viewerId = ((await (
      await fetch(`${ctx.base}/api/v1/members`, { headers: auth(ctx.tokens.admin) })
    ).json()) as never) as unknown
    expect(viewerId).toBeTruthy()

    const members = (await (
      await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/members`, { headers: auth(ctx.tokens.member) })
    ).json()) as { items: { principalId: string; displayName: string }[] }
    const viewer = members.items.find((member) => member.displayName === 'Viewer')!

    const created = await fetch(`${ctx.base}/api/v1/handoffs`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({
        workspaceId: ctx.ids.workspaceId,
        projectId: ctx.ids.projectId,
        toPrincipalId: viewer.principalId,
        summary: 'please review auth',
        nextSteps: ['read the threat model']
      })
    })
    expect(created.status).toBe(201)
    const handoff = (await created.json()) as NodeEnvelope

    const memberInbox = (await (
      await fetch(`${ctx.base}/api/v1/inbox?workspaceId=${ctx.ids.workspaceId}`, { headers: auth(ctx.tokens.member) })
    ).json()) as { items: NodeEnvelope[] }
    expect(memberInbox.items).toHaveLength(0)

    const viewerInbox = (await (
      await fetch(`${ctx.base}/api/v1/inbox?workspaceId=${ctx.ids.workspaceId}`, { headers: auth(ctx.tokens.viewer) })
    ).json()) as { items: NodeEnvelope[] }
    expect(viewerInbox.items).toHaveLength(1)

    const wrongActor = await fetch(`${ctx.base}/api/v1/handoffs/${handoff.id}/ack`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({})
    })
    expect(wrongActor.status).toBe(403)

    const ack = await fetch(`${ctx.base}/api/v1/handoffs/${handoff.id}/ack`, {
      method: 'POST',
      headers: auth(ctx.tokens.viewer),
      body: JSON.stringify({})
    })
    expect(ack.status).toBe(200)

    const closed = await fetch(`${ctx.base}/api/v1/handoffs/${handoff.id}/close`, {
      method: 'POST',
      headers: auth(ctx.tokens.viewer),
      body: JSON.stringify({})
    })
    expect(closed.status).toBe(200)

    const after = (await (
      await fetch(`${ctx.base}/api/v1/inbox?workspaceId=${ctx.ids.workspaceId}`, { headers: auth(ctx.tokens.viewer) })
    ).json()) as { items: NodeEnvelope[] }
    expect(after.items).toHaveLength(0)
  })
})

describe('concurrent task claims', () => {
  it('lets exactly one of two simultaneous claims win', async () => {
    const created = await fetch(`${ctx.base}/api/v1/tasks`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({
        workspaceId: ctx.ids.workspaceId,
        projectId: ctx.ids.projectId,
        moduleId: ctx.ids.moduleId,
        title: 'race',
        acceptanceCriteria: ['one winner']
      })
    })
    const task = (await created.json()) as NodeEnvelope

    const [first, second] = await Promise.all([
      fetch(`${ctx.base}/api/v1/tasks/${task.id}/claim`, {
        method: 'POST',
        headers: auth(ctx.tokens.agent),
        body: JSON.stringify({})
      }),
      fetch(`${ctx.base}/api/v1/tasks/${task.id}/claim`, {
        method: 'POST',
        headers: auth(ctx.tokens.member),
        body: JSON.stringify({})
      })
    ])

    const statuses = [first.status, second.status].sort()
    expect(statuses).toEqual([200, 409])
  })
})

describe('github integration', () => {
  const secret = 'test-secret'
  const sign = (body: string) =>
    `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`

  async function linkRepository() {
    const response = await fetch(`${ctx.base}/api/v1/github/repositories`, {
      method: 'POST',
      headers: auth(ctx.tokens.admin),
      body: JSON.stringify({ workspaceId: ctx.ids.workspaceId, fullName: 'OpenDKG/DKG-Wiki' })
    })
    expect(response.status).toBe(201)
    return (await response.json()) as { id: string }
  }

  it('lets an admin link a repository and refuses a member', async () => {
    const denied = await fetch(`${ctx.base}/api/v1/github/repositories`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ workspaceId: ctx.ids.workspaceId, fullName: 'OpenDKG/other' })
    })
    expect(denied.status).toBe(403)

    const repo = await linkRepository()
    const list = (await (
      await fetch(`${ctx.base}/api/v1/github/repositories?workspaceId=${ctx.ids.workspaceId}`, {
        headers: auth(ctx.tokens.viewer)
      })
    ).json()) as { items: { fullName: string }[] }
    expect(list.items.map((item) => item.fullName)).toContain('OpenDKG/DKG-Wiki')
    expect(repo.id).toBeTruthy()
  })

  it('rejects a webhook with a bad signature', async () => {
    await linkRepository()
    const body = JSON.stringify({ repository: { full_name: 'OpenDKG/DKG-Wiki' } })
    const response = await fetch(`${ctx.base}/api/v1/webhooks/github`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-github-event': 'issues', 'x-hub-signature-256': 'sha256=nope' },
      body
    })
    expect(response.status).toBe(401)
  })

  it('projects an issue, ignores a delivery replay and skips unknown repositories', async () => {
    await linkRepository()
    const payload = JSON.stringify({
      repository: { full_name: 'OpenDKG/DKG-Wiki' },
      issue: {
        number: 7,
        state: 'open',
        title: 'Lease race',
        body: 'two claims',
        user: { login: 'alice' },
        updated_at: new Date().toISOString()
      }
    })

    const send = (delivery: string, event: string, raw: string) =>
      fetch(`${ctx.base}/api/v1/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': event,
          'x-github-delivery': delivery,
          'x-hub-signature-256': sign(raw)
        },
        body: raw
      })

    expect((await send('d-1', 'issues', payload)).status).toBe(202)
    expect((await send('d-1', 'issues', payload)).status).toBe(200)

    const objects = (await (
      await fetch(`${ctx.base}/api/v1/github/objects?workspaceId=${ctx.ids.workspaceId}`, {
        headers: auth(ctx.tokens.viewer)
      })
    ).json()) as { items: { number: number; kind: string; title: string }[] }
    expect(objects.items).toHaveLength(1)
    expect(objects.items[0]).toMatchObject({ number: 7, kind: 'issue', title: 'Lease race' })

    const unknown = JSON.stringify({ repository: { full_name: 'OpenDKG/unlinked' } })
    expect((await send('d-2', 'issues', unknown)).status).toBe(202)
  })

  it('links a projected issue to a workspace node', async () => {
    await linkRepository()
    const payload = JSON.stringify({
      repository: { full_name: 'OpenDKG/DKG-Wiki' },
      pull_request: {
        number: 42,
        state: 'closed',
        merged: true,
        title: 'Memory engine',
        user: { login: 'bob' },
        updated_at: new Date().toISOString()
      }
    })
    await fetch(`${ctx.base}/api/v1/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'd-pr-1',
        'x-hub-signature-256': sign(payload)
      },
      body: payload
    })

    const objects = (await (
      await fetch(`${ctx.base}/api/v1/github/objects?workspaceId=${ctx.ids.workspaceId}`, {
        headers: auth(ctx.tokens.member)
      })
    ).json()) as { items: { id: string; kind: string }[] }
    const pull = objects.items.find((item) => item.kind === 'pull_request')!

    const task = await fetch(`${ctx.base}/api/v1/tasks`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({
        workspaceId: ctx.ids.workspaceId,
        projectId: ctx.ids.projectId,
        moduleId: ctx.ids.moduleId,
        title: 'review memory PR',
        acceptanceCriteria: ['linked']
      })
    })
    const taskNode = (await task.json()) as NodeEnvelope

    const linked = await fetch(`${ctx.base}/api/v1/github/objects/${pull.id}/link`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ nodeId: taskNode.id })
    })
    expect(linked.status).toBe(201)
    const result = (await linked.json()) as { node: NodeEnvelope }
    expect(result.node.type).toBe('github_pull_request')
    expect(result.node.status).toBe('merged')

    const backlinks = (await (
      await fetch(`${ctx.base}/api/v1/nodes/${result.node.id}/backlinks`, { headers: auth(ctx.tokens.member) })
    ).json()) as { items: unknown[] }
    expect(backlinks.items.length).toBeGreaterThan(0)
  })

  it('reports capabilities per principal and never grants merge to an agent', async () => {
    const human = (await (
      await fetch(`${ctx.base}/api/v1/github/capabilities`, { headers: auth(ctx.tokens.member) })
    ).json()) as { items: string[] }
    expect(human.items).toContain('github.merge_pr')

    const agent = (await (
      await fetch(`${ctx.base}/api/v1/github/capabilities`, { headers: auth(ctx.tokens.agent) })
    ).json()) as { items: string[] }
    expect(agent.items).not.toContain('github.merge_pr')
  })
})

describe('ledger and rollback', () => {
  async function seedPage(token: string) {
    const created = await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(token),
      body: nodeBody({ key: 'ledger/page', body: 'v1', title: 'Ledger page' })
    })
    return (await created.json()) as NodeEnvelope
  }

  it('lists the timeline with node context and filters', async () => {
    const page = await seedPage(ctx.tokens.member)
    await fetch(`${ctx.base}/api/v1/nodes/${page.id}`, {
      method: 'PATCH',
      headers: { ...auth(ctx.tokens.member), 'if-match': '"1"' },
      body: JSON.stringify({ body: 'v2' })
    })

    const timeline = (await (
      await fetch(`${ctx.base}/api/v1/ledger?workspaceId=${ctx.ids.workspaceId}`, { headers: auth(ctx.tokens.viewer) })
    ).json()) as { items: { type: string; nodeTitle: string | null; moduleId: string | null }[] }

    const created = timeline.items.filter((event) => event.type === 'node.created')
    expect(created.length).toBeGreaterThan(0)
    expect(created[0]!.nodeTitle).toBe('Ledger page')

    const onlyCreated = (await (
      await fetch(`${ctx.base}/api/v1/ledger?workspaceId=${ctx.ids.workspaceId}&type=node.created`, {
        headers: auth(ctx.tokens.member)
      })
    ).json()) as { items: { type: string }[] }
    expect(onlyCreated.items.every((event) => event.type === 'node.created')).toBe(true)

    const byModule = (await (
      await fetch(
        `${ctx.base}/api/v1/ledger?workspaceId=${ctx.ids.workspaceId}&moduleId=${ctx.ids.moduleId}`,
        { headers: auth(ctx.tokens.member) }
      )
    ).json()) as { items: { moduleId: string | null }[] }
    expect(byModule.items.every((event) => event.moduleId === ctx.ids.moduleId)).toBe(true)
  })

  it('aggregates a heatmap per principal and per module', async () => {
    await seedPage(ctx.tokens.member)

    const byPrincipal = (await (
      await fetch(`${ctx.base}/api/v1/ledger/heatmap?workspaceId=${ctx.ids.workspaceId}&groupBy=principal`, {
        headers: auth(ctx.tokens.viewer)
      })
    ).json()) as { items: { day: string; bucket: string; count: number }[] }

    expect(byPrincipal.items.length).toBeGreaterThan(0)
    expect(byPrincipal.items.every((cell) => /^\d{4}-\d{2}-\d{2}$/.test(cell.day))).toBe(true)
    expect(byPrincipal.items.some((cell) => cell.bucket === ctx.ids.memberId)).toBe(true)

    const byModule = (await (
      await fetch(`${ctx.base}/api/v1/ledger/heatmap?workspaceId=${ctx.ids.workspaceId}&groupBy=module`, {
        headers: auth(ctx.tokens.viewer)
      })
    ).json()) as { items: { bucket: string }[] }
    expect(byModule.items.some((cell) => cell.bucket === ctx.ids.moduleId)).toBe(true)
  })

  it('rolls a page back to an earlier revision and records it as a revert', async () => {
    const page = await seedPage(ctx.tokens.member)
    await fetch(`${ctx.base}/api/v1/nodes/${page.id}`, {
      method: 'PATCH',
      headers: { ...auth(ctx.tokens.member), 'if-match': '"1"' },
      body: JSON.stringify({ body: 'v2', title: 'Second' })
    })

    const denied = await fetch(`${ctx.base}/api/v1/nodes/${page.id}/rollback`, {
      method: 'POST',
      headers: auth(ctx.tokens.viewer),
      body: JSON.stringify({ version: 1 })
    })
    expect(denied.status).toBe(403)

    const rolled = await fetch(`${ctx.base}/api/v1/nodes/${page.id}/rollback`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ version: 1 })
    })
    expect(rolled.status).toBe(200)
    const restored = (await rolled.json()) as NodeEnvelope
    expect(restored.body).toBe('v1')
    expect(restored.title).toBe('Ledger page')
    expect(restored.version).toBe(3)

    const events = (await (
      await fetch(`${ctx.base}/api/v1/ledger?workspaceId=${ctx.ids.workspaceId}&type=node.reverted`, {
        headers: auth(ctx.tokens.member)
      })
    ).json()) as { items: { type: string; payload: { version: number } }[] }
    expect(events.items).toHaveLength(1)
    expect(events.items[0]!.payload.version).toBe(3)

    const same = await fetch(`${ctx.base}/api/v1/nodes/${page.id}/rollback`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ version: 3 })
    })
    expect(same.status).toBe(409)

    const missing = await fetch(`${ctx.base}/api/v1/nodes/${page.id}/rollback`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ version: 99 })
    })
    expect(missing.status).toBe(404)
  })
})

describe('tenant and module isolation (#73)', () => {
  it('isolates keyword search by moduleId for module-scoped callers', async () => {
    const modB = await ctx.identity.createModule({ projectId: ctx.ids.projectId, slug: 'web', name: 'Web' })
    const scopedUser = await ctx.identity.createPrincipal({ kind: 'human', displayName: 'Scoped' })
    await ctx.identity.createMembership({
      workspaceId: ctx.ids.workspaceId,
      principalId: scopedUser.id,
      role: 'member',
      moduleId: ctx.ids.moduleId
    })
    const scopedToken = generateToken()
    await ctx.identity.createToken({ principalId: scopedUser.id, tokenHash: hashToken(scopedToken), label: 'scoped' })

    await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: nodeBody({ key: 'alpha-a', title: 'Secret token alpha', moduleId: ctx.ids.moduleId })
    })
    await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: nodeBody({ key: 'alpha-b', title: 'Secret token beta', moduleId: modB.id })
    })
    await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: nodeBody({ key: 'alpha-root', title: 'Secret token root', moduleId: null })
    })

    const scopedRes = await fetch(
      `${ctx.base}/api/v1/search?workspaceId=${ctx.ids.workspaceId}&moduleId=${ctx.ids.moduleId}&q=Secret`,
      { headers: auth(scopedToken) }
    )
    expect(scopedRes.status).toBe(200)
    const scopedBody = (await scopedRes.json()) as { items: NodeEnvelope[] }
    expect(scopedBody.items.map((node) => node.key)).toEqual(['alpha-a'])

    const crossModule = await fetch(
      `${ctx.base}/api/v1/search?workspaceId=${ctx.ids.workspaceId}&moduleId=${modB.id}&q=Secret`,
      { headers: auth(scopedToken) }
    )
    expect(crossModule.status).toBe(403)

    // Searching without explicit moduleId must stay strictly bounded to authorized modules (never leak modB or root nodes)
    const unscopedQueryRes = await fetch(
      `${ctx.base}/api/v1/search?workspaceId=${ctx.ids.workspaceId}&q=Secret`,
      { headers: auth(scopedToken) }
    )
    expect(unscopedQueryRes.status).toBe(200)
    const unscopedBody = (await unscopedQueryRes.json()) as { items: NodeEnvelope[] }
    expect(unscopedBody.items.map((node) => node.key)).toEqual(['alpha-a'])
  })

  it('prevents cross-workspace, soft-deleted, and unauthorized links and backlinks', async () => {
    const modB = await ctx.identity.createModule({ projectId: ctx.ids.projectId, slug: 'secret', name: 'Secret' })
    const scopedUser = await ctx.identity.createPrincipal({ kind: 'human', displayName: 'ScopedLink' })
    await ctx.identity.createMembership({
      workspaceId: ctx.ids.workspaceId,
      principalId: scopedUser.id,
      role: 'member',
      moduleId: ctx.ids.moduleId
    })
    const scopedToken = generateToken()
    await ctx.identity.createToken({ principalId: scopedUser.id, tokenHash: hashToken(scopedToken), label: 'scoped' })

    const otherProject = await ctx.identity.createProject({
      workspaceId: ctx.ids.otherWorkspaceId,
      slug: 'other-p',
      name: 'Other Project'
    })
    const foreignNode = await ctx.store.create({
      type: 'page',
      workspaceId: ctx.ids.otherWorkspaceId,
      projectId: otherProject.id,
      key: 'foreign',
      title: 'Foreign',
      status: 'draft',
      createdBy: ctx.ids.memberId
    })

    const targetNode = (await (
      await fetch(`${ctx.base}/api/v1/nodes`, {
        method: 'POST',
        headers: auth(ctx.tokens.member),
        body: nodeBody({ key: 'target', title: 'Target', moduleId: ctx.ids.moduleId })
      })
    ).json()) as NodeEnvelope

    const hiddenSource = (await (
      await fetch(`${ctx.base}/api/v1/nodes`, {
        method: 'POST',
        headers: auth(ctx.tokens.member),
        body: nodeBody({ key: 'hidden', title: 'Hidden Source', moduleId: modB.id })
      })
    ).json()) as NodeEnvelope

    const deletedSource = (await (
      await fetch(`${ctx.base}/api/v1/nodes`, {
        method: 'POST',
        headers: auth(ctx.tokens.member),
        body: nodeBody({ key: 'deleted-src', title: 'Deleted Source', moduleId: ctx.ids.moduleId })
      })
    ).json()) as NodeEnvelope

    // Reject missing, cross-workspace, unauthorized module, and soft-deleted targets
    const missingLink = await fetch(`${ctx.base}/api/v1/nodes/${targetNode.id}/links`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ toNodeId: 'nonexistent', relation: 'references' })
    })
    expect(missingLink.status).toBe(404)

    const crossWsLink = await fetch(`${ctx.base}/api/v1/nodes/${targetNode.id}/links`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ toNodeId: foreignNode.id, relation: 'references' })
    })
    expect(crossWsLink.status).toBe(403)

    const forbiddenModLink = await fetch(`${ctx.base}/api/v1/nodes/${targetNode.id}/links`, {
      method: 'POST',
      headers: auth(scopedToken),
      body: JSON.stringify({ toNodeId: hiddenSource.id, relation: 'references' })
    })
    expect(forbiddenModLink.status).toBe(403)

    // Link hiddenSource and deletedSource -> targetNode as workspace member, then delete deletedSource
    await fetch(`${ctx.base}/api/v1/nodes/${hiddenSource.id}/links`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ toNodeId: targetNode.id, relation: 'references' })
    })
    await fetch(`${ctx.base}/api/v1/nodes/${deletedSource.id}/links`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ toNodeId: targetNode.id, relation: 'references' })
    })
    await fetch(`${ctx.base}/api/v1/nodes/${deletedSource.id}`, {
      method: 'DELETE',
      headers: { ...auth(ctx.tokens.member), 'if-match': '"1"' }
    })

    const deletedLink = await fetch(`${ctx.base}/api/v1/nodes/${targetNode.id}/links`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ toNodeId: deletedSource.id, relation: 'references' })
    })
    expect(deletedLink.status).toBe(404)

    const backlinksForScoped = (await (
      await fetch(`${ctx.base}/api/v1/nodes/${targetNode.id}/backlinks`, {
        headers: auth(scopedToken)
      })
    ).json()) as { items: { node: NodeEnvelope }[] }
    expect(backlinksForScoped.items).toHaveLength(0)

    const backlinksForMember = (await (
      await fetch(`${ctx.base}/api/v1/nodes/${targetNode.id}/backlinks`, {
        headers: auth(ctx.tokens.member)
      })
    ).json()) as { items: { node: NodeEnvelope }[] }
    expect(backlinksForMember.items.map((item) => item.node.id)).toEqual([hiddenSource.id])
  })

  it('rejects mismatched projectId or moduleId across creation endpoints', async () => {
    const otherProject = await ctx.identity.createProject({
      workspaceId: ctx.ids.otherWorkspaceId,
      slug: 'foreign-proj',
      name: 'Foreign Project'
    })
    const otherModule = await ctx.identity.createModule({
      projectId: otherProject.id,
      slug: 'foreign-mod',
      name: 'Foreign Mod'
    })
    const secondProject = await ctx.identity.createProject({
      workspaceId: ctx.ids.workspaceId,
      slug: 'second-proj',
      name: 'Second Project'
    })

    expect(
      (
        await fetch(`${ctx.base}/api/v1/nodes`, {
          method: 'POST',
          headers: auth(ctx.tokens.member),
          body: nodeBody({ key: 'bad-proj', projectId: otherProject.id })
        })
      ).status
    ).toBe(400)

    expect(
      (
        await fetch(`${ctx.base}/api/v1/nodes`, {
          method: 'POST',
          headers: auth(ctx.tokens.member),
          body: nodeBody({ key: 'bad-mod', projectId: secondProject.id, moduleId: ctx.ids.moduleId })
        })
      ).status
    ).toBe(400)

    expect(
      (
        await fetch(`${ctx.base}/api/v1/tasks`, {
          method: 'POST',
          headers: auth(ctx.tokens.member),
          body: JSON.stringify({
            workspaceId: ctx.ids.workspaceId,
            projectId: otherProject.id,
            title: 'Cross workspace task'
          })
        })
      ).status
    ).toBe(400)

    expect(
      (
        await fetch(`${ctx.base}/api/v1/handoffs`, {
          method: 'POST',
          headers: auth(ctx.tokens.member),
          body: JSON.stringify({
            workspaceId: ctx.ids.workspaceId,
            projectId: ctx.ids.projectId,
            moduleId: otherModule.id,
            toPrincipalId: ctx.ids.memberId,
            summary: 'bad module',
            nextSteps: ['fix']
          })
        })
      ).status
    ).toBe(400)

    expect(
      (
        await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/members`, {
          method: 'POST',
          headers: auth(ctx.tokens.admin),
          body: JSON.stringify({
            principalId: ctx.ids.memberId,
            role: 'member',
            moduleId: otherModule.id
          })
        })
      ).status
    ).toBe(400)

    expect(
      (
        await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/invitations`, {
          method: 'POST',
          headers: auth(ctx.tokens.admin),
          body: JSON.stringify({
            role: 'member',
            moduleId: otherModule.id
          })
        })
      ).status
    ).toBe(400)
  })
})

describe('human approval gates, atomic invites, and policy hardening (#74)', () => {
  it('blocks agents from publishing or directly editing published knowledge nodes', async () => {
    const directPublish = await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(ctx.tokens.agent),
      body: nodeBody({ key: 'agent-pub', status: 'published', body: 'silent publish' })
    })
    expect(directPublish.status).toBe(403)
    expect((await directPublish.json()) as { code: string }).toMatchObject({ code: 'human_approval_required' })

    const published = (await (
      await fetch(`${ctx.base}/api/v1/nodes`, {
        method: 'POST',
        headers: auth(ctx.tokens.member),
        body: nodeBody({ key: 'human-pub', status: 'published', body: 'v1' })
      })
    ).json()) as NodeEnvelope

    const agentPatch = await fetch(`${ctx.base}/api/v1/nodes/${published.id}`, {
      method: 'PATCH',
      headers: { ...auth(ctx.tokens.agent), 'if-match': '"1"' },
      body: JSON.stringify({ body: 'overwritten by agent' })
    })
    expect(agentPatch.status).toBe(403)
    expect((await agentPatch.json()) as { code: string }).toMatchObject({ code: 'human_approval_required' })

    const agentDelete = await fetch(`${ctx.base}/api/v1/nodes/${published.id}`, {
      method: 'DELETE',
      headers: { ...auth(ctx.tokens.agent), 'if-match': '"1"' }
    })
    expect(agentDelete.status).toBe(403)

    const draftByAgent = (await (
      await fetch(`${ctx.base}/api/v1/nodes`, {
        method: 'POST',
        headers: auth(ctx.tokens.agent),
        body: nodeBody({ key: 'agent-draft', status: 'draft', body: 'draft' })
      })
    ).json()) as NodeEnvelope

    const agentPromote = await fetch(`${ctx.base}/api/v1/nodes/${draftByAgent.id}`, {
      method: 'PATCH',
      headers: { ...auth(ctx.tokens.agent), 'if-match': '"1"' },
      body: JSON.stringify({ status: 'published' })
    })
    expect(agentPromote.status).toBe(403)

    // Proposal workflow still succeeds with human acceptance
    const proposed = await fetch(`${ctx.base}/api/v1/nodes/${published.id}/proposals`, {
      method: 'POST',
      headers: auth(ctx.tokens.agent),
      body: JSON.stringify({ body: 'v2 via proposal', summary: 'fix typo' })
    })
    expect(proposed.status).toBe(201)
    const proposal = (await proposed.json()) as { id: string }

    const approved = await fetch(`${ctx.base}/api/v1/proposals/${proposal.id}/accept`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({})
    })
    expect(approved.status).toBe(200)

    const agentRollback = await fetch(`${ctx.base}/api/v1/nodes/${published.id}/rollback`, {
      method: 'POST',
      headers: auth(ctx.tokens.agent),
      body: JSON.stringify({ version: 1 })
    })
    expect(agentRollback.status).toBe(403)
  })

  it('blocks admin-owned agents from mutating roles, invites, or registering sub-agents; allows workspace admin agent revocation', async () => {
    const adminSession = (await (
      await fetch(`${ctx.base}/api/v1/session`, { headers: auth(ctx.tokens.admin) })
    ).json()) as { principal: { id: string } }
    const adminAgent = await ctx.identity.createPrincipal({
      kind: 'agent',
      displayName: 'AdminBot',
      ownerPrincipalId: adminSession.principal.id
    })
    await ctx.identity.createMembership({
      workspaceId: ctx.ids.workspaceId,
      principalId: adminAgent.id,
      role: 'admin'
    })
    const adminAgentToken = generateToken()
    await ctx.identity.createToken({
      principalId: adminAgent.id,
      tokenHash: hashToken(adminAgentToken),
      label: 'admin-agent'
    })

    const addMember = await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/members`, {
      method: 'POST',
      headers: auth(adminAgentToken),
      body: JSON.stringify({ principalId: ctx.ids.memberId, role: 'admin' })
    })
    expect(addMember.status).toBe(403)

    const createInvite = await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/invitations`, {
      method: 'POST',
      headers: auth(adminAgentToken),
      body: JSON.stringify({ role: 'admin' })
    })
    expect(createInvite.status).toBe(403)

    const realInvite = (await (
      await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/invitations`, {
        method: 'POST',
        headers: auth(ctx.tokens.admin),
        body: JSON.stringify({ role: 'member' })
      })
    ).json()) as { token: string }

    const acceptAsAgent = await fetch(`${ctx.base}/api/v1/invitations/accept`, {
      method: 'POST',
      headers: auth(adminAgentToken),
      body: JSON.stringify({ token: realInvite.token })
    })
    expect(acceptAsAgent.status).toBe(403)

    const registerSubAgent = await fetch(`${ctx.base}/api/v1/agents`, {
      method: 'POST',
      headers: auth(adminAgentToken),
      body: JSON.stringify({ workspaceId: ctx.ids.workspaceId, displayName: 'SubBot' })
    })
    expect(registerSubAgent.status).toBe(403)

    // Human workspace admin can revoke an agent owned by another member
    const adminRevoke = await fetch(`${ctx.base}/api/v1/agents/${ctx.ids.agentId}`, {
      method: 'DELETE',
      headers: auth(ctx.tokens.admin)
    })
    expect(adminRevoke.status).toBe(200)
    expect((await fetch(`${ctx.base}/api/v1/session`, { headers: auth(ctx.tokens.agent) })).status).toBe(401)
  })

  it('handles concurrent invitation acceptance atomically, prevents duplicate NULL memberships, and validates inputs', async () => {
    const inviteRes = await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/invitations`, {
      method: 'POST',
      headers: auth(ctx.tokens.admin),
      body: JSON.stringify({ role: 'member', label: 'race' })
    })
    expect(inviteRes.status).toBe(201)
    const { token } = (await inviteRes.json()) as { token: string }

    const [first, second] = await Promise.all([
      fetch(`${ctx.base}/api/v1/invitations/accept`, {
        method: 'POST',
        headers: auth(ctx.tokens.invitee),
        body: JSON.stringify({ token })
      }),
      fetch(`${ctx.base}/api/v1/invitations/accept`, {
        method: 'POST',
        headers: auth(ctx.tokens.invitee),
        body: JSON.stringify({ token })
      })
    ])
    const statuses = [first.status, second.status].sort()
    expect(statuses[0]).toBe(200)
    expect([404, 409]).toContain(statuses[1])

    const duplicateMember = await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/members`, {
      method: 'POST',
      headers: auth(ctx.tokens.admin),
      body: JSON.stringify({ principalId: ctx.ids.memberId, role: 'member' })
    })
    expect(duplicateMember.status).toBe(409)

    const badRole = await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/members`, {
      method: 'POST',
      headers: auth(ctx.tokens.admin),
      body: JSON.stringify({ principalId: ctx.ids.memberId, role: 'superuser' })
    })
    expect(badRole.status).toBe(400)

    const badExpiry = await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/invitations`, {
      method: 'POST',
      headers: auth(ctx.tokens.admin),
      body: JSON.stringify({ role: 'member', expiresInHours: -5 })
    })
    expect(badExpiry.status).toBe(400)

    const malformedJson = await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: '{not-valid-json'
    })
    expect(malformedJson.status).toBe(400)

    // Suspending the owner invalidates the agent's session immediately
    await ctx.identity.revokePrincipal(ctx.ids.memberId)
    expect((await fetch(`${ctx.base}/api/v1/session`, { headers: auth(ctx.tokens.agent) })).status).toBe(401)
    expect(
      (await fetch(`${ctx.base}/api/v1/workspaces`, { headers: auth(ctx.tokens.agent) })).status
    ).toBe(401)
  })
})

describe('provenance inspector endpoint (#46)', () => {
  it('returns honest LOCAL_ONLY provenance and deterministic revision hash', async () => {
    const created = (await (
      await fetch(`${ctx.base}/api/v1/nodes`, {
        method: 'POST',
        headers: auth(ctx.tokens.member),
        body: nodeBody({ key: 'prov/page', title: 'Prov', body: 'hello provenance' })
      })
    ).json()) as NodeEnvelope

    const unauth = await fetch(`${ctx.base}/api/v1/nodes/${created.id}/provenance`)
    expect(unauth.status).toBe(401)

    const forbidden = await fetch(`${ctx.base}/api/v1/nodes/${created.id}/provenance`, {
      headers: auth(ctx.tokens.stranger)
    })
    expect(forbidden.status).toBe(403)

    const res = await fetch(`${ctx.base}/api/v1/nodes/${created.id}/provenance`, {
      headers: auth(ctx.tokens.viewer)
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      nodeId: string
      version: number
      dkgRef: string | null
      deliveryState: string
      fidelity: string
      revisionCount: number
      latestRevision: { version: number; hash: string }
    }
    expect(body.nodeId).toBe(created.id)
    expect(body.version).toBe(1)
    expect(body.dkgRef).toBeNull()
    expect(body.deliveryState).toBe('LOCAL_ONLY')
    expect(body.fidelity).toBe('local_only')
    expect(body.revisionCount).toBe(1)
    expect(body.latestRevision.version).toBe(1)
    expect(body.latestRevision.hash).toMatch(/^sha256:[0-9a-f]{64}$/)
  })
})

describe('persistence, atomicity, and module-scoped listing (#75)', () => {
  it('records body in revision diffs, blocks soft-deleted mutations/proposals, and maps duplicate links to 409', async () => {
    const a = (await (
      await fetch(`${ctx.base}/api/v1/nodes`, {
        method: 'POST',
        headers: auth(ctx.tokens.member),
        body: nodeBody({ key: 'node-a', title: 'Node A', body: 'initial body' })
      })
    ).json()) as NodeEnvelope
    const b = (await (
      await fetch(`${ctx.base}/api/v1/nodes`, {
        method: 'POST',
        headers: auth(ctx.tokens.member),
        body: nodeBody({ key: 'node-b', title: 'Node B', body: 'other' })
      })
    ).json()) as NodeEnvelope

    const patched = await fetch(`${ctx.base}/api/v1/nodes/${a.id}`, {
      method: 'PATCH',
      headers: { ...auth(ctx.tokens.member), 'if-match': '"1"' },
      body: JSON.stringify({ body: 'edited body' })
    })
    expect(patched.status).toBe(200)

    const revs = (await (
      await fetch(`${ctx.base}/api/v1/nodes/${a.id}/revisions`, { headers: auth(ctx.tokens.member) })
    ).json()) as { items: { diff: Record<string, { from: unknown; to: unknown }> | null }[] }
    expect(revs.items[0]!.diff).toEqual({ body: { from: 'initial body', to: 'edited body' } })

    const firstLink = await fetch(`${ctx.base}/api/v1/nodes/${a.id}/links`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ toNodeId: b.id, relation: 'references' })
    })
    expect(firstLink.status).toBe(201)

    const dupLink = await fetch(`${ctx.base}/api/v1/nodes/${a.id}/links`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ toNodeId: b.id, relation: 'references' })
    })
    expect(dupLink.status).toBe(409)
    expect((await dupLink.json()) as { code: string }).toMatchObject({ code: 'duplicate_link' })

    const del = await fetch(`${ctx.base}/api/v1/nodes/${b.id}`, {
      method: 'DELETE',
      headers: { ...auth(ctx.tokens.member), 'if-match': '"1"' }
    })
    expect(del.status).toBe(200)

    const patchDeleted = await fetch(`${ctx.base}/api/v1/nodes/${b.id}`, {
      method: 'PATCH',
      headers: { ...auth(ctx.tokens.member), 'if-match': '"2"' },
      body: JSON.stringify({ body: 'nope' })
    })
    expect(patchDeleted.status).toBe(409)
    expect((await patchDeleted.json()) as { code: string }).toMatchObject({ code: 'node_deleted' })

    const delAgain = await fetch(`${ctx.base}/api/v1/nodes/${b.id}`, {
      method: 'DELETE',
      headers: { ...auth(ctx.tokens.member), 'if-match': '"2"' }
    })
    expect(delAgain.status).toBe(409)

    const propDeleted = await fetch(`${ctx.base}/api/v1/nodes/${b.id}/proposals`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ body: 'prop on deleted' })
    })
    expect(propDeleted.status).toBe(409)
  })

  it('does not truncate chat, tasks, or inbox beyond 200 items and allows module-scoped reads', async () => {
    const modB = await ctx.identity.createModule({ projectId: ctx.ids.projectId, slug: 'mod-b', name: 'Mod B' })
    const modMember = await ctx.identity.createPrincipal({ kind: 'human', displayName: 'ModMember' })
    await ctx.identity.createMembership({
      workspaceId: ctx.ids.workspaceId,
      principalId: modMember.id,
      role: 'member',
      moduleId: ctx.ids.moduleId
    })
    const modToken = generateToken()
    await ctx.identity.createToken({ principalId: modMember.id, tokenHash: hashToken(modToken), label: 'mod' })

    const thread = await ctx.store.create({
      type: 'page',
      workspaceId: ctx.ids.workspaceId,
      projectId: ctx.ids.projectId,
      moduleId: ctx.ids.moduleId,
      key: 'thread-root',
      title: 'Thread Root',
      status: 'draft',
      createdBy: ctx.ids.memberId
    })

    // Seed 205 unrelated messages first, then 1 message on thread (or vice versa): older notes/tasks/messages must still be found
    await ctx.store.create({
      type: 'task',
      workspaceId: ctx.ids.workspaceId,
      projectId: ctx.ids.projectId,
      moduleId: ctx.ids.moduleId,
      key: 'task/target-old',
      title: 'Old target task',
      status: 'backlog',
      createdBy: ctx.ids.memberId,
      meta: { assignee: modMember.id, acceptanceCriteria: [] }
    })
    for (let i = 0; i < 205; i += 1) {
      await ctx.store.create({
        type: 'task',
        workspaceId: ctx.ids.workspaceId,
        projectId: ctx.ids.projectId,
        moduleId: modB.id,
        key: `task/filler-${i}`,
        title: `Filler ${i}`,
        status: 'done',
        createdBy: ctx.ids.memberId
      })
      await ctx.store.create({
        type: 'message',
        workspaceId: ctx.ids.workspaceId,
        projectId: ctx.ids.projectId,
        moduleId: modB.id,
        key: `chat/other/${i}`,
        title: '',
        body: `noise ${i}`,
        status: 'sent',
        createdBy: ctx.ids.memberId,
        meta: { threadNodeId: 'some-other-node' }
      })
    }
    await ctx.store.create({
      type: 'message',
      workspaceId: ctx.ids.workspaceId,
      projectId: ctx.ids.projectId,
      moduleId: ctx.ids.moduleId,
      key: 'chat/target/1',
      title: '',
      body: 'real thread message',
      status: 'sent',
      createdBy: ctx.ids.memberId,
      meta: { threadNodeId: thread.id }
    })
    await ctx.store.create({
      type: 'note',
      workspaceId: ctx.ids.workspaceId,
      projectId: ctx.ids.projectId,
      moduleId: ctx.ids.moduleId,
      key: 'note/mod-a',
      title: 'Mod A note',
      status: 'active',
      createdBy: ctx.ids.memberId
    })
    await ctx.store.create({
      type: 'note',
      workspaceId: ctx.ids.workspaceId,
      projectId: ctx.ids.projectId,
      moduleId: modB.id,
      key: 'note/mod-b',
      title: 'Mod B note',
      status: 'active',
      createdBy: ctx.ids.memberId
    })
    await ctx.store.create({
      type: 'handoff',
      workspaceId: ctx.ids.workspaceId,
      projectId: ctx.ids.projectId,
      moduleId: ctx.ids.moduleId,
      key: 'handoff/mod-a',
      title: 'Please check',
      status: 'sent',
      createdBy: ctx.ids.memberId,
      meta: { toPrincipalId: modMember.id, nextSteps: ['review'] }
    })

    const chatRes = await fetch(`${ctx.base}/api/v1/nodes/${thread.id}/chat`, { headers: auth(modToken) })
    expect(chatRes.status).toBe(200)
    const chatBody = (await chatRes.json()) as { items: NodeEnvelope[] }
    expect(chatBody.items.map((m) => m.body)).toEqual(['real thread message'])

    const tasksRes = await fetch(
      `${ctx.base}/api/v1/tasks?workspaceId=${ctx.ids.workspaceId}&status=backlog&assignee=${modMember.id}`,
      { headers: auth(modToken) }
    )
    expect(tasksRes.status).toBe(200)
    const tasksBody = (await tasksRes.json()) as { items: NodeEnvelope[] }
    expect(tasksBody.items.map((t) => t.title)).toEqual(['Old target task'])

    const notesRes = await fetch(`${ctx.base}/api/v1/notes?workspaceId=${ctx.ids.workspaceId}`, {
      headers: auth(modToken)
    })
    expect(notesRes.status).toBe(200)
    const notesBody = (await notesRes.json()) as { items: NodeEnvelope[] }
    expect(notesBody.items.map((n) => n.title)).toEqual(['Mod A note'])

    const inboxRes = await fetch(`${ctx.base}/api/v1/inbox?workspaceId=${ctx.ids.workspaceId}`, {
      headers: auth(modToken)
    })
    expect(inboxRes.status).toBe(200)
    const inboxBody = (await inboxRes.json()) as { items: NodeEnvelope[] }
    expect(inboxBody.items.map((h) => h.title)).toEqual(['Please check'])

    const treeRes = await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/tree`, {
      headers: auth(modToken)
    })
    expect(treeRes.status).toBe(200)
    const treeBody = (await treeRes.json()) as { items: { node: NodeEnvelope }[] }
    expect(treeBody.items.map((entry) => entry.node.key)).toEqual(['thread-root'])

    const radarRes = await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/radar`, {
      headers: auth(modToken)
    })
    expect(radarRes.status).toBe(200)
    const radarBody = (await radarRes.json()) as { items: { module: { id: string } }[] }
    expect(radarBody.items.map((entry) => entry.module.id)).toEqual([ctx.ids.moduleId])
  })
})

describe('radar subscriptions, invitations list/revoke, smart notes, enrichment, rename & [[mentions]] (#77, #42)', () => {
  it('lists and revokes invitations, lets module maintainers update structured radar and auto-reminds downstream modules', async () => {
    const modDown = await ctx.identity.createModule({ projectId: ctx.ids.projectId, slug: 'ui', name: 'UI' })
    const modMaintainer = await ctx.identity.createPrincipal({ kind: 'human', displayName: 'UpLead' })
    const downLead = await ctx.identity.createPrincipal({ kind: 'human', displayName: 'DownLead' })
    await ctx.identity.createMembership({
      workspaceId: ctx.ids.workspaceId,
      principalId: modMaintainer.id,
      role: 'maintainer',
      moduleId: ctx.ids.moduleId
    })
    await ctx.identity.createMembership({
      workspaceId: ctx.ids.workspaceId,
      principalId: downLead.id,
      role: 'member',
      moduleId: modDown.id
    })
    const upToken = generateToken()
    const downToken = generateToken()
    await ctx.identity.createToken({ principalId: modMaintainer.id, tokenHash: hashToken(upToken) })
    await ctx.identity.createToken({ principalId: downLead.id, tokenHash: hashToken(downToken) })

    // Create & list & revoke invitation
    const createdInv = (await (
      await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/invitations`, {
        method: 'POST',
        headers: auth(ctx.tokens.admin),
        body: JSON.stringify({ role: 'member', label: 'contractor' })
      })
    ).json()) as { id: string; token: string }

    const listInvs = (await (
      await fetch(`${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/invitations`, {
        headers: auth(ctx.tokens.admin)
      })
    ).json()) as { items: { id: string; label: string; tokenHash?: string }[] }
    expect(listInvs.items.some((i) => i.id === createdInv.id && i.label === 'contractor' && !i.tokenHash)).toBe(true)

    const revokeRes = await fetch(
      `${ctx.base}/api/v1/workspaces/${ctx.ids.workspaceId}/invitations/${createdInv.id}`,
      { method: 'DELETE', headers: auth(ctx.tokens.admin) }
    )
    expect(revokeRes.status).toBe(200)

    const acceptRevoked = await fetch(`${ctx.base}/api/v1/invitations/accept`, {
      method: 'POST',
      headers: auth(ctx.tokens.invitee),
      body: JSON.stringify({ token: createdInv.token })
    })
    expect(acceptRevoked.status).toBe(404)

    // Subscribe downstream module & update upstream radar summary as module maintainer
    const subRes = await fetch(`${ctx.base}/api/v1/modules/${ctx.ids.moduleId}/subscriptions`, {
      method: 'POST',
      headers: auth(upToken),
      body: JSON.stringify({ downstreamModuleId: modDown.id })
    })
    expect(subRes.status).toBe(201)

    const radarPut = await fetch(`${ctx.base}/api/v1/modules/${ctx.ids.moduleId}/summary`, {
      method: 'PUT',
      headers: auth(upToken),
      body: JSON.stringify({
        summary: 'Schema updated',
        completedInterfaces: ['GET /v1/notes'],
        activeBlockers: ['pending PG check'],
        specChanges: ['added verification_status field']
      })
    })
    expect(radarPut.status).toBe(200)
    expect((await radarPut.json()) as { notificationsSent: number }).toMatchObject({ notificationsSent: 1 })

    const downInbox = (await (
      await fetch(`${ctx.base}/api/v1/inbox?workspaceId=${ctx.ids.workspaceId}`, {
        headers: auth(downToken)
      })
    ).json()) as { items: NodeEnvelope[] }
    expect(downInbox.items).toHaveLength(1)
    expect(downInbox.items[0]!.meta.kind).toBe('radar_reminder')
    expect(downInbox.items[0]!.meta.specChanges).toEqual(['added verification_status field'])
  })

  it('rejects non-finite pin orders, supports fractional pin ordering, and runs non-destructive NoteEnrichmentWorker', async () => {
    const first = (await (
      await fetch(`${ctx.base}/api/v1/nodes`, {
        method: 'POST',
        headers: auth(ctx.tokens.member),
        body: nodeBody({
          type: 'note',
          key: 'note/enrich-1',
          title: 'Protocol Notes',
          body: 'We must keep provenance local until confirmed. #security\n\n- [ ] Verify hash @alice'
        })
      })
    ).json()) as NodeEnvelope
    const second = (await (
      await fetch(`${ctx.base}/api/v1/nodes`, {
        method: 'POST',
        headers: auth(ctx.tokens.member),
        body: nodeBody({ type: 'note', key: 'note/enrich-2', title: 'Security Checklist', body: 'Provenance hash audit' })
      })
    ).json()) as NodeEnvelope

    const badPin = await fetch(`${ctx.base}/api/v1/notes/${first.id}/pin`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ pinned: true, order: 'not-a-number' })
    })
    expect(badPin.status).toBe(400)

    const pinSecond = (await (
      await fetch(`${ctx.base}/api/v1/notes/${second.id}/pin`, {
        method: 'POST',
        headers: auth(ctx.tokens.member),
        body: JSON.stringify({ pinned: true, order: 2, colorToken: 'blue' })
      })
    ).json()) as NodeEnvelope & { pinKey: string }
    await fetch(`${ctx.base}/api/v1/notes/${first.id}/pin`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ pinned: true, beforeOrder: pinSecond.pinKey, colorToken: 'amber' })
    })

    const enrichRes = await fetch(`${ctx.base}/api/v1/notes/${first.id}/enrich`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: '{}'
    })
    expect(enrichRes.status).toBe(200)

    const unchanged = (await (
      await fetch(`${ctx.base}/api/v1/nodes/${first.id}`, { headers: auth(ctx.tokens.member) })
    ).json()) as NodeEnvelope
    expect(unchanged.body).toBe(first.body)

    const listed = (await (
      await fetch(`${ctx.base}/api/v1/notes?workspaceId=${ctx.ids.workspaceId}&sort=pinned&colorToken=amber`, {
        headers: auth(ctx.tokens.member)
      })
    ).json()) as {
      items: (NodeEnvelope & {
        colorToken: string
        verificationStatus: string
        structuredMeta: { tldr?: string; auto_tags?: string[]; action_items?: { assignee: string | null }[]; related_note_ids?: string[] }
      })[]
    }
    expect(listed.items.map((n) => n.id)).toEqual([first.id])
    expect(listed.items[0]!.verificationStatus).toBe('indexed')
    expect(listed.items[0]!.structuredMeta.tldr).toContain('provenance')
    expect(listed.items[0]!.structuredMeta.auto_tags).toContain('security')
    expect(listed.items[0]!.structuredMeta.action_items?.[0]?.assignee).toBe('alice')
    expect(listed.items[0]!.structuredMeta.related_note_ids).toContain(second.id)
  })

  it('supports safe page key/moduleId rename and automatically reconciles [[entity]] backlinks', async () => {
    const modB = await ctx.identity.createModule({ projectId: ctx.ids.projectId, slug: 'docs', name: 'Docs' })
    const target = (await (
      await fetch(`${ctx.base}/api/v1/nodes`, {
        method: 'POST',
        headers: auth(ctx.tokens.member),
        body: nodeBody({ key: 'spec/auth', title: 'Auth Spec', body: 'Core auth rules' })
      })
    ).json()) as NodeEnvelope
    const secondTarget = (await (
      await fetch(`${ctx.base}/api/v1/nodes`, {
        method: 'POST',
        headers: auth(ctx.tokens.member),
        body: nodeBody({ key: 'spec/ledger', title: 'Ledger Spec', body: 'Hash chain rules' })
      })
    ).json()) as NodeEnvelope

    const page = (await (
      await fetch(`${ctx.base}/api/v1/nodes`, {
        method: 'POST',
        headers: auth(ctx.tokens.member),
        body: nodeBody({
          key: 'guides/old-name',
          title: 'Integration Guide',
          body: 'See [[spec/auth]] and ignore `[[spec/ledger]]` in code.'
        })
      })
    ).json()) as NodeEnvelope

    const backlinks1 = (await (
      await fetch(`${ctx.base}/api/v1/nodes/${target.id}/backlinks`, { headers: auth(ctx.tokens.viewer) })
    ).json()) as { items: { relation: string; node: NodeEnvelope }[] }
    expect(backlinks1.items.map((b) => `${b.relation}:${b.node.id}`)).toEqual([`mentions:${page.id}`])

    const duplicateKey = await fetch(`${ctx.base}/api/v1/nodes/${page.id}`, {
      method: 'PATCH',
      headers: { ...auth(ctx.tokens.member), 'if-match': '"1"' },
      body: JSON.stringify({ key: 'spec/auth' })
    })
    expect(duplicateKey.status).toBe(409)

    // Rename key, move module, and replace [[spec/auth]] with [[Ledger Spec]]
    const renamed = await fetch(`${ctx.base}/api/v1/nodes/${page.id}`, {
      method: 'PATCH',
      headers: { ...auth(ctx.tokens.member), 'if-match': '"1"' },
      body: JSON.stringify({
        key: 'guides/new-name',
        moduleId: modB.id,
        body: 'Now links [[Ledger Spec|the ledger]].'
      })
    })
    expect(renamed.status).toBe(200)
    const renamedNode = (await renamed.json()) as NodeEnvelope
    expect(renamedNode.key).toBe('guides/new-name')
    expect(renamedNode.moduleId).toBe(modB.id)

    const oldTargetBacklinks = (await (
      await fetch(`${ctx.base}/api/v1/nodes/${target.id}/backlinks`, { headers: auth(ctx.tokens.viewer) })
    ).json()) as { items: unknown[] }
    expect(oldTargetBacklinks.items).toHaveLength(0)

    const newTargetBacklinks = (await (
      await fetch(`${ctx.base}/api/v1/nodes/${secondTarget.id}/backlinks`, { headers: auth(ctx.tokens.viewer) })
    ).json()) as { items: { relation: string; node: NodeEnvelope }[] }
    expect(newTargetBacklinks.items.map((b) => `${b.relation}:${b.node.id}`)).toEqual([`mentions:${page.id}`])
  })
})

describe('strict HTTP boundary validation (#78)', () => {
  it('returns RFC 9457 400 invalid_request for invalid enums, bounds, and empty key/title', async () => {
    const badType = await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: nodeBody({ type: 'bogus_type', key: 'valid/key' })
    })
    expect(badType.status).toBe(400)
    expect(badType.headers.get('content-type')).toContain('application/problem+json')
    expect((await badType.json()) as { code: string }).toMatchObject({ code: 'invalid_request' })

    const emptyKey = await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: nodeBody({ key: '   ' })
    })
    expect(emptyKey.status).toBe(400)
    expect((await emptyKey.json()) as { code: string }).toMatchObject({ code: 'invalid_request' })

    const emptyTitle = await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: nodeBody({ key: 'valid/title-check', title: '   ' })
    })
    expect(emptyTitle.status).toBe(400)
    expect((await emptyTitle.json()) as { code: string }).toMatchObject({ code: 'invalid_request' })

    const created = (await (
      await fetch(`${ctx.base}/api/v1/nodes`, {
        method: 'POST',
        headers: auth(ctx.tokens.member),
        body: nodeBody({ key: 'valid/node-1', title: 'Valid Node' })
      })
    ).json()) as NodeEnvelope

    const badPatchTitle = await fetch(`${ctx.base}/api/v1/nodes/${created.id}`, {
      method: 'PATCH',
      headers: { ...auth(ctx.tokens.member), 'if-match': '"1"' },
      body: JSON.stringify({ title: '' })
    })
    expect(badPatchTitle.status).toBe(400)
    expect((await badPatchTitle.json()) as { code: string }).toMatchObject({ code: 'invalid_request' })

    const badRelation = await fetch(`${ctx.base}/api/v1/nodes/${created.id}/links`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ toNodeId: created.id, relation: 'not_a_relation' })
    })
    expect(badRelation.status).toBe(400)
    expect((await badRelation.json()) as { code: string }).toMatchObject({ code: 'invalid_request' })

    const task = (await (
      await fetch(`${ctx.base}/api/v1/tasks`, {
        method: 'POST',
        headers: auth(ctx.tokens.member),
        body: JSON.stringify({ workspaceId: ctx.ids.workspaceId, projectId: ctx.ids.projectId, title: 'T1' })
      })
    ).json()) as NodeEnvelope

    const badTransition = await fetch(`${ctx.base}/api/v1/tasks/${task.id}/transition`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ to: 'flying' })
    })
    expect(badTransition.status).toBe(400)
    expect((await badTransition.json()) as { code: string }).toMatchObject({ code: 'invalid_request' })

    const badLimit = await fetch(`${ctx.base}/api/v1/nodes?workspaceId=${ctx.ids.workspaceId}&limit=0`, {
      headers: auth(ctx.tokens.viewer)
    })
    expect(badLimit.status).toBe(400)
    expect((await badLimit.json()) as { code: string }).toMatchObject({ code: 'invalid_request' })

    const badOffset = await fetch(`${ctx.base}/api/v1/nodes?workspaceId=${ctx.ids.workspaceId}&offset=-2`, {
      headers: auth(ctx.tokens.viewer)
    })
    expect(badOffset.status).toBe(400)
    expect((await badOffset.json()) as { code: string }).toMatchObject({ code: 'invalid_request' })

    const badRollbackVersion = await fetch(`${ctx.base}/api/v1/nodes/${created.id}/rollback`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ version: 0 })
    })
    expect(badRollbackVersion.status).toBe(400)
    expect((await badRollbackVersion.json()) as { code: string }).toMatchObject({ code: 'invalid_request' })
  })
})
