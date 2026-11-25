import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createIdentityStore, createNodeStore, migrate, openSqliteDatabase } from '@opendkg/db'
import { hashToken, principalForToken } from '@opendkg/identity'
import { doctor } from '../src/doctor.js'
import { init } from '../src/init.js'
import { exportToFile, importFromFile } from '../src/transfer.js'

const dir = mkdtempSync(join(tmpdir(), 'opendkg-cli-'))
let counter = 0
const dbPath = () => join(dir, `db-${++counter}.db`)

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
    const out = join(dir, 'export.json')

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
    const out = join(dir, 'second.json')
    await init({ databaseUrl: source })
    await exportToFile(source, out)

    const target = dbPath()
    await init({ databaseUrl: target })
    await expect(importFromFile(target, out)).rejects.toThrow(/not empty/)
  })
})
