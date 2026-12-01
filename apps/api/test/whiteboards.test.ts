// SPDX-License-Identifier: GPL-3.0-or-later
import { inflateSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import WebSocket from 'ws'
import * as Y from 'yjs'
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
  migrate,
  openSqliteDatabase,
  type DbHandle,
  type IdentityStore,
  type LedgerStore,
  type NodeStore,
  type WhiteboardStore
} from '@opendkg/db'
import { generateToken, hashToken } from '@opendkg/identity'
import { extractElementsFromYjs } from '../src/routes/whiteboard-export.js'
import { createApiServer } from '../src/server.js'
import { attachWebSocket, createEventBus } from '../src/ws.js'

interface Ctx {
  base: string
  wsBase: string
  handle: DbHandle
  store: NodeStore
  identity: IdentityStore
  ledger: LedgerStore
  whiteboards: WhiteboardStore
  tokens: Record<'admin' | 'maintainer' | 'member' | 'viewer' | 'modPublicMember' | 'stranger', string>
  ids: {
    workspaceId: string
    projectId: string
    publicModuleId: string
    secretModuleId: string
    adminId: string
    memberId: string
  }
  close(): Promise<void>
}

async function startWhiteboardApi(): Promise<Ctx> {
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
  const whiteboards = createWhiteboardStore(handle)
  const bus = createEventBus()

  const workspace = await identity.createWorkspace({ slug: 'wb-ws', name: 'Whiteboard WS' })
  const project = await identity.createProject({ workspaceId: workspace.id, slug: 'core', name: 'Core' })
  const publicModule = await identity.createModule({ projectId: project.id, slug: 'public', name: 'Public' })
  const secretModule = await identity.createModule({ projectId: project.id, slug: 'secret', name: 'Secret' })

  const admin = await identity.createPrincipal({ kind: 'human', displayName: 'Admin' })
  const maintainer = await identity.createPrincipal({ kind: 'human', displayName: 'Maintainer' })
  const member = await identity.createPrincipal({ kind: 'human', displayName: 'Member' })
  const viewer = await identity.createPrincipal({ kind: 'human', displayName: 'Viewer' })
  const modPublicMember = await identity.createPrincipal({ kind: 'human', displayName: 'PublicOnly' })
  const stranger = await identity.createPrincipal({ kind: 'human', displayName: 'Stranger' })

  await identity.createMembership({ workspaceId: workspace.id, principalId: admin.id, role: 'admin' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: maintainer.id, role: 'maintainer' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: member.id, role: 'member' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: viewer.id, role: 'viewer' })
  // Only has write access to publicModule, NO access to secretModule
  await identity.createMembership({
    workspaceId: workspace.id,
    principalId: modPublicMember.id,
    role: 'member',
    moduleId: publicModule.id
  })

  const tokens = {} as Ctx['tokens']
  for (const [name, principal] of Object.entries({ admin, maintainer, member, viewer, modPublicMember, stranger })) {
    const token = generateToken()
    await identity.createToken({ principalId: principal.id, tokenHash: hashToken(token), label: name })
    tokens[name as keyof Ctx['tokens']] = token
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
    whiteboards,
    bus
  })
  const ws = attachWebSocket({ server, store, identity, bus, whiteboards })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  return {
    base: `http://127.0.0.1:${port}`,
    wsBase: `ws://127.0.0.1:${port}`,
    handle,
    store,
    identity,
    ledger,
    whiteboards,
    tokens,
    ids: {
      workspaceId: workspace.id,
      projectId: project.id,
      publicModuleId: publicModule.id,
      secretModuleId: secretModule.id,
      adminId: admin.id,
      memberId: member.id
    },
    async close() {
      await ws.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await store.close()
    }
  }
}

async function req(
  ctx: Ctx,
  method: string,
  path: string,
  token?: string,
  body?: unknown
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = {}
  if (token) headers.authorization = `Bearer ${token}`
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${ctx.base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const json = (await res.json()) as Record<string, unknown>
  return { status: res.status, json }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise((r) => setTimeout(r, 15))
  }
}

let activeCtx: Ctx | undefined

afterEach(async () => {
  await activeCtx?.close()
  activeCtx = undefined
})

describe('Whiteboard API, Yjs WS sync/awareness, RBAC Smart Cards, Snapshots, and Exports (#48)', () => {
  it('converges concurrent multi-client Yjs edits over WS without data loss and exchanges awareness cursors', async () => {
    const ctx = await startWhiteboardApi()
    activeCtx = ctx

    const created = await req(ctx, 'POST', '/api/v1/whiteboards', ctx.tokens.member, {
      workspaceId: ctx.ids.workspaceId,
      projectId: ctx.ids.projectId,
      moduleId: ctx.ids.publicModuleId,
      title: 'Architecture Canvas'
    })
    expect(created.status).toBe(201)
    const wbId = (created.json.whiteboard as { id: string }).id

    const msgsA: Record<string, unknown>[] = []
    const msgsB: Record<string, unknown>[] = []
    const wsA = new WebSocket(
      `${ctx.wsBase}/api/v1/ws?workspaceId=${ctx.ids.workspaceId}&topic=whiteboard:${wbId}`,
      { headers: { authorization: `Bearer ${ctx.tokens.member}` } }
    )
    const wsB = new WebSocket(
      `${ctx.wsBase}/api/v1/ws?workspaceId=${ctx.ids.workspaceId}&topic=whiteboard:${wbId}`,
      { headers: { authorization: `Bearer ${ctx.tokens.admin}` } }
    )
    wsA.on('message', (d) => msgsA.push(JSON.parse(d.toString()) as Record<string, unknown>))
    wsB.on('message', (d) => msgsB.push(JSON.parse(d.toString()) as Record<string, unknown>))

    try {
      await waitFor(() => msgsA.some((m) => m.type === 'yjs.sync') && msgsB.some((m) => m.type === 'yjs.sync'))

      const docA = new Y.Doc()
      const docB = new Y.Doc()
      const syncA = msgsA.find((m) => m.type === 'yjs.sync')!
      const syncB = msgsB.find((m) => m.type === 'yjs.sync')!
      expect(syncA.canWrite).toBe(true)
      Y.applyUpdate(docA, Uint8Array.from(Buffer.from(String(syncA.stateBase64), 'base64')))
      Y.applyUpdate(docB, Uint8Array.from(Buffer.from(String(syncB.stateBase64), 'base64')))

      // Both clients edit concurrently offline-style before applying each other's updates
      let updA!: Uint8Array
      let updB!: Uint8Array
      docA.on('update', (u: Uint8Array, origin: unknown) => {
        if (origin === 'local') updA = u
      })
      docB.on('update', (u: Uint8Array, origin: unknown) => {
        if (origin === 'local') updB = u
      })

      docA.transact(() => {
        docA.getMap('elements').set('sticky-1', {
          id: 'sticky-1',
          kind: 'sticky',
          x: 50,
          y: 60,
          w: 180,
          h: 120,
          text: 'From Member'
        })
        docA.getArray('order').push(['sticky-1'])
      }, 'local')

      docB.transact(() => {
        docB.getMap('elements').set('rect-1', {
          id: 'rect-1',
          kind: 'rect',
          x: 320,
          y: 80,
          w: 180,
          h: 90,
          text: 'From Admin'
        })
        docB.getArray('order').push(['rect-1'])
      }, 'local')

      wsA.send(JSON.stringify({ type: 'yjs.update', updateBase64: Buffer.from(updA).toString('base64') }))
      wsB.send(JSON.stringify({ type: 'yjs.update', updateBase64: Buffer.from(updB).toString('base64') }))

      // Awareness cursor exchange
      wsA.send(JSON.stringify({ type: 'yjs.awareness', state: { name: 'Member', cursor: { x: 140, y: 220 } } }))

      await waitFor(() =>
        msgsA.some((m) => m.type === 'yjs.update') &&
        msgsB.some((m) => m.type === 'yjs.update') &&
        msgsB.some((m) => m.type === 'yjs.awareness')
      )

      const uForA = msgsA.find((m) => m.type === 'yjs.update')!
      const uForB = msgsB.find((m) => m.type === 'yjs.update')!
      Y.applyUpdate(docA, Uint8Array.from(Buffer.from(String(uForA.updateBase64), 'base64')), 'remote')
      Y.applyUpdate(docB, Uint8Array.from(Buffer.from(String(uForB.updateBase64), 'base64')), 'remote')

      // Both docs converged to identical element set without data loss
      expect(docA.getMap('elements').size).toBe(2)
      expect(docB.getMap('elements').size).toBe(2)
      expect(docA.getMap('elements').get('sticky-1')).toMatchObject({ text: 'From Member' })
      expect(docA.getMap('elements').get('rect-1')).toMatchObject({ text: 'From Admin' })
      expect(docB.getMap('elements').get('sticky-1')).toMatchObject({ text: 'From Member' })
      expect(docB.getMap('elements').get('rect-1')).toMatchObject({ text: 'From Admin' })

      // Viewer cannot send yjs.update over WS
      const msgsV: Record<string, unknown>[] = []
      const wsV = new WebSocket(
        `${ctx.wsBase}/api/v1/ws?workspaceId=${ctx.ids.workspaceId}&topic=whiteboard:${wbId}`,
        { headers: { authorization: `Bearer ${ctx.tokens.viewer}` } }
      )
      wsV.on('message', (d) => msgsV.push(JSON.parse(d.toString()) as Record<string, unknown>))
      await waitFor(() => msgsV.some((m) => m.type === 'yjs.sync'))
      expect(msgsV.find((m) => m.type === 'yjs.sync')?.canWrite).toBe(false)
      wsV.send(JSON.stringify({ type: 'yjs.update', updateBase64: Buffer.from(updA).toString('base64') }))
      await waitFor(() => msgsV.some((m) => m.type === 'error' && m.code === 'forbidden'))
      wsV.close()

      docA.destroy()
      docB.destroy()
    } finally {
      wsA.close()
      wsB.close()
    }
  })

  it('enforces Smart Card RBAC attachment, degrades unreadable Smart Cards to not available, and streams node:<id> live updates', async () => {
    const ctx = await startWhiteboardApi()
    activeCtx = ctx

    const wbRes = await req(ctx, 'POST', '/api/v1/whiteboards', ctx.tokens.admin, {
      workspaceId: ctx.ids.workspaceId,
      projectId: ctx.ids.projectId,
      moduleId: ctx.ids.publicModuleId,
      title: 'Cross-module Board'
    })
    const wbId = (wbRes.json.whiteboard as { id: string }).id

    const publicTask = await ctx.store.create({
      type: 'task',
      workspaceId: ctx.ids.workspaceId,
      projectId: ctx.ids.projectId,
      moduleId: ctx.ids.publicModuleId,
      key: 'task/pub-1',
      title: 'Public Task Alpha',
      status: 'backlog',
      createdBy: ctx.ids.adminId
    })

    const secretPage = await ctx.store.create({
      type: 'page',
      workspaceId: ctx.ids.workspaceId,
      projectId: ctx.ids.projectId,
      moduleId: ctx.ids.secretModuleId,
      key: 'secret/credentials-design',
      title: 'Confidential Key Rotation',
      status: 'published',
      createdBy: ctx.ids.adminId
    })

    // modPublicMember cannot attach secretPage -> 403
    const deniedAttach = await req(ctx, 'POST', `/api/v1/whiteboards/${wbId}/cards`, ctx.tokens.modPublicMember, {
      elementId: 'card-secret',
      refNodeId: secretPage.id,
      label: 'document',
      x: 100,
      y: 100,
      w: 240,
      h: 112
    })
    expect(deniedAttach.status).toBe(403)

    // Admin attaches both publicTask and secretPage as Smart Cards
    const attachPub = await req(ctx, 'POST', `/api/v1/whiteboards/${wbId}/cards`, ctx.tokens.admin, {
      elementId: 'card-pub',
      refNodeId: publicTask.id,
      label: 'task',
      x: 40,
      y: 60,
      w: 240,
      h: 112
    })
    expect(attachPub.status).toBe(201)

    const attachSec = await req(ctx, 'POST', `/api/v1/whiteboards/${wbId}/cards`, ctx.tokens.admin, {
      elementId: 'card-sec',
      refNodeId: secretPage.id,
      label: 'decision',
      x: 320,
      y: 60,
      w: 240,
      h: 112
    })
    expect(attachSec.status).toBe(201)

    // When modPublicMember reads the whiteboard, secretPage Smart Card degrades without leaking title/status
    const memberRead = await req(ctx, 'GET', `/api/v1/whiteboards/${wbId}`, ctx.tokens.modPublicMember)
    expect(memberRead.status).toBe(200)
    const cards = memberRead.json.cards as Array<Record<string, unknown>>
    const pubCard = cards.find((c) => c.elementId === 'card-pub')!
    const secCard = cards.find((c) => c.elementId === 'card-sec')!
    expect(pubCard.available).toBe(true)
    expect((pubCard.node as Record<string, unknown>).title).toBe('Public Task Alpha')

    expect(secCard.available).toBe(false)
    expect(secCard.label).toBe('not available')
    expect(secCard.node).toBeNull()
    expect(JSON.stringify(secCard)).not.toContain('Confidential Key Rotation')
    expect(JSON.stringify(secCard)).not.toContain('published')

    // Subscribe to node:<id> for publicTask over WS and verify live node update triggers event
    const ws = new WebSocket(
      `${ctx.wsBase}/api/v1/ws?workspaceId=${ctx.ids.workspaceId}&topic=whiteboard:${wbId}`,
      { headers: { authorization: `Bearer ${ctx.tokens.modPublicMember}` } }
    )
    const wsMsgs: Record<string, unknown>[] = []
    ws.on('message', (d) => wsMsgs.push(JSON.parse(d.toString()) as Record<string, unknown>))
    try {
      await waitFor(() => wsMsgs.some((m) => m.type === 'yjs.sync'))
      ws.send(JSON.stringify({ type: 'subscribe', topics: [`node:${publicTask.id}`, `node:${secretPage.id}`] }))
      await waitFor(() => wsMsgs.some((m) => m.type === 'subscribed'))
      const subFrame = wsMsgs.find((m) => m.type === 'subscribed')!
      // secretPage subscription must NOT be granted to modPublicMember
      expect(subFrame.topics).toEqual([`node:${publicTask.id}`])

      // Patch publicTask via API -> event arrives on WS
      const patchRes = await fetch(`${ctx.base}/api/v1/nodes/${publicTask.id}`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${ctx.tokens.modPublicMember}`,
          'content-type': 'application/json',
          'if-match': `"${publicTask.version}"`
        },
        body: JSON.stringify({ title: 'Public Task Alpha Updated', status: 'in_progress' })
      })
      expect(patchRes.status).toBe(200)

      await waitFor(() =>
        wsMsgs.some(
          (m) => m.type === 'event' && (m.event as Record<string, unknown>).nodeId === publicTask.id
        )
      )
    } finally {
      ws.close()
    }
  })

  it('enforces non-destructive snapshot restore permissions and exports SVG, PNG, and PDF with produced links', async () => {
    const ctx = await startWhiteboardApi()
    activeCtx = ctx

    const wbRes = await req(ctx, 'POST', '/api/v1/whiteboards', ctx.tokens.member, {
      workspaceId: ctx.ids.workspaceId,
      projectId: ctx.ids.projectId,
      moduleId: ctx.ids.publicModuleId,
      title: 'Release Diagram'
    })
    const wb = wbRes.json.whiteboard as { id: string; nodeId: string }

    // Add Yjs element + snapshot rev 2
    const doc = new Y.Doc()
    doc.transact(() => {
      doc.getMap('elements').set('s1', { id: 's1', kind: 'sticky', x: 50, y: 50, w: 180, h: 120, text: 'Milestone 1' })
      doc.getMap('elements').set('r1', { id: 'r1', kind: 'rect', x: 280, y: 60, w: 160, h: 90, text: 'API Service' })
      doc.getMap('elements').set('c1', { id: 'c1', kind: 'connector', x: 230, y: 100, w: 50, h: 0, endX: 280, endY: 100 })
      doc.getArray('order').push(['s1', 'r1', 'c1'])
    })
    const updRes = await req(ctx, 'POST', `/api/v1/whiteboards/${wb.id}/updates`, ctx.tokens.member, {
      updateBase64: Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')
    })
    expect(updRes.status).toBe(201)
    doc.destroy()

    const snap2 = await req(ctx, 'POST', `/api/v1/whiteboards/${wb.id}/snapshots`, ctx.tokens.member, {
      reason: 'manual'
    })
    expect(snap2.status).toBe(201)
    expect((snap2.json.snapshot as { revision: number }).revision).toBe(2)

    // Member/Viewer cannot restore snapshot -> 403
    const memberRestore = await req(ctx, 'POST', `/api/v1/whiteboards/${wb.id}/snapshots/1/restore`, ctx.tokens.member, {})
    expect(memberRestore.status).toBe(403)

    // Maintainer can restore revision 1 non-destructively -> creates revision 3
    const restored = await req(
      ctx,
      'POST',
      `/api/v1/whiteboards/${wb.id}/snapshots/1/restore`,
      ctx.tokens.maintainer,
      {}
    )
    expect(restored.status).toBe(201)
    expect((restored.json.snapshot as { revision: number; restoredFromRevision: number }).revision).toBe(3)
    expect((restored.json.snapshot as { restoredFromRevision: number }).restoredFromRevision).toBe(1)

    // Restore revision 2 so exports render the 3 elements
    const restored2 = await req(
      ctx,
      'POST',
      `/api/v1/whiteboards/${wb.id}/snapshots/2/restore`,
      ctx.tokens.admin,
      {}
    )
    expect(restored2.status).toBe(201)
    expect((restored2.json.snapshot as { revision: number }).revision).toBe(4)

    // Viewer cannot persist an export file node/link/event -> 403
    const viewerPersistDenied = await req(ctx, 'POST', `/api/v1/whiteboards/${wb.id}/export`, ctx.tokens.viewer, {
      format: 'svg'
    })
    expect(viewerPersistDenied.status).toBe(403)

    // Viewer can render read-only with explicit persist: false without creating DB mutations
    const viewerRenderOnly = await req(ctx, 'POST', `/api/v1/whiteboards/${wb.id}/export`, ctx.tokens.viewer, {
      format: 'svg',
      persist: false
    })
    expect(viewerRenderOnly.status).toBe(200)
    expect(viewerRenderOnly.json.persisted).toBe(false)
    expect(viewerRenderOnly.json.fileNode).toBeNull()
    expect(String(viewerRenderOnly.json.contentText)).toContain('<svg')
    expect((await ctx.store.links(wb.nodeId)).outgoing.filter((l) => l.relation === 'produced')).toHaveLength(0)
    expect(await ctx.ledger.events({ workspaceId: ctx.ids.workspaceId, type: 'whiteboard.exported' })).toHaveLength(0)

    // Member (write access) persists SVG, PNG, and PDF exports
    const svgExp = await req(ctx, 'POST', `/api/v1/whiteboards/${wb.id}/export`, ctx.tokens.member, { format: 'svg' })
    expect(svgExp.status).toBe(201)
    expect(svgExp.json.mimeType).toBe('image/svg+xml')
    expect(String(svgExp.json.contentText)).toContain('<svg')
    expect(String(svgExp.json.contentText)).toContain('Milestone 1')
    expect((svgExp.json.link as { relation: string }).relation).toBe('produced')

    const pngExp = await req(ctx, 'POST', `/api/v1/whiteboards/${wb.id}/export`, ctx.tokens.member, { format: 'png' })
    expect(pngExp.status).toBe(201)
    expect(pngExp.json.mimeType).toBe('image/png')
    const pngBytes = Buffer.from(String(pngExp.json.contentBase64), 'base64')
    expect(pngBytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    expect(pngBytes.includes(Buffer.from('IHDR'))).toBe(true)
    expect(pngBytes.includes(Buffer.from('IEND'))).toBe(true)

    const pdfExp = await req(ctx, 'POST', `/api/v1/whiteboards/${wb.id}/export`, ctx.tokens.member, { format: 'pdf' })
    expect(pdfExp.status).toBe(201)
    expect(pdfExp.json.mimeType).toBe('application/pdf')
    const pdfText = Buffer.from(String(pdfExp.json.contentBase64), 'base64').toString('ascii')
    expect(pdfText.startsWith('%PDF-1.4')).toBe(true)
    expect(pdfText).toContain('Milestone 1')
    expect(pdfText.trimEnd().endsWith('%%EOF')).toBe(true)

    // Verify produced links and ledger audit entries
    const links = await ctx.store.links(wb.nodeId)
    const produced = links.outgoing.filter((l) => l.relation === 'produced')
    expect(produced).toHaveLength(3)

    const ledgerEvents = await ctx.ledger.events({ workspaceId: ctx.ids.workspaceId, type: 'whiteboard.exported' })
    expect(ledgerEvents).toHaveLength(3)
    const chain = await ctx.ledger.verifyChain(ctx.ids.workspaceId)
    expect(chain.valid).toBe(true)

    // Stranger cannot access whiteboard or export download -> 403
    const fileId = (svgExp.json.fileNode as { id: string }).id
    const strangerDl = await fetch(`${ctx.base}/api/v1/whiteboards/${wb.id}/exports/${fileId}`, {
      headers: { authorization: `Bearer ${ctx.tokens.stranger}` }
    })
    expect(strangerDl.status).toBe(403)
  })

  it('rasterizes text labels, Smart Cards, true ellipses, diamonds, freehand strokes, and arrowheads in PNG exports (#108)', async () => {
    const ctx = await startWhiteboardApi()
    activeCtx = ctx

    const wbRes = await req(ctx, 'POST', '/api/v1/whiteboards', ctx.tokens.admin, {
      workspaceId: ctx.ids.workspaceId,
      projectId: ctx.ids.projectId,
      moduleId: ctx.ids.publicModuleId,
      title: 'Shape Fidelity Board'
    })
    const wb = wbRes.json.whiteboard as { id: string }

    const publicTask = await ctx.store.create({
      type: 'task',
      workspaceId: ctx.ids.workspaceId,
      projectId: ctx.ids.projectId,
      moduleId: ctx.ids.publicModuleId,
      key: 'task/png-1',
      title: 'Visible Card',
      status: 'in_progress',
      createdBy: ctx.ids.adminId
    })
    const secretNode = await ctx.store.create({
      type: 'page',
      workspaceId: ctx.ids.workspaceId,
      projectId: ctx.ids.projectId,
      moduleId: ctx.ids.secretModuleId,
      key: 'secret/png-hidden',
      title: 'Top Secret Node',
      status: 'published',
      createdBy: ctx.ids.adminId
    })

    await req(ctx, 'POST', `/api/v1/whiteboards/${wb.id}/cards`, ctx.tokens.admin, {
      elementId: 'card-vis',
      refNodeId: publicTask.id,
      label: 'task',
      x: 400,
      y: 260,
      w: 220,
      h: 110
    })
    await req(ctx, 'POST', `/api/v1/whiteboards/${wb.id}/cards`, ctx.tokens.admin, {
      elementId: 'card-sec',
      refNodeId: secretNode.id,
      label: 'decision',
      x: 400,
      y: 400,
      w: 220,
      h: 110
    })

    const doc = new Y.Doc()
    doc.transact(() => {
      doc.getMap('elements').set('ell-1', { id: 'ell-1', kind: 'ellipse', x: 60, y: 80, w: 160, h: 100, text: 'EL' })
      doc.getMap('elements').set('dia-1', { id: 'dia-1', kind: 'diamond', x: 260, y: 80, w: 140, h: 100, text: 'OK' })
      doc.getMap('elements').set('conn-1', { id: 'conn-1', kind: 'connector', x: 220, y: 130, w: 40, h: 0, endX: 260, endY: 130, stroke: '#dc2626' })
      doc.getMap('elements').set('free-1', {
        id: 'free-1',
        kind: 'freehand',
        x: 60,
        y: 240,
        w: 120,
        h: 40,
        stroke: '#9333ea',
        points: [
          { x: 0, y: 20 },
          { x: 60, y: 0 },
          { x: 120, y: 35 }
        ]
      })
      doc.getMap('elements').set('card-vis', { id: 'card-vis', kind: 'smart_card', x: 400, y: 260, w: 220, h: 110, refNodeId: publicTask.id, cardLabel: 'task' })
      doc.getMap('elements').set('card-sec', { id: 'card-sec', kind: 'smart_card', x: 400, y: 400, w: 220, h: 110, refNodeId: secretNode.id, cardLabel: 'decision' })
      doc.getArray('order').push(['ell-1', 'dia-1', 'conn-1', 'free-1', 'card-vis', 'card-sec'])
    })
    await req(ctx, 'POST', `/api/v1/whiteboards/${wb.id}/updates`, ctx.tokens.admin, {
      updateBase64: Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')
    })
    doc.destroy()

    // Export as modPublicMember (cannot read secretNode)
    const pngExp = await req(ctx, 'POST', `/api/v1/whiteboards/${wb.id}/export`, ctx.tokens.modPublicMember, { format: 'png' })
    expect(pngExp.status).toBe(201)
    const png = Buffer.from(String(pngExp.json.contentBase64), 'base64')

    // Parse IHDR & IDAT chunks to inspect exact RGBA pixels
    const pngWidth = png.readUInt32BE(16)
    const pngHeight = png.readUInt32BE(20)
    expect(pngWidth).toBeGreaterThanOrEqual(640)
    expect(pngHeight).toBeGreaterThanOrEqual(420)

    const idatStart = png.indexOf(Buffer.from('IDAT'))
    expect(idatStart).toBeGreaterThan(8)
    const idatLen = png.readUInt32BE(idatStart - 4)
    const rawScanlines = inflateSync(png.subarray(idatStart + 4, idatStart + 4 + idatLen))
    const stride = pngWidth * 4 + 1
    const pixelAt = (px: number, py: number): [number, number, number] => {
      const idx = py * stride + 1 + px * 4
      return [rawScanlines[idx]!, rawScanlines[idx + 1]!, rawScanlines[idx + 2]!]
    }

    // Bounds offset puts minX = 60 - 48 = 12, minY = 80 - 56 = 24
    const ox = 12
    const oy = 24

    // 1. Header text renders dark ink pixels inside header bar (y in 8..22)
    let headerDarkPixels = 0
    for (let x = 10; x < 240; x += 1) {
      for (let y = 8; y <= 22; y += 1) {
        const [r, g, b] = pixelAt(x, y)
        if (r < 60 && g < 60 && b < 80) headerDarkPixels += 1
      }
    }
    expect(headerDarkPixels).toBeGreaterThan(30)

    // 2. Ellipse: bbox corner stays pure white (255,255,255), center-ish inside stays green-tinted (#dcfce7 = 220,252,231)
    expect(pixelAt(60 - ox + 2, 80 - oy + 2)).toEqual([255, 255, 255])
    expect(pixelAt(60 - ox + 40, 80 - oy + 20)).toEqual([220, 252, 231])

    // 3. Diamond: bbox corner stays white, interior upper-mid stays diamond fill (#fae8ff = 250,232,255)
    expect(pixelAt(260 - ox + 3, 80 - oy + 3)).toEqual([255, 255, 255])
    expect(pixelAt(260 - ox + 70, 80 - oy + 25)).toEqual([250, 232, 255])

    // 4. Connector arrowhead: red pixels (#dc2626 = 220,38,38) appear symmetrically above & below tip shaft
    expect(pixelAt(260 - ox - 5, 130 - oy - 2)).toEqual([220, 38, 38])
    expect(pixelAt(260 - ox - 5, 130 - oy + 2)).toEqual([220, 38, 38])

    // 5. Freehand stroke draws purple (#9333ea = 147,51,234) at intermediate segment point (90, 250)
    expect(pixelAt(60 - ox, 240 - oy + 20)).toEqual([147, 51, 234])

    // 6. Smart Card renders text ink pixels inside title region (y = 260-oy+29 .. 260-oy+43)
    let cardTextPixels = 0
    for (let x = 400 - ox + 10; x < 400 - ox + 180; x += 1) {
      for (let y = 260 - oy + 29; y <= 260 - oy + 43; y += 1) {
        const [r, g, b] = pixelAt(x, y)
        if (r < 40 && g < 40 && b < 60) cardTextPixels += 1
      }
    }
    expect(cardTextPixels).toBeGreaterThan(20)
  })

  it('bounds PNG rasterizer geometry, finite coordinates, strokeWidth, and points count to prevent DoS (#119)', async () => {
    const ctx = await startWhiteboardApi()
    activeCtx = ctx

    const wbRes = await req(ctx, 'POST', '/api/v1/whiteboards', ctx.tokens.admin, {
      workspaceId: ctx.ids.workspaceId,
      projectId: ctx.ids.projectId,
      moduleId: ctx.ids.publicModuleId,
      title: 'Bounded Rasterizer Board'
    })
    const wb = wbRes.json.whiteboard as { id: string }

    const manyPoints = Array.from({ length: 5000 }, (_, i) => ({
      x: (i % 100) * 2,
      y: Math.floor(i / 100) * 2
    }))

    const doc = new Y.Doc()
    doc.transact(() => {
      doc.getMap('elements').set('bad-nan', { id: 'bad-nan', kind: 'rect', x: Number.NaN, y: 10, w: 80, h: 40 })
      doc.getMap('elements').set('bad-inf', { id: 'bad-inf', kind: 'ellipse', x: 10, y: Number.POSITIVE_INFINITY, w: 80, h: 40 })
      doc.getMap('elements').set('bad-conn', {
        id: 'bad-conn',
        kind: 'connector',
        x: 20,
        y: 20,
        w: 40,
        h: 40,
        endX: Number.POSITIVE_INFINITY,
        endY: Number.NaN
      })
      doc.getMap('elements').set('huge-freehand', {
        id: 'huge-freehand',
        kind: 'freehand',
        x: 40,
        y: 40,
        w: 200,
        h: 120,
        stroke: '#0f172a',
        strokeWidth: 10000,
        points: [...manyPoints, { x: Number.NaN, y: Number.POSITIVE_INFINITY }]
      })
      doc.getMap('elements').set('valid-rect', {
        id: 'valid-rect',
        kind: 'rect',
        x: 300,
        y: 60,
        w: 120,
        h: 70,
        text: 'Safe'
      })
      doc.getArray('order').push(['bad-nan', 'bad-inf', 'bad-conn', 'huge-freehand', 'valid-rect'])
    })
    const stateBase64 = Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')
    await req(ctx, 'POST', `/api/v1/whiteboards/${wb.id}/updates`, ctx.tokens.admin, {
      updateBase64: stateBase64
    })
    doc.destroy()

    const extracted = extractElementsFromYjs(stateBase64)
    expect(extracted.map((e) => e.id)).toEqual(['huge-freehand', 'valid-rect'])
    expect(extracted[0]!.strokeWidth).toBe(24)
    expect(extracted[0]!.points).toHaveLength(4096)

    const pngExp = await req(ctx, 'POST', `/api/v1/whiteboards/${wb.id}/export`, ctx.tokens.member, {
      format: 'png',
      persist: false
    })
    expect(pngExp.status).toBe(200)
    const pngBytes = Buffer.from(String(pngExp.json.contentBase64), 'base64')
    expect(pngBytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    expect(pngBytes.includes(Buffer.from('IEND'))).toBe(true)

    const svgExp = await req(ctx, 'POST', `/api/v1/whiteboards/${wb.id}/export`, ctx.tokens.member, {
      format: 'svg',
      persist: false
    })
    expect(svgExp.status).toBe(200)
    expect(String(svgExp.json.contentText)).toContain('stroke-width="24"')
    expect(String(svgExp.json.contentText)).toContain('data-id="valid-rect"')
    expect(String(svgExp.json.contentText)).not.toContain('bad-nan')
    expect(String(svgExp.json.contentText)).not.toContain('bad-inf')
    expect(String(svgExp.json.contentText)).not.toContain('bad-conn')
    expect(String(svgExp.json.contentText)).not.toContain('NaN')
    expect(String(svgExp.json.contentText)).not.toContain('Infinity')
  })
})
