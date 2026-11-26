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
  type IdentityStore,
  type NodeStore
} from '@opendkg/db'
import { generateToken, hashToken } from '@opendkg/identity'
import type { NodeEnvelope } from '@opendkg/shared'
import { PresenceTracker } from '../src/presence.js'
import { createApiServer } from '../src/server.js'
import { attachWebSocket, createEventBus } from '../src/ws.js'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

async function setupServer() {
  const handle: DbHandle = openSqliteDatabase(':memory:')
  await migrate(handle)
  const store: NodeStore = createNodeStore(handle)
  const identity: IdentityStore = createIdentityStore(handle)
  const teams = createTeamStore(handle)
  const proposals = createProposalStore(handle)
  const tasks = createTaskStore(handle)
  const github = createGithubStore(handle)
  const ledger = createLedgerStore(handle)
  const notes = createNoteStore(handle)
  const presence = new PresenceTracker()
  const bus = createEventBus()

  const workspace = await identity.createWorkspace({ slug: 'team', name: 'Team' })
  const project = await identity.createProject({ workspaceId: workspace.id, slug: 'core', name: 'Core' })
  const moduleA = await identity.createModule({ projectId: project.id, slug: 'mod-a', name: 'Module A' })
  const moduleB = await identity.createModule({ projectId: project.id, slug: 'mod-b', name: 'Module B' })

  const admin = await identity.createPrincipal({ kind: 'human', displayName: 'Admin' })
  const member = await identity.createPrincipal({ kind: 'human', displayName: 'Member' })
  const viewer = await identity.createPrincipal({ kind: 'human', displayName: 'Viewer' })
  const modAMember = await identity.createPrincipal({ kind: 'human', displayName: 'ModAMember' })
  const modBMember = await identity.createPrincipal({ kind: 'human', displayName: 'ModBMember' })
  const stranger = await identity.createPrincipal({ kind: 'human', displayName: 'Stranger' })

  const agentComment = await identity.createPrincipal({
    kind: 'agent',
    displayName: 'AgentComment',
    ownerPrincipalId: admin.id,
    capabilities: ['github.comment', 'task.transition']
  })
  const agentNoCaps = await identity.createPrincipal({
    kind: 'agent',
    displayName: 'AgentNoCaps',
    ownerPrincipalId: member.id,
    capabilities: []
  })
  const agentFull = await identity.createPrincipal({
    kind: 'agent',
    displayName: 'AgentFull',
    ownerPrincipalId: admin.id,
    capabilities: ['github.comment', 'github.open_pr']
  })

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
  await identity.createMembership({ workspaceId: workspace.id, principalId: agentComment.id, role: 'member' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: agentNoCaps.id, role: 'member' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: agentFull.id, role: 'member' })

  const principalMap = {
    admin,
    member,
    viewer,
    modAMember,
    modBMember,
    stranger,
    agentComment,
    agentNoCaps,
    agentFull
  }
  const tokens = {} as Record<keyof typeof principalMap, string>
  for (const [name, p] of Object.entries(principalMap)) {
    const token = generateToken()
    await identity.createToken({ principalId: p.id, tokenHash: hashToken(token), label: name })
    tokens[name as keyof typeof principalMap] = token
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
    presence,
    bus
  })
  const ws = attachWebSocket({ server, store, identity, bus })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  cleanups.push(async () => {
    await ws.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    handle.raw.close()
  })

  return {
    base: `http://127.0.0.1:${port}`,
    store,
    workspaceId: workspace.id,
    projectId: project.id,
    moduleAId: moduleA.id,
    moduleBId: moduleB.id,
    ids: {
      admin: admin.id,
      member: member.id,
      viewer: viewer.id,
      modAMember: modAMember.id,
      modBMember: modBMember.id,
      stranger: stranger.id,
      agentComment: agentComment.id,
      agentNoCaps: agentNoCaps.id,
      agentFull: agentFull.id
    },
    tokens
  }
}

const auth = (token: string) => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json'
})

describe('#43 sub-task delegation, capability intersection, and assistance handoffs', () => {
  it('delegates subtasks, enforces membership & zero privilege escalation, and lists subtasks with per-node RBAC', async () => {
    const ctx = await setupServer()

    const parent = (await (
      await fetch(`${ctx.base}/api/v1/tasks`, {
        method: 'POST',
        headers: auth(ctx.tokens.admin),
        body: JSON.stringify({
          workspaceId: ctx.workspaceId,
          projectId: ctx.projectId,
          moduleId: ctx.moduleAId,
          title: 'Parent Epic',
          acceptanceCriteria: ['Ship feature']
        })
      })
    ).json()) as NodeEnvelope

    // Unauthenticated rejected
    const unauth = await fetch(`${ctx.base}/api/v1/tasks/${parent.id}/delegate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Subtask' })
    })
    expect(unauth.status).toBe(401)

    // Viewer lacks write RBAC
    const viewerRes = await fetch(`${ctx.base}/api/v1/tasks/${parent.id}/delegate`, {
      method: 'POST',
      headers: auth(ctx.tokens.viewer),
      body: JSON.stringify({ title: 'Subtask' })
    })
    expect(viewerRes.status).toBe(403)

    // Unknown assignee rejected with 404
    const unknownAssignee = await fetch(`${ctx.base}/api/v1/tasks/${parent.id}/delegate`, {
      method: 'POST',
      headers: auth(ctx.tokens.admin),
      body: JSON.stringify({ title: 'Subtask', assignee: 'prn_missing' })
    })
    expect(unknownAssignee.status).toBe(404)

    // Assignee without membership covering moduleA rejected with 403
    const wrongScope = await fetch(`${ctx.base}/api/v1/tasks/${parent.id}/delegate`, {
      method: 'POST',
      headers: auth(ctx.tokens.admin),
      body: JSON.stringify({ title: 'Subtask', assignee: ctx.ids.modBMember })
    })
    expect(wrongScope.status).toBe(403)

    // Agent caller requesting capability it does not have -> 403 privilege_escalation_denied
    const callerEsc = await fetch(`${ctx.base}/api/v1/tasks/${parent.id}/delegate`, {
      method: 'POST',
      headers: auth(ctx.tokens.agentComment),
      body: JSON.stringify({
        title: 'Escalate PR',
        assignee: ctx.ids.agentFull,
        delegatedCapabilities: ['github.open_pr']
      })
    })
    expect(callerEsc.status).toBe(403)
    expect((await callerEsc.json()) as { code: string }).toMatchObject({
      code: 'privilege_escalation_denied'
    })

    // Human caller requesting capability target agent does not have -> 403 privilege_escalation_denied
    const targetEsc = await fetch(`${ctx.base}/api/v1/tasks/${parent.id}/delegate`, {
      method: 'POST',
      headers: auth(ctx.tokens.admin),
      body: JSON.stringify({
        title: 'Escalate Target',
        assignee: ctx.ids.agentNoCaps,
        delegatedCapabilities: ['github.comment']
      })
    })
    expect(targetEsc.status).toBe(403)
    expect((await targetEsc.json()) as { code: string }).toMatchObject({
      code: 'privilege_escalation_denied'
    })

    // Agent caller omitting delegatedCapabilities -> clean intersection of caller & target capabilities
    const intersectedRes = await fetch(`${ctx.base}/api/v1/tasks/${parent.id}/delegate`, {
      method: 'POST',
      headers: auth(ctx.tokens.agentComment),
      body: JSON.stringify({
        title: 'Comment on PR',
        acceptanceCriteria: ['Post review summary'],
        assignee: ctx.ids.agentFull
      })
    })
    expect(intersectedRes.status).toBe(201)
    const child = (await intersectedRes.json()) as NodeEnvelope
    expect(child.status).toBe('assigned')
    expect(child.meta).toMatchObject({
      parentTaskId: parent.id,
      delegatedBy: ctx.ids.agentComment,
      assignee: ctx.ids.agentFull,
      delegatedCapabilities: ['github.comment'],
      acceptanceCriteria: ['Post review summary'],
      artifacts: []
    })

    // Parent link created: child -> parent ('parent')
    const linksRes = (await (
      await fetch(`${ctx.base}/api/v1/nodes/${child.id}/links`, {
        headers: auth(ctx.tokens.viewer)
      })
    ).json()) as { outgoing: { toNodeId: string; relation: string }[] }
    expect(linksRes.outgoing).toEqual(
      expect.arrayContaining([expect.objectContaining({ toNodeId: parent.id, relation: 'parent' })])
    )

    // Ledger recorded task.delegated event
    const ledgerRes = (await (
      await fetch(`${ctx.base}/api/v1/ledger?workspaceId=${ctx.workspaceId}&type=task.delegated`, {
        headers: auth(ctx.tokens.admin)
      })
    ).json()) as { items: { nodeId: string; payload: { parentTaskId: string; childTaskId: string } }[] }
    expect(ledgerRes.items).toHaveLength(1)
    expect(ledgerRes.items[0]!.payload).toMatchObject({
      parentTaskId: parent.id,
      childTaskId: child.id
    })

    // Create another child task in moduleB linked to parent to verify per-node read RBAC on /subtasks
    const hiddenChild = await ctx.store.create({
      type: 'task',
      workspaceId: ctx.workspaceId,
      projectId: ctx.projectId,
      moduleId: ctx.moduleBId,
      key: 'task/hidden-subtask',
      title: 'Module B Subtask',
      status: 'backlog',
      createdBy: ctx.ids.admin,
      meta: { parentTaskId: parent.id, artifacts: [] }
    })
    await ctx.store.link({
      fromNodeId: hiddenChild.id,
      toNodeId: parent.id,
      relation: 'parent',
      createdBy: ctx.ids.admin
    })

    // Admin sees both subtasks; module-A scoped member sees only module-A subtask
    const adminSubs = (await (
      await fetch(`${ctx.base}/api/v1/tasks/${parent.id}/subtasks`, {
        headers: auth(ctx.tokens.admin)
      })
    ).json()) as { items: NodeEnvelope[] }
    expect(adminSubs.items.map((n) => n.id)).toEqual(expect.arrayContaining([child.id, hiddenChild.id]))

    const modASubs = (await (
      await fetch(`${ctx.base}/api/v1/tasks/${parent.id}/subtasks`, {
        headers: auth(ctx.tokens.modAMember)
      })
    ).json()) as { items: NodeEnvelope[] }
    expect(modASubs.items.map((n) => n.id)).toEqual([child.id])
  })

  it('transitions in_progress task to needs_assistance and creates linked handoff after pre-validation', async () => {
    const ctx = await setupServer()

    const task = (await (
      await fetch(`${ctx.base}/api/v1/tasks`, {
        method: 'POST',
        headers: auth(ctx.tokens.member),
        body: JSON.stringify({
          workspaceId: ctx.workspaceId,
          projectId: ctx.projectId,
          moduleId: ctx.moduleAId,
          title: 'Investigate flaky WS test'
        })
      })
    ).json()) as NodeEnvelope

    // Cannot request assistance before claiming (not in_progress / no lease)
    const noLeaseRes = await fetch(`${ctx.base}/api/v1/tasks/${task.id}/assistance`, {
      method: 'POST',
      headers: auth(ctx.tokens.agentComment),
      body: JSON.stringify({
        toPrincipalId: ctx.ids.admin,
        summary: 'Need help',
        blockers: ['Missing lease']
      })
    })
    expect(noLeaseRes.status).toBe(409)
    expect((await noLeaseRes.json()) as { code: string }).toMatchObject({ code: 'lease_required' })

    // Agent claims task -> moves to in_progress under agentComment lease
    const claimRes = await fetch(`${ctx.base}/api/v1/tasks/${task.id}/claim`, {
      method: 'POST',
      headers: auth(ctx.tokens.agentComment),
      body: JSON.stringify({})
    })
    expect(claimRes.status).toBe(200)

    // Non-lease-holder cannot request assistance
    const wrongHolder = await fetch(`${ctx.base}/api/v1/tasks/${task.id}/assistance`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({
        toPrincipalId: ctx.ids.admin,
        summary: 'Not my lease',
        blockers: ['Auth']
      })
    })
    expect(wrongHolder.status).toBe(409)

    // Incomplete handoff (missing blockers & nextSteps) fails validation BEFORE mutating task status
    const incompleteRes = await fetch(`${ctx.base}/api/v1/tasks/${task.id}/assistance`, {
      method: 'POST',
      headers: auth(ctx.tokens.agentComment),
      body: JSON.stringify({
        toPrincipalId: ctx.ids.admin,
        summary: 'Incomplete request'
      })
    })
    expect(incompleteRes.status).toBe(400)
    expect((await incompleteRes.json()) as { code: string }).toMatchObject({ code: 'work_required' })

    const stillInProgress = (await (
      await fetch(`${ctx.base}/api/v1/nodes/${task.id}`, {
        headers: auth(ctx.tokens.viewer)
      })
    ).json()) as NodeEnvelope
    expect(stillInProgress.status).toBe('in_progress')

    // Valid assistance request transitions task and creates linked handoff
    const okRes = await fetch(`${ctx.base}/api/v1/tasks/${task.id}/assistance`, {
      method: 'POST',
      headers: auth(ctx.tokens.agentComment),
      body: JSON.stringify({
        toPrincipalId: ctx.ids.admin,
        summary: 'Need admin review on WS auth policy',
        blockers: ['Token scope unclear'],
        nextSteps: ['Confirm moduleId check']
      })
    })
    expect(okRes.status).toBe(201)
    const okBody = (await okRes.json()) as { task: NodeEnvelope; handoff: NodeEnvelope }
    expect(okBody.task.status).toBe('needs_assistance')
    expect(okBody.handoff.type).toBe('handoff')
    expect(okBody.handoff.status).toBe('sent')
    expect(okBody.handoff.meta).toMatchObject({
      toPrincipalId: ctx.ids.admin,
      fromPrincipalId: ctx.ids.agentComment,
      taskId: task.id,
      blockers: ['Token scope unclear'],
      nextSteps: ['Confirm moduleId check']
    })

    // Handoff links to task with 'references'
    const handoffLinks = (await (
      await fetch(`${ctx.base}/api/v1/nodes/${okBody.handoff.id}/links`, {
        headers: auth(ctx.tokens.viewer)
      })
    ).json()) as { outgoing: { toNodeId: string; relation: string }[] }
    expect(handoffLinks.outgoing).toEqual(
      expect.arrayContaining([expect.objectContaining({ toNodeId: task.id, relation: 'references' })])
    )
  })
})
