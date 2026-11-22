import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DkgClient, DkgError } from '../../src/adapters/dkg/client.js'
import { assertCurrentMembership, MembershipError } from '../../src/sync/membership.js'
import {
  WJD_NS,
  buildRevisionParts,
  headKaName,
  pageKeyFor,
  revisionKaName,
  revisionShort,
  workspaceShortFor
} from '../../src/adapters/dkg/quads.js'
import { chunkRevision, REVISION_SCHEMA_VERSION, createRevisionEnvelope } from '../../src/domain/revisions/envelope.js'
import type { RevisionEnvelope } from '../../src/domain/revisions/envelope.js'
import { openStore, type RevisionRow, type Store } from '../../src/storage/store.js'
import {
  drainOutbox,
  enqueueRevisionExport,
  headCursorKey,
  nextHeadGeneration,
  repairHeads,
  type OutboxWorkerOptions
} from '../../src/sync/outbox.js'
import { flushChat, queueRecoveryRequest, queueReplicaAck } from '../../src/sync/chat.js'
import { startFakeDkg, type FakeDkgServer } from '../helpers/fake-dkg.js'

const workspaceId = 'urn:uuid:33333333-3333-4333-8333-333333333333'
const siteId = '0f8fad5b-d9cb-469f-a165-70867728950e'
const pageId = 'urn:uuid:11111111-1111-4111-8111-111111111111'
const wikiPageId = '22222222-2222-4222-8222-222222222222'

let store: Store
let dkg: FakeDkgServer

beforeEach(async () => {
  store = openStore({ dataDir: ':memory:' })
  dkg = await startFakeDkg()
  store.upsertPageState({
    context_graph_id: 'docs',
    global_page_id: pageId,
    wiki_site_id: siteId,
    wiki_page_id: wikiPageId,
    path: '/docs/guide',
    locale: 'en',
    is_private_flag: 0,
    accepted_head_ids_json: '[]',
    last_applied_rev_id: null,
    last_exported_rev_id: null,
    wiki_version_id: null,
    state: 'pending',
    last_error: null,
    updated_at: '2026-11-21T10:00:00.000Z'
  })
})

afterEach(async () => {
  store.close()
  await dkg.close()
})

function worker(overrides: Partial<OutboxWorkerOptions> = {}): OutboxWorkerOptions {
  return {
    dkg: new DkgClient({ baseUrl: dkg.url, token: 'dkg-token' }),
    store,
    workspace: { workspaceId, contextGraphId: 'docs' },
    maxKaBytes: 3 * 1024 * 1024,
    now: () => new Date('2026-11-21T10:01:00.000Z'),
    jitter: () => 0.5,
    ...overrides
  }
}

function revisionShares(): number {
  return dkg.requests.filter(
    (request) =>
      request.method === 'POST' &&
      request.path.includes('/wj-rev-') &&
      request.path.endsWith('/swm/share')
  ).length
}

function enqueue(
  content = '# Guide\n\nhello\n',
  operation: 'create' | 'update' = 'update',
  chunkBudgetBytes = 48 * 1024
) {
  const revision = createRevisionEnvelope({
    schemaVersion: REVISION_SCHEMA_VERSION,
    workspaceId,
    contextGraphId: 'docs',
    pageId,
    parentRevisionIds: [],
    operation,
    path: '/docs/guide',
    locale: 'en',
    title: 'Guide',
    description: '',
    format: 'markdown',
    content,
    authorIdentity: 'did:dkg:agent:0xabc',
    authorType: 'agent',
    originNodeIdentity: 'peer-1',
    createdAt: '2026-11-21T10:00:30.000Z',
    tags: [],
    links: [],
    sources: [],
    policyVersion: 1
  })
  const chunks = chunkRevision(revision, chunkBudgetBytes)
  const pageKey = pageKeyFor(pageId)
  const short = revisionShort(revision.revisionId)
  return enqueueRevisionExport(store, {
    workspaceId,
    contextGraphId: 'docs',
    pageId,
    pageKey,
    revShort: short,
    kaName: revisionKaName(pageKey, short),
    envelope: revision,
    chunks,
    now: '2026-11-21T10:00:30.000Z'
  })
}

describe('outbox worker', () => {
  it('exports a revision and its advisory head, then replay writes nothing', async () => {
    enqueue()
    const first = await drainOutbox(worker())

    expect(first).toMatchObject({ exported: 1, heads: 1, failed: 0 })
    expect(store.countOutboxByState()).toEqual({ done: 2 })

    const revision = store.db.prepare('SELECT * FROM revisions').get() as {
      ka_name: string
      acceptance: string
    }
    expect(revision.ka_name).toMatch(/^wj-rev-/)
    expect(revision.acceptance).toBe('accepted')
    expect(store.getPageState('docs', pageId)?.state).toBe('synced')
    expect(store.getPageState('docs', pageId)?.last_exported_rev_id).toMatch(/^sha256:/)
    expect(store.getCursor(headCursorKey('docs', pageId))).toContain('"generation":1')

    const writes = dkg.requests.filter((request) => request.method !== 'GET').length
    const second = await drainOutbox(worker())
    expect(second).toMatchObject({ exported: 0, heads: 0 })
    expect(dkg.requests.filter((request) => request.method !== 'GET')).toHaveLength(writes)
  })

  it('follows a 503 recovery job without resubmitting the share', async () => {
    dkg.state.faults.push({ kind: 'recovery' })
    const row = enqueue().row

    const first = await drainOutbox(worker())
    expect(first).toMatchObject({ awaitingRecovery: 1, exported: 0, failed: 0 })
    const awaiting = store.getOutboxByKey(row.idempotency_key)
    expect(awaiting?.state).toBe('awaiting_recovery')
    expect(awaiting?.recovery_job_id).toMatch(/^job-/)
    expect(revisionShares()).toBe(1)

    const second = await drainOutbox(worker())
    expect(second.polls).toBe(1)
    expect(revisionShares()).toBe(1)
    expect(store.getOutboxByKey(row.idempotency_key)?.state).toBe('awaiting_recovery')

    dkg.state.completeJobs()
    const third = await drainOutbox(worker())
    expect(third.exported).toBe(1)
    expect(revisionShares()).toBe(1)
    expect(store.getOutboxByKey(row.idempotency_key)?.state).toBe('done')
    expect(store.getPageState('docs', pageId)?.last_exported_rev_id).toMatch(/^sha256:/)
  })

  it('marks a permanent oversized literal as failed', async () => {
    dkg.state.faults.push({ kind: 'oversized' })
    const row = enqueue().row

    const report = await drainOutbox(worker())
    expect(report.failed).toBe(1)
    const failed = store.getOutboxByKey(row.idempotency_key)
    expect(failed?.state).toBe('failed')
    expect(failed?.last_error).toMatch(/OVERSIZED|storage limit/)
  })

  it('treats an owner conflict with the same revisionId as success', async () => {
    dkg.state.faults.push({ kind: 'conflict', mutation: 'same' })
    const row = enqueue().row

    const report = await drainOutbox(worker())
    expect(report.exported).toBe(1)
    expect(store.getOutboxByKey(row.idempotency_key)?.state).toBe('done')
    expect(revisionShares()).toBe(1)
  })

  it('widens the short id on a real KA collision and keeps the revision', async () => {
    dkg.state.faults.push({ kind: 'conflict', mutation: 'different' })
    const queued = enqueue()
    const baseName = JSON.parse(queued.row.payload_json).kaName as string

    const report = await drainOutbox(worker())
    expect(report.exported).toBe(1)

    const revision = store.db.prepare('SELECT ka_name FROM revisions').get() as {
      ka_name: string
    }
    expect(revision.ka_name).not.toBe(baseName)
    expect(revision.ka_name.length).toBeGreaterThan(baseName.length)
    const created = [...dkg.state.kas.values()].map((ka) => ka.name)
    expect(created).toContain(revision.ka_name)
  })

  it('emits a body-free chat manifest when peers are configured', async () => {
    const queued = enqueue('# secret body\n', 'create')
    const revisionId = (JSON.parse(queued.row.payload_json) as { envelope: { revisionId: string } })
      .envelope.revisionId

    await drainOutbox(worker({ peers: ['peer-1'] }))
    expect(dkg.state.chat).toHaveLength(1)
    expect(dkg.state.chat[0]!.to).toBe('peer-1')
    expect(dkg.state.chat[0]!.text).not.toContain('secret body')
    expect(JSON.parse(dkg.state.chat[0]!.text)).toMatchObject({
      kind: 'revision-available',
      pageId,
      revisionId,
      contextGraphId: 'docs'
    })
  })

  it('repairs a head from local revisions after the head cursor is lost', async () => {
    enqueue()
    await drainOutbox(worker())
    const headName = (store.getCursor(headCursorKey('docs', pageId)) ?? '').includes('wj-head-')
      ? (JSON.parse(store.getCursor(headCursorKey('docs', pageId))!) as { kaName: string }).kaName
      : undefined
    expect(headName).toBeDefined()
    dkg.state.kas.delete(headName!)

    store.setCursor(headCursorKey('docs', pageId), '')
    const repaired = repairHeads(worker())
    expect(repaired).toBe(1)
    const drained = await drainOutbox(worker())
    expect(drained.heads).toBe(1)
    expect([...dkg.state.kas.keys()]).toContain(headName)
  })

  it('reclaims an inflight row and then exports it', async () => {
    const row = enqueue().row
    const claimed = store.claimOutboxBatch(10, '2026-11-21T10:01:00.000Z')
    expect(claimed).toHaveLength(1)
    expect(store.getOutboxByKey(row.idempotency_key)?.state).toBe('inflight')

    expect(store.recoverInflightOutbox('2026-11-21T10:02:00.000Z')).toBe(1)
    expect(store.getOutboxByKey(row.idempotency_key)?.state).toBe('pending')

    const report = await drainOutbox(worker())
    expect(report.exported).toBe(1)
    expect(store.getOutboxByKey(row.idempotency_key)?.state).toBe('done')
  })

  it('caps a claim at the concurrency limit and serialises one page', async () => {
    enqueue('# one\n', 'create')
    enqueue('# two\n', 'update')
    const limits: number[] = []
    const spying: Store = {
      ...store,
      claimOutboxBatchForKinds(kinds, limit, now) {
        limits.push(limit)
        return store.claimOutboxBatchForKinds(kinds, limit, now)
      }
    }

    const report = await drainOutbox(worker({ store: spying, concurrency: 2 }))
    expect(Math.max(...limits)).toBe(2)
    expect(report.exported).toBe(2)

    const creates = dkg.requests.filter(
      (request) => request.method === 'POST' && request.path === '/api/knowledge-assets'
    )
    const shares = dkg.requests.filter(
      (request) => request.method === 'POST' && request.path.endsWith('/swm/share')
    )
    expect(creates.length).toBeGreaterThanOrEqual(2)
    // The second revision is not created before the first one is shared.
    expect(dkg.requests.indexOf(shares[0]!)).toBeLessThan(dkg.requests.indexOf(creates[1]!))
  })

  it('backs off exponentially and stops at maxAttempts', async () => {
    const failing = await startFakeDkg({ failStatus: 500 })
    const failingClient = new DkgClient({ baseUrl: failing.url, token: 'dkg-token' })
    try {
      const row = enqueue().row
      const first = await drainOutbox(worker({ dkg: failingClient, maxAttempts: 4 }))
      expect(first.retried).toBe(1)
      const afterFirst = store.getOutboxByKey(row.idempotency_key)
      expect(afterFirst).toMatchObject({
        state: 'pending',
        attempts: 1,
        next_attempt_at: '2026-11-21T10:01:00.750Z'
      })

      const throttled = await drainOutbox(worker({ dkg: failingClient, maxAttempts: 4 }))
      expect(throttled.processed).toBe(0)

      await drainOutbox(
        worker({
          dkg: failingClient,
          maxAttempts: 4,
          now: () => new Date('2026-11-21T10:01:03.000Z')
        })
      )
      expect(store.getOutboxByKey(row.idempotency_key)).toMatchObject({
        attempts: 2,
        next_attempt_at: '2026-11-21T10:01:04.500Z'
      })

      const exhausted = await drainOutbox(
        worker({
          dkg: failingClient,
          maxAttempts: 2,
          now: () => new Date('2026-11-22T00:00:00.000Z')
        })
      )
      expect(exhausted.failed).toBe(1)
      expect(store.getOutboxByKey(row.idempotency_key)?.state).toBe('failed')
    } finally {
      await failing.close()
    }
  })

  it('shares a KA that is only finalized', async () => {
    const queued = enqueue()
    const payload = JSON.parse(queued.row.payload_json) as {
      kaName: string
      pageKey: string
      revShort: string
      envelope: { revisionId: string }
    }
    dkg.state.kas.set(payload.kaName, {
      name: payload.kaName,
      contextGraphId: 'docs',
      state: 'finalized',
      quads: [
        {
          subject: `${WJD_NS}rev/${payload.pageKey}/${payload.revShort}`,
          predicate: `${WJD_NS}revisionId`,
          object: { value: payload.envelope.revisionId }
        }
      ]
    })

    const report = await drainOutbox(worker())
    expect(report.exported).toBe(1)
    expect(revisionShares()).toBe(1)
    expect(dkg.state.kas.get(payload.kaName)?.state).toBe('swm-shared')
  })

  it('follows a head 503 recovery without re-sharing', async () => {
    const headName = headKaName(pageKeyFor(pageId), workspaceShortFor(workspaceId))
    dkg.state.faults.push({ kind: 'recovery', kaName: headName })
    enqueue()

    const first = await drainOutbox(worker())
    expect(first).toMatchObject({ exported: 1, heads: 0, awaitingRecovery: 1 })
    const headShares = () =>
      dkg.requests.filter(
        (request) =>
          request.method === 'POST' &&
          request.path.includes('/wj-head-') &&
          request.path.endsWith('/swm/share')
      ).length
    expect(headShares()).toBe(1)
    expect(store.db.prepare("SELECT state FROM outbox WHERE kind = 'head'").get()).toMatchObject({
      state: 'awaiting_recovery'
    })

    const poll = await drainOutbox(worker())
    expect(poll.polls).toBe(1)
    expect(headShares()).toBe(1)
    expect(store.db.prepare("SELECT state FROM outbox WHERE kind = 'head'").get()).toMatchObject({
      state: 'awaiting_recovery'
    })

    dkg.state.completeJobs()
    const third = await drainOutbox(worker())
    expect(third.heads).toBe(1)
    expect(headShares()).toBe(1)
    expect(store.db.prepare("SELECT state FROM outbox WHERE kind = 'head'").get()).toMatchObject({
      state: 'done'
    })
    expect(store.getCursor(headCursorKey('docs', pageId))).toContain('"generation":1')
  })

  it('keeps head generations monotonic when two revisions drain in one batch', async () => {
    enqueue('# one\n', 'create')
    enqueue('# two\n', 'update')

    const report = await drainOutbox(worker({ concurrency: 2 }))
    expect(report.exported).toBe(2)

    const heads = store.db
      .prepare("SELECT state FROM outbox WHERE kind = 'head' ORDER BY created_at")
      .all() as Array<{ state: string }>
    expect(heads).toHaveLength(2)
    expect(heads.every((row) => row.state === 'done')).toBe(true)
    const head = JSON.parse(store.getCursor(headCursorKey('docs', pageId))!) as {
      generation: number
    }
    expect(head.generation).toBe(2)
    expect(store.getPageState('docs', pageId)?.last_exported_rev_id).toMatch(/^sha256:/)
  })

  it('publishes the parts a 503 left behind without re-sharing the first ones', async () => {
    const content = 'paragraph line\n\n'.repeat(900)
    const queued = enqueue(content, 'create', 1_024)
    const payload = JSON.parse(queued.row.payload_json) as {
      kaName: string
      pageKey: string
      revShort: string
      envelope: RevisionEnvelope
      chunks: Array<{ index: number; text: string; sha256: string; rdfLiteralBytes: number }>
    }
    const parts = buildRevisionParts({
      revision: payload.envelope,
      pageKey: payload.pageKey,
      revShort: payload.revShort,
      chunks: payload.chunks,
      maxKaBytes: 8_192
    })
    expect(parts.length).toBeGreaterThan(1)
    dkg.state.faults.push({ kind: 'recovery', kaName: parts[1]!.name })

    const first = await drainOutbox(worker({ maxKaBytes: 8_192 }))
    expect(first).toMatchObject({ exported: 0, awaitingRecovery: 1 })
    const awaiting = store.getOutboxByKey(queued.row.idempotency_key)
    expect(awaiting?.state).toBe('awaiting_recovery')
    const stored = JSON.parse(awaiting!.payload_json) as {
      recovery?: { remainingParts: string[] }
    }
    expect(stored.recovery?.remainingParts).toEqual(parts.slice(2).map((part) => part.name))
    for (const later of parts.slice(2)) expect(dkg.state.kas.has(later.name)).toBe(false)

    dkg.state.completeJobs()
    const second = await drainOutbox(worker({ maxKaBytes: 8_192 }))
    expect(second.exported).toBe(1)
    expect(store.getOutboxByKey(queued.row.idempotency_key)?.state).toBe('done')
    for (const part of parts) {
      expect(dkg.state.kas.get(part.name)?.state).toBe('swm-shared')
    }
    expect(store.getRevision(payload.envelope.revisionId)?.ka_name).toBe(parts[0]!.name)
  })

  it('leaves ack and recovery rows to the chat flush', async () => {
    const revisionId = `sha256:${'a'.repeat(64)}`
    queueReplicaAck(store, {
      workspaceId,
      contextGraphId: 'docs',
      pageId,
      revisionId,
      appliedAt: '2026-11-21T10:00:30.000Z'
    })
    queueRecoveryRequest(store, {
      workspaceId,
      contextGraphId: 'docs',
      want: new Map([[pageId, new Set([`sha256:${'b'.repeat(64)}`])]]),
      now: '2026-11-21T10:00:30.000Z'
    })
    enqueue()

    const report = await drainOutbox(worker())
    expect(report.exported).toBe(1)
    // The outbox drain never speaks chat: those rows are not its payload shape.
    expect(dkg.state.chat).toHaveLength(0)
    const chatRows = (): unknown =>
      store.db
        .prepare(
          `SELECT kind, state, attempts FROM outbox WHERE kind IN ('ack', 'recovery') ORDER BY kind`
        )
        .all()
    expect(chatRows()).toEqual([
      { kind: 'ack', state: 'pending', attempts: 0 },
      { kind: 'recovery', state: 'pending', attempts: 0 }
    ])

    const flush = await flushChat({
      store,
      dkg: new DkgClient({ baseUrl: dkg.url, token: 'dkg-token' }),
      workspace: { workspaceId, contextGraphId: 'docs' },
      peers: ['peer-1']
    })
    expect(flush).toMatchObject({ sent: 2, failed: 0 })
    expect(chatRows()).toEqual([
      { kind: 'ack', state: 'done', attempts: 1 },
      { kind: 'recovery', state: 'done', attempts: 1 }
    ])
    expect(
      dkg.state.chat.map((sent) => (JSON.parse(sent.text) as { kind: string }).kind).sort()
    ).toEqual(['recovery-request', 'replica-ack'])
  })

  it('repairs heads with divergent proposed tips but not missing-parent gaps', async () => {
    enqueue()
    await drainOutbox(worker())
    const accepted = store.getPageState('docs', pageId)?.last_exported_rev_id
    expect(accepted).toBeDefined()
    const proposed = revisionRow(`sha256:${'c'.repeat(64)}`, [accepted!], 'proposed')
    const gap = revisionRow(`sha256:${'d'.repeat(64)}`, [`sha256:${'f'.repeat(64)}`], 'proposed')
    store.appendRevision(proposed)
    store.appendRevision(gap)

    store.setCursor(headCursorKey('docs', pageId), '')
    expect(repairHeads(worker())).toBe(1)

    const row = store.db
      .prepare("SELECT payload_json FROM outbox WHERE kind = 'head' AND state = 'pending'")
      .get() as { payload_json: string }
    const payload = JSON.parse(row.payload_json) as {
      acceptedHead: string[]
      proposedTip: string[]
    }
    expect(payload.acceptedHead).toEqual([accepted])
    expect(payload.proposedTip).toEqual([proposed.revision_id])
  })

  it('advances the head generation past a head row awaiting recovery', () => {
    expect(
      store.enqueueOutbox({
        id: 'out-head-awaiting',
        idempotency_key: 'head-awaiting-recovery',
        context_graph_id: 'docs',
        global_page_id: pageId,
        kind: 'head',
        payload_json: JSON.stringify({ generation: 4 }),
        state: 'awaiting_recovery',
        attempts: 1,
        next_attempt_at: null,
        recovery_job_id: 'job-1',
        last_error: null,
        created_at: '2026-11-21T10:00:30.000Z',
        updated_at: '2026-11-21T10:00:30.000Z'
      })
    ).toBe(true)

    // A stale generation would collide with, and wipe, the polled recovery job.
    expect(nextHeadGeneration(store, 'docs', pageId)).toBe(5)
    expect(store.getOutboxByKey('head-awaiting-recovery')).toMatchObject({
      state: 'awaiting_recovery',
      recovery_job_id: 'job-1'
    })
  })

  it('creates an unseeded head KA when pullFromWm answers 409 UNSEALED_PULL_FROM_BLOCKED', async () => {
    const client = new DkgClient({ baseUrl: dkg.url, token: 'test-token' })
    const origPull = client.pullFromWm.bind(client)
    let pulled = false
    client.pullFromWm = async (name, input) => {
      if (!pulled) {
        pulled = true
        throw new DkgError({
          message: 'rootless mutation requires a finalized v2 assertion seal',
          status: 409,
          code: 'UNSEALED_PULL_FROM_BLOCKED'
        })
      }
      return origPull(name, input)
    }

    enqueue()
    const report = await drainOutbox(worker({ dkg: client }))
    expect(report).toMatchObject({ exported: 1, heads: 1, failed: 0 })
    expect(store.db.prepare("SELECT state FROM outbox WHERE kind = 'head'").get()).toMatchObject({
      state: 'done'
    })
  })

  it('recovers 409 conflict when DKG omits top-level revisionId and returns quoted quad literals', async () => {
    const client = new DkgClient({ baseUrl: dkg.url, token: 'test-token' })
    const queued = enqueue()
    const payload = JSON.parse(queued.row.payload_json) as {
      kaName: string
      envelope: { revisionId: string }
    }
    const origCreate = client.createKnowledgeAsset.bind(client)
    let conflicted = false
    client.createKnowledgeAsset = async (input) => {
      if (!conflicted && input.name === payload.kaName) {
        conflicted = true
        await origCreate({ ...input, finalize: true, alsoShareSwm: true })
        await client.shareSwm(payload.kaName, { contextGraphId: 'docs' })
        throw new DkgError({
          message: 'SHARE_OWNER_CONFLICT',
          status: 409,
          code: 'SHARE_OWNER_CONFLICT'
        })
      }
      return origCreate(input)
    }
    client.getKnowledgeAssetLayer = async () => ({
      name: payload.kaName,
      state: 'swm-shared',
      layer: 'swm',
      quads: [
        {
          subject: 'https://wikijs-dkg.opendkg.org/ns#rev/1',
          predicate: `${WJD_NS}revisionId`,
          object: `"${payload.envelope.revisionId}"`
        }
      ]
    })

    const report = await drainOutbox(worker({ dkg: client }))
    expect(report).toMatchObject({ exported: 1, heads: 1, failed: 0 })
    expect(store.getOutboxByKey(queued.row.idempotency_key)?.state).toBe('done')
  })

  it('fails closed with MEMBERSHIP_UNAVAILABLE when listContextGraphs fails on empty allowedAgents', async () => {
    const client = new DkgClient({ baseUrl: dkg.url, token: 'test-token' })
    client.listParticipants = async () => ({ contextGraphId: 'docs', allowedAgents: [], raw: {} })
    client.listContextGraphs = async () => {
      throw new Error('upstream 503')
    }

    await expect(assertCurrentMembership(client, { contextGraphId: 'docs' })).rejects.toMatchObject({
      name: 'MembershipError',
      code: 'MEMBERSHIP_UNAVAILABLE'
    } satisfies Partial<MembershipError>)
  })
})

function revisionRow(
  revisionId: string,
  parentRevisionIds: string[],
  acceptance: RevisionRow['acceptance']
): RevisionRow {
  return {
    revision_id: revisionId,
    global_page_id: pageId,
    parents_json: JSON.stringify(parentRevisionIds),
    author_identity: 'did:dkg:agent:0xabc',
    origin_workspace_id: workspaceId,
    schema_version: 1,
    path: '/docs/guide',
    locale: 'en',
    title: 'Guide',
    operation: 'create',
    deleted: 0,
    content_hash: `hash-${revisionId}`,
    body: Buffer.from('# branch\n', 'utf8'),
    chunk_hashes_json: '[]',
    ka_name: null,
    acceptance,
    received_at: '2026-11-21T10:00:40.000Z',
    applied_at: null
  }
}
