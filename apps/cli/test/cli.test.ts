// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync, mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createApiServer } from '@opendkg/api'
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
  openSqliteDatabase
} from '@opendkg/db'
import { generateToken, hashToken, principalForToken } from '@opendkg/identity'
import { doctor } from '../src/doctor.js'
import { init } from '../src/init.js'
import { join, setup } from '../src/onboard.js'
import { checkDatabaseReady, serve } from '../src/serve.js'
import { generateServiceConfig, writeServiceConfig } from '../src/service.js'
import { exportToFile, importFromFile } from '../src/transfer.js'

const dir = mkdtempSync(joinPath(tmpdir(), 'opendkg-cli-'))
let counter = 0
const dbPath = () => joinPath(dir, `db-${++counter}.db`)

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('opendkg init', () => {
  it('creates a workspace, an admin and a working token', async () => {
    const result = await init({
      databaseUrl: dbPath(),
      workspaceName: 'Acme',
      workspaceSlug: 'acme',
      adminName: 'Ada'
    })

    expect(result.token).toMatch(/^opd_/)
    expect(result.workspace.name).toBe('Acme')
    expect(existsSync(result.databaseUrl)).toBe(true)

    const handle = openSqliteDatabase(result.databaseUrl)
    const identity = createIdentityStore(handle)
    const principal = await principalForToken(identity, hashToken(result.token))
    expect(principal?.displayName).toBe('Ada')
    handle.raw.close()
  })

  it('refuses to initialise an existing database', async () => {
    const path = dbPath()
    await init({ databaseUrl: path })
    await expect(init({ databaseUrl: path })).rejects.toThrow(/already initialised/)
  })
})

describe('opendkg doctor', () => {
  it('reports migrations, tables and honest warnings', async () => {
    const path = dbPath()
    await init({ databaseUrl: path })

    const report = await doctor(path)
    expect(report.database.dialect).toBe('sqlite')
    expect(report.database.migrations).toBeGreaterThan(0)
    expect(report.database.workspaces).toBe(1)
    expect(report.database.tables).toContain('nodes')
    expect(report.dkg.reachable).toBeNull()
    expect(report.warnings.some((warning) => warning.includes('DKG_URL'))).toBe(true)
  })
})

describe('export and import', () => {
  it('round-trips a database into an empty one', async () => {
    const source = dbPath()
    const target = dbPath()
    const out = joinPath(dir, 'export.json')

    const initResult = await init({ databaseUrl: source })
    const handle = openSqliteDatabase(source)
    await migrate(handle)
    const identity = createIdentityStore(handle)
    const project = await identity.createProject({
      workspaceId: initResult.workspace.id,
      slug: 'core',
      name: 'Core'
    })
    const nodes = createNodeStore(handle)
    await nodes.create({
      type: 'page',
      workspaceId: initResult.workspace.id,
      projectId: project.id,
      key: 'exported/page',
      title: 'Exported',
      body: 'hello',
      status: 'draft',
      createdBy: initResult.principal.id
    })
    handle.raw.close()

    const exported = await exportToFile(source, out)
    expect(exported.rows).toBeGreaterThan(0)

    const imported = await importFromFile(target, out)
    expect(imported.rows).toBe(exported.rows)

    const restored = openSqliteDatabase(target)
    const restoredNodes = createNodeStore(restored)
    const listed = await restoredNodes.list({ workspaceId: initResult.workspace.id, type: 'page' })
    expect(listed).toHaveLength(1)
    expect(listed[0]!.body).toBe('hello')
    restored.raw.close()
  })

  it('refuses to import into a non-empty database', async () => {
    const source = dbPath()
    const out = joinPath(dir, 'second.json')
    await init({ databaseUrl: source })
    await exportToFile(source, out)

    const target = dbPath()
    await init({ databaseUrl: target })
    await expect(importFromFile(target, out)).rejects.toThrow(/not empty/)
  })
})

describe('opendkg setup, join, and serve (#47)', () => {
  it('setup bootstraps workspace, admin token, default project, and default module in one command', async () => {
    const path = dbPath()
    const result = await setup({
      databaseUrl: path,
      workspaceName: 'Studio',
      workspaceSlug: 'studio',
      adminName: 'Grace',
      projectName: 'Platform Core',
      moduleName: 'Knowledge Base'
    })

    expect(result.token).toMatch(/^opd_/)
    expect(result.workspace.slug).toBe('studio')
    expect(result.project).toMatchObject({ slug: 'platform-core', name: 'Platform Core' })
    expect(result.module).toMatchObject({ slug: 'knowledge-base', name: 'Knowledge Base' })

    const handle = openSqliteDatabase(path)
    const teams = createTeamStore(handle)
    const projects = await teams.listProjects(result.workspace.id)
    expect(projects.map((p) => p.id)).toEqual([result.project.id])
    const modules = await teams.listModules(result.project.id)
    expect(modules.map((m) => m.id)).toEqual([result.module.id])
    handle.raw.close()
  })

  it('join accepts an invitation against a live createApiServer instance', async () => {
    const path = dbPath()
    const setupResult = await setup({
      databaseUrl: path,
      workspaceName: 'Team Alpha',
      workspaceSlug: 'team-alpha',
      adminName: 'Admin'
    })

    const handle = openSqliteDatabase(path)
    const store = createNodeStore(handle)
    const identity = createIdentityStore(handle)
    const teams = createTeamStore(handle)
    const proposals = createProposalStore(handle)
    const tasks = createTaskStore(handle)
    const github = createGithubStore(handle)
    const ledger = createLedgerStore(handle)
    const notes = createNoteStore(handle)

    const invitee = await identity.createPrincipal({ kind: 'human', displayName: 'Invitee' })
    const inviteeToken = generateToken()
    await identity.createToken({
      principalId: invitee.id,
      tokenHash: hashToken(inviteeToken),
      label: 'invitee'
    })

    const server = createApiServer({
      version: '0.0.0',
      store,
      identity,
      teams,
      proposals,
      tasks,
      github,
      ledger,
      notes
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as AddressInfo
      const apiUrl = `http://127.0.0.1:${port}`

      const inviteResponse = await fetch(`${apiUrl}/api/v1/workspaces/${setupResult.workspace.id}/invitations`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${setupResult.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          role: 'member',
          moduleId: setupResult.module.id
        })
      })
      expect(inviteResponse.status).toBe(201)
      const invite = (await inviteResponse.json()) as { token: string }

      const joined = await join({
        apiUrl,
        inviteToken: invite.token,
        bearerToken: inviteeToken
      })

      expect(joined).toEqual({
        workspace: expect.objectContaining({
          id: setupResult.workspace.id,
          slug: 'team-alpha',
          name: 'Team Alpha'
        }),
        role: 'member',
        moduleId: setupResult.module.id
      })
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await store.close()
    }
  })

  it('serve starts API, WS, and optional static web serving', async () => {
    const path = dbPath()
    const setupResult = await setup({ databaseUrl: path, workspaceName: 'Serve WS', workspaceSlug: 'serve-ws' })

    const webDir = joinPath(dir, 'web-dist')
    mkdirSync(joinPath(webDir, 'assets'), { recursive: true })
    writeFileSync(joinPath(webDir, 'index.html'), '<!doctype html><html><body>OpenDKG UI</body></html>', 'utf8')
    writeFileSync(joinPath(webDir, 'assets', 'app.js'), 'console.log("ok");', 'utf8')

    const running = await serve({
      databaseUrl: path,
      host: '127.0.0.1',
      port: 0,
      webDir
    })

    try {
      const health = await fetch(`${running.url}/healthz`)
      expect(health.status).toBe(200)
      expect(await health.json()).toEqual({ status: 'ok', version: '0.0.0' })

      const ready = await fetch(`${running.url}/readyz`)
      expect(ready.status).toBe(200)
      expect(await ready.json()).toEqual({ status: 'ready' })

      const workspacesRes = await fetch(`${running.url}/api/v1/workspaces`, {
        headers: { authorization: `Bearer ${setupResult.token}` }
      })
      expect(workspacesRes.status).toBe(200)
      const workspacesData = (await workspacesRes.json()) as { items: { id: string }[] }
      expect(workspacesData.items.map((w) => w.id)).toEqual([setupResult.workspace.id])

      const htmlRes = await fetch(`${running.url}/`)
      expect(htmlRes.status).toBe(200)
      expect(await htmlRes.text()).toContain('OpenDKG UI')

      const spaFallback = await fetch(`${running.url}/workspace/page`)
      expect(spaFallback.status).toBe(200)
      expect(await spaFallback.text()).toContain('OpenDKG UI')

      const jsRes = await fetch(`${running.url}/assets/app.js`)
      expect(jsRes.status).toBe(200)
      expect(jsRes.headers.get('content-type')).toContain('application/javascript')
    } finally {
      await running.close()
    }

    // Restarting serve against the same DB must preserve the federation node keypair
    const firstStatusRes = await (async () => {
      const s1 = await serve({ databaseUrl: path, host: '127.0.0.1', port: 0, webDir })
      try {
        const res = await fetch(`${s1.url}/api/v1/federation/status?workspaceId=${setupResult.workspace.id}`, {
          headers: { authorization: `Bearer ${setupResult.token}` }
        })
        return (await res.json()) as { nodeId: string; publicKey: string; encryptionPublicKey: string }
      } finally {
        await s1.close()
      }
    })()
    const s2 = await serve({ databaseUrl: path, host: '127.0.0.1', port: 0, webDir })
    try {
      const res2 = await fetch(`${s2.url}/api/v1/federation/status?workspaceId=${setupResult.workspace.id}`, {
        headers: { authorization: `Bearer ${setupResult.token}` }
      })
      const secondStatus = (await res2.json()) as { nodeId: string; publicKey: string; encryptionPublicKey: string }
      expect(secondStatus.nodeId).toBe(firstStatusRes.nodeId)
      expect(secondStatus.publicKey).toBe(firstStatusRes.publicKey)
      expect(secondStatus.encryptionPublicKey).toBe(firstStatusRes.encryptionPublicKey)
    } finally {
      await s2.close()
    }
  })

  it('/readyz returns 503 when the database handle fails readiness probe', async () => {
    const path = dbPath()
    await init({ databaseUrl: path })
    const handle = openSqliteDatabase(path)
    const server = createApiServer({
      version: '0.0.0',
      store: createNodeStore(handle),
      identity: createIdentityStore(handle),
      teams: createTeamStore(handle),
      proposals: createProposalStore(handle),
      tasks: createTaskStore(handle),
      github: createGithubStore(handle),
      ledger: createLedgerStore(handle),
      notes: createNoteStore(handle),
      isReady: () => checkDatabaseReady(handle)
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as AddressInfo
      const base = `http://127.0.0.1:${port}`

      expect(await checkDatabaseReady(handle)).toBe(true)
      const ok = await fetch(`${base}/readyz`)
      expect(ok.status).toBe(200)
      expect(await ok.json()).toEqual({ status: 'ready' })

      handle.raw.close()
      expect(await checkDatabaseReady(handle)).toBe(false)
      const down = await fetch(`${base}/readyz`)
      expect(down.status).toBe(503)
      expect(await down.json()).toMatchObject({ status: 503 })
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      try {
        handle.raw.close()
      } catch {
        // already closed in test body
      }
    }
  })

  it('generates and writes systemd unit and Windows PowerShell startup service wrappers', () => {
    const systemd = generateServiceConfig({
      target: 'systemd',
      workDir: '/srv/opendkg',
      databaseUrl: 'postgres://opendkg:pass@127.0.0.1:5432/opendkg',
      host: '0.0.0.0',
      port: 4100
    })
    expect(systemd.filename).toBe('opendkg.service')
    expect(systemd.content).toContain('WorkingDirectory=/srv/opendkg')
    expect(systemd.content).toContain('--host 0.0.0.0 --port 4100')
    expect(systemd.content).toContain('Restart=on-failure')

    const windows = generateServiceConfig({
      target: 'windows',
      workDir: '/srv/opendkg',
      port: 4100
    })
    expect(windows.filename).toBe('install-opendkg-service.ps1')
    expect(windows.content).toContain('Register-ScheduledTask')
    expect(windows.content).toContain('Unregister-ScheduledTask')

    const outPath = joinPath(dir, 'services', 'opendkg.service')
    const written = writeServiceConfig({ target: 'systemd', workDir: '/srv/opendkg', outPath })
    expect(written.path).toBe(outPath)
    expect(readFileSync(outPath, 'utf8')).toContain('WorkingDirectory=/srv/opendkg')
  })
})
