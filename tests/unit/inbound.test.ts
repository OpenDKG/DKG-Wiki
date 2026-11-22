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
import { verifyInboundRevision, type InboundContext } from '../../src/sync/inbound.js'
import { startFakeDkg, type FakeDkgServer } from '../helpers/fake-dkg.js'
import {
  foreignAuthor,
  foreignWorkspaceId,
  seedRevision
} from '../helpers/revisions.js'

const siteId = '0f8fad5b-d9cb-469f-a165-70867728950e'
const workspaceId = 'urn:uuid:55555555-5555-4555-8555-555555555555'
const pageId = 'urn:uuid:77777777-7777-4777-8777-777777777777'

const servers: FakeDkgServer[] = []
const stores: Store[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) store.close()
  for (const server of servers.splice(0)) await server.close()
})

function context(dkg: FakeDkgServer): InboundContext {
  const config = parseConfig({
    dataDir: ':memory:',
    workspaces: [
      {
        workspaceId,
        contextGraphId: 'docs',
        namespaces: ['/docs'],
        wikijs: {
          baseUrl: 'http://127.0.0.1:9',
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
      baseUrl: 'http://127.0.0.1:9',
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
