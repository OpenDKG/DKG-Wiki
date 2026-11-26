// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import WebSocket from 'ws'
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
import { PresenceTracker } from '../src/presence.js'
import { createApiServer, type ApiOptions } from '../src/server.js'
import { attachWebSocket, createEventBus } from '../src/ws.js'

interface TestContext {
  base: string
  wsBase: string
  handle: DbHandle
  store: NodeStore
  identity: IdentityStore
  ledger: LedgerStore
  presence: PresenceTracker
  workspaceId: string
  otherWorkspaceId: string
  projectId: string
  moduleAId: string
  moduleBId: string
  tokens: {
    admin: string
    member: string
    viewer: string
    stranger: string
    modMember: string
    agentNoCaps: string
    agentComment: string
  }
  ids: {
    adminId: string
    memberId: string
    agentNoCapsId: string
    agentCommentId: string
  }
  close: () => Promise<void>
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

async function startTestServer(extraOptions: Partial<ApiOptions> = {}): Promise<TestContext> {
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
  const presence = extraOptions.presence ?? new PresenceTracker()
  const bus = createEventBus()

  const workspace = await identity.createWorkspace({ slug: 'team', name: 'Team' })
  const otherWorkspace = await identity.createWorkspace({ slug: 'other', name: 'Other' })
  const project = await identity.createProject({ workspaceId: workspace.id, slug: 'core', name: 'Core' })
  const moduleA = await identity.createModule({ projectId: project.id, slug: 'mod-a', name: 'Module A' })
  const moduleB = await identity.createModule({ projectId: project.id, slug: 'mod-b', name: 'Module B' })

  const admin = await identity.createPrincipal({ kind: 'human', displayName: 'Admin' })
  const member = await identity.createPrincipal({ kind: 'human', displayName: 'Member' })
  const viewer = await identity.createPrincipal({ kind: 'human', displayName: 'Viewer' })
  const stranger = await identity.createPrincipal({ kind: 'human', displayName: 'Stranger' })
  const modMember = await identity.createPrincipal({ kind: 'human', displayName: 'ModMember' })
  const agentNoCaps = await identity.createPrincipal({
    kind: 'agent',
    displayName: 'AgentNoCaps',
    ownerPrincipalId: member.id,
    capabilities: []
  })
  const agentComment = await identity.createPrincipal({
    kind: 'agent',
    displayName: 'AgentComment',
    ownerPrincipalId: admin.id,
    capabilities: ['github.comment']
  })

  await identity.createMembership({ workspaceId: workspace.id, principalId: admin.id, role: 'admin' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: member.id, role: 'member' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: viewer.id, role: 'viewer' })
  await identity.createMembership({
    workspaceId: workspace.id,
    principalId: modMember.id,
    role: 'member',
    moduleId: moduleA.id
  })
  await identity.createMembership({ workspaceId: workspace.id, principalId: agentNoCaps.id, role: 'member' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: agentComment.id, role: 'member' })

  const tokens = {} as TestContext['tokens']
  for (const [name, p] of Object.entries({
    admin,
    member,
    viewer,
    stranger,
    modMember,
    agentNoCaps,
    agentComment
  })) {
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
    presence,
    bus,
    ...extraOptions
  })
  const ws = attachWebSocket({ server, store, identity, bus })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  const close = async () => {
    await ws.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    handle.raw.close()
  }
  cleanups.push(close)

  return {
    base: `http://127.0.0.1:${port}`,
    wsBase: `ws://127.0.0.1:${port}`,
    handle,
    store,
    identity,
    ledger,
    presence,
    workspaceId: workspace.id,
    otherWorkspaceId: otherWorkspace.id,
    projectId: project.id,
    moduleAId: moduleA.id,
    moduleBId: moduleB.id,
    tokens,
    ids: {
      adminId: admin.id,
      memberId: member.id,
      agentNoCapsId: agentNoCaps.id,
      agentCommentId: agentComment.id
    },
    close
  }
}

const auth = (token: string) => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json'
})

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('#43 agent heartbeat, presence, and contextual WS binding', () => {
  it('tracks online/idle/offline presence and accepts heartbeats from agent or owner only', async () => {
    const tracker = new PresenceTracker({ onlineMs: 60_000, idleMs: 300_000 })
    const t0 = 1_700_000_000_000
    expect(tracker.presenceOf('agent-1', t0)).toBe('offline')
    tracker.heartbeat({ principalId: 'agent-1', now: t0 })
    expect(tracker.presenceOf('agent-1', t0 + 10_000)).toBe('online')
    expect(tracker.presenceOf('agent-1', t0 + 120_000)).toBe('idle')
    expect(tracker.presenceOf('agent-1', t0 + 301_000)).toBe('offline')

    const ctx = await startTestServer()

    const beforeList = (await (
      await fetch(`${ctx.base}/api/v1/agents?workspaceId=${ctx.workspaceId}`, {
        headers: auth(ctx.tokens.viewer)
      })
    ).json()) as { items: { id: string; presence: string; lastHeartbeatAt: string | null }[] }
    expect(beforeList.items.every((a) => a.presence === 'offline' && a.lastHeartbeatAt === null)).toBe(true)

    const unauth = await fetch(`${ctx.base}/api/v1/agents/${ctx.ids.agentNoCapsId}/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({})
    })
    expect(unauth.status).toBe(401)

    // Non-owner human (admin does not own agentNoCaps; member owns agentNoCaps) is rejected
    const nonOwner = await fetch(`${ctx.base}/api/v1/agents/${ctx.ids.agentNoCapsId}/heartbeat`, {
      method: 'POST',
      headers: auth(ctx.tokens.admin),
      body: JSON.stringify({})
    })
    expect(nonOwner.status).toBe(403)

    // Agent itself records a heartbeat with task & note
    const selfHb = await fetch(`${ctx.base}/api/v1/agents/${ctx.ids.agentNoCapsId}/heartbeat`, {
      method: 'POST',
      headers: auth(ctx.tokens.agentNoCaps),
      body: JSON.stringify({ currentTaskId: 'task-123', note: 'Indexing notes' })
    })
    expect(selfHb.status).toBe(200)
    const selfBody = (await selfHb.json()) as {
      agentId: string
      presence: string
      lastHeartbeatAt: string
      currentTaskId: string
      note: string
    }
    expect(selfBody).toMatchObject({
      agentId: ctx.ids.agentNoCapsId,
      presence: 'online',
      currentTaskId: 'task-123',
      note: 'Indexing notes'
    })

    // Human owner records an idle heartbeat for their agent
    const ownerHb = await fetch(`${ctx.base}/api/v1/agents/${ctx.ids.agentNoCapsId}/heartbeat`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ status: 'idle', note: 'Waiting on review' })
    })
    expect(ownerHb.status).toBe(200)
    expect((await ownerHb.json()) as { presence: string }).toMatchObject({ presence: 'idle' })

    const afterList = (await (
      await fetch(`${ctx.base}/api/v1/agents?workspaceId=${ctx.workspaceId}`, {
        headers: auth(ctx.tokens.viewer)
      })
    ).json()) as {
      items: {
        id: string
        presence: string
        lastHeartbeatAt: string | null
        currentTaskId: string | null
        note: string | null
      }[]
    }
    const agentRow = afterList.items.find((a) => a.id === ctx.ids.agentNoCapsId)!
    expect(agentRow.presence).toBe('idle')
    expect(agentRow.lastHeartbeatAt).toBeTruthy()
    expect(agentRow.note).toBe('Waiting on review')
  })

  it('binds /api/v1/ws?nodeId=<id> to a single readable node and filters replayed + live events', async () => {
    const ctx = await startTestServer()

    const targetNode = (await (
      await fetch(`${ctx.base}/api/v1/nodes`, {
        method: 'POST',
        headers: auth(ctx.tokens.member),
        body: JSON.stringify({
          type: 'page',
          workspaceId: ctx.workspaceId,
          projectId: ctx.projectId,
          moduleId: ctx.moduleAId,
          key: 'ws/target',
          title: 'Target Node',
          status: 'draft'
        })
      })
    ).json()) as NodeEnvelope

    const otherNode = (await (
      await fetch(`${ctx.base}/api/v1/nodes`, {
        method: 'POST',
        headers: auth(ctx.tokens.member),
        body: JSON.stringify({
          type: 'page',
          workspaceId: ctx.workspaceId,
          projectId: ctx.projectId,
          moduleId: ctx.moduleBId,
          key: 'ws/other',
          title: 'Other Module Node',
          status: 'draft'
        })
      })
    ).json()) as NodeEnvelope

    // Seed a chat message on targetNode and another on otherNode before connecting
    await fetch(`${ctx.base}/api/v1/nodes/${targetNode.id}/chat`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ body: 'hello target thread' })
    })
    await fetch(`${ctx.base}/api/v1/nodes/${otherNode.id}/chat`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ body: 'hello other thread' })
    })

    // Module-A scoped member is denied access to module-B node
    const forbiddenSocket = new WebSocket(
      `${ctx.wsBase}/api/v1/ws?workspaceId=${ctx.workspaceId}&nodeId=${otherNode.id}&since=0`,
      { headers: { authorization: `Bearer ${ctx.tokens.modMember}` } }
    )
    const forbiddenCode = await new Promise<number>((resolve) => forbiddenSocket.on('close', resolve))
    expect(forbiddenCode).toBe(1008)

    // Unknown nodeId is also closed with 1008
    const missingSocket = new WebSocket(
      `${ctx.wsBase}/api/v1/ws?workspaceId=${ctx.workspaceId}&nodeId=missing-node&since=0`,
      { headers: { authorization: `Bearer ${ctx.tokens.member}` } }
    )
    const missingCode = await new Promise<number>((resolve) => missingSocket.on('close', resolve))
    expect(missingCode).toBe(1008)

    // Module-A scoped member connects cleanly to targetNode and receives only targetNode events
    const received: { type: string; seq?: number; event?: { nodeId: string | null; payload: Record<string, unknown> } }[] =
      []
    const socket = new WebSocket(
      `${ctx.wsBase}/api/v1/ws?workspaceId=${ctx.workspaceId}&nodeId=${targetNode.id}&since=0`,
      { headers: { authorization: `Bearer ${ctx.tokens.modMember}` } }
    )
    cleanups.push(async () => {
      socket.close()
    })
    socket.on('message', (raw) => received.push(JSON.parse(raw.toString())))

    await waitFor(() => received.some((m) => m.type === 'ready'))
    const replayedEvents = received.filter((m) => m.type === 'event')
    expect(replayedEvents).toHaveLength(2)
    expect(
      replayedEvents.every(
        (m) => m.event?.nodeId === targetNode.id || m.event?.payload?.threadNodeId === targetNode.id
      )
    ).toBe(true)

    // Live update on otherNode should be filtered out; live chat on targetNode should arrive
    await fetch(`${ctx.base}/api/v1/nodes/${otherNode.id}`, {
      method: 'PATCH',
      headers: { ...auth(ctx.tokens.member), 'if-match': '"1"' },
      body: JSON.stringify({ title: 'Other Updated' })
    })
    await fetch(`${ctx.base}/api/v1/nodes/${targetNode.id}/chat`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({ body: 'live target reply' })
    })

    await waitFor(() => received.filter((m) => m.type === 'event').length === 3)
    const liveEvents = received.filter((m) => m.type === 'event')
    expect(liveEvents).toHaveLength(3)
    expect(liveEvents[2]!.event?.payload?.threadNodeId).toBe(targetNode.id)
  })
})

describe('#44 GitHub sync and granular capability execution', () => {
  it('returns 503 when sync is unconfigured and syncs objects when provider is configured', async () => {
    const unconfigured = await startTestServer()
    const repoRes = await fetch(`${unconfigured.base}/api/v1/github/repositories`, {
      method: 'POST',
      headers: auth(unconfigured.tokens.admin),
      body: JSON.stringify({ workspaceId: unconfigured.workspaceId, fullName: 'OpenDKG/DKG-Wiki' })
    })
    const repo = (await repoRes.json()) as { id: string }

    const notConfigured = await fetch(`${unconfigured.base}/api/v1/github/repositories/${repo.id}/sync`, {
      method: 'POST',
      headers: auth(unconfigured.tokens.admin),
      body: JSON.stringify({})
    })
    expect(notConfigured.status).toBe(503)
    expect((await notConfigured.json()) as { code: string }).toMatchObject({ code: 'not_configured' })

    const configured = await startTestServer({
      githubSyncProvider: async () => [
        {
          kind: 'issue',
          number: 44,
          state: 'open',
          title: 'GitHub App sync',
          authorLogin: 'brxtrac',
          checks: 'unknown',
          reviewState: 'none',
          bodyDigest: 'a'.repeat(64),
          updatedAt: '2026-11-25T00:00:00Z'
        }
      ]
    })

    const repo2 = (await (
      await fetch(`${configured.base}/api/v1/github/repositories`, {
        method: 'POST',
        headers: auth(configured.tokens.admin),
        body: JSON.stringify({ workspaceId: configured.workspaceId, fullName: 'OpenDKG/DKG-Wiki' })
      })
    ).json()) as { id: string }

    const memberDenied = await fetch(`${configured.base}/api/v1/github/repositories/${repo2.id}/sync`, {
      method: 'POST',
      headers: auth(configured.tokens.member),
      body: JSON.stringify({})
    })
    expect(memberDenied.status).toBe(403)

    const synced = await fetch(`${configured.base}/api/v1/github/repositories/${repo2.id}/sync`, {
      method: 'POST',
      headers: auth(configured.tokens.admin),
      body: JSON.stringify({})
    })
    expect(synced.status).toBe(200)
    const syncedBody = (await synced.json()) as {
      syncedCount: number
      repository: { lastSyncedAt: string | null }
      items: { number: number; title: string }[]
    }
    expect(syncedBody.syncedCount).toBe(1)
    expect(syncedBody.repository.lastSyncedAt).toBeTruthy()
    expect(syncedBody.items[0]).toMatchObject({ number: 44, title: 'GitHub App sync' })
  })

  it('enforces RBAC + capabilities on /github/actions, blocks & audit-logs denied attempts', async () => {
    const executed: { action: string; targetNumber: number | null }[] = []
    const ctx = await startTestServer({
      githubActionExecutor: async (input) => {
        executed.push({ action: input.action, targetNumber: input.targetNumber })
        return { ok: true }
      }
    })

    await fetch(`${ctx.base}/api/v1/github/repositories`, {
      method: 'POST',
      headers: auth(ctx.tokens.admin),
      body: JSON.stringify({ workspaceId: ctx.workspaceId, fullName: 'OpenDKG/DKG-Wiki' })
    })

    // Viewer lacks write RBAC
    const viewerDenied = await fetch(`${ctx.base}/api/v1/github/actions`, {
      method: 'POST',
      headers: auth(ctx.tokens.viewer),
      body: JSON.stringify({
        workspaceId: ctx.workspaceId,
        action: 'comment',
        repoFullName: 'OpenDKG/DKG-Wiki',
        targetNumber: 44,
        payload: { body: 'hi' }
      })
    })
    expect(viewerDenied.status).toBe(403)

    // Agent without github.open_pr capability -> 403 capability_denied + audit logged
    const openPrDenied = await fetch(`${ctx.base}/api/v1/github/actions`, {
      method: 'POST',
      headers: auth(ctx.tokens.agentComment),
      body: JSON.stringify({
        workspaceId: ctx.workspaceId,
        action: 'open_pr',
        repoFullName: 'OpenDKG/DKG-Wiki',
        payload: { title: 'Auto PR' }
      })
    })
    expect(openPrDenied.status).toBe(403)
    expect((await openPrDenied.json()) as { code: string }).toMatchObject({ code: 'capability_denied' })

    // Agent attempting merge_pr -> 403 human_approval_required + audit logged
    const mergeDenied = await fetch(`${ctx.base}/api/v1/github/actions`, {
      method: 'POST',
      headers: auth(ctx.tokens.agentComment),
      body: JSON.stringify({
        workspaceId: ctx.workspaceId,
        action: 'merge_pr',
        repoFullName: 'OpenDKG/DKG-Wiki',
        targetNumber: 44,
        payload: {}
      })
    })
    expect(mergeDenied.status).toBe(403)
    expect((await mergeDenied.json()) as { code: string }).toMatchObject({ code: 'human_approval_required' })

    // Agent with github.comment succeeds
    const commentAllowed = await fetch(`${ctx.base}/api/v1/github/actions`, {
      method: 'POST',
      headers: auth(ctx.tokens.agentComment),
      body: JSON.stringify({
        workspaceId: ctx.workspaceId,
        action: 'comment',
        repoFullName: 'OpenDKG/DKG-Wiki',
        targetNumber: 44,
        payload: { body: 'Automated note' }
      })
    })
    expect(commentAllowed.status).toBe(200)

    // Human member can merge_pr
    const humanMerge = await fetch(`${ctx.base}/api/v1/github/actions`, {
      method: 'POST',
      headers: auth(ctx.tokens.member),
      body: JSON.stringify({
        workspaceId: ctx.workspaceId,
        action: 'merge_pr',
        repoFullName: 'OpenDKG/DKG-Wiki',
        targetNumber: 44,
        payload: {}
      })
    })
    expect(humanMerge.status).toBe(200)
    expect(executed).toEqual([
      { action: 'comment', targetNumber: 44 },
      { action: 'merge_pr', targetNumber: 44 }
    ])

    const deniedEvents = (await (
      await fetch(`${ctx.base}/api/v1/ledger?workspaceId=${ctx.workspaceId}&type=github.action_denied`, {
        headers: auth(ctx.tokens.admin)
      })
    ).json()) as { items: { payload: { action: string; reason: string } }[] }
    expect(deniedEvents.items).toHaveLength(2)
    expect(deniedEvents.items.map((e) => e.payload.reason).sort()).toEqual([
      'capability_denied',
      'human_approval_required'
    ])
  })
})

describe('#45 tamper-evident ledger verification endpoint', () => {
  it('verifies valid ledger chains and detects tampered events over HTTP', async () => {
    const ctx = await startTestServer()

    const unauth = await fetch(`${ctx.base}/api/v1/ledger/verify?workspaceId=${ctx.workspaceId}`)
    expect(unauth.status).toBe(401)

    const forbidden = await fetch(`${ctx.base}/api/v1/ledger/verify?workspaceId=${ctx.workspaceId}`, {
      headers: auth(ctx.tokens.stranger)
    })
    expect(forbidden.status).toBe(403)

    const created = (await (
      await fetch(`${ctx.base}/api/v1/nodes`, {
        method: 'POST',
        headers: auth(ctx.tokens.member),
        body: JSON.stringify({
          type: 'page',
          workspaceId: ctx.workspaceId,
          projectId: ctx.projectId,
          moduleId: ctx.moduleAId,
          key: 'ledger/check',
          title: 'Ledger Check',
          status: 'draft'
        })
      })
    ).json()) as NodeEnvelope

    await fetch(`${ctx.base}/api/v1/nodes/${created.id}`, {
      method: 'PATCH',
      headers: { ...auth(ctx.tokens.member), 'if-match': '"1"' },
      body: JSON.stringify({ title: 'Ledger Check v2' })
    })

    const validRes = await fetch(`${ctx.base}/api/v1/ledger/verify?workspaceId=${ctx.workspaceId}`, {
      headers: auth(ctx.tokens.viewer)
    })
    expect(validRes.status).toBe(200)
    expect(await validRes.json()).toEqual({
      workspaceId: ctx.workspaceId,
      valid: true,
      checkedCount: 2,
      brokenAtSeq: null,
      reason: null
    })

    ctx.handle.dialect === 'sqlite' &&
      ctx.handle.raw
        .prepare('UPDATE events SET payload_json = ? WHERE workspace_id = ? AND seq = 2')
        .run(JSON.stringify({ tampered: true }), ctx.workspaceId)

    const tamperedRes = await fetch(`${ctx.base}/api/v1/ledger/verify?workspaceId=${ctx.workspaceId}`, {
      headers: auth(ctx.tokens.viewer)
    })
    expect(tamperedRes.status).toBe(200)
    expect(await tamperedRes.json()).toEqual({
      workspaceId: ctx.workspaceId,
      valid: false,
      checkedCount: 1,
      brokenAtSeq: 2,
      reason: 'hash_mismatch'
    })
  })
})
