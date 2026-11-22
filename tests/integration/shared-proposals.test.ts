import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../../src/cli/index.js'
import { workspaceStoreFilename } from '../../src/cli/paths.js'
import { openStore, type Store } from '../../src/storage/store.js'
import { startFakeDkg, type FakeDkgServer } from '../helpers/fake-dkg.js'
import { startFakeWikijs, type FakePage, type FakeServer } from '../helpers/fake-wikijs.js'
import { foreignAuthor, seedRevision } from '../helpers/revisions.js'

const siteId = '0f8fad5b-d9cb-469f-a165-70867728950e'
const workspaceId = 'urn:uuid:44444444-4444-4444-8444-444444444444'
const pageId = 'urn:uuid:77777777-7777-4777-8777-777777777777'
const wikiPageId = '22222222-2222-4222-8222-222222222222'
const token = 'x'.repeat(40)

const directories: string[] = []
const servers: Array<FakeServer | FakeDkgServer> = []
const stores: Store[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) store.close()
  for (const server of servers.splice(0)) await server.close()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), 'wikijs-dkg-proposals-'))
  directories.push(path)
  return path
}

async function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const code = await runCli(args, { out: (line) => out.push(line), err: (line) => err.push(line) })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

function writeConfig(
  data: string,
  wikiUrl: string,
  dkgUrl: string,
  overrides: Record<string, unknown> = {}
): string {
  const path = join(data, 'wikijs-dkg.config.json')
  writeFileSync(
    path,
    JSON.stringify({
      dataDir: join(data, 'store'),
      dryRun: false,
      mode: 'shared',
      inbound: { mode: 'proposals-only', automaticPublishing: false },
      ...overrides,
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

function storeAt(data: string): Store {
  const store = openStore({
    dataDir: join(data, 'store'),
    filename: workspaceStoreFilename(workspaceId)
  })
  stores.push(store)
  return store
}

function page(overrides: Partial<FakePage> = {}): FakePage {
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
    editor: 'Bridge',
    ...overrides
  }
}

function writes(wiki: FakeServer): string[] {
  return wiki.requests
    .filter((entry) => entry.method !== 'GET')
    .map((entry) => `${entry.method} ${entry.path}`)
}

describe('Mode A proposals against fake Wiki.js and DKG', () => {
  it('reports local-shared without peers and advances peer delivery only on an ACK', async () => {
    const data = directory()
    const wiki = await startFakeWikijs({ siteId, pages: [page({ path: 'docs/onboarding' })] })
    const dkg = await startFakeDkg()
    servers.push(wiki, dkg)
    const configPath = writeConfig(data, wiki.url, dkg.url)

    const sync = await cli(['sync', '--direction', 'outbound', '--config', configPath, '--json'])
    expect(sync.code).toBe(0)
    const live = JSON.parse(sync.out) as {
      workspaces: Array<{ delivery: { localShared: number; peerStatus: string } }>
    }
    expect(live.workspaces[0]!.delivery).toMatchObject({
      localShared: 1,
      peerStatus: 'not-configured'
    })

    const store = storeAt(data)
    const before = store.getWorkspaceDeliverySummary('docs', false)
    expect(before).toMatchObject({
      localShared: 1,
      peerDelivered: 0,
      unackedRevisions: 1,
      peerStatus: 'not-configured'
    })

    const exported = store.listRevisionsByPage(
      (store.db.prepare('SELECT global_page_id FROM page_state').get() as {
        global_page_id: string
      }).global_page_id
    )[0]!
    store.upsertPeerAck({
      peer_id: 'peer-b',
      workspace_id: workspaceId,
      global_page_id: exported.global_page_id,
      revision_id: exported.revision_id,
      acked_at: '2026-11-21T11:00:00.000Z'
    })
    expect(store.getWorkspaceDeliverySummary('docs', true)).toMatchObject({
      localShared: 1,
      peerDelivered: 1,
      unackedRevisions: 0,
      peerStatus: 'acked'
    })

    const status = await cli(['workspace', 'status', '--config', configPath, '--json'])
    expect(status.code).toBe(0)
    expect(status.out).toContain('"peerDelivered": "not-configured"')
    expect(status.out).not.toContain('# old')
  })

  it('routes one inbound revision, dedupes the replay, and captures the approved edit', async () => {
    const data = directory()
    const wiki = await startFakeWikijs({
      siteId,
      pages: [page()],
      permissions: ['read:pages', 'approvals']
    })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(wiki, dkg)
    const revision = seedRevision(dkg, {
      pageId,
      content: '# new\n',
      path: '/docs/remote',
      operation: 'update'
    })
    const configPath = writeConfig(data, wiki.url, dkg.url)

    const first = await cli(['sync', '--direction', 'inbound', '--config', configPath, '--json'])
    expect(first.code).toBe(0)
    expect(writes(wiki)).toEqual([
      `PUT /_api/sites/${siteId}/pages/${wikiPageId}/suggestions/self`
    ])
    expect(wiki.suggestions.size).toBe(1)

    const store = storeAt(data)
    const submission = [...wiki.suggestions.values()][0]!
    expect(
      store.getProposalSubmission('docs', pageId, revision.revision.revisionId)
    ).toMatchObject({
      submission_id: submission.id,
      status: 'pending',
      wiki_page_id: wikiPageId
    })
    expect(
      store.db.prepare("SELECT * FROM audit_log WHERE action = 'propose_edit'").get()
    ).toMatchObject({ submission_id: submission.id, outcome: 'submitted' })

    const replay = await cli(['sync', '--direction', 'inbound', '--config', configPath, '--json'])
    expect(replay.code).toBe(0)
    expect(writes(wiki)).toHaveLength(1)
    expect(wiki.suggestions.size).toBe(1)

    wiki.approveSuggestion(submission.id, 'Reviewer Alice')
    const approved = await cli(['sync', '--direction', 'outbound', '--config', configPath, '--json'])
    expect(approved.code).toBe(0)
    expect(writes(wiki).filter((entry) => entry.startsWith('PATCH') || entry.startsWith('POST'))).toEqual([])
    expect(wiki.pages[0]!.content).toBe('# new\n')
    expect(wiki.pages[0]!.editor).toBe('Reviewer Alice')

    const captured = store.listRevisionsByPage(
      (store.db.prepare('SELECT global_page_id FROM page_state').get() as {
        global_page_id: string
      }).global_page_id
    )
    expect(captured.some((row) => row.body?.toString('utf8') === '# new\n')).toBe(true)
    store.updateProposalStatus(
      'docs',
      pageId,
      revision.revision.revisionId,
      'approved',
      '2026-11-21T12:00:00.000Z'
    )
    expect(
      store.getProposalSubmission('docs', pageId, revision.revision.revisionId)?.status
    ).toBe('approved')
  })

  const scenarios: Array<{
    label: string
    page?: Partial<FakePage>
    config?: Record<string, unknown>
    code: string
  }> = [
    { label: 'a locked page', page: { isEditLocked: true }, code: 'BLOCKED_LOCKED' },
    { label: 'a missing target', page: { path: 'docs/elsewhere' }, code: 'UNMATCHED_PROPOSAL' },
    {
      label: 'disabled proposals',
      config: { proposals: { enabled: false, maxBytes: 262144, routeInbound: true } },
      code: 'PROPOSALS_DISABLED'
    },
    {
      label: 'an oversized body',
      config: { proposals: { enabled: true, maxBytes: 4, routeInbound: true } },
      code: 'PROPOSAL_TOO_LARGE'
    },
    { label: 'equal content', page: { content: '# new\n' }, code: 'NOOP_CONTENT_EQUAL' }
  ]

  it.each(scenarios)('reports $label without a suggestion', async ({ page: overrides, config, code }) => {
    const data = directory()
    const wiki = await startFakeWikijs({
      siteId,
      pages: [page(overrides ?? {})],
      permissions: ['read:pages', 'approvals']
    })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    servers.push(wiki, dkg)
    seedRevision(dkg, {
      pageId,
      content: '# new\n',
      path: '/docs/remote',
      operation: 'update'
    })
    const configPath = writeConfig(data, wiki.url, dkg.url, config ?? {})

    const result = await cli(['sync', '--direction', 'inbound', '--config', configPath, '--json'])
    expect(result.code).toBe(0)
    expect(result.out).toContain(code)
    // A locked page is refused by Wiki.js itself (423); every other case never PUTs.
    expect(writes(wiki)).toHaveLength(code === 'BLOCKED_LOCKED' ? 1 : 0)
    expect(wiki.suggestions.size).toBe(0)
  })
})
