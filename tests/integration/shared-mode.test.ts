import { afterEach, describe, expect, it } from 'vitest'
import { DkgClient } from '../../src/adapters/dkg/client.js'
import { WikiJsClient } from '../../src/adapters/wikijs/client.js'
import { parseConfig } from '../../src/config/index.js'
import { openStore, type Store } from '../../src/storage/store.js'
import { scanInbound, type InboundContext } from '../../src/sync/inbound.js'
import { startFakeDkg, type FakeDkgServer } from '../helpers/fake-dkg.js'
import { startFakeWikijs, type FakeServer } from '../helpers/fake-wikijs.js'
import { foreignAuthor, seedRevision, type SeededRevision } from '../helpers/revisions.js'

const siteId = '0f8fad5b-d9cb-469f-a165-70867728950e'
const workspaceId = 'urn:uuid:55555555-5555-4555-8555-555555555555'
const pageId = 'urn:uuid:77777777-7777-4777-8777-777777777777'

const servers: Array<FakeServer | FakeDkgServer> = []
const stores: Store[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) store.close()
  for (const server of servers.splice(0)) await server.close()
})

function context(
  dkg: FakeDkgServer,
  wikiUrl: string,
  mode: 'shared' | 'federated' = 'shared',
  inboundMode: 'proposals-only' | 'federated-apply' = mode === 'federated'
    ? 'federated-apply'
    : 'proposals-only'
): InboundContext {
  const config = parseConfig({
    dataDir: ':memory:',
    mode,
    inbound: { mode: inboundMode, automaticPublishing: false },
    // These tests pin the A2 no-write guarantee; proposal routing has its own suite.
    proposals: { enabled: true, maxBytes: 262144, routeInbound: false },
    workspaces: [
      {
        workspaceId,
        contextGraphId: 'docs',
        namespaces: ['/docs'],
        wikijs: { baseUrl: wikiUrl, siteId, token: 'x'.repeat(40) },
        dkg: { baseUrl: 'http://127.0.0.1:9', token: 'dkg-token' }
      }
    ]
  })
  const store = openStore({ dataDir: ':memory:' })
  stores.push(store)
  return {
    config,
    workspace: config.workspaces[0]!,
    policies: [{ workspaceId, contextGraphId: 'docs', namespaces: ['/docs'], excludePaths: [] }],
    wiki: new WikiJsClient({ baseUrl: wikiUrl, siteId, token: 'x'.repeat(40) }),
    dkg: new DkgClient({ baseUrl: dkg.url, token: 'dkg-token' }),
    store
  }
}

function candidate(seed: SeededRevision) {
  return {
    revisionId: seed.revision.revisionId,
    pageId: seed.revision.pageId,
    createdAt: seed.revision.createdAt,
    parentRevisionIds: seed.revision.parentRevisionIds,
    kaName: seed.names[0]!
  }
}

function writes(wiki: FakeServer) {
  return wiki.requests.filter((entry) => entry.method !== 'GET')
}

describe('Mode A shared wiki', () => {
  it('retains a verified remote revision without touching the wiki', async () => {
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    const wiki = await startFakeWikijs({ siteId, pages: [], permissions: ['read:pages'] })
    servers.push(dkg, wiki)
    const seed = seedRevision(dkg, { pageId, content: '# remote\n', operation: 'create' })
    const inbound = context(dkg, wiki.url)

    const report = await scanInbound(inbound, { candidates: [candidate(seed)] })

    expect(report.items[0]).toMatchObject({
      revisionId: seed.revision.revisionId,
      action: 'skipped',
      code: 'SHARED_MODE_PROPOSAL_REQUIRED'
    })
    expect(report).toMatchObject({ applied: 0, retained: 1, skipped: 1, rejected: 0 })
    expect(writes(wiki)).toEqual([])
    expect(inbound.store.getRevision(seed.revision.revisionId)?.acceptance).toBe('proposed')
    expect(inbound.store.getPageState('docs', pageId)).toBeUndefined()
  })

  it('keeps skipping a retained proposal on later scans', async () => {
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    const wiki = await startFakeWikijs({ siteId, pages: [], permissions: ['read:pages'] })
    servers.push(dkg, wiki)
    const seed = seedRevision(dkg, { pageId, content: '# remote\n', operation: 'create' })
    const inbound = context(dkg, wiki.url)

    await scanInbound(inbound, { candidates: [candidate(seed)] })
    for (const name of seed.names) dkg.state.kas.delete(name)
    const second = await scanInbound(inbound, { candidates: [] })

    expect(second.items[0]).toMatchObject({
      revisionId: seed.revision.revisionId,
      action: 'skipped',
      code: 'SHARED_MODE_PROPOSAL_REQUIRED'
    })
    expect(writes(wiki)).toEqual([])
  })

  it('plans a shared-mode scan as retained, not applied', async () => {
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    const wiki = await startFakeWikijs({ siteId, pages: [], permissions: ['read:pages'] })
    servers.push(dkg, wiki)
    const seed = seedRevision(dkg, { pageId, content: '# remote\n', operation: 'create' })
    const inbound = context(dkg, wiki.url)

    const report = await scanInbound(inbound, {
      candidates: [candidate(seed)],
      dryRun: true
    })

    expect(report.items[0]).toMatchObject({
      action: 'planned',
      code: 'SHARED_MODE_PROPOSAL_REQUIRED'
    })
    expect(report.applied).toBe(0)
    expect(writes(wiki)).toEqual([])
    expect(inbound.store.getRevision(seed.revision.revisionId)).toBeUndefined()
  })

  it('applies the same revision in federated mode', async () => {
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    const wiki = await startFakeWikijs({ siteId, pages: [], permissions: ['read:pages', 'pages'] })
    servers.push(dkg, wiki)
    const seed = seedRevision(dkg, { pageId, content: '# remote\n', operation: 'create' })
    const inbound = context(dkg, wiki.url, 'federated')

    const report = await scanInbound(inbound, { candidates: [candidate(seed)] })

    expect(report.items[0]).toMatchObject({ action: 'applied' })
    expect(report).toMatchObject({ applied: 1, skipped: 0, rejected: 0 })
    expect(wiki.requests.some((entry) => entry.method === 'POST' && entry.path.endsWith('/pages'))).toBe(
      true
    )
    expect(inbound.store.getRevision(seed.revision.revisionId)?.acceptance).toBe('accepted')
    expect(inbound.store.getPageState('docs', pageId)?.wiki_page_id).toBeDefined()
  })

  it('retains without writing when federated mode keeps proposals-only', async () => {
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    const wiki = await startFakeWikijs({ siteId, pages: [], permissions: ['read:pages', 'pages'] })
    servers.push(dkg, wiki)
    const seed = seedRevision(dkg, { pageId, content: '# remote\n', operation: 'create' })
    const inbound = context(dkg, wiki.url, 'federated', 'proposals-only')

    const report = await scanInbound(inbound, { candidates: [candidate(seed)] })

    expect(report.items[0]).toMatchObject({
      revisionId: seed.revision.revisionId,
      action: 'skipped',
      code: 'SHARED_MODE_PROPOSAL_REQUIRED'
    })
    expect(report).toMatchObject({ applied: 0, retained: 1, skipped: 1 })
    expect(writes(wiki)).toEqual([])
    expect(inbound.store.getRevision(seed.revision.revisionId)?.acceptance).toBe('proposed')
    expect(inbound.store.getPageState('docs', pageId)).toBeUndefined()
  })
})
