import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DkgClient } from '../../src/adapters/dkg/client.js'
import { WikiJsClient } from '../../src/adapters/wikijs/client.js'
import { runCli } from '../../src/cli/index.js'
import { workspaceStoreFilename } from '../../src/cli/paths.js'
import { parseConfig } from '../../src/config/index.js'
import { openStore } from '../../src/storage/store.js'
import { scanInbound } from '../../src/sync/inbound.js'
import { startFakeDkg, type FakeDkgServer } from '../helpers/fake-dkg.js'
import { startFakeWikijs, type FakeServer } from '../helpers/fake-wikijs.js'
import { foreignAuthor, seedRevision } from '../helpers/revisions.js'

const dirs: string[] = []
const servers: Array<FakeServer | FakeDkgServer> = []

afterEach(async () => {
  for (const s of servers.splice(0)) await s.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wikijs-dkg-backup-int-'))
  dirs.push(dir)
  return dir
}

async function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const code = await runCli(args, { out: (l) => out.push(l), err: (l) => err.push(l) })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

describe('Mode B backup & restore drill (CLI integration)', () => {
  it('restores bridge SQLite into a clean dataDir with 0 DKG calls during backup and 0 duplicate revisions on sync', async () => {
    const dir = tempDir()
    const siteId = '0f8fad5b-d9cb-469f-a165-70867728950e'
    const workspaceId = 'urn:uuid:22222222-2222-4222-8222-222222222222'
    const wiki = await startFakeWikijs({
      siteId,
      pages: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          path: 'docs/protected',
          locale: 'en',
          title: 'Protected Doc',
          description: '',
          content: '# Protected Wiki\n',
          tags: [],
          publishState: 'published',
          updatedAt: '2026-11-22T12:00:00.000Z'
        }
      ]
    })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(wiki, dkg)

    const origDataDir = join(dir, 'data-orig')
    const configPath = join(dir, 'wikijs-dkg.config.json')
    const rawConfig = {
      dataDir: origDataDir,
      mode: 'protected',
      dryRun: false,
      workspaces: [
        {
          workspaceId,
          contextGraphId: 'docs',
          namespaces: ['/docs'],
          wikijs: { baseUrl: wiki.url, siteId, token: 'w'.repeat(40) },
          dkg: { baseUrl: dkg.url, token: 'dkg-token' }
        }
      ]
    }
    writeFileSync(configPath, JSON.stringify(rawConfig))

    const first = await cli(['sync', '--config', configPath, '--json'])
    expect(first.code).toBe(0)
    const initialKaCount = dkg.state.kas.size
    expect(initialKaCount).toBeGreaterThan(0)

    const origStore = openStore({ dataDir: origDataDir, filename: workspaceStoreFilename(workspaceId) })
    const origState = origStore.listPageStates()[0]!
    const origRevisions = origStore.db
      .prepare('SELECT revision_id, content_hash FROM revisions ORDER BY revision_id')
      .all()
    origStore.close()

    dkg.requests.length = 0
    const backupDir = join(dir, 'backup-snap')
    const pgDump = join(dir, 'pg.dump')
    writeFileSync(pgDump, 'pg-dump-bytes')
    const backed = await cli([
      'backup',
      'create',
      '--config',
      configPath,
      '--out',
      backupDir,
      '--pg-dump',
      pgDump,
      '--json'
    ])
    expect(backed.code).toBe(0)
    expect(dkg.requests).toEqual([])
    expect(backed.out).not.toContain('w'.repeat(40))

    const verified = await cli(['backup', 'verify', '--manifest', join(backupDir, 'manifest.json'), '--json'])
    expect(verified.code).toBe(0)
    expect(JSON.parse(verified.out)).toMatchObject({ ok: true, mode: 'protected', artefactsVerified: 2 })
    expect(dkg.requests).toEqual([])
    expect(dkg.state.chat).toEqual([])

    const restoredDataDir = join(dir, 'data-restored')
    mkdirSync(restoredDataDir, { recursive: true, mode: 0o700 })
    const dbFilename = workspaceStoreFilename(workspaceId)
    copyFileSync(join(backupDir, 'sqlite', dbFilename), join(restoredDataDir, dbFilename))

    const restoredConfigPath = join(dir, 'wikijs-dkg.restored.json')
    writeFileSync(
      restoredConfigPath,
      JSON.stringify(parseConfig({ ...rawConfig, dataDir: restoredDataDir }))
    )

    const after = await cli(['sync', '--config', restoredConfigPath, '--json'])
    expect(after.code).toBe(0)
    const afterReport = JSON.parse(after.out) as {
      totals: { captured: number; unchanged: number; exported: number }
    }
    expect(afterReport.totals.captured).toBe(0)
    expect(afterReport.totals.unchanged).toBe(1)
    expect(afterReport.totals.exported).toBe(0)
    expect(dkg.state.kas.size).toBe(initialKaCount)

    const restoredStore = openStore({ dataDir: restoredDataDir, filename: dbFilename })
    const restoredState = restoredStore.listPageStates()[0]!
    expect(restoredState.global_page_id).toBe(origState.global_page_id)
    expect(restoredState.last_exported_rev_id).toBe(origState.last_exported_rev_id)
    expect(restoredStore.integrityCheck()).toBe('ok')
    expect(
      restoredStore.db.prepare('SELECT revision_id, content_hash FROM revisions ORDER BY revision_id').all()
    ).toEqual(origRevisions)
    expect(
      (
        restoredStore.db
          .prepare("SELECT COUNT(*) AS count FROM outbox WHERE state = 'inflight'")
          .get() as { count: number }
      ).count
    ).toBe(0)

    // Stale graph: a revision newer than the restored wiki is retained and
    // reported, never replayed or applied.
    const seed = seedRevision(dkg, {
      pageId: 'urn:uuid:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      content: '# graph newer than wiki\n',
      path: '/docs/graph-newer',
      operation: 'create',
      contextGraphId: 'docs',
      createdAt: new Date(Date.now() + 60_000).toISOString()
    })
    const restoredConfig = parseConfig({ ...rawConfig, dataDir: restoredDataDir })
    const report = await scanInbound(
      {
        config: restoredConfig,
        workspace: restoredConfig.workspaces[0]!,
        policies: [
          {
            workspaceId,
            contextGraphId: 'docs',
            namespaces: ['/docs'],
            excludePaths: []
          }
        ],
        wiki: new WikiJsClient({ baseUrl: wiki.url, siteId, token: 'w'.repeat(40) }),
        dkg: new DkgClient({ baseUrl: dkg.url, token: 'dkg-token' }),
        store: restoredStore
      },
      {
        candidates: [
          {
            revisionId: seed.revision.revisionId,
            pageId: seed.revision.pageId,
            createdAt: seed.revision.createdAt,
            parentRevisionIds: seed.revision.parentRevisionIds,
            kaName: seed.names[0]!
          }
        ]
      }
    )
    expect(report.items[0]).toMatchObject({
      revisionId: seed.revision.revisionId,
      action: 'skipped'
    })
    expect(['SHARED_MODE_PROPOSAL_REQUIRED', 'UNMATCHED_PROPOSAL']).toContain(
      report.items[0]!.code
    )
    expect(restoredStore.getRevision(seed.revision.revisionId)?.acceptance).toBe('proposed')
    expect(restoredStore.getPageState('docs', seed.revision.pageId)).toBeUndefined()
    expect(wiki.requests.filter((request) => request.method === 'PATCH')).toEqual([])
    restoredStore.close()

    writeFileSync(join(backupDir, 'postgres', 'pg.dump'), 'tampered')
    const corrupt = await cli(['backup', 'verify', '--manifest', join(backupDir, 'manifest.json')])
    expect(corrupt.code).toBe(1)
    expect(corrupt.err).toContain('checksum mismatch')
    expect(readFileSync(join(backupDir, 'manifest.json'), 'utf8')).not.toContain('dkg-token')
  })
})
