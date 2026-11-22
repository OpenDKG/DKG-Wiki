import { afterEach, describe, expect, it } from 'vitest'
import { DkgClient } from '../../src/adapters/dkg/client.js'
import { WikiJsClient } from '../../src/adapters/wikijs/client.js'
import {
  WJD_NS,
  pageKeyFor,
  revisionIri,
  revisionShort
} from '../../src/adapters/dkg/quads.js'
import { parseConfig } from '../../src/config/index.js'
import { openStore, type Store } from '../../src/storage/store.js'
import { scanInbound, verifyInboundRevision, type InboundContext } from '../../src/sync/inbound.js'
import { startFakeDkg, type FakeDkgServer } from '../helpers/fake-dkg.js'
import { startFakeWikijs, type FakeServer } from '../helpers/fake-wikijs.js'
import {
  foreignAuthor,
  foreignWorkspaceId,
  localRevisionRow,
  seedRevision
} from '../helpers/revisions.js'

const siteId = '0f8fad5b-d9cb-469f-a165-70867728950e'
const workspaceId = 'urn:uuid:55555555-5555-4555-8555-555555555555'
const pageId = 'urn:uuid:77777777-7777-4777-8777-777777777777'

const servers: Array<FakeDkgServer | FakeServer> = []
const stores: Store[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) store.close()
  for (const server of servers.splice(0)) await server.close()
})

function context(
  dkg: FakeDkgServer,
  options: { wikiUrl?: string; permissions?: string[] } = {}
): InboundContext {
  const config = parseConfig({
    dataDir: ':memory:',
    mode: 'federated',
    inbound: { mode: 'federated-apply', automaticPublishing: false },
    workspaces: [
      {
        workspaceId,
        contextGraphId: 'docs',
        namespaces: ['/docs'],
        wikijs: {
          baseUrl: options.wikiUrl ?? 'http://127.0.0.1:9',
          siteId,
          token: 'x'.repeat(40)
        },
        dkg: { baseUrl: 'http://127.0.0.1:9', token: 'dkg-token' }
      }
    ]
  })
  const store = openStore({ dataDir: ':memory:' })
  stores.push(store)
  return {
    config,
    workspace: config.workspaces[0]!,
    policies: [
      {
        workspaceId,
        contextGraphId: 'docs',
        namespaces: ['/docs'],
        excludePaths: []
      }
    ],
    wiki: new WikiJsClient({
      baseUrl: options.wikiUrl ?? 'http://127.0.0.1:9',
      siteId,
      token: 'x'.repeat(40)
    }),
    dkg: new DkgClient({ baseUrl: dkg.url, token: 'dkg-token' }),
    store
  }
}

function revisionSubject(seed: ReturnType<typeof seedRevision>): string {
  return revisionIri(
    pageKeyFor(seed.revision.pageId),
    revisionShort(seed.revision.revisionId)
  )
}

function candidate(seed: ReturnType<typeof seedRevision>) {
  return {
    revisionId: seed.revision.revisionId,
    pageId: seed.revision.pageId,
    createdAt: seed.revision.createdAt,
    parentRevisionIds: seed.revision.parentRevisionIds,
    kaName: seed.names[0]!
  }
}

describe('inbound verifier', () => {
  it('verifies a well-formed revision and its chunk hashes', async () => {
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(dkg)
    const seed = seedRevision(dkg, { pageId, content: '# Remote\n\nhello\n' })
    const result = await verifyInboundRevision(context(dkg), {
      kaName: seed.names[0]!,
      revisionId: seed.revision.revisionId
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.revision.envelope.pageId).toBe(pageId)
    expect(result.revision.envelope.workspaceId).toBe(foreignWorkspaceId)
    expect(result.revision.envelope.content).toBe('# Remote\n\nhello\n')
  })

  it('rejects an altered parent list as a tampered revision', async () => {
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(dkg)
    const seed = seedRevision(dkg, { pageId, content: '# Remote\n' })
    dkg.state.kas.get(seed.names[0]!)!.quads.push({
      subject: revisionSubject(seed),
      predicate: `${WJD_NS}parentRevisionId`,
      object: { value: `sha256:${'f'.repeat(64)}` }
    })

    const result = await verifyInboundRevision(context(dkg), {
      kaName: seed.names[0]!,
      revisionId: seed.revision.revisionId
    })
    expect(result).toMatchObject({ ok: false, code: 'TAMPERED_REVISION' })
  })

  it('rejects a chunk whose body no longer matches its sha256', async () => {
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(dkg)
    const seed = seedRevision(dkg, { pageId, content: '# Remote\n\nhello\n' })
    for (const quad of dkg.state.kas.get(seed.names[0]!)!.quads) {
      if (quad.predicate === `${WJD_NS}body`) quad.object = { value: '# tampered\n' }
    }

    const result = await verifyInboundRevision(context(dkg), {
      kaName: seed.names[0]!,
      revisionId: seed.revision.revisionId
    })
    expect(result).toMatchObject({ ok: false, code: 'CHUNK_HASH_MISMATCH' })
  })

  it('reports missing chunk indices as partial, never reconstructed', async () => {
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(dkg)
    const seed = seedRevision(dkg, {
      pageId,
      content: 'x'.repeat(6_000),
      chunkBudgetBytes: 1_024,
      maxKaBytes: 8_192
    })
    expect(seed.names.length).toBeGreaterThan(1)
    for (const name of seed.names) {
      const ka = dkg.state.kas.get(name)!
      ka.quads = ka.quads.filter((quad) => !quad.subject.endsWith('/1'))
    }

    const result = await verifyInboundRevision(context(dkg), {
      kaName: seed.names[0]!,
      revisionId: seed.revision.revisionId
    })
    expect(result).toMatchObject({ ok: false, code: 'PARTIAL_CHUNKS' })
    if (!result.ok) expect(result.missingIndices).toContain(1)
  })

  it('classifies an unreachable split part as partial', async () => {
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(dkg)
    const seed = seedRevision(dkg, {
      pageId,
      content: 'x'.repeat(6_000),
      chunkBudgetBytes: 1_024,
      maxKaBytes: 8_192
    })
    expect(seed.names.length).toBeGreaterThan(1)
    dkg.state.kas.delete(seed.names[1]!)

    const result = await verifyInboundRevision(context(dkg), {
      kaName: seed.names[0]!,
      revisionId: seed.revision.revisionId
    })
    expect(result).toMatchObject({ ok: false, code: 'PARTIAL_CHUNKS' })
  })

  it('rejects a split part that names a different revision', async () => {
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(dkg)
    const seed = seedRevision(dkg, {
      pageId,
      content: 'x'.repeat(6_000),
      chunkBudgetBytes: 1_024,
      maxKaBytes: 8_192
    })
    expect(seed.names.length).toBeGreaterThan(1)
    for (const quad of dkg.state.kas.get(seed.names[1]!)!.quads) {
      if (quad.predicate === `${WJD_NS}revisionId`) {
        quad.object = { value: `sha256:${'e'.repeat(64)}` }
      }
    }

    const result = await verifyInboundRevision(context(dkg), {
      kaName: seed.names[0]!,
      revisionId: seed.revision.revisionId
    })
    expect(result).toMatchObject({ ok: false, code: 'TAMPERED_REVISION' })
  })

  it('rejects a tombstone that carries content or chunks', async () => {
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(dkg)
    const seed = seedRevision(dkg, {
      pageId,
      content: '# not empty\n',
      operation: 'delete'
    })

    const result = await verifyInboundRevision(context(dkg), {
      kaName: seed.names[0]!,
      revisionId: seed.revision.revisionId
    })
    expect(result).toMatchObject({ ok: false, code: 'CONTENT_HASH_MISMATCH' })
  })

  it('rejects a sender outside the Context Graph', async () => {
    const dkg = await startFakeDkg({ participants: { docs: [] } })
    servers.push(dkg)
    const seed = seedRevision(dkg, { pageId, content: '# Remote\n' })

    const result = await verifyInboundRevision(context(dkg), {
      kaName: seed.names[0]!,
      revisionId: seed.revision.revisionId
    })
    expect(result).toMatchObject({ ok: false, code: 'UNAUTHORIZED_SENDER' })
  })

  it('skips a path outside the namespace allowlist', async () => {
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(dkg)
    const seed = seedRevision(dkg, { pageId, content: '# Secret\n', path: '/hr/secret' })

    const result = await verifyInboundRevision(context(dkg), {
      kaName: seed.names[0]!,
      revisionId: seed.revision.revisionId
    })
    expect(result).toMatchObject({ ok: false, code: 'OUT_OF_SCOPE' })
  })
})

describe('inbound scan', () => {
  it('skips a superseded revision without touching the wiki', async () => {
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(dkg)
    const seed = seedRevision(dkg, { pageId, content: '# old\n' })
    const inbound = context(dkg)
    inbound.store.appendRevision(localRevisionRow(seed.revision, seed.chunks, 'superseded'))

    const report = await scanInbound(inbound, { candidates: [candidate(seed)] })
    expect(report.items[0]).toMatchObject({ action: 'skipped', code: 'SUPERSEDED' })
    expect(inbound.store.getPageState('docs', pageId)).toBeUndefined()
  })

  it('retries a locally proposed revision outside the discovery window', async () => {
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(dkg)
    const seed = seedRevision(dkg, { pageId, content: '# retained\n' })
    for (const name of seed.names) dkg.state.kas.delete(name)
    const inbound = context(dkg)
    inbound.store.appendRevision(localRevisionRow(seed.revision, seed.chunks, 'proposed'))

    const report = await scanInbound(inbound, { candidates: [] })
    expect(report.scanned).toBe(1)
    expect(report.items[0]).toMatchObject({ revisionId: seed.revision.revisionId })
  })

  it('holds the inbound cursor just before the earliest retryable failure', async () => {
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    const wiki = await startFakeWikijs({ siteId, pages: [], permissions: ['read:pages'] })
    servers.push(dkg, wiki)
    const retryable = seedRevision(dkg, {
      pageId,
      content: '# first\n',
      path: '/docs/first',
      operation: 'create',
      createdAt: '2026-11-21T10:00:00.000Z'
    })
    const skipped = seedRevision(dkg, {
      pageId,
      content: '# secret\n',
      path: '/hr/secret',
      operation: 'create',
      createdAt: '2026-11-21T10:05:00.000Z'
    })

    const report = await scanInbound(context(dkg, { wikiUrl: wiki.url }), {
      candidates: [candidate(retryable), candidate(skipped)]
    })
    expect(report.items[0]).toMatchObject({ action: 'retained', code: 'TOKEN_SCOPE' })
    expect(report.items[1]).toMatchObject({ action: 'skipped', code: 'OUT_OF_SCOPE' })
    // One millisecond before the retryable revision, not at the newer skipped one.
    expect(report.cursor).toBe('2026-11-21T09:59:59.999Z')
  })

  it('keeps a stored merge revision a merge, so a missing tip is still refused', async () => {
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(dkg)
    const base = seedRevision(dkg, {
      pageId,
      content: '# base\n',
      path: '/docs/merge',
      operation: 'create',
      createdAt: '2026-11-21T10:00:00.000Z'
    })
    const left = seedRevision(dkg, {
      pageId,
      content: '# left\n',
      path: '/docs/merge',
      parentRevisionIds: [base.revision.revisionId],
      createdAt: '2026-11-21T10:01:00.000Z'
    })
    const right = seedRevision(dkg, {
      pageId,
      content: '# right\n',
      path: '/docs/merge',
      parentRevisionIds: [base.revision.revisionId],
      createdAt: '2026-11-21T10:02:00.000Z'
    })
    // A merge that cites only one of the two tips must stay refused after a restart,
    // when it is re-applied from the SQLite row instead of the graph.
    const merge = seedRevision(dkg, {
      pageId,
      content: '# merged\n',
      path: '/docs/merge',
      operation: 'merge',
      parentRevisionIds: [left.revision.revisionId],
      createdAt: '2026-11-21T10:03:00.000Z'
    })

    const inbound = context(dkg)
    for (const seed of [base, left, right]) {
      inbound.store.appendRevision(localRevisionRow(seed.revision, seed.chunks))
    }
    inbound.store.appendRevision(localRevisionRow(merge.revision, merge.chunks, 'proposed'))
    inbound.store.upsertPageState({
      context_graph_id: 'docs',
      global_page_id: pageId,
      wiki_site_id: siteId,
      wiki_page_id: null,
      path: '/docs/merge',
      locale: 'en',
      is_private_flag: 0,
      accepted_head_ids_json: JSON.stringify([left.revision.revisionId, right.revision.revisionId]),
      last_applied_rev_id: null,
      last_exported_rev_id: left.revision.revisionId,
      wiki_version_id: null,
      state: 'divergent',
      last_error: null,
      updated_at: '2026-11-21T10:03:00.000Z'
    })

    const report = await scanInbound(inbound, { candidates: [] })
    expect(report.items[0]).toMatchObject({
      revisionId: merge.revision.revisionId,
      action: 'retained',
      code: 'MERGE_MISSING_TIP'
    })
  })
})
