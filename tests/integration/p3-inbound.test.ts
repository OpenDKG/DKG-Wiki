import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DkgClient } from '../../src/adapters/dkg/client.js'
import { WikiJsClient } from '../../src/adapters/wikijs/client.js'
import { runCli } from '../../src/cli/index.js'
import { workspaceStoreFilename } from '../../src/cli/paths.js'
import { parseConfig } from '../../src/config/index.js'
import { openStore, type Store } from '../../src/storage/store.js'
import { echoSuppressedTotal } from '../../src/sync/echo.js'
import { scanInbound, type InboundContext, type InboundScanReport } from '../../src/sync/inbound.js'
import {
  applyRetainedRevision,
  retainRevision,
  verifyInboundRevision
} from '../../src/sync/inbound.js'
import { capturePage, type CaptureContext } from '../../src/sync/capture.js'
import { inboundTriggers } from '../../src/sync/inbound-discovery.js'
import { startFakeDkg, type FakeDkgServer } from '../helpers/fake-dkg.js'
import { startFakeWikijs, type FakePage, type FakeServer } from '../helpers/fake-wikijs.js'
import { localRevisionRow, seedRevision, foreignAuthor } from '../helpers/revisions.js'

const siteId = '0f8fad5b-d9cb-469f-a165-70867728950e'
const workspaceId = 'urn:uuid:55555555-5555-4555-8555-555555555555'
const pageA = 'urn:uuid:77777777-7777-4777-8777-777777777777'
const pageB = 'urn:uuid:88888888-8888-4888-8888-888888888888'
const wikiPageA = '22222222-2222-4222-8222-222222222222'
const token = 'x'.repeat(40)

const directories: string[] = []
const servers: Array<FakeServer | FakeDkgServer> = []

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
  for (const server of servers.splice(0)) await server.close()
})

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'wikijs-dkg-p3-'))
  directories.push(directory)
  return directory
}

async function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const code = await runCli(args, { out: (line) => out.push(line), err: (line) => err.push(line) })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

function writeConfig(directory: string, wikiUrl: string, dkgUrl: string): string {
  const path = join(directory, 'wikijs-dkg.config.json')
  writeFileSync(
    path,
    JSON.stringify({
      dataDir: join(directory, 'data'),
      dryRun: false,
      mode: 'federated',
      inbound: { mode: 'federated-apply', automaticPublishing: false },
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

function storeAt(directory: string): Store {
  return openStore({
    dataDir: join(directory, 'data'),
    filename: workspaceStoreFilename(workspaceId)
  })
}

function inboundReport(out: string): InboundScanReport {
  const parsed = JSON.parse(out) as {
    workspaces: Array<{ inbound?: InboundScanReport }>
  }
  const report = parsed.workspaces[0]?.inbound
  if (!report) throw new Error('no inbound report')
  return report
}

function fakePage(overrides: Partial<FakePage> = {}): FakePage {
  return {
    id: wikiPageA,
    path: 'docs/onboarding',
    locale: 'en',
    title: 'Onboarding',
    description: '',
    content: '# local\n',
    tags: [],
    publishState: 'published',
    updatedAt: '2026-11-21T10:00:00.000Z',
    ...overrides
  }
}

function seedLocalPage(
  directory: string,
  seed: ReturnType<typeof seedRevision>,
  options: { wikiPageId?: string; path?: string } = {}
): void {
  const store = storeAt(directory)
  store.appendRevision(localRevisionRow(seed.revision, seed.chunks))
  store.upsertPageState({
    context_graph_id: 'docs',
    global_page_id: seed.revision.pageId,
    wiki_site_id: siteId,
    wiki_page_id: options.wikiPageId ?? wikiPageA,
    path: options.path ?? seed.revision.path,
    locale: 'en',
    is_private_flag: 0,
    accepted_head_ids_json: JSON.stringify([seed.revision.revisionId]),
    last_applied_rev_id: null,
    last_exported_rev_id: seed.revision.revisionId,
    wiki_version_id: null,
    state: 'synced',
    last_error: null,
    updated_at: '2026-11-21T10:00:00.000Z'
  })
  store.close()
}

async function readWikiPage(wiki: FakeServer, pageId: string): Promise<{ content?: string }> {
  const response = await fetch(
    `${wiki.url}/_api/sites/${siteId}/pages/${pageId}?withContent=true`
  )
  return (await response.json()) as { content?: string }
}

function requestsTo(wiki: FakeServer, method: string, suffix: string) {
  return wiki.requests.filter((entry) => entry.method === method && entry.path.endsWith(suffix))
}

function contextFor(directory: string, dkg: FakeDkgServer, wikiUrl = 'http://127.0.0.1:9'): InboundContext {
  const config = parseConfig({
    dataDir: join(directory, 'data'),
    mode: 'federated',
    inbound: { mode: 'federated-apply', automaticPublishing: false },
    workspaces: [
      {
        workspaceId,
        contextGraphId: 'docs',
        namespaces: ['/docs'],
        wikijs: { baseUrl: wikiUrl, siteId, token },
        dkg: { baseUrl: dkg.url, token: 'dkg-token' }
      }
    ]
  })
  return {
    config,
    workspace: config.workspaces[0]!,
    policies: [{ workspaceId, contextGraphId: 'docs', namespaces: ['/docs'], excludePaths: [] }],
    wiki: new WikiJsClient({ baseUrl: wikiUrl, siteId, token }),
    dkg: new DkgClient({ baseUrl: dkg.url, token: 'dkg-token' }),
    store: openStore({
      dataDir: join(directory, 'data'),
      filename: workspaceStoreFilename(workspaceId)
    })
  }
}

function captureContextFor(
  directory: string,
  dkg: FakeDkgServer,
  wikiUrl: string,
  store: Store
): CaptureContext {
  const config = parseConfig({
    dataDir: join(directory, 'data'),
    mode: 'federated',
    inbound: { mode: 'federated-apply', automaticPublishing: false },
    workspaces: [
      {
        workspaceId,
        contextGraphId: 'docs',
        namespaces: ['/docs'],
        wikijs: { baseUrl: wikiUrl, siteId, token },
        dkg: { baseUrl: dkg.url, token: 'dkg-token' }
      }
    ]
  })
  return {
    config,
    workspace: config.workspaces[0]!,
    policies: [{ workspaceId, contextGraphId: 'docs', namespaces: ['/docs'], excludePaths: [] }],
    wiki: new WikiJsClient({ baseUrl: wikiUrl, siteId, token }),
    store,
    authorIdentity: 'did:dkg:agent:0xbridge',
    nodeIdentity: '12D3KooWBridge',
    knownPages: new Map()
  }
}

async function patchWikiPage(wiki: FakeServer, pageId: string, content: string): Promise<void> {
  const response = await fetch(`${wiki.url}/_api/sites/${siteId}/pages/${pageId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content })
  })
  expect(response.ok).toBe(true)
}

describe('P3 inbound sync', () => {
  it('fast-forwards an existing page with PATCH and records the applied revision', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [fakePage()] })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(wiki, dkg)
    const base = seedRevision(dkg, {
      pageId: pageA,
      content: '# local\n',
      path: '/docs/onboarding',
      operation: 'create'
    })
    const next = seedRevision(dkg, {
      pageId: pageA,
      content: '# remote edit\n',
      path: '/docs/onboarding',
      parentRevisionIds: [base.revision.revisionId]
    })
    seedLocalPage(directory, base)

    const result = await cli([
      'sync',
      '--direction',
      'inbound',
      '--config',
      writeConfig(directory, wiki.url, dkg.url),
      '--json'
    ])
    expect(result.err).toBe('')
    expect(result.code).toBe(0)
    expect(inboundReport(result.out).applied).toBe(1)

    expect(requestsTo(wiki, 'PATCH', `/pages/${wikiPageA}`)).toHaveLength(1)
    expect(requestsTo(wiki, 'POST', '/pages')).toHaveLength(0)
    expect((await readWikiPage(wiki, wikiPageA)).content).toBe('# remote edit\n')

    const store = storeAt(directory)
    const state = store.getPageState('docs', pageA)
    expect(state).toMatchObject({
      state: 'synced',
      wiki_page_id: wikiPageA,
      last_applied_rev_id: next.revision.revisionId
    })
    expect(store.getRevision(next.revision.revisionId)?.acceptance).toBe('accepted')
    expect(store.getRevision(next.revision.revisionId)?.applied_at).not.toBeNull()
    store.close()
  })

  it('creates an unknown page with POST, editor and a non-empty render', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [] })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(wiki, dkg)
    const seed = seedRevision(dkg, {
      pageId: pageA,
      content: '# Remote page\n\nbody\n',
      path: '/docs/remote',
      operation: 'create'
    })

    const result = await cli([
      'sync',
      '--direction',
      'inbound',
      '--config',
      writeConfig(directory, wiki.url, dkg.url),
      '--json'
    ])
    expect(result.code).toBe(0)
    expect(inboundReport(result.out).applied).toBe(1)

    const creates = requestsTo(wiki, 'POST', '/pages')
    expect(creates).toHaveLength(1)
    const body = creates[0]!.body as Record<string, unknown>
    expect(body).toMatchObject({
      path: '/docs/remote',
      locale: 'en',
      editor: 'markdown',
      publishState: 'published'
    })
    expect(typeof body.render).toBe('string')
    expect((body.render as string).length).toBeGreaterThan(0)

    const store = storeAt(directory)
    const state = store.getPageState('docs', seed.revision.pageId)
    expect(state?.state).toBe('synced')
    expect(state?.wiki_page_id).toBeTruthy()
    expect(store.getRevision(seed.revision.revisionId)?.acceptance).toBe('accepted')
    store.close()
  })

  it('exports nothing for the applied content: 10 outbound passes suppress 10 echoes', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [] })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(wiki, dkg)
    const seed = seedRevision(dkg, {
      pageId: pageA,
      content: '# Remote page\n\nbody\n',
      path: '/docs/remote',
      operation: 'create'
    })
    const configPath = writeConfig(directory, wiki.url, dkg.url)

    const inbound = await cli(['sync', '--direction', 'inbound', '--config', configPath, '--json'])
    expect(inbound.code).toBe(0)

    for (let pass = 0; pass < 10; pass += 1) {
      const outbound = await cli([
        'sync',
        '--direction',
        'outbound',
        '--config',
        configPath,
        '--json'
      ])
      expect(outbound.code).toBe(0)
      const report = JSON.parse(outbound.out) as {
        totals: { captured: number; exported: number }
        workspaces: Array<{ skipped: Array<{ reason: string }> }>
      }
      expect(report.totals.captured).toBe(0)
      expect(report.totals.exported).toBe(0)
      expect(report.workspaces[0]!.skipped.some((entry) => entry.reason === 'ECHO_SUPPRESSED')).toBe(
        true
      )
    }

    const store = storeAt(directory)
    expect(echoSuppressedTotal(store)).toBe(10)
    const count = store.db
      .prepare('SELECT COUNT(*) AS count FROM revisions WHERE global_page_id = ?')
      .get(pageA) as { count: number }
    expect(count.count).toBe(1)
    expect(store.getRevision(seed.revision.revisionId)?.acceptance).toBe('accepted')
    store.close()
  })

  it('records 423 as blocked_locked and does not retry in the hot loop', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({
      siteId,
      pages: [fakePage({ isEditLocked: true })]
    })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(wiki, dkg)
    const base = seedRevision(dkg, {
      pageId: pageA,
      content: '# local\n',
      path: '/docs/onboarding',
      operation: 'create'
    })
    seedRevision(dkg, {
      pageId: pageA,
      content: '# locked edit\n',
      path: '/docs/onboarding',
      parentRevisionIds: [base.revision.revisionId]
    })
    seedLocalPage(directory, base)
    const configPath = writeConfig(directory, wiki.url, dkg.url)

    const first = await cli(['sync', '--direction', 'inbound', '--config', configPath, '--json'])
    expect(first.code).toBe(0)
    expect(
      inboundReport(first.out).items.some((item) => item.code === 'BLOCKED_LOCKED')
    ).toBe(true)

    let store = storeAt(directory)
    expect(store.getPageState('docs', pageA)?.state).toBe('blocked_locked')
    store.close()

    const second = await cli(['sync', '--direction', 'inbound', '--config', configPath, '--json'])
    expect(second.code).toBe(0)
    expect(requestsTo(wiki, 'PATCH', `/pages/${wikiPageA}`)).toHaveLength(1)
    store = storeAt(directory)
    expect(store.getPageState('docs', pageA)?.state).toBe('blocked_locked')
    store.close()
  })

  it('refuses a second global page id at an occupied path', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [fakePage()] })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(wiki, dkg)
    const base = seedRevision(dkg, {
      pageId: pageA,
      content: '# local\n',
      path: '/docs/onboarding',
      operation: 'create'
    })
    seedLocalPage(directory, base, { path: '/docs/onboarding' })
    seedRevision(dkg, {
      pageId: pageB,
      content: '# other page\n',
      path: '/docs/onboarding',
      operation: 'create'
    })

    const result = await cli([
      'sync',
      '--direction',
      'inbound',
      '--config',
      writeConfig(directory, wiki.url, dkg.url),
      '--json'
    ])
    expect(result.code).toBe(0)
    expect(
      inboundReport(result.out).items.some((item) => item.code === 'PATH_CONFLICT')
    ).toBe(true)
    expect(wiki.requests.filter((entry) => entry.method === 'PATCH')).toHaveLength(0)
    expect(requestsTo(wiki, 'POST', '/pages')).toHaveLength(0)

    const store = storeAt(directory)
    expect(store.getPageState('docs', pageB)).toBeUndefined()
    const audit = store.db
      .prepare("SELECT error_code FROM audit_log WHERE error_code = 'PATH_CONFLICT'")
      .all() as Array<{ error_code: string }>
    expect(audit).toHaveLength(1)
    store.close()
  })

  it('rejects a revision with a missing chunk index', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [] })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(wiki, dkg)
    const seed = seedRevision(dkg, {
      pageId: pageA,
      content: 'x'.repeat(6_000),
      path: '/docs/remote',
      operation: 'create',
      chunkBudgetBytes: 1_024,
      maxKaBytes: 8_192
    })
    for (const name of seed.names) {
      const ka = dkg.state.kas.get(name)!
      ka.quads = ka.quads.filter((quad) => !quad.subject.endsWith('/1'))
    }

    const result = await cli([
      'sync',
      '--direction',
      'inbound',
      '--config',
      writeConfig(directory, wiki.url, dkg.url),
      '--json'
    ])
    expect(result.code).toBe(0)
    expect(inboundReport(result.out).items[0]).toMatchObject({
      action: 'rejected',
      code: 'PARTIAL_CHUNKS'
    })
    const store = storeAt(directory)
    expect(store.getRevision(seed.revision.revisionId)).toBeUndefined()
    store.close()
    expect(requestsTo(wiki, 'POST', '/pages')).toHaveLength(0)
  })

  it('rejects a tampered revision before storing it', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [] })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(wiki, dkg)
    const seed = seedRevision(dkg, {
      pageId: pageA,
      content: '# Remote\n',
      path: '/docs/remote',
      operation: 'create'
    })
    const ka = dkg.state.kas.get(seed.names[0]!)!
    ka.quads.push({
      subject: ka.quads[0]!.subject,
      predicate: `${'https://wikijs-dkg.opendkg.org/ns#'}parentRevisionId`,
      object: { value: `sha256:${'f'.repeat(64)}` }
    })

    const result = await cli([
      'sync',
      '--direction',
      'inbound',
      '--config',
      writeConfig(directory, wiki.url, dkg.url),
      '--json'
    ])
    expect(inboundReport(result.out).items[0]).toMatchObject({
      action: 'rejected',
      code: 'TAMPERED_REVISION'
    })
    const store = storeAt(directory)
    expect(store.getRevision(seed.revision.revisionId)).toBeUndefined()
    store.close()
  })

  it('rejects a revision from a sender outside the graph', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [] })
    const dkg = await startFakeDkg({ participants: { docs: [] } })
    servers.push(wiki, dkg)
    const seed = seedRevision(dkg, {
      pageId: pageA,
      content: '# Remote\n',
      path: '/docs/remote',
      operation: 'create'
    })

    const result = await cli([
      'sync',
      '--direction',
      'inbound',
      '--config',
      writeConfig(directory, wiki.url, dkg.url),
      '--json'
    ])
    expect(inboundReport(result.out).items[0]).toMatchObject({
      action: 'rejected',
      code: 'UNAUTHORIZED_SENDER'
    })
    const store = storeAt(directory)
    expect(store.getRevision(seed.revision.revisionId)).toBeUndefined()
    store.close()
    expect(requestsTo(wiki, 'POST', '/pages')).toHaveLength(0)
  })

  it('skips an out-of-scope page without error and without writing', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [] })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(wiki, dkg)
    const seed = seedRevision(dkg, {
      pageId: pageA,
      content: '# Secret\n',
      path: '/hr/secret',
      operation: 'create'
    })

    const result = await cli([
      'sync',
      '--direction',
      'inbound',
      '--config',
      writeConfig(directory, wiki.url, dkg.url),
      '--json'
    ])
    expect(result.code).toBe(0)
    expect(inboundReport(result.out).items[0]).toMatchObject({
      action: 'skipped',
      code: 'OUT_OF_SCOPE'
    })
    const store = storeAt(directory)
    expect(store.getRevision(seed.revision.revisionId)).toBeUndefined()
    store.close()
    expect(requestsTo(wiki, 'POST', '/pages')).toHaveLength(0)
  })

  it('plans inbound applies on dry-run without mutating the wiki or page_state', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [] })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(wiki, dkg)
    const seed = seedRevision(dkg, {
      pageId: pageA,
      content: '# Remote\n',
      path: '/docs/remote',
      operation: 'create'
    })

    const result = await cli([
      'sync',
      '--dry-run',
      '--direction',
      'inbound',
      '--config',
      writeConfig(directory, wiki.url, dkg.url),
      '--json'
    ])
    expect(result.code).toBe(0)
    expect(inboundReport(result.out).planned).toBe(1)
    expect(requestsTo(wiki, 'POST', '/pages')).toHaveLength(0)
    const store = storeAt(directory)
    expect(store.getRevision(seed.revision.revisionId)).toBeUndefined()
    expect(store.listPageStates()).toHaveLength(0)
    store.close()
  })

  it('reconnects the SSE stream and reports a gap scan', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [] })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(wiki, dkg)
    const client = new DkgClient({ baseUrl: dkg.url, token: 'dkg-token' })
    const controller = new AbortController()
    const iterator = inboundTriggers({
      dkg: client,
      contextGraphId: 'docs',
      signal: controller.signal,
      reconnectDelayMs: () => 1,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    })

    try {
      const first = iterator.next()
      await waitFor(() => dkg.state.sseConnections >= 1)
      dkg.state.emit('memory_graph_changed', { contextGraphId: 'docs', layers: ['swm'] })
      expect((await first).value).toMatchObject({ reason: 'sse', contextGraphId: 'docs' })

      dkg.state.dropStreams()
      expect((await iterator.next()).value).toMatchObject({ reason: 'reconnect' })
    } finally {
      controller.abort()
      await iterator.return(undefined)
    }

    // The reconnect scan is the same idempotent pass: it catches the missed edit.
    const seed = seedRevision(dkg, {
      pageId: pageA,
      content: '# after gap\n',
      path: '/docs/after-gap',
      operation: 'create'
    })
    const context = contextFor(directory, dkg, wiki.url)
    try {
      const report = await scanInbound(context, {})
      expect(report.applied).toBe(1)
      expect(context.store.getRevision(seed.revision.revisionId)?.acceptance).toBe('accepted')
    } finally {
      context.store.close()
    }
  })

  it('refuses a read-only PAT and a manage:* token before applying', async () => {
    const readOnly = await startFakeWikijs({
      siteId,
      pages: [],
      permissions: ['read:pages', 'pages:read']
    })
    const admin = await startFakeWikijs({
      siteId,
      pages: [],
      permissions: ['read:pages', 'manage:pages']
    })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(readOnly, admin, dkg)
    const seed = seedRevision(dkg, {
      pageId: pageA,
      content: '# Remote\n',
      path: '/docs/remote',
      operation: 'create'
    })

    const readOnlyDirectory = temporaryDirectory()
    const readOnlyRun = await cli([
      'sync',
      '--direction',
      'inbound',
      '--config',
      writeConfig(readOnlyDirectory, readOnly.url, dkg.url),
      '--json'
    ])
    expect(readOnlyRun.code).toBe(0)
    expect(inboundReport(readOnlyRun.out).items[0]).toMatchObject({
      action: 'retained',
      code: 'TOKEN_SCOPE'
    })
    expect(requestsTo(readOnly, 'POST', '/pages')).toHaveLength(0)
    const store = storeAt(readOnlyDirectory)
    expect(store.getRevision(seed.revision.revisionId)?.acceptance).toBe('proposed')
    expect(store.getPageState('docs', pageA)?.state).toBe('error')
    store.close()

    const adminDirectory = temporaryDirectory()
    const adminRun = await cli([
      'sync',
      '--direction',
      'inbound',
      '--config',
      writeConfig(adminDirectory, admin.url, dkg.url),
      '--json'
    ])
    expect(adminRun.code).toBe(1)
    expect(adminRun.err).toContain('forbidden permission')
    expect(requestsTo(admin, 'POST', '/pages')).toHaveLength(0)
  })

  it('serialises two concurrent applies for one page', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [] })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(wiki, dkg)
    const first = seedRevision(dkg, {
      pageId: pageA,
      content: '# one\n',
      path: '/docs/remote',
      operation: 'create'
    })
    seedRevision(dkg, {
      pageId: pageA,
      content: '# two\n',
      path: '/docs/remote',
      parentRevisionIds: [first.revision.revisionId]
    })

    const left = contextFor(directory, dkg, wiki.url)
    const right = contextFor(directory, dkg, wiki.url)
    try {
      await Promise.all([scanInbound(left, {}), scanInbound(right, {})])
      const state = left.store.getPageState('docs', pageA)
      expect(state?.state).toBe('synced')
      expect(requestsTo(wiki, 'POST', '/pages')).toHaveLength(1)
      expect(wiki.requests.filter((entry) => entry.method === 'PATCH')).toHaveLength(1)

      const writes = wiki.requests
        .map((entry, index) => ({ entry, index }))
        .filter(
          ({ entry }) =>
            entry.method === 'POST' || entry.method === 'PATCH'
        )
      expect(writes).toHaveLength(2)
      for (const [position, write] of writes.entries()) {
        const nextWrite = writes[position + 1]
        const limit = nextWrite === undefined ? wiki.requests.length : nextWrite.index
        const slice = wiki.requests.slice(write.index + 1, limit)
        expect(slice.some((entry) => entry.method === 'GET' && entry.path.includes('/pages/'))).toBe(
          true
        )
      }
    } finally {
      left.store.close()
      right.store.close()
    }
  })

  it('exports a local revert after an edit instead of suppressing it as an echo', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [] })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(wiki, dkg)
    seedRevision(dkg, {
      pageId: pageA,
      content: '# applied\n',
      path: '/docs/revert',
      operation: 'create'
    })
    const configPath = writeConfig(directory, wiki.url, dkg.url)

    const inbound = await cli(['sync', '--direction', 'inbound', '--config', configPath, '--json'])
    expect(inbound.code).toBe(0)
    expect(inboundReport(inbound.out).applied).toBe(1)

    let store = storeAt(directory)
    const wikiPageId = store.getPageState('docs', pageA)?.wiki_page_id
    store.close()
    expect(wikiPageId).toBeTruthy()

    await patchWikiPage(wiki, wikiPageId!, '# edited\n')
    const edited = await cli(['sync', '--direction', 'outbound', '--config', configPath, '--json'])
    expect(edited.code).toBe(0)
    expect((JSON.parse(edited.out) as { totals: { captured: number } }).totals.captured).toBe(1)

    // Reverting to the body the bridge applied earlier is a real local edit.
    await patchWikiPage(wiki, wikiPageId!, '# applied\n')
    const reverted = await cli(['sync', '--direction', 'outbound', '--config', configPath, '--json'])
    expect(reverted.code).toBe(0)
    const report = JSON.parse(reverted.out) as {
      totals: { captured: number }
      workspaces: Array<{ skipped: Array<{ reason: string }> }>
    }
    expect(report.totals.captured).toBe(1)
    expect(report.workspaces[0]!.skipped.some((entry) => entry.reason === 'ECHO_SUPPRESSED')).toBe(
      false
    )

    store = storeAt(directory)
    const revisions = store.db
      .prepare('SELECT COUNT(*) AS count FROM revisions WHERE global_page_id = ?')
      .get(pageA) as { count: number }
    expect(revisions.count).toBe(3)
    store.close()
  })

  it('recreates a page with POST after an inbound tombstone', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [fakePage()] })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(wiki, dkg)
    const base = seedRevision(dkg, {
      pageId: pageA,
      content: '# local\n',
      path: '/docs/onboarding',
      operation: 'create',
      createdAt: new Date(Date.now() - 120_000).toISOString()
    })
    const removed = seedRevision(dkg, {
      pageId: pageA,
      content: '',
      path: '/docs/onboarding',
      operation: 'delete',
      parentRevisionIds: [base.revision.revisionId],
      createdAt: new Date(Date.now() - 60_000).toISOString()
    })
    seedLocalPage(directory, base)
    const configPath = writeConfig(directory, wiki.url, dkg.url)

    const deleted = await cli(['sync', '--direction', 'inbound', '--config', configPath, '--json'])
    expect(deleted.code).toBe(0)
    expect(requestsTo(wiki, 'DELETE', `/pages/${wikiPageA}`)).toHaveLength(1)
    let store = storeAt(directory)
    expect(store.getPageState('docs', pageA)).toMatchObject({
      state: 'tombstoned',
      wiki_page_id: null
    })
    store.close()

    seedRevision(dkg, {
      pageId: pageA,
      content: '# restored\n',
      path: '/docs/onboarding',
      operation: 'restore',
      parentRevisionIds: [removed.revision.revisionId],
      createdAt: new Date().toISOString()
    })
    const restored = await cli(['sync', '--direction', 'inbound', '--config', configPath, '--json'])
    expect(restored.code).toBe(0)

    const creates = requestsTo(wiki, 'POST', '/pages')
    expect(creates).toHaveLength(1)
    expect((creates[0]!.body as Record<string, unknown>).content).toBe('# restored\n')
    expect(wiki.requests.filter((entry) => entry.method === 'PATCH')).toHaveLength(0)

    store = storeAt(directory)
    expect(store.getPageState('docs', pageA)?.state).toBe('synced')
    expect(store.getPageState('docs', pageA)?.wiki_page_id).toBeTruthy()
    store.close()
  })

  it('serialises a local capture against an inbound apply for the same page', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({
      siteId,
      pages: [fakePage({ content: '# local edit\n' })]
    })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(wiki, dkg)
    const base = seedRevision(dkg, {
      pageId: pageA,
      content: '# local\n',
      path: '/docs/onboarding',
      operation: 'create',
      createdAt: '2026-11-21T10:00:00.000Z'
    })
    const remote = seedRevision(dkg, {
      pageId: pageA,
      content: '# remote\n',
      path: '/docs/onboarding',
      parentRevisionIds: [base.revision.revisionId],
      createdAt: '2026-11-21T10:01:00.000Z'
    })

    const store = openStore({
      dataDir: join(directory, 'data'),
      filename: workspaceStoreFilename(workspaceId)
    })
    const capture = captureContextFor(directory, dkg, wiki.url, store)
    const inbound: InboundContext = {
      config: capture.config,
      workspace: capture.workspace,
      policies: capture.policies,
      wiki: capture.wiki,
      dkg: new DkgClient({ baseUrl: dkg.url, token: 'dkg-token' }),
      store
    }
    store.appendRevision(localRevisionRow(base.revision, base.chunks))
    store.upsertPageState({
      context_graph_id: 'docs',
      global_page_id: pageA,
      wiki_site_id: siteId,
      wiki_page_id: wikiPageA,
      path: '/docs/onboarding',
      locale: 'en',
      is_private_flag: 0,
      accepted_head_ids_json: JSON.stringify([base.revision.revisionId]),
      last_applied_rev_id: null,
      last_exported_rev_id: base.revision.revisionId,
      wiki_version_id: null,
      state: 'synced',
      last_error: null,
      updated_at: '2026-11-21T10:00:00.000Z'
    })

    const verified = await verifyInboundRevision(inbound, {
      kaName: remote.names[0]!,
      revisionId: remote.revision.revisionId
    })
    expect(verified.ok).toBe(true)
    if (!verified.ok) {
      store.close()
      return
    }
    retainRevision(inbound, verified.revision)

    try {
      const [item, captured] = await Promise.all([
        applyRetainedRevision(inbound, verified.revision),
        capturePage(capture, wikiPageA, { mode: 'enqueue' })
      ])
      expect(item.action).toBe('applied')
      expect(['queued', 'unchanged', 'skipped']).toContain(captured.status)
      expect(requestsTo(wiki, 'POST', '/pages')).toHaveLength(0)
      expect(wiki.requests.filter((entry) => entry.method === 'PATCH')).toHaveLength(1)
      expect(
        store.db
          .prepare('SELECT COUNT(*) AS count FROM page_state WHERE path = ? AND locale = ?')
          .get('/docs/onboarding', 'en') as { count: number }
      ).toEqual({ count: 1 })
    } finally {
      store.close()
    }
  })
})

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('condition not met in time')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
