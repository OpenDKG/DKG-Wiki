// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  createIdentityStore,
  createLedgerStore,
  createMemoryStore,
  createNodeStore,
  createNotebookStore,
  dumpDatabase,
  migrate,
  openSqliteDatabase,
  type PgHandle
} from '@opendkg/db'
import { FakeDkgAdapter, MemoryService, createPeerIdentity, signAck } from '@opendkg/dkg-memory'
import { generateToken, hashToken } from '@opendkg/identity'
import { init } from '../src/init.js'
import { migrateMode, verifyMigrationParity } from '../src/migrate-mode.js'

const dir = mkdtempSync(join(tmpdir(), 'opendkg-migrate-'))
let counter = 0
const dbPath = () => join(dir, `mig-${++counter}.db`)

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

async function seedRichWorkspace(dbUrl: string) {
  const boot = await init({
    databaseUrl: dbUrl,
    workspaceName: 'Migration Lab',
    workspaceSlug: 'migration-lab',
    adminName: 'Founder'
  })
  const handle = openSqliteDatabase(dbUrl)
  await migrate(handle)
  const identity = createIdentityStore(handle)
  const nodes = createNodeStore(handle)
  const memoryStore = createMemoryStore(handle)
  const adapter = new FakeDkgAdapter()
  const memory = new MemoryService(memoryStore, adapter)
  const notebooks = createNotebookStore(handle)

  const project = await identity.createProject({
    workspaceId: boot.workspace.id,
    slug: 'core',
    name: 'Core'
  })
  const mod = await identity.createModule({
    projectId: project.id,
    slug: 'federation',
    name: 'Federation'
  })

  // Agent identity owned by Founder + capability + token + membership
  const agent = await identity.createPrincipal({
    kind: 'agent',
    displayName: 'release-bot',
    ownerPrincipalId: boot.principal.id,
    capabilities: ['context.read', 'handoff.send', 'proposal.create']
  })
  await identity.createMembership({
    workspaceId: boot.workspace.id,
    principalId: agent.id,
    role: 'member',
    moduleId: mod.id
  })
  const agentToken = generateToken()
  await identity.createToken({
    principalId: agent.id,
    tokenHash: hashToken(agentToken),
    label: 'agent-ci'
  })

  // Create page with multi-revision history + DKG UAL provenance
  const page = await nodes.create({
    type: 'page',
    workspaceId: boot.workspace.id,
    projectId: project.id,
    moduleId: mod.id,
    key: 'specs/hybrid-sync',
    title: 'Hybrid Sync v1',
    body: 'Initial draft',
    status: 'draft',
    createdBy: boot.principal.id,
    meta: { tags: ['federation', 'r2'] }
  })
  const pageV2 = await nodes.update({
    id: page.id,
    expectedVersion: 1,
    authorPrincipalId: boot.principal.id,
    patch: { title: 'Hybrid Sync v2', body: 'Final approved spec', status: 'published' }
  })

  const revV2 = (await nodes.revisions(page.id))[0]!
  const peer = createPeerIdentity('peer-relay')
  await memoryStore.savePeer({
    id: peer.peerId,
    workspaceId: boot.workspace.id,
    displayName: 'Peer Relay',
    publicKey: peer.publicKeyPem,
    status: 'active',
    createdAt: new Date().toISOString(),
    rotatedAt: null
  })
  await memory.putWM({
    revisionId: revV2.id,
    nodeId: page.id,
    workspaceId: boot.workspace.id,
    subgraph: `module/${mod.id}`,
    content: pageV2.body
  })
  const receipt = await memory.promoteToSWM(
    {
      revisionId: revV2.id,
      nodeId: page.id,
      workspaceId: boot.workspace.id,
      subgraph: `module/${mod.id}`,
      content: pageV2.body
    },
    [peer.peerId]
  )
  await memory.ingestAck(signAck(peer, memory.buildAck(receipt, peer)))
  const manifest = await memory.promoteToArchive({
    revisionId: revV2.id,
    nodeId: page.id,
    workspaceId: boot.workspace.id,
    subgraph: `module/${mod.id}`,
    content: pageV2.body
  })

  const pageV3 = await nodes.update({
    id: page.id,
    expectedVersion: 2,
    authorPrincipalId: boot.principal.id,
    patch: { dkgRef: manifest.dkgRef! }
  })

  // Task + handoff linked via causeNodeId
  const task = await nodes.create({
    type: 'task',
    workspaceId: boot.workspace.id,
    projectId: project.id,
    moduleId: mod.id,
    key: 'task/mig-1',
    title: 'Verify migration',
    status: 'in_progress',
    createdBy: agent.id
  })
  await nodes.link({
    fromNodeId: task.id,
    toNodeId: page.id,
    relation: 'implements',
    createdBy: agent.id
  })

  // Notebook source with UAL
  const nb = await notebooks.createNotebook({
    workspaceId: boot.workspace.id,
    projectId: project.id,
    moduleId: mod.id,
    title: 'Migration Verification Notebook',
    createdBy: boot.principal.id
  })
  await notebooks.addSource({
    notebookId: nb.id,
    workspaceId: boot.workspace.id,
    sourceNodeId: page.id,
    sourceType: 'dkg_asset',
    title: 'Hybrid Sync UAL',
    dkgUal: manifest.dkgRef!,
    contentHash: revV2.id,
    createdBy: boot.principal.id
  })

  const ledger = createLedgerStore(handle)
  const chainCheck = await ledger.verifyChain(boot.workspace.id)
  expect(chainCheck.valid).toBe(true)

  handle.raw.close()
  return { boot, pageId: pageV3.id, agentId: agent.id, dkgRef: manifest.dkgRef! }
}

describe('zero-data-loss mode migrations & parity verification (#49)', () => {
  it('migrates local-to-self-hosted and preserves 100% of entities, revisions, hashes, agent identities, ledger chain, and DKG UALs', async () => {
    const sourceUrl = dbPath()
    const targetUrl = dbPath()
    const seeded = await seedRichWorkspace(sourceUrl)

    const result = await migrateMode({
      mode: 'local-to-self-hosted',
      sourceUrl,
      targetUrl
    })

    expect(result.mode).toBe('local-to-self-hosted')
    expect(result.migratedRows).toBeGreaterThan(0)
    expect(result.parity.ok).toBe(true)
    expect(result.parity.mismatches).toEqual([])
    expect(result.parity.entitiesChecked).toBe(2)
    expect(result.parity.revisionsChecked).toBe(4) // 3 page revisions + 1 task revision
    expect(result.parity.revisionHashesMatched).toBe(true)
    expect(result.parity.agentIdentitiesChecked).toBe(2) // Founder + release-bot
    expect(result.parity.ualsChecked).toBeGreaterThanOrEqual(3)
    expect(result.parity.ualParity).toBe(true)
    expect(result.parity.ledgerHeads).toHaveLength(1)
    expect(result.parity.ledgerHeads[0]!.match).toBe(true)
    expect(result.parity.ledgerHeads[0]!.sourceChainValid).toBe(true)
    expect(result.parity.ledgerHeads[0]!.targetChainValid).toBe(true)

    // Verify target node & agent identity directly
    const tgtHandle = openSqliteDatabase(targetUrl)
    const tgtNodes = createNodeStore(tgtHandle)
    const tgtIdentity = createIdentityStore(tgtHandle)
    const restoredPage = await tgtNodes.get(seeded.pageId)
    expect(restoredPage?.dkgRef).toBe(seeded.dkgRef)
    expect(await tgtNodes.revisions(seeded.pageId)).toHaveLength(3)
    const restoredAgent = await tgtIdentity.getPrincipal(seeded.agentId)
    expect(restoredAgent?.capabilities).toEqual(['context.read', 'handoff.send', 'proposal.create'])
    tgtHandle.raw.close()
  })

  it('migrates local-to-hybrid and pins the hybrid federation peer', async () => {
    const sourceUrl = dbPath()
    const targetUrl = dbPath()
    await seedRichWorkspace(sourceUrl)

    const result = await migrateMode({
      mode: 'local-to-hybrid',
      sourceUrl,
      targetUrl,
      hybridPeer: {
        peerId: 'edge-laptop-1',
        displayName: 'Edge Laptop',
        relayUrl: 'https://hub.example.com'
      }
    })

    expect(result.parity.ok).toBe(true)
    expect(result.hybridPeer).not.toBeNull()
    expect(result.hybridPeer?.mode).toBe('hybrid')
    expect(result.hybridPeer?.peerId).toBe('edge-laptop-1')
    expect(result.localIdentity?.signingPublicKeyPem).toContain('BEGIN PUBLIC KEY')
  })

  it('migrates self-hosted-to-local from PostgreSQL-shaped rows (Date/boolean/jsonb) into SQLite with 100% parity', async () => {
    const seedUrl = dbPath()
    await seedRichWorkspace(seedUrl)

    // Build a PostgreSQL-dialect source handle backed by normalized PG-shaped rows (Date objects, boolean, parsed JSONB)
    const seedHandle = openSqliteDatabase(seedUrl)
    const sqliteDump = await dumpDatabase(seedHandle)
    seedHandle.raw.close()

    const pgTables: Record<string, Record<string, unknown>[]> = {}
    for (const [table, rows] of Object.entries(sqliteDump.tables)) {
      pgTables[table] = rows.map((row) => {
        const pgRow: Record<string, unknown> = {}
        for (const [col, val] of Object.entries(row)) {
          if (val === null || val === undefined) {
            pgRow[col] = null
          } else if (col === 'verified' || col === 'is_pinned' || col === 'is_selected' || col === 'archive_resync') {
            pgRow[col] = val === 1 || val === true
          } else if (col.endsWith('_json') && typeof val === 'string') {
            pgRow[col] = JSON.parse(val)
          } else if (col.endsWith('_at') && typeof val === 'string') {
            pgRow[col] = new Date(val)
          } else {
            pgRow[col] = val
          }
        }
        return pgRow
      })
    }

    const mockPgSource = {
      dialect: 'postgres',
      pool: {
        async query(sql: string, params?: unknown[]) {
          const selectAll = /^SELECT \* FROM ([a-z_]+)$/i.exec(sql.trim())
          if (selectAll) {
            return { rows: pgTables[selectAll[1]!] ?? [] }
          }
          if (sql.includes('FROM events') && params?.[0]) {
            const wsId = String(params[0])
            const rows = (pgTables.events ?? [])
              .filter((r) => String(r.workspace_id) === wsId)
              .sort((a, b) => Number(a.seq) - Number(b.seq))
            return { rows }
          }
          if (sql.includes('FROM schema_migrations')) {
            return { rows: [{ name: '0001_init.sql' }, { name: '0012_federation.sql' }] }
          }
          return { rows: [] }
        },
        async connect() {
          return {
            async query(sql: string, params?: unknown[]) {
              return mockPgSource.pool.query(sql, params)
            },
            release() {}
          }
        },
        async end() {}
      }
    } as unknown as PgHandle

    // Bypass migrate() on mockPgSource by matching all MIGRATIONS in schema_migrations
    const targetUrl = dbPath()
    const targetHandle = openSqliteDatabase(targetUrl)
    await migrate(targetHandle)

    const migrationNames = [
      '0001_init.sql',
      '0002_search_outbox.sql',
      '0003_memory.sql',
      '0004_identity.sql',
      '0005_teams.sql',
      '0006_knowledge.sql',
      '0007_agents.sql',
      '0008_github.sql',
      '0009_radar_and_notes.sql',
      '0010_notebooks.sql',
      '0012_federation.sql'
    ]
    const origQuery = mockPgSource.pool.query.bind(mockPgSource.pool)
    mockPgSource.pool.query = (async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM schema_migrations')) {
        return { rows: migrationNames.map((name) => ({ name })) }
      }
      return origQuery(sql, params)
    }) as typeof mockPgSource.pool.query

    const result = await migrateMode({
      mode: 'self-hosted-to-local',
      sourceHandle: mockPgSource,
      targetHandle
    })

    expect(result.sourceDialect).toBe('postgres')
    expect(result.targetDialect).toBe('sqlite')
    expect(result.parity.ok).toBe(true)
    expect(result.parity.revisionHashesMatched).toBe(true)
    expect(result.parity.ualParity).toBe(true)
    expect(result.parity.ledgerHeads[0]!.match).toBe(true)

    targetHandle.raw.close()
  })

  it('detects tampering or missing provenance in verifyMigrationParity and refuses non-empty targets', async () => {
    const sourceUrl = dbPath()
    const targetUrl = dbPath()
    const seeded = await seedRichWorkspace(sourceUrl)

    await migrateMode({
      mode: 'local-to-self-hosted',
      sourceUrl,
      targetUrl
    })

    // Refuses non-empty target
    await expect(
      migrateMode({
        mode: 'local-to-self-hosted',
        sourceUrl,
        targetUrl
      })
    ).rejects.toThrow(/not empty/)

    // Corrupt a node's dkg_ref in target -> verifyMigrationParity catches it
    const srcHandle = openSqliteDatabase(sourceUrl)
    const tgtHandle = openSqliteDatabase(targetUrl)
    tgtHandle.raw.prepare('UPDATE nodes SET dkg_ref = ? WHERE id = ?').run('ual://tampered', seeded.pageId)

    const report = await verifyMigrationParity(srcHandle, tgtHandle)
    expect(report.ok).toBe(false)
    expect(report.ualParity).toBe(false)
    expect(report.mismatches.some((m) => m.includes('dkg_ref mismatch'))).toBe(true)

    srcHandle.raw.close()
    tgtHandle.raw.close()
  })
})
