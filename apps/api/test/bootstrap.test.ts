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
  migrate,
  openSqliteDatabase
} from '@opendkg/db'
import { createApiServer } from '../src/server.js'

describe('First-run browser bootstrap endpoints', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('allows one-time workspace creation on an empty DB and fails closed with 409 afterwards', async () => {
    const db = openSqliteDatabase(':memory:')
    await migrate(db)
    const store = createNodeStore(db)
    const identity = createIdentityStore(db)
    const server = createApiServer({
      version: 'test',
      store,
      identity,
      teams: createTeamStore(db),
      proposals: createProposalStore(db),
      tasks: createTaskStore(db),
      github: createGithubStore(db),
      ledger: createLedgerStore(db)
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('expected TCP address')
    const base = `http://127.0.0.1:${addr.port}`
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await store.close()
    })

    // 1. Fresh DB reports initialized: false
    const statusBefore = await fetch(`${base}/api/v1/bootstrap/status`)
    expect(statusBefore.status).toBe(200)
    expect(await statusBefore.json()).toEqual({ initialized: false })

    // 2. First-run bootstrap creates workspace, default project/module, and admin token
    const initRes = await fetch(`${base}/api/v1/bootstrap/init`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceName: 'My Team Wiki', adminName: 'Alice' })
    })
    expect(initRes.status).toBe(201)
    const created = (await initRes.json()) as {
      token: string
      workspace: { id: string; slug: string; name: string }
      principal: { id: string; displayName: string }
      project: { id: string; slug: string; name: string }
      module: { id: string; slug: string; name: string }
    }
    expect(created.token).toMatch(/^opd_/)
    expect(created.workspace.name).toBe('My Team Wiki')
    expect(created.workspace.slug).toBe('my-team-wiki')
    expect(created.principal.displayName).toBe('Alice')
    expect(created.project.slug).toBe('core')
    expect(created.module.slug).toBe('workspace')

    // 3. Returned token authenticates /api/v1/session
    const sessionRes = await fetch(`${base}/api/v1/session`, {
      headers: { authorization: `Bearer ${created.token}` }
    })
    expect(sessionRes.status).toBe(200)
    const session = (await sessionRes.json()) as { principal: { displayName: string } }
    expect(session.principal.displayName).toBe('Alice')

    // 4. Subsequent status reports initialized: true
    const statusAfter = await fetch(`${base}/api/v1/bootstrap/status`)
    expect(statusAfter.status).toBe(200)
    expect(await statusAfter.json()).toEqual({ initialized: true })

    // 5. Second bootstrap attempt fails closed with 409 Conflict
    const secondInit = await fetch(`${base}/api/v1/bootstrap/init`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceName: 'Hijack Attempt', adminName: 'Mallory' })
    })
    expect(secondInit.status).toBe(409)
  })
})
