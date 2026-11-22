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
import { scanInbound, type InboundScanReport } from '../../src/sync/inbound.js'
import { capturePage, type CaptureContext } from '../../src/sync/capture.js'
import { buildInventoryMessages, pollChat, queueReplicaAck } from '../../src/sync/chat.js'
import { buildAndEnqueueMergeRevision } from '../../src/sync/merge.js'
import { startFakeDkg, type FakeDkgServer } from '../helpers/fake-dkg.js'
import { startFakeWikijs, type FakePage, type FakeServer } from '../helpers/fake-wikijs.js'
import { foreignAuthor, localRevisionRow, seedRevision } from '../helpers/revisions.js'

const siteId = '0f8fad5b-d9cb-469f-a165-70867728950e'
const workspaceId = 'urn:uuid:55555555-5555-4555-8555-555555555555'
const pageA = 'urn:uuid:77777777-7777-4777-8777-777777777777'
const wikiPageA = '22222222-2222-4222-8222-222222222222'
const peerId = '12D3KooWOtherPeer'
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
  const directory = mkdtempSync(join(tmpdir(), 'wikijs-dkg-p4-'))
  directories.push(directory)
  return directory
}

/** Discovery only looks back 10 minutes; fixtures are timestamped relative to now. */
function stamp(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString()
}

async function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const code = await runCli(args, { out: (line) => out.push(line), err: (line) => err.push(line) })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

function writeConfig(
  directory: string,
  wikiUrl: string,
  dkgUrl: string,
  peers: string[] = [peerId]
): string {
  const path = join(directory, 'wikijs-dkg.config.json')
  writeFileSync(
    path,
    JSON.stringify({
      dataDir: join(directory, 'data'),
      dryRun: false,
      mode: 'federated',
      inbound: { mode: 'federated-apply', automaticPublishing: false },
      recovery: { peers },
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
  const parsed = JSON.parse(out) as { workspaces: Array<{ inbound?: InboundScanReport }> }
  const report = parsed.workspaces[0]?.inbound
  if (!report) throw new Error('no inbound report')
  return report
}

function liveReport(out: string): {
  workspaces: Array<{
    divergent: number
    peerAcks: number
    chat?: { received: number; acks: number; gaps: number; sent: number }
    inbound?: InboundScanReport
  }>
  totals: { captured: number; exported: number; divergent: number; peerAcks: number }
} {
  return JSON.parse(out) as ReturnType<typeof liveReport>
}

function fakePage(content: string, overrides: Partial<FakePage> = {}): FakePage {
  return {
    id: wikiPageA,
    path: 'docs/onboarding',
    locale: 'en',
    title: 'Onboarding',
    description: '',
    content,
    tags: [],
    publishState: 'published',
    updatedAt: stamp(-4000),
    ...overrides
  }
}

function seedLocalPage(directory: string, seed: ReturnType<typeof seedRevision>): void {
  const store = storeAt(directory)
  store.appendRevision(localRevisionRow(seed.revision, seed.chunks))
  store.upsertPageState({
    context_graph_id: 'docs',
    global_page_id: seed.revision.pageId,
    wiki_site_id: siteId,
    wiki_page_id: wikiPageA,
    path: seed.revision.path,
    locale: 'en',
    is_private_flag: 0,
    accepted_head_ids_json: JSON.stringify([seed.revision.revisionId]),
    last_applied_rev_id: null,
    last_exported_rev_id: seed.revision.revisionId,
    wiki_version_id: null,
    state: 'synced',
    last_error: null,
    updated_at: stamp(-4000)
  })
  store.close()
}

async function readWikiPage(wiki: FakeServer): Promise<string | undefined> {
  const response = await fetch(`${wiki.url}/_api/sites/${siteId}/pages/${wikiPageA}?withContent=true`)
  return ((await response.json()) as { content?: string }).content
}

async function patchWikiPage(wiki: FakeServer, content: string): Promise<void> {
  const response = await fetch(`${wiki.url}/_api/sites/${siteId}/pages/${wikiPageA}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content })
  })
  expect(response.ok).toBe(true)
}

function writes(wiki: FakeServer): number {
  return wiki.requests.filter(
    (entry) => entry.method === 'PATCH' || entry.method === 'POST' || entry.method === 'DELETE'
  ).length
}

describe('P4 DAG and replica ACKs', () => {
  it('retains a divergent sibling, refuses a merge missing a tip, and applies a full merge', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [fakePage('# base\n')] })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor, peerId] } })
    servers.push(wiki, dkg)
    const base = seedRevision(dkg, {
      pageId: pageA,
      content: '# base\n',
      path: '/docs/onboarding',
      operation: 'create',
      createdAt: stamp(-5000)
    })
    const left = seedRevision(dkg, {
      pageId: pageA,
      content: '# left\n',
      path: '/docs/onboarding',
      parentRevisionIds: [base.revision.revisionId],
      createdAt: stamp(-4000)
    })
    const right = seedRevision(dkg, {
      pageId: pageA,
      content: '# right\n',
      path: '/docs/onboarding',
      parentRevisionIds: [base.revision.revisionId],
      createdAt: stamp(-3000)
    })
    seedLocalPage(directory, base)
    const configPath = writeConfig(directory, wiki.url, dkg.url)

    const first = await cli(['sync', '--direction', 'inbound', '--config', configPath, '--json'])
    expect(first.err).toBe('')
    expect(first.code).toBe(0)
    const firstReport = inboundReport(first.out)
    expect(firstReport.applied).toBe(1)
    expect(firstReport.items.some((item) => item.code === 'DIVERGENT')).toBe(true)
    expect(writes(wiki)).toBe(1)
    expect(await readWikiPage(wiki)).toBe('# left\n')

    let store = storeAt(directory)
    expect(store.getPageState('docs', pageA)?.state).toBe('divergent')
    expect(store.getRevision(left.revision.revisionId)?.acceptance).toBe('accepted')
    expect(store.getRevision(right.revision.revisionId)?.acceptance).toBe('proposed')
    store.close()

    // A normal save while divergent exports nothing.
    await patchWikiPage(wiki, '# local save during divergence\n')
    const capture = await capturePage(captureContext(directory, dkg, wiki.url), wikiPageA, {
      mode: 'enqueue'
    })
    expect(capture).toMatchObject({ status: 'skipped', reason: 'DIVERGENT' })

    // A merge that drops the other tip is refused with MERGE_MISSING_TIP.
    const badMerge = seedRevision(dkg, {
      pageId: pageA,
      content: '# bad merge\n',
      path: '/docs/onboarding',
      operation: 'merge',
      parentRevisionIds: [left.revision.revisionId],
      createdAt: stamp(-2000)
    })
    const bad = await cli(['sync', '--direction', 'inbound', '--config', configPath, '--json'])
    expect(bad.code).toBe(0)
    expect(
      inboundReport(bad.out).items.some((item) => item.code === 'MERGE_MISSING_TIP')
    ).toBe(true)
    expect(writes(wiki)).toBe(2)
    expect(await readWikiPage(wiki)).toBe('# local save during divergence\n')

    // A merge citing every retained tip applies and collapses the acceptance set.
    const merged = seedRevision(dkg, {
      pageId: pageA,
      content: '# merged\n',
      path: '/docs/onboarding',
      operation: 'merge',
      parentRevisionIds: [
        left.revision.revisionId,
        right.revision.revisionId,
        badMerge.revision.revisionId
      ],
      createdAt: stamp(-1000)
    })
    const good = await cli(['sync', '--direction', 'inbound', '--config', configPath, '--json'])
    expect(good.code).toBe(0)
    expect(inboundReport(good.out).applied).toBe(1)
    expect(writes(wiki)).toBe(3)
    expect(await readWikiPage(wiki)).toBe('# merged\n')

    store = storeAt(directory)
    const state = store.getPageState('docs', pageA)
    expect(state).toMatchObject({ state: 'synced', last_applied_rev_id: merged.revision.revisionId })
    expect(JSON.parse(state!.accepted_head_ids_json)).toEqual([merged.revision.revisionId])
    expect(store.getRevision(left.revision.revisionId)?.acceptance).toBe('accepted')
    expect(store.getRevision(right.revision.revisionId)?.acceptance).toBe('superseded')
    expect(store.getRevision(merged.revision.revisionId)?.acceptance).toBe('accepted')
    store.close()

    // Applied merge content is an echo: outbound capture exports nothing.
    const outbound = await cli(['sync', '--direction', 'outbound', '--config', configPath, '--json'])
    expect(outbound.code).toBe(0)
    expect(liveReport(outbound.out).totals.captured).toBe(0)
    expect(liveReport(outbound.out).totals.exported).toBe(0)
  })

  it('converges a content-equal sibling without a wiki write', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [fakePage('# base\n')] })
    const dkg = await startFakeDkg({
      participants: {
        docs: [foreignAuthor, '0x1111111111111111111111111111111111111111', peerId]
      }
    })
    servers.push(wiki, dkg)
    const base = seedRevision(dkg, {
      pageId: pageA,
      content: '# base\n',
      path: '/docs/onboarding',
      operation: 'create',
      createdAt: stamp(-5000)
    })
    seedRevision(dkg, {
      pageId: pageA,
      content: '# same body\n',
      path: '/docs/onboarding',
      parentRevisionIds: [base.revision.revisionId],
      createdAt: stamp(-4000)
    })
    seedRevision(dkg, {
      pageId: pageA,
      content: '# same body\n',
      path: '/docs/onboarding',
      parentRevisionIds: [base.revision.revisionId],
      createdAt: stamp(-4000)
    })
    const first = seedRevision(dkg, {
      pageId: pageA,
      content: '# same body\n',
      path: '/docs/onboarding',
      parentRevisionIds: [base.revision.revisionId],
      createdAt: stamp(-4000)
    })
    const equal = seedRevision(dkg, {
      pageId: pageA,
      content: '# same body\n',
      path: '/docs/onboarding',
      parentRevisionIds: [base.revision.revisionId],
      authorIdentity: 'did:dkg:agent:0x1111111111111111111111111111111111111111',
      createdAt: stamp(-3000)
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
    expect(result.code).toBe(0)
    const report = inboundReport(result.out)
    expect(report.applied).toBeGreaterThanOrEqual(1)
    expect(report.items.some((item) => item.code === 'CONTENT_EQUAL')).toBe(true)
    expect(writes(wiki)).toBe(1)
    expect(await readWikiPage(wiki)).toBe('# same body\n')

    let store = storeAt(directory)
    expect(store.getRevision(equal.revision.revisionId)?.acceptance).toBe('accepted')
    const state = store.getPageState('docs', pageA)
    expect(state?.state).toBe('synced')
    // The duplicate does not replace the tip that was actually applied.
    expect(JSON.parse(state!.accepted_head_ids_json)).toEqual([first.revision.revisionId])
    expect(state?.last_applied_rev_id).toBe(first.revision.revisionId)
    store.close()

    // A child of the duplicate is still a fast-forward, not an orphaned branch.
    seedRevision(dkg, {
      pageId: pageA,
      content: '# after duplicate\n',
      path: '/docs/onboarding',
      parentRevisionIds: [equal.revision.revisionId],
      createdAt: stamp(-2000)
    })
    const child = await cli([
      'sync',
      '--direction',
      'inbound',
      '--config',
      writeConfig(directory, wiki.url, dkg.url),
      '--json'
    ])
    expect(child.code).toBe(0)
    const childReport = inboundReport(child.out)
    expect(childReport.items.some((item) => item.code === 'DIVERGENT')).toBe(false)
    expect(childReport.applied).toBe(1)
    expect(await readWikiPage(wiki)).toBe('# after duplicate\n')
    store = storeAt(directory)
    expect(store.getPageState('docs', pageA)?.last_applied_rev_id).not.toBe(equal.revision.revisionId)
    store.close()
  })

  it('treats a tombstone that misses the local tip as divergence and deletes nothing', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [fakePage('# base\n')] })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor, peerId] } })
    servers.push(wiki, dkg)
    const base = seedRevision(dkg, {
      pageId: pageA,
      content: '# base\n',
      path: '/docs/onboarding',
      operation: 'create',
      createdAt: stamp(-5000)
    })
    const edit = seedRevision(dkg, {
      pageId: pageA,
      content: '# edited here\n',
      path: '/docs/onboarding',
      parentRevisionIds: [base.revision.revisionId],
      createdAt: stamp(-4000)
    })
    seedRevision(dkg, {
      pageId: pageA,
      content: '',
      path: '/docs/onboarding',
      operation: 'delete',
      // The deleting installation never saw `edit`, so the tombstone is divergent.
      parentRevisionIds: [base.revision.revisionId],
      createdAt: stamp(-3000)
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
    expect(result.code).toBe(0)
    const report = inboundReport(result.out)
    expect(report.applied).toBe(1)
    expect(report.items.some((item) => item.code === 'DIVERGENT')).toBe(true)
    expect(wiki.requests.filter((entry) => entry.method === 'DELETE')).toHaveLength(0)
    expect(await readWikiPage(wiki)).toBe('# edited here\n')

    const store = storeAt(directory)
    expect(store.getPageState('docs', pageA)?.state).toBe('divergent')
    expect(store.getRevision(edit.revision.revisionId)?.acceptance).toBe('accepted')
    store.close()
  })

  it('emits body-free ACKs and recovery requests, persists peer acks and inventory gaps', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [] })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor, peerId] } })
    servers.push(wiki, dkg)
    const base = seedRevision(dkg, {
      pageId: pageA,
      content: '# remote\n',
      path: '/docs/remote',
      operation: 'create',
      createdAt: stamp(-5000)
    })
    const missingParent = 'sha256:' + 'f'.repeat(64)
    seedRevision(dkg, {
      pageId: pageA,
      content: '# orphan\n',
      path: '/docs/remote',
      parentRevisionIds: [missingParent],
      createdAt: stamp(-4500)
    })
    const unknownRevision = 'sha256:' + 'c'.repeat(64)
    const [inventory] = buildInventoryMessages({
      contextGraphId: 'docs',
      workspaceId: 'urn:uuid:66666666-6666-4666-8666-666666666666',
      generatedAt: stamp(-4000),
      pages: [{ pageId: pageA, tips: [unknownRevision], revisionCount: 9 }]
    })
    dkg.state.messages.push({
      id: 'msg-ack-1',
      peerId,
      direction: 'in',
      ts: 1763720000000,
      text: JSON.stringify({
        kind: 'replica-ack',
        contextGraphId: 'docs',
        workspaceId: 'urn:uuid:66666666-6666-4666-8666-666666666666',
        pageId: pageA,
        revisionId: base.revision.revisionId,
        appliedAt: stamp(-4000)
      })
    })
    dkg.state.messages.push({
      id: 'msg-inv-1',
      peerId,
      direction: 'in',
      ts: 1763720001000,
      text: JSON.stringify(inventory)
    })
    const configPath = writeConfig(directory, wiki.url, dkg.url)

    const result = await cli(['sync', '--direction', 'inbound', '--config', configPath, '--json'])
    expect(result.err).toBe('')
    expect(result.code).toBe(0)
    const report = liveReport(result.out)
    expect(report.workspaces[0]!.chat?.acks).toBe(1)
    expect(report.workspaces[0]!.chat?.gaps).toBeGreaterThanOrEqual(1)
    expect(report.workspaces[0]!.peerAcks).toBe(1)
    expect(report.totals.peerAcks).toBe(1)

    // Every coordination message is body-free and below the chat cap.
    expect(dkg.state.chat.length).toBeGreaterThanOrEqual(2)
    for (const sent of dkg.state.chat) {
      expect(Buffer.byteLength(sent.text, 'utf8')).toBeLessThan(256 * 1024)
      expect(sent.text).not.toMatch(/"(body|content|markdown)":/)
      expect(sent.text).toContain('"kind"')
    }
    const ack = dkg.state.chat.find((sent) => sent.text.includes('"replica-ack"'))
    expect(ack?.text).toContain(base.revision.revisionId)
    const recovery = dkg.state.chat.find((sent) => sent.text.includes('"recovery-request"'))
    expect(recovery?.text).toContain(missingParent)

    let store = storeAt(directory)
    expect(store.listPeerAcksByRevision(base.revision.revisionId)).toHaveLength(1)
    const ackState = store.getPageState('docs', pageA)
    expect(ackState?.state).toBe('synced')
    store.close()

    // Duplicate delivery is a no-op: same messageId, same cursor window.
    store = storeAt(directory)
    store.setCursor('chat:since', '0')
    for (const row of [...dkg.state.messages]) {
      dkg.state.messages.push({ ...row, ts: 1763720002000 + dkg.state.messages.length })
    }
    const context = pollContext(directory, dkg)
    const poll = await pollChat({
      store: context.store,
      dkg: context.dkg,
      workspace: { workspaceId, contextGraphId: 'docs' },
      peers: [peerId]
    })
    expect(poll.acks).toBe(0)
    expect(poll.received).toBeGreaterThan(0)
    expect(poll.skipped).toBeGreaterThan(0)
    context.store.close()
    store.close()
  })

  it('rejects chat coordination from a sender outside the Context Graph', async () => {
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor, peerId] } })
    servers.push(dkg)
    const [inventory] = buildInventoryMessages({
      contextGraphId: 'docs',
      workspaceId: 'urn:uuid:66666666-6666-4666-8666-666666666666',
      generatedAt: stamp(-4000),
      pages: [{ pageId: pageA, tips: [`sha256:${'e'.repeat(64)}`], revisionCount: 1 }]
    })
    dkg.state.messages.push({
      id: 'msg-stranger',
      // The network peer is known, but the signing agent is not a graph member.
      peerId,
      from: 'did:dkg:agent:0x9999999999999999999999999999999999999999',
      direction: 'in',
      ts: 1763720000000,
      text: JSON.stringify(inventory)
    })
    const store = openStore({ dataDir: ':memory:' })
    try {
      const poll = await pollChat({
        store,
        dkg: new DkgClient({ baseUrl: dkg.url, token: 'dkg-token' }),
        workspace: { workspaceId, contextGraphId: 'docs' },
        peers: [peerId]
      })
      expect(poll).toMatchObject({ received: 1, handled: 0, gaps: 0, skipped: 1 })
      expect(store.hasPeerMessage('msg-stranger')).toBe(false)
      expect(store.getCursor(`chat:${peerId}`)).toBeUndefined()
    } finally {
      store.close()
    }
  })

  it('holds the chat cursor strictly before a message it could not accept', async () => {
    const dkg = await startFakeDkg({ participants: { docs: [peerId] } })
    servers.push(dkg)
    const ts = 1763720000000
    const ack = (id: string, contextGraphId: string, at: number) => ({
      id,
      peerId,
      direction: 'in' as const,
      ts: at,
      text: JSON.stringify({
        kind: 'replica-ack',
        contextGraphId,
        workspaceId: 'urn:uuid:66666666-6666-4666-8666-666666666666',
        pageId: pageA,
        revisionId: `sha256:${'a'.repeat(64)}`,
        appliedAt: stamp(-4000)
      })
    })
    dkg.state.messages.push(ack('msg-misdirected', 'other-graph', ts))
    dkg.state.messages.push(ack('msg-later', 'docs', ts + 1))
    const store = openStore({ dataDir: ':memory:' })
    try {
      const client = new DkgClient({ baseUrl: dkg.url, token: 'dkg-token' })
      const first = await pollChat({
        store,
        dkg: client,
        workspace: { workspaceId, contextGraphId: 'docs' },
        peers: [peerId]
      })
      // Nothing after the failure may advance the cursor past it.
      expect(first).toMatchObject({ received: 2, handled: 0, acks: 0 })
      expect(store.getCursor(`chat:${peerId}`)).toBe(String(ts - 1))
      expect(store.hasPeerMessage('msg-misdirected')).toBe(false)
      expect(store.hasPeerMessage('msg-later')).toBe(false)

      dkg.state.messages.splice(0, 1)
      const second = await pollChat({
        store,
        dkg: client,
        workspace: { workspaceId, contextGraphId: 'docs' },
        peers: [peerId]
      })
      expect(second.acks).toBe(1)
      expect(store.getCursor(`chat:${peerId}`)).toBe(String(ts + 1))
    } finally {
      store.close()
    }
  })

  it('performs zero chat writes in a dry run', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [fakePage('# base\n')] })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor, peerId] } })
    servers.push(wiki, dkg)
    const seeded = storeAt(directory)
    expect(
      queueReplicaAck(seeded, {
        workspaceId,
        contextGraphId: 'docs',
        pageId: pageA,
        revisionId: `sha256:${'a'.repeat(64)}`,
        appliedAt: stamp(-4000)
      })
    ).toBe(true)
    seeded.close()

    const result = await cli([
      'sync',
      '--dry-run',
      '--config',
      writeConfig(directory, wiki.url, dkg.url),
      '--json'
    ])
    expect(result.code).toBe(0)
    expect(dkg.requests.filter((request) => request.path === '/api/chat')).toHaveLength(0)
    const after = storeAt(directory)
    expect(
      after.db.prepare("SELECT state FROM outbox WHERE kind = 'ack'").get()
    ).toMatchObject({ state: 'pending' })
    after.close()
  })

  it('retains a fast-forward-shaped save while the page is divergent', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [fakePage('# base\n')] })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor, peerId] } })
    servers.push(wiki, dkg)
    const base = seedRevision(dkg, {
      pageId: pageA,
      content: '# base\n',
      path: '/docs/onboarding',
      operation: 'create',
      createdAt: stamp(-5000)
    })
    seedRevision(dkg, {
      pageId: pageA,
      content: '# unaware save\n',
      path: '/docs/onboarding',
      parentRevisionIds: [base.revision.revisionId],
      createdAt: stamp(-4000)
    })
    seedLocalPage(directory, base)
    const seeded = storeAt(directory)
    const state = seeded.getPageState('docs', pageA)!
    seeded.upsertPageState({ ...state, state: 'divergent', last_error: 'DIVERGENT' })
    seeded.close()

    const result = await cli([
      'sync',
      '--direction',
      'inbound',
      '--config',
      writeConfig(directory, wiki.url, dkg.url),
      '--json'
    ])
    expect(result.code).toBe(0)
    expect(inboundReport(result.out).items.some((item) => item.code === 'DIVERGENT')).toBe(true)
    expect(writes(wiki)).toBe(0)
    expect(await readWikiPage(wiki)).toBe('# base\n')
    const store = storeAt(directory)
    expect(store.getPageState('docs', pageA)?.state).toBe('divergent')
    store.close()
  })

  it('resolves a divergence locally: wiki, page_state, outbox and capture resume', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [fakePage('# base\n')] })
    const dkg = await startFakeDkg()
    servers.push(wiki, dkg)
    const base = seedRevision(dkg, {
      pageId: pageA,
      content: '# base\n',
      path: '/docs/onboarding',
      operation: 'create',
      createdAt: stamp(-5000)
    })
    const left = seedRevision(dkg, {
      pageId: pageA,
      content: '# left\n',
      path: '/docs/onboarding',
      parentRevisionIds: [base.revision.revisionId],
      createdAt: stamp(-4000)
    })
    const right = seedRevision(dkg, {
      pageId: pageA,
      content: '# right\n',
      path: '/docs/onboarding',
      parentRevisionIds: [base.revision.revisionId],
      createdAt: stamp(-3000)
    })
    const store = storeAt(directory)
    store.appendRevision(localRevisionRow(base.revision, base.chunks))
    store.appendRevision(localRevisionRow(left.revision, left.chunks))
    store.appendRevision(localRevisionRow(right.revision, right.chunks, 'proposed'))
    store.upsertPageState({
      context_graph_id: 'docs',
      global_page_id: pageA,
      wiki_site_id: siteId,
      wiki_page_id: wikiPageA,
      path: '/docs/onboarding',
      locale: 'en',
      is_private_flag: 0,
      accepted_head_ids_json: JSON.stringify([left.revision.revisionId]),
      last_applied_rev_id: left.revision.revisionId,
      last_exported_rev_id: left.revision.revisionId,
      wiki_version_id: null,
      state: 'divergent',
      last_error: 'DIVERGENT',
      updated_at: stamp(-3000)
    })

    const resolution = await buildAndEnqueueMergeRevision({
      store,
      wiki: new WikiJsClient({ baseUrl: wiki.url, siteId, token }),
      workspace: { workspaceId, contextGraphId: 'docs', wikijs: { siteId } },
      pageId: pageA,
      content: '# resolved\n',
      path: '/docs/onboarding',
      locale: 'en',
      title: 'Onboarding',
      authorIdentity: 'did:dkg:agent:0xbridge',
      nodeIdentity: '12D3KooWBridge',
      chunkBudgetBytes: 48 * 1024,
      mode: 'federated',
      inboundMode: 'federated-apply',
      render: (markdown) => `<p>${markdown.trim()}</p>`,
      now: () => new Date(stamp(-1000))
    })
    expect(resolution.ok).toBe(true)
    if (!resolution.ok) throw new Error('merge did not resolve')
    const mergeId = resolution.revision.revisionId

    expect(await readWikiPage(wiki)).toBe('# resolved\n')
    const state = store.getPageState('docs', pageA)
    expect(state).toMatchObject({ state: 'synced', last_applied_rev_id: mergeId })
    expect(JSON.parse(state!.accepted_head_ids_json)).toEqual([mergeId])
    expect(store.getRevision(left.revision.revisionId)?.acceptance).toBe('accepted')
    expect(store.getRevision(right.revision.revisionId)?.acceptance).toBe('superseded')
    expect(store.getRevision(mergeId)?.acceptance).toBe('accepted')
    const outbox = store.db
      .prepare("SELECT payload_json FROM outbox WHERE kind = 'revision'")
      .all() as Array<{ payload_json: string }>
    expect(
      outbox.some(
        (row) =>
          (JSON.parse(row.payload_json) as { envelope: { revisionId: string } }).envelope
            .revisionId === mergeId
      )
    ).toBe(true)
    store.close()

    // Capture resumes cleanly: the local write is an echo, not a new revision.
    const captured = await capturePage(captureContext(directory, dkg, wiki.url), wikiPageA, {
      mode: 'enqueue'
    })
    expect(captured).toMatchObject({ status: 'skipped', reason: 'ECHO_SUPPRESSED' })
  })

  it('refuses a merge whose active head has no durable revision', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [fakePage('# base\n')] })
    servers.push(wiki)
    const store = storeAt(directory)
    store.upsertPageState({
      context_graph_id: 'docs',
      global_page_id: pageA,
      wiki_site_id: siteId,
      wiki_page_id: wikiPageA,
      path: '/docs/onboarding',
      locale: 'en',
      is_private_flag: 0,
      accepted_head_ids_json: JSON.stringify([`sha256:${'f'.repeat(64)}`]),
      last_applied_rev_id: null,
      last_exported_rev_id: null,
      wiki_version_id: null,
      state: 'divergent',
      last_error: 'DIVERGENT',
      updated_at: stamp(-3000)
    })
    const resolution = await buildAndEnqueueMergeRevision({
      store,
      wiki: new WikiJsClient({ baseUrl: wiki.url, siteId, token }),
      workspace: { workspaceId, contextGraphId: 'docs', wikijs: { siteId } },
      pageId: pageA,
      content: '# resolved\n',
      path: '/docs/onboarding',
      locale: 'en',
      title: 'Onboarding',
      authorIdentity: 'did:dkg:agent:0xbridge',
      nodeIdentity: '12D3KooWBridge',
      chunkBudgetBytes: 48 * 1024,
      mode: 'federated',
      inboundMode: 'federated-apply',
      render: (markdown) => `<p>${markdown.trim()}</p>`,
      now: () => new Date(stamp(-1000))
    })
    expect(resolution).toEqual({ ok: false, code: 'MERGE_MISSING_TIP' })
    expect(writes(wiki)).toBe(0)
    store.close()
  })

  it('resolves a divergent tombstone branch by deleting the page', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [fakePage('# base\n')] })
    const dkg = await startFakeDkg()
    servers.push(wiki, dkg)
    const base = seedRevision(dkg, {
      pageId: pageA,
      content: '# base\n',
      path: '/docs/onboarding',
      operation: 'create',
      createdAt: stamp(-5000)
    })
    const left = seedRevision(dkg, {
      pageId: pageA,
      content: '# left\n',
      path: '/docs/onboarding',
      parentRevisionIds: [base.revision.revisionId],
      createdAt: stamp(-4000)
    })
    const deleted = seedRevision(dkg, {
      pageId: pageA,
      content: '',
      path: '/docs/onboarding',
      operation: 'delete',
      parentRevisionIds: [base.revision.revisionId],
      createdAt: stamp(-3000)
    })
    const store = storeAt(directory)
    store.appendRevision(localRevisionRow(base.revision, base.chunks))
    store.appendRevision(localRevisionRow(left.revision, left.chunks))
    store.appendRevision(localRevisionRow(deleted.revision, deleted.chunks, 'proposed'))
    store.upsertPageState({
      context_graph_id: 'docs',
      global_page_id: pageA,
      wiki_site_id: siteId,
      wiki_page_id: wikiPageA,
      path: '/docs/onboarding',
      locale: 'en',
      is_private_flag: 0,
      accepted_head_ids_json: JSON.stringify([left.revision.revisionId]),
      last_applied_rev_id: left.revision.revisionId,
      last_exported_rev_id: left.revision.revisionId,
      wiki_version_id: null,
      state: 'divergent',
      last_error: 'DIVERGENT',
      updated_at: stamp(-3000)
    })

    const resolution = await buildAndEnqueueMergeRevision({
      store,
      wiki: new WikiJsClient({ baseUrl: wiki.url, siteId, token }),
      workspace: { workspaceId, contextGraphId: 'docs', wikijs: { siteId } },
      pageId: pageA,
      content: '',
      path: '/docs/onboarding',
      locale: 'en',
      title: 'Onboarding',
      authorIdentity: 'did:dkg:agent:0xbridge',
      nodeIdentity: '12D3KooWBridge',
      chunkBudgetBytes: 48 * 1024,
      mode: 'federated',
      inboundMode: 'federated-apply',
      render: (markdown) => `<p>${markdown.trim()}</p>`,
      deleted: true,
      now: () => new Date(stamp(-1000))
    })
    expect(resolution.ok).toBe(true)
    if (!resolution.ok) throw new Error('tombstone merge did not resolve')
    expect(wiki.requests.filter((entry) => entry.method === 'DELETE')).toHaveLength(1)
    expect(store.getPageState('docs', pageA)).toMatchObject({
      state: 'tombstoned',
      wiki_page_id: null,
      last_applied_rev_id: resolution.revision.revisionId
    })
    expect(store.getRevision(deleted.revision.revisionId)?.acceptance).toBe('superseded')
    expect(
      store.db.prepare("SELECT kind FROM outbox WHERE kind = 'tombstone'").get()
    ).toMatchObject({ kind: 'tombstone' })
    store.close()
  })

  it('supersedes every proposed hop a merge resolves, not just the cited leaf', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [fakePage('# base\n')] })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor, peerId] } })
    servers.push(wiki, dkg)
    const base = seedRevision(dkg, {
      pageId: pageA,
      content: '# base\n',
      path: '/docs/onboarding',
      operation: 'create',
      createdAt: stamp(-6000)
    })
    const hopOne = seedRevision(dkg, {
      pageId: pageA,
      content: '# hop one\n',
      path: '/docs/onboarding',
      parentRevisionIds: [base.revision.revisionId],
      createdAt: stamp(-5000)
    })
    const hopTwo = seedRevision(dkg, {
      pageId: pageA,
      content: '# hop two\n',
      path: '/docs/onboarding',
      parentRevisionIds: [hopOne.revision.revisionId],
      createdAt: stamp(-4000)
    })
    const store = storeAt(directory)
    store.appendRevision(localRevisionRow(base.revision, base.chunks))
    store.appendRevision(localRevisionRow(hopOne.revision, hopOne.chunks, 'proposed'))
    store.appendRevision(localRevisionRow(hopTwo.revision, hopTwo.chunks, 'proposed'))
    store.upsertPageState({
      context_graph_id: 'docs',
      global_page_id: pageA,
      wiki_site_id: siteId,
      wiki_page_id: wikiPageA,
      path: '/docs/onboarding',
      locale: 'en',
      is_private_flag: 0,
      accepted_head_ids_json: JSON.stringify([base.revision.revisionId]),
      last_applied_rev_id: base.revision.revisionId,
      last_exported_rev_id: base.revision.revisionId,
      wiki_version_id: null,
      state: 'divergent',
      last_error: 'DIVERGENT',
      updated_at: stamp(-3000)
    })

    const resolution = await buildAndEnqueueMergeRevision({
      store,
      wiki: new WikiJsClient({ baseUrl: wiki.url, siteId, token }),
      workspace: { workspaceId, contextGraphId: 'docs', wikijs: { siteId } },
      pageId: pageA,
      content: '# resolved\n',
      path: '/docs/onboarding',
      locale: 'en',
      title: 'Onboarding',
      authorIdentity: 'did:dkg:agent:0xbridge',
      nodeIdentity: '12D3KooWBridge',
      chunkBudgetBytes: 48 * 1024,
      mode: 'federated',
      inboundMode: 'federated-apply',
      render: (markdown) => `<p>${markdown.trim()}</p>`,
      now: () => new Date(stamp(-1000))
    })
    expect(resolution.ok).toBe(true)
    // The merge cites `hopTwo`; its `proposed` ancestor must not linger as a branch.
    expect(store.getRevision(hopTwo.revision.revisionId)?.acceptance).toBe('superseded')
    expect(store.getRevision(hopOne.revision.revisionId)?.acceptance).toBe('superseded')
    store.close()

    const followUp = await cli([
      'sync',
      '--direction',
      'inbound',
      '--config',
      writeConfig(directory, wiki.url, dkg.url),
      '--json'
    ])
    expect(followUp.code).toBe(0)
    const items = inboundReport(followUp.out).items
    expect(items.some((item) => item.code === 'DIVERGENT')).toBe(false)
    expect(await readWikiPage(wiki)).toBe('# resolved\n')
    const after = storeAt(directory)
    expect(after.getPageState('docs', pageA)?.state).toBe('synced')
    after.close()
  })

  it('classifies an out-of-order multi-hop child as a gap, not a diverged branch', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [fakePage('# base\n')] })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor, peerId] } })
    servers.push(wiki, dkg)
    const base = seedRevision(dkg, {
      pageId: pageA,
      content: '# base\n',
      path: '/docs/onboarding',
      operation: 'create',
      createdAt: stamp(-6000)
    })
    // `A -> P` and `B -> A`, while `P` only arrives after both of them.
    const missingHop = seedRevision(dkg, {
      pageId: pageA,
      content: '# later\n',
      path: '/docs/onboarding',
      parentRevisionIds: [base.revision.revisionId],
      createdAt: stamp(-2000)
    })
    const middle = seedRevision(dkg, {
      pageId: pageA,
      content: '# middle\n',
      path: '/docs/onboarding',
      parentRevisionIds: [missingHop.revision.revisionId],
      createdAt: stamp(-5000)
    })
    const tail = seedRevision(dkg, {
      pageId: pageA,
      content: '# tail\n',
      path: '/docs/onboarding',
      parentRevisionIds: [middle.revision.revisionId],
      createdAt: stamp(-4000)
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
    expect(result.code).toBe(0)
    const report = inboundReport(result.out)
    const gaps = report.items
      .filter((item) => item.code === 'MISSING_PARENT')
      .map((item) => item.revisionId)
      .sort()
    expect(gaps).toEqual([middle.revision.revisionId, tail.revision.revisionId].sort())
    expect(report.items.some((item) => item.code === 'DIVERGENT')).toBe(false)
    // The chain head still applies in the same pass.
    expect(report.applied).toBe(1)
    expect(await readWikiPage(wiki)).toBe('# later\n')

    const store = storeAt(directory)
    expect(store.getPageState('docs', pageA)?.state).toBe('synced')
    expect(store.getRevision(tail.revision.revisionId)?.acceptance).toBe('proposed')
    store.close()
  })

  it('applies a retained gap chain hop by hop once its missing ancestor arrives', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [fakePage('# base\n')] })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor, peerId] } })
    servers.push(wiki, dkg)
    const base = seedRevision(dkg, {
      pageId: pageA,
      content: '# base\n',
      path: '/docs/onboarding',
      operation: 'create',
      createdAt: stamp(-9000)
    })
    seedLocalPage(directory, base)
    // `middle -> anchor -> base` and `tail -> middle`; the anchor sorts last, so
    // both children are retained as gaps before their parent is applied.
    const anchor = seedRevision(dkg, {
      pageId: pageA,
      content: '# anchor\n',
      path: '/docs/onboarding',
      parentRevisionIds: [base.revision.revisionId],
      createdAt: stamp(-6000)
    })
    const middle = seedRevision(dkg, {
      pageId: pageA,
      content: '# middle\n',
      path: '/docs/onboarding',
      parentRevisionIds: [anchor.revision.revisionId],
      createdAt: stamp(-8000)
    })
    const tail = seedRevision(dkg, {
      pageId: pageA,
      content: '# tail\n',
      path: '/docs/onboarding',
      parentRevisionIds: [middle.revision.revisionId],
      createdAt: stamp(-7000)
    })
    const configPath = writeConfig(directory, wiki.url, dkg.url)

    const first = await cli(['sync', '--direction', 'inbound', '--config', configPath, '--json'])
    expect(first.code).toBe(0)
    expect(await readWikiPage(wiki)).toBe('# anchor\n')

    // Retrying the retained chain must walk it in order, not call it divergent.
    const second = await cli(['sync', '--direction', 'inbound', '--config', configPath, '--json'])
    expect(second.code).toBe(0)
    const items = inboundReport(second.out).items
    expect(items.some((item) => item.code === 'DIVERGENT' || item.code === 'MERGE_MISSING_TIP')).toBe(
      false
    )
    expect(await readWikiPage(wiki)).toBe('# tail\n')
    const store = storeAt(directory)
    expect(store.getPageState('docs', pageA)).toMatchObject({
      state: 'synced',
      last_applied_rev_id: tail.revision.revisionId
    })
    expect(store.getRevision(middle.revision.revisionId)?.acceptance).toBe('accepted')
    expect(store.getRevision(tail.revision.revisionId)?.acceptance).toBe('accepted')
    store.close()
  })

  it('queues no replica-ack when an apply is blocked or a parent is missing', async () => {
    const directory = temporaryDirectory()
    const pageB = 'urn:uuid:99999999-9999-4999-8999-999999999999'
    const pageC = 'urn:uuid:88888888-8888-4888-8888-888888888888'
    const wiki = await startFakeWikijs({
      siteId,
      pages: [fakePage('# base\n', { isEditLocked: true })]
    })
    const dkg = await startFakeDkg({ participants: { docs: [foreignAuthor, peerId] } })
    servers.push(wiki, dkg)
    const base = seedRevision(dkg, {
      pageId: pageA,
      content: '# base\n',
      path: '/docs/onboarding',
      operation: 'create',
      createdAt: stamp(-7000)
    })
    seedRevision(dkg, {
      pageId: pageA,
      content: '# locked edit\n',
      path: '/docs/onboarding',
      parentRevisionIds: [base.revision.revisionId],
      createdAt: stamp(-6000)
    })
    seedRevision(dkg, {
      pageId: pageB,
      content: '# orphan\n',
      path: '/docs/orphan',
      parentRevisionIds: [`sha256:${'f'.repeat(64)}`],
      createdAt: stamp(-5000)
    })
    const healthy = seedRevision(dkg, {
      pageId: pageC,
      content: '# healthy\n',
      path: '/docs/healthy',
      operation: 'create',
      createdAt: stamp(-4000)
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
    expect(result.code).toBe(0)
    const codes = inboundReport(result.out).items.map((item) => item.code)
    expect(codes).toEqual(expect.arrayContaining(['BLOCKED_LOCKED', 'MISSING_PARENT']))
    expect(await readWikiPage(wiki)).toBe('# base\n')

    const store = storeAt(directory)
    expect(store.getPageState('docs', pageA)?.state).toBe('blocked_locked')
    const acks = store.db
      .prepare("SELECT payload_json FROM outbox WHERE kind = 'ack'")
      .all() as Array<{ payload_json: string }>
    // Only the revision that actually landed on a wiki page is acknowledged.
    expect(acks).toHaveLength(1)
    expect(acks[0]!.payload_json).toContain(healthy.revision.revisionId)
    store.close()
  })

  it('refuses to resolve a branch outside federated apply mode', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({ siteId, pages: [fakePage('# base\n')] })
    servers.push(wiki)
    const store = storeAt(directory)
    await expect(
      buildAndEnqueueMergeRevision({
        store,
        wiki: new WikiJsClient({ baseUrl: wiki.url, siteId, token }),
        workspace: { workspaceId, contextGraphId: 'docs', wikijs: { siteId } },
        pageId: pageA,
        content: '# resolved\n',
        path: '/docs/onboarding',
        locale: 'en',
        title: 'Onboarding',
        authorIdentity: 'did:dkg:agent:0xbridge',
        nodeIdentity: '12D3KooWBridge',
        chunkBudgetBytes: 48 * 1024,
        render: (markdown) => `<p>${markdown.trim()}</p>`,
        mode: 'federated',
        inboundMode: 'proposals-only'
      })
    ).rejects.toThrow(/MERGE_REQUIRES_FEDERATED_MODE/)
    expect(writes(wiki)).toBe(0)
    store.close()
  })
})

function captureContext(directory: string, dkg: FakeDkgServer, wikiUrl: string): CaptureContext {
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
    store: storeAt(directory),
    authorIdentity: 'did:dkg:agent:0xbridge',
    nodeIdentity: '12D3KooWBridge',
    knownPages: new Map()
  }
}

function pollContext(directory: string, dkg: FakeDkgServer): {
  store: Store
  dkg: DkgClient
} {
  return {
    store: storeAt(directory),
    dkg: new DkgClient({ baseUrl: dkg.url, token: 'dkg-token' })
  }
}

// `scanInbound` is imported to keep the integration surface honest; the CLI path is
// what every assertion above exercises.
void scanInbound
