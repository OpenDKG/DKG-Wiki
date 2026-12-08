// SPDX-License-Identifier: GPL-3.0-or-later
import { createServer } from 'node:http'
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

describe('Sidekick Two-Way Bridge & Tool-Bound Chat API', () => {
  const closers: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!()
    }
  })

  it('supports Wiki <-> Sidekick push/pull/sync and Sidekick Chat executing Wiki tools', async () => {
    // 1. Mock local DKG Sidekick daemon
    const sidekickItems: Array<{ id: string; mode: string; title: string; body: string; tags?: string[]; updatedAt: string }> = [
      {
        id: 'sk-1',
        mode: 'note',
        title: 'Captured in Sidekick',
        body: 'Initial note from floating companion',
        tags: ['inbox'],
        updatedAt: '2026-12-08T00:00:00.000Z'
      }
    ]

    const mockSidekick = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.from(c))
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {}

      if (req.method === 'GET' && url.pathname === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, version: '0.9.0' }))
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/items') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ items: sidekickItems }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/items') {
        const created = {
          id: `sk-${sidekickItems.length + 1}`,
          mode: String(body.mode ?? 'note'),
          title: String(body.title ?? 'Untitled'),
          body: String(body.body ?? ''),
          tags: Array.isArray(body.tags) ? (body.tags as string[]) : [],
          updatedAt: new Date().toISOString()
        }
        sidekickItems.push(created)
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify(created))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/ai/assist') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ provider: 'mock-sidekick-ai', body: `Sidekick AI reply for: ${String(body.prompt ?? '')}` }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => mockSidekick.listen(0, '127.0.0.1', resolve))
    const skPort = (mockSidekick.address() as { port: number }).port
    closers.push(() => new Promise<void>((resolve) => mockSidekick.close(() => resolve())))

    // 2. Start OpenDKG Workspace API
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
    const rawTok = generateToken()
    await identity.createToken({ principalId: admin.id, tokenHash: hashToken(rawTok), label: 'admin' })
    const ws = await identity.createWorkspace({ slug: 'sk-test', name: 'Sidekick Test' })
    const proj = await identity.createProject({ workspaceId: ws.id, slug: 'core', name: 'Core' })
    await identity.createMembership({ workspaceId: ws.id, principalId: admin.id, role: 'admin', moduleId: null })

    const apiServer = createApiServer({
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
    await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', resolve))
    closers.push(async () => {
      await new Promise<void>((resolve) => apiServer.close(() => resolve()))
      await store.close()
    })

    const base = `http://127.0.0.1:${(apiServer.address() as { port: number }).port}`
    const headers = { authorization: `Bearer ${rawTok}`, 'content-type': 'application/json' }

    // Configure Sidekick bridge URL to mock daemon
    const setRes = await fetch(`${base}/api/v1/sidekick/settings`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ url: `http://127.0.0.1:${skPort}` })
    })
    expect(setRes.status).toBe(200)
    const statusJson = (await setRes.json()) as { reachable: boolean; version: string }
    expect(statusJson.reachable).toBe(true)
    expect(statusJson.version).toBe('0.9.0')

    // Pull from Sidekick -> Wiki
    const pullRes = await fetch(`${base}/api/v1/sidekick/pull`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceId: ws.id, projectId: proj.id })
    })
    expect(pullRes.status).toBe(200)
    const pullJson = (await pullRes.json()) as { ok: boolean; pulled: number }
    expect(pullJson.ok).toBe(true)
    expect(pullJson.pulled).toBe(1)

    // Push from Wiki -> Sidekick (also verifies bulky content is auto-compacted for Sidekick)
    const longBody = `${'Detailed architecture paragraph with many details. '.repeat(25)}\n\`\`\`ts\nconst hugeCodeBlock = true\n\`\`\``
    const pushRes = await fetch(`${base}/api/v1/sidekick/push`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workspaceId: ws.id,
        mode: 'sticky',
        title: 'From Wiki Whiteboard with an excessively long title that must be condensed cleanly for Sidekick',
        body: longBody
      })
    })
    expect(pushRes.status).toBe(200)
    const pushJson = (await pushRes.json()) as { ok: boolean; sidekickItemId: string; compacted: boolean }
    expect(pushJson.ok).toBe(true)
    expect(pushJson.compacted).toBe(true)
    expect(pushJson.sidekickItemId).toBe('sk-2')
    expect(sidekickItems.length).toBe(2)
    expect(sidekickItems[1]!.title.length).toBeLessThanOrEqual(72)
    expect(sidekickItems[1]!.body.length).toBeLessThanOrEqual(190)

    // Sidekick Chat inside Wiki executing /task tool + Sidekick AI
    const chatRes = await fetch(`${base}/api/v1/sidekick/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workspaceId: ws.id,
        projectId: proj.id,
        prompt: '/task Ship two-way Sidekick sync'
      })
    })
    expect(chatRes.status).toBe(200)
    const chatJson = (await chatRes.json()) as {
      reply: string
      usedSidekickAi: boolean
      executedActions: Array<{ tool: string; ok: boolean }>
    }
    expect(chatJson.usedSidekickAi).toBe(true)
    expect(chatJson.reply).toContain('Ship two-way Sidekick sync')
    expect(chatJson.executedActions.some((a) => a.tool === 'create_task' && a.ok)).toBe(true)
  })
})
