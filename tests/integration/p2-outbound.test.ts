import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../../src/cli/index.js'
import { workspaceStoreFilename } from '../../src/cli/paths.js'
import { openStore } from '../../src/storage/store.js'
import { headCursorKey } from '../../src/sync/outbox.js'
import { TOMBSTONE_CONTENT_HASH } from '../../src/sync/capture.js'
import { startFakeDkg, type FakeDkgServer } from '../helpers/fake-dkg.js'
import { startFakeWikijs, type FakePage, type FakeServer } from '../helpers/fake-wikijs.js'

const siteId = '0f8fad5b-d9cb-469f-a165-70867728950e'
const workspaceId = 'urn:uuid:44444444-4444-4444-8444-444444444444'
const token = 'x'.repeat(40)
const bodySentinel = 'P2_BODY_SENTINEL_DO_NOT_PRINT'
const pageId = '11111111-1111-4111-8111-111111111111'

const directories: string[] = []

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'wikijs-dkg-p2-'))
  directories.push(directory)
  return directory
}

async function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const code = await runCli(args, { out: (line) => out.push(line), err: (line) => err.push(line) })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

function page(overrides: Partial<FakePage> = {}): FakePage {
  return {
    id: pageId,
    path: 'docs/onboarding',
    locale: 'en',
    title: 'Onboarding',
    description: 'How to start',
    content: `# Onboarding\n\n${bodySentinel}\n`,
    tags: ['docs'],
    publishState: 'published',
    updatedAt: '2026-11-21T10:04:05.000Z',
    ...overrides
  }
}

function writeConfig(
  directory: string,
  wikiUrl: string,
  dkgUrl: string,
  extra: Record<string, unknown> = {}
): string {
  const path = join(directory, 'wikijs-dkg.config.json')
  writeFileSync(
    path,
    JSON.stringify({
      dataDir: join(directory, 'data'),
      dryRun: false,
      ...extra,
      workspaces: [
        {
          workspaceId,
          contextGraphId: 'docs',
          namespaces: ['/docs'],
          wikijs: { baseUrl: wikiUrl, siteId, token },
          dkg: { baseUrl: dkgUrl, token: 'dkg-token' }
        }
      ]
    })
  )
  return path
}

function storeAt(directory: string) {
  return openStore({
    dataDir: join(directory, 'data'),
    filename: workspaceStoreFilename(workspaceId)
  })
}

describe('P2 outbound sync', () => {
  it('dry-run emits deterministic quads and a stable diff without writing', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [page()] })
    const dkg = await startFakeDkg()
    try {
      const configPath = writeConfig(directory, wiki.url, dkg.url)

      const first = await cli(['sync', '--dry-run', '--config', configPath, '--json'])
      expect(first.code).toBe(0)
      const firstPlan = JSON.parse(first.out) as {
        dryRun: boolean
        workspaces: Array<{
          pages: Array<{ quadDigest: string; quads: number; kaNames: string[]; parts: number }>
          diff: { added: string[]; changed: string[]; removed: string[] }
        }>
      }
      const planned = firstPlan.workspaces[0]!.pages[0]!
      expect(firstPlan.dryRun).toBe(true)
      expect(planned.quads).toBeGreaterThan(10)
      expect(planned.quadDigest).toMatch(/^sha256:[0-9a-f]{64}$/)
      expect(planned.parts).toBe(1)
      expect(planned.kaNames[0]).toMatch(/^wj-rev-[0-9a-f]{16}-[0-9a-f]{16}$/)
      expect(firstPlan.workspaces[0]!.diff.added).toEqual(['/docs/onboarding'])
      expect(first.out).not.toContain(bodySentinel)
      expect(
      dkg.requests.every(
        (request) => request.method === 'GET' || (request.method === 'POST' && request.path === '/api/query')
      )
    ).toBe(true)
      expect(dkg.state.kas.size).toBe(0)

      // A planning run keeps sync state untouched: no mapping, no miss counter.
      const store = storeAt(directory)
      expect(store.listPageStates()).toEqual([])
      const misses = store.db
        .prepare("SELECT COUNT(*) AS count FROM sync_cursor WHERE id LIKE 'missing:%'")
        .get() as { count: number }
      expect(misses.count).toBe(0)
      store.close()

      const second = await cli(['sync', '--dry-run', '--config', configPath, '--json'])
      const secondPlan = JSON.parse(second.out) as typeof firstPlan
      expect(secondPlan.workspaces[0]!.pages[0]!.parts).toBe(planned.parts)
      expect(secondPlan.workspaces[0]!.diff.removed).toEqual([])
      expect(dkg.state.kas.size).toBe(0)
    } finally {
      await wiki.close()
      await dkg.close()
    }
  })

  it('tombstones a page after two 404s, resets on 200, and restores it', async () => {
    const directory = temporaryDirectory()
    const firstWiki = await startFakeWikijs({ siteId, pages: [page()] })
    const missingWiki = await startFakeWikijs({
      siteId,
      pages: [page()],
      notFoundOnGet: [pageId]
    })
    const dkg = await startFakeDkg()
    try {
      const first = await cli(['sync', '--config', writeConfig(directory, firstWiki.url, dkg.url), '--json'])
      expect(first.code).toBe(0)

      const missingPath = writeConfig(directory, missingWiki.url, dkg.url)
      const miss = await cli(['sync', '--config', missingPath, '--json'])
      expect(miss.code).toBe(0)
      expect(JSON.parse(miss.out).totals.captured).toBe(0)

      // A single 404 is a miss, not a deletion.
      let store = storeAt(directory)
      expect(store.getPageState('docs', JSON.parse(first.out).workspaces[0]!.captured[0]!.pageId)?.state).toBe('synced')
      expect(store.getCursor(`missing:${siteId}:${pageId}`)).toBe('1')
      store.close()

      const second = await cli(['sync', '--config', missingPath, '--json'])
      expect(second.code).toBe(0)
      expect(JSON.parse(second.out).totals.captured).toBe(1)
      store = storeAt(directory)
      expect(store.getPageState('docs', JSON.parse(first.out).workspaces[0]!.captured[0]!.pageId)?.state).toBe(
        'tombstoned'
      )
      store.close()

      // The page answers 200 again: clean, not a second delete, and a restore revision.
      const restoredPath = writeConfig(directory, firstWiki.url, dkg.url)
      const restored = await cli(['sync', '--config', restoredPath, '--json'])
      expect(restored.code).toBe(0)
      const restoredReport = JSON.parse(restored.out) as {
        totals: { captured: number }
        workspaces: Array<{ captured: Array<{ operation: string }> }>
      }
      expect(restoredReport.totals.captured).toBe(1)
      expect(restoredReport.workspaces[0]!.captured[0]!.operation).toBe('restore')
      store = storeAt(directory)
      expect(store.getPageState('docs', JSON.parse(first.out).workspaces[0]!.captured[0]!.pageId)?.state).toBe('synced')
      store.close()
    } finally {
      await firstWiki.close()
      await missingWiki.close()
      await dkg.close()
    }
  })

  it('resets the missing counter when the page answers 200 again', async () => {
    const directory = temporaryDirectory()
    const firstWiki = await startFakeWikijs({ siteId, pages: [page()] })
    const missingWiki = await startFakeWikijs({
      siteId,
      pages: [page()],
      notFoundOnGet: [pageId]
    })
    const dkg = await startFakeDkg()
    try {
      const first = await cli(['sync', '--config', writeConfig(directory, firstWiki.url, dkg.url), '--json'])
      expect(first.code).toBe(0)

      const missingPath = writeConfig(directory, missingWiki.url, dkg.url)
      await cli(['sync', '--config', missingPath, '--json'])
      let store = storeAt(directory)
      expect(store.getCursor(`missing:${siteId}:${pageId}`)).toBe('1')
      store.close()

      const back = await cli(['sync', '--config', writeConfig(directory, firstWiki.url, dkg.url), '--json'])
      expect(back.code).toBe(0)
      store = storeAt(directory)
      expect(store.getCursor(`missing:${siteId}:${pageId}`)).toBe('0')
      expect(store.getPageState('docs', JSON.parse(first.out).workspaces[0]!.captured[0]!.pageId)?.state).toBe('synced')
      store.close()
    } finally {
      await firstWiki.close()
      await missingWiki.close()
      await dkg.close()
    }
  })

  it('detects a rename on live sync', async () => {
    const directory = temporaryDirectory()
    const firstWiki = await startFakeWikijs({ siteId, pages: [page()] })
    let secondWiki: FakeServer | undefined
    const dkg = await startFakeDkg()
    try {
      const first = await cli(['sync', '--config', writeConfig(directory, firstWiki.url, dkg.url), '--json'])
      expect(first.code).toBe(0)
      const created = JSON.parse(first.out) as {
        workspaces: Array<{ captured: Array<{ operation: string; pageId: string }> }>
      }
      expect(created.workspaces[0]!.captured[0]!.operation).toBe('create')

      secondWiki = await startFakeWikijs({
        siteId,
        pages: [page({ path: 'docs/renamed', updatedAt: '2026-11-21T10:09:09.000Z' })]
      })
      const renamed = await cli([
        'sync',
        '--config',
        writeConfig(directory, secondWiki.url, dkg.url),
        '--json'
      ])
      expect(renamed.code).toBe(0)
      const report = JSON.parse(renamed.out) as {
        totals: { captured: number }
        workspaces: Array<{ captured: Array<{ operation: string; path: string; pageId: string }> }>
      }
      expect(report.totals.captured).toBe(1)
      expect(report.workspaces[0]!.captured[0]).toMatchObject({
        operation: 'rename',
        path: '/docs/renamed',
        pageId: created.workspaces[0]!.captured[0]!.pageId
      })
    } finally {
      await firstWiki.close()
      if (secondWiki) await secondWiki.close()
      await dkg.close()
    }
  })

  it('exports a tombstone after a delete and keeps the earlier revision', async () => {
    const directory = temporaryDirectory()
    const firstWiki = await startFakeWikijs({ siteId, pages: [page()] })
    const secondWiki = await startFakeWikijs({
      siteId,
      pages: [],
      deleted: [
        {
          versionId: '99999999-9999-4999-8999-999999999999',
          pageId,
          path: '/docs/onboarding',
          locale: 'en',
          title: 'Onboarding',
          deletedAt: '2026-11-21T11:00:00.000Z'
        }
      ]
    })
    const dkg = await startFakeDkg()
    try {
      const first = await cli([
        'sync',
        '--config',
        writeConfig(directory, firstWiki.url, dkg.url),
        '--json'
      ])
      expect(first.code).toBe(0)

      const second = await cli([
        'sync',
        '--config',
        writeConfig(directory, secondWiki.url, dkg.url),
        '--json'
      ])
      expect(second.code).toBe(0)
      const report = JSON.parse(second.out) as {
        totals: { captured: number; exported: number }
        workspaces: Array<{ captured: Array<{ operation: string; pageId: string }> }>
      }
      expect(report.totals.captured).toBe(1)
      expect(report.workspaces[0]!.captured[0]!.operation).toBe('delete')

      const store = storeAt(directory)
      const rows = store.db
        .prepare('SELECT deleted, body, content_hash FROM revisions ORDER BY received_at')
        .all() as Array<{ deleted: number; body: Buffer | null; content_hash: string }>
      expect(rows).toHaveLength(2)
      expect(rows[0]!.deleted).toBe(0)
      expect(rows[1]!.deleted).toBe(1)
      expect(rows[1]!.body).toBeNull()
      expect(rows[1]!.content_hash).toBe(TOMBSTONE_CONTENT_HASH)
      expect(store.getPageState('docs', report.workspaces[0]!.captured[0]!.pageId)?.state).toBe(
        'tombstoned'
      )
      store.close()
    } finally {
      await firstWiki.close()
      await secondWiki.close()
      await dkg.close()
    }
  })

  it('repairs an advisory head whose cursor was lost', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [page()] })
    const dkg = await startFakeDkg()
    try {
      const configPath = writeConfig(directory, wiki.url, dkg.url)
      const first = await cli(['sync', '--config', configPath, '--json'])
      expect(first.code).toBe(0)
      const firstReport = JSON.parse(first.out) as {
        totals: { heads: number }
        workspaces: Array<{ captured: Array<{ pageId: string }> }>
      }
      expect(firstReport.totals.heads).toBe(1)
      const globalId = firstReport.workspaces[0]!.captured[0]!.pageId

      const store = storeAt(directory)
      const cursor = JSON.parse(store.getCursor(headCursorKey('docs', globalId))!) as {
        kaName: string
      }
      store.setCursor(headCursorKey('docs', globalId), '')
      store.close()
      dkg.state.kas.delete(cursor.kaName)

      const repaired = await cli(['sync', '--repair-heads', '--config', configPath, '--json'])
      expect(repaired.code).toBe(0)
      const repairReport = JSON.parse(repaired.out) as {
        totals: { heads: number; headsRepaired: number; exported: number }
      }
      expect(repairReport.totals.headsRepaired).toBe(1)
      expect(repairReport.totals.heads).toBe(1)
      expect(repairReport.totals.exported).toBe(0)
      expect([...dkg.state.kas.keys()]).toContain(cursor.kaName)
    } finally {
      await wiki.close()
      await dkg.close()
    }
  })

  it('splits an oversized revision into part KAs with a manifest link', async () => {
    const directory = temporaryDirectory()
    const content = `# Big\n\n${'paragraph line\n\n'.repeat(12_000)}`
    const wiki = await startFakeWikijs({
      siteId,
      pages: [page({ content, updatedAt: '2026-11-21T10:05:00.000Z' })]
    })
    const dkg = await startFakeDkg()
    try {
      const configPath = writeConfig(directory, wiki.url, dkg.url, { maxKaBytes: 65_536 })
      const result = await cli(['sync', '--config', configPath, '--json'])
      expect(result.code).toBe(0)
      const report = JSON.parse(result.out) as {
        totals: { captured: number; exported: number; failed: number }
        workspaces: Array<{
          captured: Array<{ parts: number; kaNames: string[]; revisionId: string }>
        }>
      }
      expect(report.totals).toMatchObject({ captured: 1, exported: 1, failed: 0 })
      const captured = report.workspaces[0]!.captured[0]!
      expect(captured.parts).toBeGreaterThan(1)
      expect(captured.kaNames[1]).toMatch(/-p2$/)

      const kas = captured.kaNames.filter((name) => dkg.state.kas.has(name))
      expect(kas).toHaveLength(captured.parts)
      const base = dkg.state.kas.get(captured.kaNames[0]!)!
      const manifest = base.quads.filter((entry) => entry.predicate.endsWith('#partName'))
      expect(manifest).toHaveLength(captured.parts - 1)

      const store = storeAt(directory)
      const revision = store.db
        .prepare('SELECT ka_name FROM revisions WHERE revision_id = ?')
        .get(captured.revisionId) as { ka_name: string }
      expect(revision.ka_name).toBe(captured.kaNames[0])
      store.close()
    } finally {
      await wiki.close()
      await dkg.close()
    }
  })
})
