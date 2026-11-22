import { afterEach, describe, expect, it } from 'vitest'
import { DkgClient } from '../../src/adapters/dkg/client.js'
import { WikiJsClient } from '../../src/adapters/wikijs/client.js'
import { parseConfig } from '../../src/config/index.js'
import { openStore, type Store } from '../../src/storage/store.js'
import type { InboundContext, VerifiedRevision } from '../../src/sync/inbound.js'
import { routeInboundProposal } from '../../src/sync/proposals.js'
import { startFakeWikijs, type FakePage, type FakeServer } from '../helpers/fake-wikijs.js'
import { seedRevision } from '../helpers/revisions.js'

const siteId = '0f8fad5b-d9cb-469f-a165-70867728950e'
const workspaceId = 'urn:uuid:55555555-5555-4555-8555-555555555555'
const pageId = 'urn:uuid:77777777-7777-4777-8777-777777777777'
const wikiPageId = '22222222-2222-4222-8222-222222222222'
const now = '2026-11-21T12:00:00.000Z'

const servers: FakeServer[] = []
const stores: Store[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) store.close()
  for (const server of servers.splice(0)) await server.close()
})

function target(overrides: Partial<FakePage> = {}): FakePage {
  return {
    id: wikiPageId,
    path: 'docs/remote',
    locale: 'en',
    title: 'Remote',
    description: '',
    content: '# old\n',
    tags: [],
    publishState: 'published',
    updatedAt: '2026-11-21T10:00:00.000Z',
    ...overrides
  }
}

async function context(
  pages: FakePage[],
  overrides: { proposals?: Record<string, unknown>; privateDeny?: string[] } = {}
): Promise<{ inbound: InboundContext; wiki: FakeServer; store: Store }> {
  const wiki = await startFakeWikijs({
    siteId,
    pages,
    permissions: ['read:pages', 'approvals']
  })
  servers.push(wiki)
  const config = parseConfig({
    dataDir: ':memory:',
    mode: 'shared',
    inbound: { mode: 'proposals-only', automaticPublishing: false },
    ...(overrides.proposals === undefined ? {} : { proposals: overrides.proposals }),
    workspaces: [
      {
        workspaceId,
        contextGraphId: 'docs',
        namespaces: ['/docs'],
        wikijs: { baseUrl: wiki.url, siteId, token: 'x'.repeat(40) },
        dkg: { baseUrl: 'http://127.0.0.1:9', token: 'dkg-token' }
      }
    ]
  })
  const store = openStore({ dataDir: ':memory:' })
  stores.push(store)
  return {
    wiki,
    store,
    inbound: {
      config,
      workspace: config.workspaces[0]!,
      policies: [
        {
          workspaceId,
          contextGraphId: 'docs',
          namespaces: ['/docs'],
          excludePaths: [],
          privateDeny: overrides.privateDeny ?? []
        }
      ],
      wiki: new WikiJsClient({ baseUrl: wiki.url, siteId, token: 'x'.repeat(40) }),
      dkg: new DkgClient({ baseUrl: 'http://127.0.0.1:9', token: 'dkg-token' }),
      store,
      now: () => new Date(now)
    }
  }
}

function verified(
  revision: ReturnType<typeof seedRevision>['revision'],
  chunks: ReturnType<typeof seedRevision>['chunks'],
  kaName = 'wj-rev-test'
): VerifiedRevision {
  return {
    envelope: revision,
    chunkHashes: chunks.map((chunk) => chunk.sha256),
    kaName
  }
}

const dkg = { state: { kas: new Map() } } as never

function seed(
  content: string,
  overrides: { operation?: 'create' | 'update' | 'delete'; path?: string } = {}
) {
  return seedRevision(dkg, {
    pageId,
    content,
    path: overrides.path ?? '/docs/remote',
    ...(overrides.operation === undefined ? {} : { operation: overrides.operation })
  })
}

function writes(wiki: FakeServer): string[] {
  return wiki.requests
    .filter((entry) => entry.method !== 'GET')
    .map((entry) => `${entry.method} ${entry.path}`)
}

describe('inbound proposal routing', () => {
  it('submits one suggestion, records it and dedupes a replay', async () => {
    const { inbound, wiki, store } = await context([target()])
    const revision = seed('# new\n')
    const verifiedRevision = verified(revision.revision, revision.chunks)

    const first = await routeInboundProposal(inbound, verifiedRevision)
    expect(first).toMatchObject({ action: 'submitted', code: 'PROPOSAL_SUBMITTED' })
    expect(writes(wiki)).toEqual([
      `PUT /_api/sites/${siteId}/pages/${wikiPageId}/suggestions/self`
    ])
    const submission = store.getProposalSubmission('docs', pageId, revision.revision.revisionId)
    expect(submission).toMatchObject({ status: 'pending', wiki_page_id: wikiPageId })
    expect(submission?.submission_id).toBe(first.submissionId)
    expect(
      store.db.prepare("SELECT * FROM audit_log WHERE action = 'propose_edit'").get()
    ).toMatchObject({
      submission_id: first.submissionId,
      revision_id: revision.revision.revisionId,
      outcome: 'submitted'
    })

    const own = await inbound.wiki.getOwnSuggestion(wikiPageId, { withContent: true })
    expect(own.submission?.id).toBe(first.submissionId)
    expect(own.content).toBe('# new\n')
    const detail = await inbound.wiki.getSubmission(first.submissionId!)
    expect(detail.page?.id).toBe(wikiPageId)
    expect(detail.content).toBe('# new\n')

    const replay = await routeInboundProposal(inbound, verifiedRevision)
    expect(replay).toMatchObject({ action: 'skipped', code: 'DUPLICATE_SUBMISSION' })
    expect(writes(wiki)).toHaveLength(1)
  })

  it('does not submit when the target already has the same content', async () => {
    const { inbound, wiki } = await context([target({ content: '# new\n' })])
    const revision = seed('# new\n')

    const result = await routeInboundProposal(
      inbound,
      verified(revision.revision, revision.chunks)
    )
    expect(result).toMatchObject({ action: 'skipped', code: 'NOOP_CONTENT_EQUAL' })
    expect(writes(wiki)).toEqual([])
  })

  it('retains without a suggestion when proposals are disabled', async () => {
    const { inbound, wiki } = await context([target()], {
      proposals: { enabled: false, maxBytes: 262144, routeInbound: true }
    })
    const revision = seed('# new\n')

    const result = await routeInboundProposal(
      inbound,
      verified(revision.revision, revision.chunks)
    )
    expect(result).toMatchObject({ action: 'skipped', code: 'PROPOSALS_DISABLED' })
    expect(writes(wiki)).toEqual([])
  })

  it('refuses an oversized body before touching the wiki', async () => {
    const { inbound, wiki } = await context([target()], {
      proposals: { enabled: true, maxBytes: 4, routeInbound: true }
    })
    const revision = seed('# new\n')

    const result = await routeInboundProposal(
      inbound,
      verified(revision.revision, revision.chunks)
    )
    expect(result).toMatchObject({ action: 'skipped', code: 'PROPOSAL_TOO_LARGE' })
    expect(writes(wiki)).toEqual([])
  })

  it('reports an unmatched target without creating a page', async () => {
    const { inbound, wiki } = await context([])
    const revision = seed('# new\n')

    const result = await routeInboundProposal(
      inbound,
      verified(revision.revision, revision.chunks)
    )
    expect(result).toMatchObject({ action: 'skipped', code: 'UNMATCHED_PROPOSAL' })
    expect(writes(wiki)).toEqual([])
  })

  it('maps a locked target to blocked_locked', async () => {
    const { inbound, wiki } = await context([target({ isEditLocked: true })])
    const revision = seed('# new\n')

    const result = await routeInboundProposal(
      inbound,
      verified(revision.revision, revision.chunks)
    )
    expect(result).toMatchObject({ action: 'skipped', code: 'BLOCKED_LOCKED' })
    expect(wiki.suggestions.size).toBe(0)
  })

  it('plans in dry-run without a suggestion', async () => {
    const { inbound, wiki } = await context([target()])
    const revision = seed('# new\n')

    const result = await routeInboundProposal(inbound, verified(revision.revision, revision.chunks), {
      dryRun: true
    })
    expect(result).toMatchObject({ action: 'planned', code: 'PROPOSAL_PLANNED' })
    expect(writes(wiki)).toEqual([])
  })

  it('never proposes a tombstone, and honours routeInbound and private deny', async () => {
    const first = await context([target()])
    const tombstone = seed('', { operation: 'delete' })
    expect(
      await routeInboundProposal(first.inbound, verified(tombstone.revision, tombstone.chunks))
    ).toMatchObject({ action: 'skipped', code: 'TOMBSTONE_NOT_ROUTED' })

    const routingOff = await context([target()], {
      proposals: { enabled: true, maxBytes: 262144, routeInbound: false }
    })
    const revision = seed('# new\n')
    expect(
      await routeInboundProposal(
        routingOff.inbound,
        verified(revision.revision, revision.chunks)
      )
    ).toMatchObject({ action: 'skipped', code: 'PROPOSAL_ROUTING_DISABLED' })

    const denied = await context([target()], { privateDeny: ['/docs/remote'] })
    expect(
      await routeInboundProposal(denied.inbound, verified(revision.revision, revision.chunks))
    ).toMatchObject({ action: 'skipped', code: 'OUT_OF_SCOPE' })
    expect(writes(routingOff.wiki)).toEqual([])
    expect(writes(denied.wiki)).toEqual([])
  })

  it('rate-limits distinct revisions for one page inside the cooldown', async () => {
    const { inbound, wiki } = await context([target()])
    const first = seed('# one\n')
    const second = seed('# two\n')

    expect(
      await routeInboundProposal(inbound, verified(first.revision, first.chunks))
    ).toMatchObject({ action: 'submitted' })
    expect(
      await routeInboundProposal(inbound, verified(second.revision, second.chunks))
    ).toMatchObject({ action: 'skipped', code: 'RATE_LIMITED' })
    expect(writes(wiki)).toHaveLength(1)
  })
})
