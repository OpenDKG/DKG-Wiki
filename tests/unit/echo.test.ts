import { beforeEach, afterEach, describe, expect, it } from 'vitest'
import { computeContentHash, REVISION_SCHEMA_VERSION, createRevisionEnvelope } from '../../src/domain/revisions/envelope.js'
import { openStore, type Store } from '../../src/storage/store.js'
import {
  echoSuppressedTotal,
  isEchoSuppressed,
  readEcho,
  recordEcho,
  recordEchoSuppressed
} from '../../src/sync/echo.js'

const siteId = '0f8fad5b-d9cb-469f-a165-70867728950e'
const wikiPageId = '22222222-2222-4222-8222-222222222222'
const pageId = 'urn:uuid:11111111-1111-4111-8111-111111111111'

let store: Store

beforeEach(() => {
  store = openStore({ dataDir: ':memory:' })
})

afterEach(() => {
  store.close()
})

function appliedRevision(content: string) {
  const revision = createRevisionEnvelope({
    schemaVersion: REVISION_SCHEMA_VERSION,
    workspaceId: 'urn:uuid:33333333-3333-4333-8333-333333333333',
    contextGraphId: 'docs',
    pageId,
    parentRevisionIds: [],
    operation: 'create',
    path: '/docs/guide',
    locale: 'en',
    title: 'Guide',
    description: '',
    format: 'markdown',
    content,
    authorIdentity: 'did:dkg:agent:0xabc',
    authorType: 'agent',
    originNodeIdentity: 'peer-1',
    createdAt: '2026-11-21T10:00:00.000Z',
    tags: [],
    links: [],
    sources: [],
    policyVersion: 1
  })
  store.appendRevision({
    revision_id: revision.revisionId,
    global_page_id: pageId,
    parents_json: '[]',
    author_identity: revision.authorIdentity,
    origin_workspace_id: revision.workspaceId,
    schema_version: 2,
    path: revision.path,
    locale: revision.locale,
    title: revision.title,
    deleted: 0,
    content_hash: revision.contentHash,
    body: Buffer.from(content, 'utf8'),
    chunk_hashes_json: '[]',
    ka_name: null,
    acceptance: 'accepted',
    received_at: revision.createdAt,
    applied_at: null
  })
  return revision
}

describe('echo suppression', () => {
  it('suppresses the content the bridge just applied', () => {
    const revision = appliedRevision('# applied\n')
    recordEcho(store, siteId, wikiPageId, {
      contentHash: revision.contentHash,
      revisionId: revision.revisionId
    })
    expect(readEcho(store, siteId, wikiPageId)).toMatchObject({
      contentHash: revision.contentHash,
      revisionId: revision.revisionId
    })
    expect(isEchoSuppressed(store, undefined, siteId, wikiPageId, revision.contentHash)).toBe(true)
    expect(isEchoSuppressed(store, undefined, siteId, wikiPageId, computeContentHash('# human\n'))).toBe(false)
  })

  it('survives a lost echo cursor via the newest applied revision', () => {
    const revision = appliedRevision('# applied\n')
    const state = {
      context_graph_id: 'docs',
      global_page_id: pageId,
      wiki_site_id: siteId,
      wiki_page_id: wikiPageId,
      path: '/docs/guide',
      locale: 'en',
      is_private_flag: 0,
      accepted_head_ids_json: JSON.stringify([revision.revisionId]),
      last_applied_rev_id: revision.revisionId,
      last_exported_rev_id: null,
      wiki_version_id: null,
      state: 'synced',
      last_error: null,
      updated_at: '2026-11-21T10:00:00.000Z'
    }
    expect(isEchoSuppressed(store, state, siteId, wikiPageId, revision.contentHash)).toBe(true)
    expect(isEchoSuppressed(store, state, siteId, wikiPageId, computeContentHash('other'))).toBe(false)

    // A different applied revision clears the stale hash.
    const newer = appliedRevision('# newer\n')
    expect(
      isEchoSuppressed(
        store,
        { ...state, last_applied_rev_id: newer.revisionId },
        siteId,
        wikiPageId,
        revision.contentHash
      )
    ).toBe(false)
  })

  it('counts each suppressed capture', () => {
    expect(echoSuppressedTotal(store)).toBe(0)
    recordEchoSuppressed(store)
    recordEchoSuppressed(store)
    expect(echoSuppressedTotal(store)).toBe(2)
  })
})
