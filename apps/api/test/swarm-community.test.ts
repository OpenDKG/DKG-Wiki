// SPDX-License-Identifier: GPL-3.0-or-later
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
  createWhiteboardStore,
  dumpDatabase,
  migrate,
  openSqliteDatabase
} from '@opendkg/db'
import { generateToken, hashToken } from '@opendkg/identity'
import { createApiServer } from '../src/server.js'

describe('Security hardening, multi-tenancy & Community Swarm API', () => {
  const closers: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!()
    }
  })

  async function setup(opts: {
    registrationMode?: 'personal_workspace' | 'community_viewer' | 'closed' | 'legacy_join_first'
    swarmDispatchSecret?: string
  } = {}) {
    const db = openSqliteDatabase(':memory:')
    await migrate(db)
    const store = createNodeStore(db)
    const identity = createIdentityStore(db)
    const teams = createTeamStore(db)
    const notes = createNoteStore(db)
    const admin = await identity.createPrincipal({ kind: 'human', displayName: 'Founder' })
    const adminTok = generateToken()
    await identity.createToken({ principalId: admin.id, tokenHash: hashToken(adminTok), label: 'admin' })
    const member = await identity.createPrincipal({ kind: 'human', displayName: 'Teammate' })
    const memberTok = generateToken()
    await identity.createToken({ principalId: member.id, tokenHash: hashToken(memberTok), label: 'member' })
    const ws = await identity.createWorkspace({ slug: 'admin-ws', name: 'Admin Workspace' })
    const proj = await identity.createProject({ workspaceId: ws.id, slug: 'core', name: 'Core' })
    const mod = await identity.createModule({ projectId: proj.id, slug: 'main', name: 'Main' })
    await identity.createMembership({ workspaceId: ws.id, principalId: admin.id, role: 'admin', moduleId: null })
    await identity.createMembership({ workspaceId: ws.id, principalId: member.id, role: 'member', moduleId: null })

    const server = createApiServer({
      version: 'test',
      store,
      identity,
      teams,
      proposals: createProposalStore(db),
      tasks: createTaskStore(db),
      github: createGithubStore(db),
      ledger: createLedgerStore(db),
      notes,
      whiteboards: createWhiteboardStore(db),
      registrationMode: opts.registrationMode,
      communityWorkspaceId: ws.id,
      swarmDispatchSecret: opts.swarmDispatchSecret ?? 'secret-dispatch-123456'
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    closers.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await store.close()
    })
    const addr = server.address() as { port: number }
    const base = `http://127.0.0.1:${addr.port}`
    const auth = (t: string) => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json' })
    return { db, base, ws, proj, mod, admin, adminTok, member, memberTok, auth, identity }
  }

  it('isolates self-registered users in personal_workspace mode and supports closed + community_viewer modes', async () => {
    const s = await setup({ registrationMode: 'personal_workspace' })
    const origFetch = globalThis.fetch
    // Stub auth.opendkg.org calls cleanly
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (urlStr.includes('auth.opendkg.org')) {
        return new Response(JSON.stringify({ ok: false }), { status: 503 })
      }
      return origFetch(input, init)
    }) as typeof fetch
    closers.push(async () => {
      globalThis.fetch = origFetch
    })

    const reg = await fetch(`${s.base}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'stranger1', password: 'password123', displayName: 'Stranger' })
    })
    expect(reg.status).toBe(201)
    const regJson = (await reg.json()) as { token: string; workspace: { id: string }; role: string }
    expect(regJson.workspace.id).not.toBe(s.ws.id)
    expect(regJson.role).toBe('admin')

    // Stranger CANNOT read Admin Workspace nodes
    const readAdmin = await fetch(`${s.base}/api/v1/nodes?workspaceId=${s.ws.id}`, {
      headers: s.auth(regJson.token)
    })
    expect(readAdmin.status).toBe(403)

    // Closed mode rejects registration
    const closed = await setup({ registrationMode: 'closed' })
    const regClosed = await fetch(`${closed.base}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'stranger2', password: 'password123' })
    })
    expect(regClosed.status).toBe(403)

    // community_viewer joins configured community workspace with viewer role only
    const viewerSrv = await setup({ registrationMode: 'community_viewer' })
    const regViewer = await fetch(`${viewerSrv.base}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'viewer1', password: 'password123' })
    })
    expect(regViewer.status).toBe(201)
    const viewerJson = (await regViewer.json()) as { workspace: { id: string }; role: string }
    expect(viewerJson.workspace.id).toBe(viewerSrv.ws.id)
    expect(viewerJson.role).toBe('viewer')

    // principal_credentials is exported in database dump
    const dump = await dumpDatabase(s.db)
    expect(Array.isArray(dump.tables.principal_credentials)).toBe(true)
    expect(dump.tables.principal_credentials!.length).toBeGreaterThan(0)
  })

  it('hides admin_only finance entries from members across nodes, notes, search, and direct GET while showing public bounties', async () => {
    const s = await setup()
    const privRes = await fetch(`${s.base}/api/v1/finance/entries`, {
      method: 'POST',
      headers: s.auth(s.adminTok),
      body: JSON.stringify({
        workspaceId: s.ws.id,
        projectId: s.proj.id,
        title: 'Secret Treasury Balance',
        kind: 'income',
        amount: 50000,
        visibility: 'admin_only'
      })
    })
    expect(privRes.status).toBe(201)
    const priv = (await privRes.json()) as { id: string }

    const pubRes = await fetch(`${s.base}/api/v1/finance/entries`, {
      method: 'POST',
      headers: s.auth(s.adminTok),
      body: JSON.stringify({
        workspaceId: s.ws.id,
        projectId: s.proj.id,
        title: 'Public Docs Bounty',
        kind: 'bounty',
        amount: 250,
        visibility: 'public'
      })
    })
    expect(pubRes.status).toBe(201)
    const pub = (await pubRes.json()) as { id: string }

    // Member cannot see secret finance note via /nodes, /nodes/:id, /notes, or /search
    const mNodes = (await (await fetch(`${s.base}/api/v1/nodes?workspaceId=${s.ws.id}&type=note`, { headers: s.auth(s.memberTok) })).json()) as { items: Array<{ id: string }> }
    expect(mNodes.items.map((n) => n.id)).not.toContain(priv.id)
    expect(mNodes.items.map((n) => n.id)).toContain(pub.id)

    const mGet = await fetch(`${s.base}/api/v1/nodes/${priv.id}`, { headers: s.auth(s.memberTok) })
    expect(mGet.status).toBe(403)

    const mNotes = (await (await fetch(`${s.base}/api/v1/notes?workspaceId=${s.ws.id}`, { headers: s.auth(s.memberTok) })).json()) as { items: Array<{ id: string }> }
    expect(mNotes.items.map((n) => n.id)).not.toContain(priv.id)
    expect(mNotes.items.map((n) => n.id)).toContain(pub.id)

    const mSearch = (await (await fetch(`${s.base}/api/v1/search?workspaceId=${s.ws.id}&q=Treasury`, { headers: s.auth(s.memberTok) })).json()) as { items: Array<{ id: string }> }
    expect(mSearch.items.map((n) => n.id)).not.toContain(priv.id)

    // Admin CAN still read private entry
    const aGet = await fetch(`${s.base}/api/v1/nodes/${priv.id}`, { headers: s.auth(s.adminTok) })
    expect(aGet.status).toBe(200)
  })

  it('allows human admin to create a new workspace via POST /api/v1/workspaces and blocks members', async () => {
    const s = await setup()
    const denied = await fetch(`${s.base}/api/v1/workspaces`, {
      method: 'POST',
      headers: s.auth(s.memberTok),
      body: JSON.stringify({ name: 'Unauthorized WS' })
    })
    expect(denied.status).toBe(403)

    const ok = await fetch(`${s.base}/api/v1/workspaces`, {
      method: 'POST',
      headers: s.auth(s.adminTok),
      body: JSON.stringify({ name: 'Community Hub', slug: 'community-hub' })
    })
    expect(ok.status).toBe(201)
    const json = (await ok.json()) as { workspace: { slug: string } }
    expect(json.workspace.slug).toBe('community-hub')
  })

  it('dispatches sanitized missions, enforces curator gate on workflows, and mints writer codes', async () => {
    const s = await setup({ swarmDispatchSecret: 'dispatch-secret-xyz' })

    // External Admin Pipeline dispatch using shared secret
    const dispatchRes = await fetch(`${s.base}/api/v1/swarm/missions/dispatch`, {
      method: 'POST',
      headers: s.auth('dispatch-secret-xyz'),
      body: JSON.stringify({
        kind: 'social_brief',
        title: 'Release Summary Brief',
        summary: 'Public summary of the unified DKG Swarm release with verified links.',
        proposedAngle: 'Plainspoken developer overview.',
        primarySources: ['https://opendkg.org']
      })
    })
    expect(dispatchRes.status).toBe(201)

    // Secret leak is rejected fail-closed
    const leakyRes = await fetch(`${s.base}/api/v1/swarm/missions/dispatch`, {
      method: 'POST',
      headers: s.auth('dispatch-secret-xyz'),
      body: JSON.stringify({
        kind: 'social_brief',
        title: 'Bad Brief',
        summary: 'Leaking OpenDKG/roadmap internal doc details.',
        proposedAngle: 'Should be blocked.',
        primarySources: ['https://opendkg.org']
      })
    })
    expect(leakyRes.status).toBe(400)

    const listRes = await fetch(`${s.base}/api/v1/swarm/missions`)
    expect(listRes.status).toBe(200)
    const listJson = (await listRes.json()) as { count: number }
    expect(listJson.count).toBe(1)

    // Plain human member CANNOT approve a workflow gate or dispatch community mission
    const wfRes = await fetch(`${s.base}/api/v1/workflows`, {
      method: 'POST',
      headers: s.auth(s.adminTok),
      body: JSON.stringify({
        workspaceId: s.ws.id,
        projectId: s.proj.id,
        title: 'Admin Dispatch Pipeline',
        adminOnly: true,
        nodes: [
          {
            id: 'd1',
            kind: 'dispatch_community_mission',
            label: 'Dispatch Brief',
            x: 100,
            y: 100,
            config: { description: 'Community awareness brief ready for dispatch.' }
          }
        ],
        edges: []
      })
    })
    expect(wfRes.status).toBe(201)
    const wf = (await wfRes.json()) as { id: string }

    const memberRun = await fetch(`${s.base}/api/v1/workflows/${wf.id}/run`, {
      method: 'POST',
      headers: s.auth(s.memberTok),
      body: JSON.stringify({ humanApproved: true })
    })
    expect(memberRun.status).toBe(403)

    const adminRun = await fetch(`${s.base}/api/v1/workflows/${wf.id}/run`, {
      method: 'POST',
      headers: s.auth(s.adminTok),
      body: JSON.stringify({ humanApproved: true })
    })
    expect(adminRun.status).toBe(200)
    const listAfter = (await (await fetch(`${s.base}/api/v1/swarm/missions`)).json()) as { count: number }
    expect(listAfter.count).toBe(2)

    // Admin mints writer code; member cannot
    const denyCode = await fetch(`${s.base}/api/v1/swarm/writer-codes`, {
      method: 'POST',
      headers: s.auth(s.memberTok),
      body: JSON.stringify({ memo: 'nope' })
    })
    expect(denyCode.status).toBe(403)
    const okCode = await fetch(`${s.base}/api/v1/swarm/writer-codes`, {
      method: 'POST',
      headers: s.auth(s.adminTok),
      body: JSON.stringify({ memo: 'community-contributor' })
    })
    expect(okCode.status).toBe(201)
    expect(((await okCode.json()) as { code: string }).code).toMatch(/^swm_/)
  })
})
