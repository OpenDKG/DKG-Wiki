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
  type LedgerStore,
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
  identity: IdentityStore
  ledger: LedgerStore
  workspaceId: string
  otherWorkspaceId: string
  projectId: string
  moduleAId: string
  moduleBId: string
  tokens: {
    admin: string
    member: string
    viewer: string
    modAMember: string
    agent: string
  }
  close: () => Promise<void>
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
  const otherWorkspace = await identity.createWorkspace({ slug: 'other', name: 'Other' })
  const project = await identity.createProject({ workspaceId: workspace.id, slug: 'core', name: 'Core' })
  const moduleA = await identity.createModule({ projectId: project.id, slug: 'mod-a', name: 'Module A' })
  const moduleB = await identity.createModule({ projectId: project.id, slug: 'mod-b', name: 'Module B' })

  const admin = await identity.createPrincipal({ kind: 'human', displayName: 'Admin' })
  const member = await identity.createPrincipal({ kind: 'human', displayName: 'Member' })
  const viewer = await identity.createPrincipal({ kind: 'human', displayName: 'Viewer' })
  const modAMember = await identity.createPrincipal({ kind: 'human', displayName: 'ModAMember' })
  const agent = await identity.createPrincipal({
    kind: 'agent',
    displayName: 'Agent',
    ownerPrincipalId: member.id,
    capabilities: []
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
  await identity.createMembership({ workspaceId: workspace.id, principalId: agent.id, role: 'member' })

  const tokens = {} as TestContext['tokens']
  for (const [name, p] of Object.entries({ admin, member, viewer, modAMember, agent })) {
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

  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    handle.raw.close()
  }
  cleanups.push(close)

  return {
    base: `http://127.0.0.1:${port}`,
    handle,
    store,
    identity,
    ledger,
    workspaceId: workspace.id,
    otherWorkspaceId: otherWorkspace.id,
    projectId: project.id,
    moduleAId: moduleA.id,
    moduleBId: moduleB.id,
    tokens,
    close
  }
}

const auth = (token: string) => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json'
})

async function createAndUpdateNode(
  ctx: TestContext,
  token: string,
  opts: { type?: 'page' | 'decision' | 'note'; moduleId?: string; key: string; status: string; titleV1: string; bodyV1: string; titleV2: string; bodyV2: string }
): Promise<NodeEnvelope> {
  const created = (await (
    await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(token),
      body: JSON.stringify({
        type: opts.type ?? 'page',
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        moduleId: opts.moduleId ?? ctx.moduleAId,
        key: opts.key,
        title: opts.titleV1,
        body: opts.bodyV1,
        status: opts.status
      })
    })
  ).json()) as NodeEnvelope

  const updated = (await (
    await fetch(`${ctx.base}/api/v1/nodes/${created.id}`, {
      method: 'PATCH',
      headers: { ...auth(token), 'if-match': `"${created.version}"` },
      body: JSON.stringify({ title: opts.titleV2, body: opts.bodyV2 })
    })
  ).json()) as NodeEnvelope

  return updated
}

describe('#45 grouped multi-node rollback', () => {
  it('rolls back multiple nodes atomically, records node.reverted + ledger.rollback_group, and keeps hash chain valid', async () => {
    const ctx = await startTestServer()

    const nodeA = await createAndUpdateNode(ctx, ctx.tokens.member, {
      key: 'doc/a',
      status: 'draft',
      titleV1: 'Doc A v1',
      bodyV1: 'Original A',
      titleV2: 'Doc A v2',
      bodyV2: 'Changed A'
    })
    const nodeB = await createAndUpdateNode(ctx, ctx.tokens.member, {
      key: 'doc/b',
      status: 'draft',
      titleV1: 'Doc B v1',
      bodyV1: 'Original B',
      titleV2: 'Doc B v2',
      bodyV2: 'Changed B'
    })

    const res = await fetch(`${ctx.base}/api/v1/ledger/rollback-group`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({
        workspaceId: ctx.workspaceId,
        reason: 'Revert bad batch',
        targets: [
          { nodeId: nodeA.id, version: 1 },
          { nodeId: nodeB.id, version: 1 }
        ]
      })
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      rollbackGroupId: string
      reason: string | null
      items: NodeEnvelope[]
    }

    expect(typeof body.rollbackGroupId).toBe('string')
    expect(body.rollbackGroupId.length).toBeGreaterThan(0)
    expect(body.reason).toBe('Revert bad batch')
    expect(body.items).toHaveLength(2)

    expect(body.items[0]).toMatchObject({
      id: nodeA.id,
      title: 'Doc A v1',
      body: 'Original A',
      version: 3
    })
    expect(body.items[0]!.meta.lastRollbackGroupId).toBe(body.rollbackGroupId)

    expect(body.items[1]).toMatchObject({
      id: nodeB.id,
      title: 'Doc B v1',
      body: 'Original B',
      version: 3
    })
    expect(body.items[1]!.meta.lastRollbackGroupId).toBe(body.rollbackGroupId)

    // New revisions were appended rather than overwriting history
    expect(await ctx.store.revisions(nodeA.id)).toHaveLength(3)
    expect(await ctx.store.revisions(nodeB.id)).toHaveLength(3)

    // Verify node.reverted + ledger.rollback_group ledger events
    const revertedEvents = await ctx.ledger.events({
      workspaceId: ctx.workspaceId,
      type: 'node.reverted'
    })
    expect(revertedEvents).toHaveLength(2)

    const groupEvents = await ctx.ledger.events({
      workspaceId: ctx.workspaceId,
      type: 'ledger.rollback_group'
    })
    expect(groupEvents).toHaveLength(1)
    expect(groupEvents[0]!.nodeId).toBeNull()
    expect(groupEvents[0]!.payload).toMatchObject({
      rollbackGroupId: body.rollbackGroupId,
      reason: 'Revert bad batch',
      targets: [
        { nodeId: nodeA.id, fromVersion: 2, restoredToVersion: 1, newVersion: 3 },
        { nodeId: nodeB.id, fromVersion: 2, restoredToVersion: 1, newVersion: 3 }
      ]
    })

    // Hash chain remains valid after grouped rollback
    const chain = await ctx.ledger.verifyChain(ctx.workspaceId)
    expect(chain.valid).toBe(true)
    expect(chain.checkedCount).toBe(7)
  })

  it('aborts entire grouped rollback before mutating any node when pre-validation fails', async () => {
    const ctx = await startTestServer()

    const draftNote = await createAndUpdateNode(ctx, ctx.tokens.member, {
      type: 'note',
      moduleId: ctx.moduleAId,
      key: 'note/safe',
      status: 'active',
      titleV1: 'Note v1',
      bodyV1: 'Safe v1',
      titleV2: 'Note v2',
      bodyV2: 'Safe v2'
    })

    const publishedPage = await createAndUpdateNode(ctx, ctx.tokens.admin, {
      type: 'page',
      moduleId: ctx.moduleBId,
      key: 'page/published',
      status: 'published',
      titleV1: 'Pub v1',
      bodyV1: 'Pub body v1',
      titleV2: 'Pub v2',
      bodyV2: 'Pub body v2'
    })

    // 1. Unauthenticated -> 401
    const unauth = await fetch(`${ctx.base}/api/v1/ledger/rollback-group`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: ctx.workspaceId,
        targets: [{ nodeId: draftNote.id, version: 1 }]
      })
    })
    expect(unauth.status).toBe(401)

    // 2. Duplicate nodeId -> 400 duplicate_node_id
    const dup = await fetch(`${ctx.base}/api/v1/ledger/rollback-group`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({
        workspaceId: ctx.workspaceId,
        targets: [
          { nodeId: draftNote.id, version: 1 },
          { nodeId: draftNote.id, version: 1 }
        ]
      })
    })
    expect(dup.status).toBe(400)
    expect((await dup.json()) as { code: string }).toMatchObject({ code: 'duplicate_node_id' })

    // 3. 2nd target has invalid version (0) -> 400 invalid_version, 1st target unchanged
    const badVer = await fetch(`${ctx.base}/api/v1/ledger/rollback-group`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({
        workspaceId: ctx.workspaceId,
        targets: [
          { nodeId: draftNote.id, version: 1 },
          { nodeId: publishedPage.id, version: 0 }
        ]
      })
    })
    expect(badVer.status).toBe(400)
    expect((await badVer.json()) as { code: string }).toMatchObject({ code: 'invalid_version' })

    // 4. 2nd target revision missing -> 404 revision_not_found, 1st target unchanged
    const missingRev = await fetch(`${ctx.base}/api/v1/ledger/rollback-group`, {
      method: 'POST',
      headers: auth(ctx.tokens.admin),
      body: JSON.stringify({
        workspaceId: ctx.workspaceId,
        targets: [
          { nodeId: draftNote.id, version: 1 },
          { nodeId: publishedPage.id, version: 99 }
        ]
      })
    })
    expect(missingRev.status).toBe(404)
    expect((await missingRev.json()) as { code: string }).toMatchObject({ code: 'revision_not_found' })

    // 5. 2nd target is current version -> 409 nothing_to_rollback, 1st target unchanged
    const sameVer = await fetch(`${ctx.base}/api/v1/ledger/rollback-group`, {
      method: 'POST',
      headers: auth(ctx.tokens.admin),
      body: JSON.stringify({
        workspaceId: ctx.workspaceId,
        targets: [
          { nodeId: draftNote.id, version: 1 },
          { nodeId: publishedPage.id, version: 2 }
        ]
      })
    })
    expect(sameVer.status).toBe(409)
    expect((await sameVer.json()) as { code: string }).toMatchObject({ code: 'nothing_to_rollback' })

    // 6. Agent lacks human approval on 2nd target (published page) -> 403 human_approval_required, 1st target unchanged
    const agentDenied = await fetch(`${ctx.base}/api/v1/ledger/rollback-group`, {
      method: 'POST',
      headers: auth(ctx.tokens.agent),
      body: JSON.stringify({
        workspaceId: ctx.workspaceId,
        targets: [
          { nodeId: draftNote.id, version: 1 },
          { nodeId: publishedPage.id, version: 1 }
        ]
      })
    })
    expect(agentDenied.status).toBe(403)
    expect((await agentDenied.json()) as { code: string }).toMatchObject({ code: 'human_approval_required' })

    // 7. Module-scoped member lacks write RBAC on 2nd target (module B) -> 403 forbidden, 1st target unchanged
    const rbacDenied = await fetch(`${ctx.base}/api/v1/ledger/rollback-group`, {
      method: 'POST',
      headers: auth(ctx.tokens.modAMember),
      body: JSON.stringify({
        workspaceId: ctx.workspaceId,
        targets: [
          { nodeId: draftNote.id, version: 1 },
          { nodeId: publishedPage.id, version: 1 }
        ]
      })
    })
    expect(rbacDenied.status).toBe(403)
    expect((await rbacDenied.json()) as { code: string }).toMatchObject({ code: 'forbidden' })

    // Confirm zero mutations happened across all failed attempts
    const noteAfter = await ctx.store.get(draftNote.id)
    const pubAfter = await ctx.store.get(publishedPage.id)
    expect(noteAfter?.version).toBe(2)
    expect(noteAfter?.body).toBe('Safe v2')
    expect(pubAfter?.version).toBe(2)
    expect(pubAfter?.body).toBe('Pub body v2')

    expect(await ctx.ledger.events({ workspaceId: ctx.workspaceId, type: 'node.reverted' })).toHaveLength(0)
    expect(await ctx.ledger.events({ workspaceId: ctx.workspaceId, type: 'ledger.rollback_group' })).toHaveLength(0)
  })
})
