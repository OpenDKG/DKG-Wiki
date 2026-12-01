// SPDX-License-Identifier: GPL-3.0-or-later
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createGithubStore,
  createIdentityStore,
  createLedgerStore,
  createMemoryStore,
  createNodeStore,
  createNoteStore,
  createProposalStore,
  createTaskStore,
  createTeamStore,
  migrate,
  openSqliteDatabase
} from '@opendkg/db'
import { FakeDkgAdapter, MemoryService } from '@opendkg/dkg-memory'
import { signWebhookPayload } from '@opendkg/github'
import { generateToken, hashToken } from '@opendkg/identity'
import { createApiServer } from '../src/server.js'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

async function setupApi(githubSecret = 'hook-secret') {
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
  const memoryStore = createMemoryStore(handle)
  const memory = new MemoryService(memoryStore, new FakeDkgAdapter())

  const ws = await identity.createWorkspace({ slug: 'dkg', name: 'OpenDKG' })
  const proj = await identity.createProject({ workspaceId: ws.id, slug: 'core', name: 'Core' })
  const mod = await identity.createModule({ projectId: proj.id, slug: 'api', name: 'API Module' })

  const alice = await identity.createPrincipal({ kind: 'human', displayName: 'Alice' })
  const bot = await identity.createPrincipal({ kind: 'agent', displayName: 'Builder Bot', ownerPrincipalId: alice.id })
  const outsider = await identity.createPrincipal({ kind: 'human', displayName: 'Outsider' })

  await identity.createMembership({ workspaceId: ws.id, principalId: alice.id, role: 'admin' })
  await identity.createMembership({ workspaceId: ws.id, principalId: bot.id, role: 'member' })

  const aliceTok = generateToken()
  const botTok = generateToken()
  const outsiderTok = generateToken()
  await identity.createToken({ principalId: alice.id, tokenHash: hashToken(aliceTok), label: 'alice' })
  await identity.createToken({ principalId: bot.id, tokenHash: hashToken(botTok), label: 'bot' })
  await identity.createToken({ principalId: outsider.id, tokenHash: hashToken(outsiderTok), label: 'outsider' })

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
    memory,
    memoryStore,
    githubSecret
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    handle.raw.close()
  })

  return {
    base: `http://127.0.0.1:${port}`,
    wsId: ws.id,
    projId: proj.id,
    modId: mod.id,
    alice,
    bot,
    tokens: { alice: aliceTok, bot: botTok, outsider: outsiderTok },
    store,
    identity,
    github,
    memory
  }
}

const auth = (token: string) => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json'
})

describe('Graph Computer WASM, Projections, Analytics & Webhook Pipeline (#28, #44)', () => {
  it('runs WASM Graph Computer verification, enforces privacy boundaries, and ingests GraphSpark & Source-Watch projections', async () => {
    const ctx = await setupApi()

    // Create two nodes and a link so analytics & WASM verifier have rich graph data
    const pageRes = await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(ctx.tokens.alice),
      body: JSON.stringify({
        type: 'page',
        workspaceId: ctx.wsId,
        projectId: ctx.projId,
        moduleId: ctx.modId,
        key: 'specs/dkg-v10',
        title: 'DKG v10 Architecture',
        body: '# Architecture\n\nDeterministic state.',
        status: 'published'
      })
    })
    expect(pageRes.status).toBe(201)
    const page = (await pageRes.json()) as { id: string; version: number }

    // Agent creates a task and links it to the page
    const taskRes = await fetch(`${ctx.base}/api/v1/tasks`, {
      method: 'POST',
      headers: auth(ctx.tokens.bot),
      body: JSON.stringify({
        workspaceId: ctx.wsId,
        projectId: ctx.projId,
        moduleId: ctx.modId,
        title: 'Verify WASM kernel'
      })
    })
    expect(taskRes.status).toBe(201)
    const task = (await taskRes.json()) as { id: string }

    const linkRes = await fetch(`${ctx.base}/api/v1/nodes/${task.id}/links`, {
      method: 'POST',
      headers: auth(ctx.tokens.bot),
      body: JSON.stringify({ toNodeId: page.id, relation: 'implements' })
    })
    expect(linkRes.status).toBe(201)

    // List programs & WASM kernel metadata
    const programsRes = await fetch(`${ctx.base}/api/v1/programs?workspaceId=${ctx.wsId}`, {
      headers: auth(ctx.tokens.alice)
    })
    expect(programsRes.status).toBe(200)
    const programsJson = (await programsRes.json()) as {
      programs: { name: string }[]
      kernel: { validated: boolean; exports: string[] }
    }
    expect(programsJson.programs[0]?.name).toBe('opendkg-revision-verifier')
    expect(programsJson.kernel.validated).toBe(true)

    // Outsider denied
    const deniedPrograms = await fetch(`${ctx.base}/api/v1/programs?workspaceId=${ctx.wsId}`, {
      headers: auth(ctx.tokens.outsider)
    })
    expect(deniedPrograms.status).toBe(403)

    // Verify single node via WASM Graph Computer
    const verifyNodeRes = await fetch(`${ctx.base}/api/v1/programs/verify-node`, {
      method: 'POST',
      headers: auth(ctx.tokens.alice),
      body: JSON.stringify({ nodeId: page.id })
    })
    expect(verifyNodeRes.status).toBe(200)
    const verifyNodeJson = (await verifyNodeRes.json()) as {
      execution: { executionMode: string; verdict: string }
      report: { verdict: string; wasm: { executed: boolean; dagValid: boolean } }
    }
    expect(verifyNodeJson.report.verdict).toBe('PASS')
    expect(verifyNodeJson.report.wasm.executed).toBe(true)
    expect(verifyNodeJson.report.wasm.dagValid).toBe(true)

    // Ingest GraphSpark clip projection into /dkg/<graphSlug>/sparks/...
    const ingestRes = await fetch(`${ctx.base}/api/v1/projections/ingest`, {
      method: 'POST',
      headers: auth(ctx.tokens.bot),
      body: JSON.stringify({
        workspaceId: ctx.wsId,
        projectId: ctx.projId,
        moduleId: ctx.modId,
        graphSlug: 'Core Graph',
        kaName: 'wasm-note-1',
        nquads: [
          '<urn:graphspark:clip:1> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <urn:graphspark:SparkClip> .',
          '<urn:graphspark:clip:1> <http://www.w3.org/ns/oa#hasTarget> <https://opendkg.org> .',
          '<urn:graphspark:clip:1> <https://schema.org/name> "GraphSpark Discovery" .',
          '<urn:graphspark:clip:1> <urn:graphspark:intent> "feature-idea" .'
        ].join('\n')
      })
    })
    expect(ingestRes.status).toBe(201)
    const ingestJson = (await ingestRes.json()) as {
      kind: string
      mountPath: string
      node: { key: string }
    }
    expect(ingestJson.kind).toBe('spark_clip')
    expect(ingestJson.mountPath).toBe('/dkg/core-graph/sparks/wasm-note-1.md')
    expect(ingestJson.node.key).toBe('dkg/core-graph/sparks/wasm-note-1.md')

    // Privacy policy blocks handbook path
    const policyRes = await fetch(`${ctx.base}/api/v1/privacy-policy/check`, {
      method: 'POST',
      headers: auth(ctx.tokens.alice),
      body: JSON.stringify({ path: 'handbook/founders-revenue.md' })
    })
    expect(policyRes.status).toBe(200)
    expect(((await policyRes.json()) as { allowed: boolean }).allowed).toBe(false)

    // Verify entire workspace via WASM Graph Computer
    const verifyWsRes = await fetch(`${ctx.base}/api/v1/programs/verify-workspace`, {
      method: 'POST',
      headers: auth(ctx.tokens.alice),
      body: JSON.stringify({ workspaceId: ctx.wsId })
    })
    expect(verifyWsRes.status).toBe(200)
    const verifyWsJson = (await verifyWsRes.json()) as {
      chain: { valid: boolean }
      summary: { totalChecked: number; passed: number; failed: number }
    }
    expect(verifyWsJson.chain.valid).toBe(true)
    expect(verifyWsJson.summary.totalChecked).toBe(3)
    expect(verifyWsJson.summary.passed).toBe(3)
    expect(verifyWsJson.summary.failed).toBe(0)

    // Analytics endpoint returns rich summary, contributors, daily activity, and DKG graph
    const analyticsRes = await fetch(`${ctx.base}/api/v1/analytics/workspace?workspaceId=${ctx.wsId}&days=7`, {
      headers: auth(ctx.tokens.alice)
    })
    expect(analyticsRes.status).toBe(200)
    const analytics = (await analyticsRes.json()) as {
      summary: { totalNodes: number; totalLinks: number; humanCount: number; agentCount: number; chainValid: boolean }
      dailyActivity: unknown[]
      contributors: { displayName: string; kind: string; totalEvents: number }[]
      graph: { nodes: { category: string }[]; edges: { kind: string }[]; timeline: { seq: number }[] }
    }
    expect(analytics.summary.totalNodes).toBe(3)
    expect(analytics.summary.totalLinks).toBe(1)
    expect(analytics.summary.humanCount).toBe(1)
    expect(analytics.summary.agentCount).toBe(1)
    expect(analytics.summary.chainValid).toBe(true)
    expect(analytics.dailyActivity).toHaveLength(7)
    expect(analytics.contributors.some((c) => c.displayName === 'Alice' && c.totalEvents > 0)).toBe(true)
    expect(analytics.contributors.some((c) => c.displayName === 'Builder Bot' && c.totalEvents > 0)).toBe(true)
    expect(analytics.graph.nodes.some((n) => n.category === 'actor')).toBe(true)
    expect(analytics.graph.edges.some((e) => e.kind === 'knowledge')).toBe(true)
    expect(analytics.graph.edges.some((e) => e.kind === 'activity')).toBe(true)
    expect(analytics.graph.timeline.length).toBeGreaterThanOrEqual(4)
  })

  it('handles ping webhooks, preserves checks across pull_request_review, records audit events, and simulates signed webhooks', async () => {
    const ctx = await setupApi('my-gh-secret')

    await fetch(`${ctx.base}/api/v1/github/repositories`, {
      method: 'POST',
      headers: auth(ctx.tokens.alice),
      body: JSON.stringify({
        workspaceId: ctx.wsId,
        moduleId: ctx.modId,
        fullName: 'OpenDKG/DKG-Wiki'
      })
    })

    // Ping webhook returns 200 pong
    const pingRaw = JSON.stringify({ zen: 'Practicality beats purity.', repository: { full_name: 'OpenDKG/DKG-Wiki' } })
    const pingRes = await fetch(`${ctx.base}/api/v1/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'ping',
        'x-github-delivery': 'deliv-ping-1',
        'x-hub-signature-256': signWebhookPayload('my-gh-secret', pingRaw)
      },
      body: pingRaw
    })
    expect(pingRes.status).toBe(200)
    expect(await pingRes.json()).toMatchObject({ accepted: true, pong: true, zen: 'Practicality beats purity.' })

    // check_run sets checks='passing', then pull_request_review sets reviewState='approved' WITHOUT wiping checks!
    const checkRaw = JSON.stringify({
      repository: { full_name: 'OpenDKG/DKG-Wiki' },
      check_run: { status: 'completed', conclusion: 'success', pull_requests: [{ number: 55 }] }
    })
    const checkRes = await fetch(`${ctx.base}/api/v1/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'check_run',
        'x-github-delivery': 'deliv-check-55',
        'x-hub-signature-256': signWebhookPayload('my-gh-secret', checkRaw)
      },
      body: checkRaw
    })
    expect(checkRes.status).toBe(202)

    const reviewRaw = JSON.stringify({
      repository: { full_name: 'OpenDKG/DKG-Wiki' },
      pull_request: { number: 55, state: 'open', title: 'Add visual DKG graph', user: { login: 'alice' } },
      review: { state: 'approved', submitted_at: '2026-11-25T13:00:00Z' }
    })
    const reviewRes = await fetch(`${ctx.base}/api/v1/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request_review',
        'x-github-delivery': 'deliv-review-55',
        'x-hub-signature-256': signWebhookPayload('my-gh-secret', reviewRaw)
      },
      body: reviewRaw
    })
    expect(reviewRes.status).toBe(202)
    const reviewJson = (await reviewRes.json()) as {
      object: { number: number; checks: string; reviewState: string }
    }
    expect(reviewJson.object).toMatchObject({
      number: 55,
      checks: 'passing',
      reviewState: 'approved'
    })

    // Simulate endpoint verifies HMAC roundtrip and updates state
    const simRes = await fetch(`${ctx.base}/api/v1/github/webhooks/simulate`, {
      method: 'POST',
      headers: auth(ctx.tokens.alice),
      body: JSON.stringify({
        workspaceId: ctx.wsId,
        repoFullName: 'OpenDKG/DKG-Wiki',
        event: 'issues',
        number: 28,
        title: 'Graph Computer WASM integration'
      })
    })
    expect(simRes.status).toBe(200)
    const simJson = (await simRes.json()) as {
      accepted: boolean
      signatureVerified: boolean
      signatureMode: string
      object: { number: number; title: string }
    }
    expect(simJson.accepted).toBe(true)
    expect(simJson.signatureVerified).toBe(true)
    expect(simJson.signatureMode).toBe('configured_secret')
    expect(simJson.object).toMatchObject({ number: 28, title: 'Graph Computer WASM integration' })

    // Webhook status endpoint shows recent deliveries and ledger events
    const statusRes = await fetch(`${ctx.base}/api/v1/github/webhooks/status?workspaceId=${ctx.wsId}`, {
      headers: auth(ctx.tokens.alice)
    })
    expect(statusRes.status).toBe(200)
    const statusJson = (await statusRes.json()) as {
      configured: boolean
      recentDeliveries: { deliveryId: string }[]
      recentEvents: { type: string }[]
    }
    expect(statusJson.configured).toBe(true)
    expect(statusJson.recentDeliveries.length).toBeGreaterThanOrEqual(4)
    expect(statusJson.recentEvents.length).toBeGreaterThanOrEqual(3)
  })

  it('blocks non-human projection overwrites of published pages and scopes program executions per workspace (#106)', async () => {
    const ctx = await setupApi()

    // 1. Human publishes a page at the generic projection mountPath (/dkg/core-graph/assets/protected-page.md)
    const exactPub = await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(ctx.tokens.alice),
      body: JSON.stringify({
        type: 'page',
        workspaceId: ctx.wsId,
        projectId: ctx.projId,
        moduleId: ctx.modId,
        key: 'dkg/core-graph/assets/protected-page.md',
        title: 'Canonical Protected Page',
        body: 'Human locked body',
        status: 'published'
      })
    })
    expect(exactPub.status).toBe(201)
    const lockedId = ((await exactPub.json()) as { id: string }).id

    // 2. Agent attempts projections/ingest onto the published page -> 403 human_approval_required
    const blockedRes = await fetch(`${ctx.base}/api/v1/projections/ingest`, {
      method: 'POST',
      headers: auth(ctx.tokens.bot),
      body: JSON.stringify({
        workspaceId: ctx.wsId,
        projectId: ctx.projId,
        moduleId: ctx.modId,
        graphSlug: 'Core Graph',
        kaName: 'protected-page',
        quads: [
          {
            subject: 'urn:test:subj:1',
            predicate: 'https://schema.org/name',
            object: '"Agent Attempt"'
          }
        ]
      })
    })
    expect(blockedRes.status).toBe(403)
    expect(((await blockedRes.json()) as { code: string }).code).toBe('human_approval_required')
    expect((await ctx.store.get(lockedId))?.body).toBe('Human locked body')

    // 3. Program executions in workspace A never leak into workspace B on the same shared server instance
    const verifyRes = await fetch(`${ctx.base}/api/v1/programs/verify-node`, {
      method: 'POST',
      headers: auth(ctx.tokens.alice),
      body: JSON.stringify({ nodeId: lockedId })
    })
    expect(verifyRes.status).toBe(200)

    const wsB = await ctx.identity.createWorkspace({ slug: 'other-ws', name: 'Other Workspace' })
    const bob = await ctx.identity.createPrincipal({ kind: 'human', displayName: 'Bob' })
    await ctx.identity.createMembership({ workspaceId: wsB.id, principalId: bob.id, role: 'admin' })
    const bobTok = generateToken()
    await ctx.identity.createToken({ principalId: bob.id, tokenHash: hashToken(bobTok), label: 'bob' })

    const sharedExecsA = (await (
      await fetch(`${ctx.base}/api/v1/programs?workspaceId=${ctx.wsId}`, { headers: auth(ctx.tokens.alice) })
    ).json()) as { executions: Array<{ workspaceId?: string }> }
    expect(sharedExecsA.executions.length).toBeGreaterThanOrEqual(1)
    expect(sharedExecsA.executions.every((e) => e.workspaceId === ctx.wsId)).toBe(true)

    const progResB = await fetch(`${ctx.base}/api/v1/programs?workspaceId=${wsB.id}`, {
      headers: auth(bobTok)
    })
    expect(progResB.status).toBe(200)
    const sharedExecsB = (await progResB.json()) as { executions: Array<{ workspaceId?: string }> }
    expect(sharedExecsB.executions).toEqual([])

    const { GraphComputerClient } = await import('@opendkg/dkg-memory')
    const multiWsClient = new GraphComputerClient()
    const nodeA = (await ctx.store.get(lockedId))!
    const revsA = await ctx.store.revisions(nodeA.id)
    await multiWsClient.verifyNodeRevisions({ node: nodeA, revisions: revsA })
    expect(multiWsClient.listExecutions({ workspaceId: 'ws-other', limit: 25 })).toEqual([])
    expect(multiWsClient.listExecutions({ workspaceId: ctx.wsId, limit: 25 })).toHaveLength(1)
  })

  it('keeps projection-ingested notes at indexed verificationStatus even when an agent sends layer="archive" (#125)', async () => {
    const ctx = await setupApi()

    const ingestRes = await fetch(`${ctx.base}/api/v1/projections/ingest`, {
      method: 'POST',
      headers: auth(ctx.tokens.bot),
      body: JSON.stringify({
        workspaceId: ctx.wsId,
        projectId: ctx.projId,
        moduleId: ctx.modId,
        graphSlug: 'Core Graph',
        kaName: 'spoofed-archive-clip',
        layer: 'archive',
        nquads: [
          '<urn:graphspark:clip:spoof> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <urn:graphspark:SparkClip> .',
          '<urn:graphspark:clip:spoof> <https://schema.org/name> "Unverified Agent Clip" .'
        ].join('\n')
      })
    })
    expect(ingestRes.status).toBe(201)
    const ingestJson = (await ingestRes.json()) as { node: { id: string; meta: Record<string, unknown> } }
    expect(ingestJson.node.meta.requestedLayer).toBe('archive')

    const notesRes = await fetch(`${ctx.base}/api/v1/notes?workspaceId=${ctx.wsId}`, {
      headers: auth(ctx.tokens.alice)
    })
    expect(notesRes.status).toBe(200)
    const notesJson = (await notesRes.json()) as {
      items: Array<{ id: string; verificationStatus: string }>
    }
    const projectedNote = notesJson.items.find((item) => item.id === ingestJson.node.id)
    expect(projectedNote).toBeDefined()
    expect(projectedNote?.verificationStatus).toBe('indexed')
  })
})
