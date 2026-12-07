// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it } from 'vitest'
import {
  createGithubStore,
  createIdentityStore,
  createLedgerStore,
  createNodeStore,
  createProposalStore,
  createTaskStore,
  createTeamStore,
  createWhiteboardStore,
  migrate,
  openSqliteDatabase
} from '@opendkg/db'
import { generateToken, hashToken } from '@opendkg/identity'
import { createApiServer } from '../src/server.js'

describe('Whiteboard elements attribution & Workflows + n8n Bridge API', () => {
  const closers: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!()
    }
  })

  it('records author attribution on whiteboard elements and enforces human-gated SWM in workflows + exports n8n JSON', async () => {
    const handle = openSqliteDatabase(':memory:')
    await migrate(handle)
    const store = createNodeStore(handle)
    const identity = createIdentityStore(handle)
    const teams = createTeamStore(handle)
    const proposals = createProposalStore(handle)
    const tasks = createTaskStore(handle)
    const github = createGithubStore(handle)
    const ledger = createLedgerStore(handle)
    const whiteboards = createWhiteboardStore(handle)

    const admin = await identity.createPrincipal({ kind: 'human', displayName: 'Alice' })
    const adminRaw = generateToken()
    await identity.createToken({ principalId: admin.id, tokenHash: hashToken(adminRaw), label: 'admin-tok' })
    const agent = await identity.createPrincipal({ kind: 'agent', displayName: 'DeepSeek-Agent', ownerPrincipalId: admin.id })
    const agentRaw = generateToken()
    await identity.createToken({ principalId: agent.id, tokenHash: hashToken(agentRaw), label: 'agent-tok' })
    const ws = await identity.createWorkspace({ slug: 'wf-test', name: 'Workflow Test' })
    const proj = await identity.createProject({ workspaceId: ws.id, slug: 'core', name: 'Core' })
    await identity.createMembership({ workspaceId: ws.id, principalId: admin.id, role: 'admin', moduleId: null })
    await identity.createMembership({ workspaceId: ws.id, principalId: agent.id, role: 'member', moduleId: null })

    const server = createApiServer({
      version: 'test',
      store,
      identity,
      teams,
      proposals,
      tasks,
      github,
      ledger,
      whiteboards
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    closers.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await store.close()
    })

    const addr = server.address() as { port: number }
    const base = `http://127.0.0.1:${addr.port}`
    const auth = (tok: string) => ({ authorization: `Bearer ${tok}`, 'content-type': 'application/json' })

    // 1. Create whiteboard and have AI Agent add elements
    const wbRes = await fetch(`${base}/api/v1/whiteboards`, {
      method: 'POST',
      headers: auth(adminRaw),
      body: JSON.stringify({ workspaceId: ws.id, projectId: proj.id, title: 'Hybrid Board' })
    })
    expect(wbRes.status).toBe(201)
    const wbData = (await wbRes.json()) as { whiteboard: { id: string } }
    const wbId = wbData.whiteboard.id

    const addRes = await fetch(`${base}/api/v1/whiteboards/${wbId}/elements`, {
      method: 'POST',
      headers: auth(agentRaw),
      body: JSON.stringify({
        elements: [{ kind: 'sticky', x: 100, y: 120, text: 'Agent triage note' }]
      })
    })
    expect(addRes.status).toBe(201)
    const addJson = (await addRes.json()) as { added: Array<{ id: string; createdByKind: string; createdByName: string }> }
    expect(addJson.added[0]?.createdByKind).toBe('agent')
    expect(addJson.added[0]?.createdByName).toBe('DeepSeek-Agent')

    const readRes = await fetch(`${base}/api/v1/whiteboards/${wbId}/elements`, {
      headers: auth(adminRaw)
    })
    expect(readRes.status).toBe(200)
    const readJson = (await readRes.json()) as { elements: Array<{ id: string }>; activity: Array<{ principalKind: string }> }
    expect(readJson.elements.length).toBe(1)
    expect(readJson.activity[0]?.principalKind).toBe('agent')

    // 2. Create a WM -> Human Curator Gate -> SWM workflow
    const wfCreate = await fetch(`${base}/api/v1/workflows`, {
      method: 'POST',
      headers: auth(adminRaw),
      body: JSON.stringify({
        workspaceId: ws.id,
        projectId: proj.id,
        title: 'Sidekick to SWM',
        nodes: [
          { id: 'n1', kind: 'stage_wm', label: 'Stage Finding', x: 50, y: 100 },
          { id: 'n2', kind: 'human_gate', label: 'Curator Gate', x: 250, y: 100 },
          { id: 'n3', kind: 'promote_swm', label: 'Share to SWM', x: 450, y: 100 }
        ],
        edges: [
          { id: 'e1', source: 'n1', target: 'n2' },
          { id: 'e2', source: 'n2', target: 'n3' }
        ]
      })
    })
    expect(wfCreate.status).toBe(201)
    const wf = (await wfCreate.json()) as { id: string }

    // Agent run MUST pause at human_gate even if humanApproved: true is spoofed
    const agentRunRes = await fetch(`${base}/api/v1/workflows/${wf.id}/run`, {
      method: 'POST',
      headers: auth(agentRaw),
      body: JSON.stringify({ input: 'Test finding', humanApproved: true })
    })
    expect(agentRunRes.status).toBe(200)
    const agentRun = (await agentRunRes.json()) as { run: { status: string; steps: Array<{ status: string }> } }
    expect(agentRun.run.status).toBe('awaiting_approval')
    expect(agentRun.run.steps[1]?.status).toBe('awaiting_approval')
    expect(agentRun.run.steps[2]?.status).toBe('skipped')

    // Human Curator approved run completes all steps
    const humanRunRes = await fetch(`${base}/api/v1/workflows/${wf.id}/run`, {
      method: 'POST',
      headers: auth(adminRaw),
      body: JSON.stringify({ input: 'Test finding', humanApproved: true })
    })
    expect(humanRunRes.status).toBe(200)
    const humanRun = (await humanRunRes.json()) as { run: { status: string; steps: Array<{ status: string }> } }
    expect(humanRun.run.status).toBe('completed')
    expect(humanRun.run.steps.every((s) => s.status === 'completed')).toBe(true)

    // n8n export produces valid n8n-nodes-origintrail-dkg JSON
    const n8nRes = await fetch(`${base}/api/v1/workflows/${wf.id}/export-n8n`, {
      headers: auth(adminRaw)
    })
    expect(n8nRes.status).toBe(200)
    const n8nJson = (await n8nRes.json()) as { nodes: Array<{ type: string }>; meta: { compatiblePackage: string } }
    expect(n8nJson.meta.compatiblePackage).toContain('n8n-nodes-origintrail-dkg')
    expect(n8nJson.nodes.some((n) => n.type === 'n8n-nodes-origintrail-dkg.origintrailDkg')).toBe(true)
  })
})
