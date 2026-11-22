import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { parseConfig, type WorkspaceConfig } from '../../src/config/index.js'
import { computeContentHash } from '../../src/domain/revisions/envelope.js'
import { openStore, type RevisionRow, type Store } from '../../src/storage/store.js'
import {
  createWebhookHandler,
  type WebhookHandlerOptions,
  type WebhookPayload
} from '../../src/sync/webhook.js'

const siteId = '0f8fad5b-d9cb-469f-a165-70867728950e'
const webhookToken = 'webhook-token-1234567890'

interface Harness {
  url: string
  events: WebhookPayload[]
  store: Store
  close(): Promise<void>
}

const harnesses: Harness[] = []

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.close()
    harness.store.close()
  }
})

async function start(
  overrides: Partial<WebhookHandlerOptions> = {}
): Promise<Harness> {
  const config = parseConfig({
    workspaces: [
      {
        workspaceId: 'urn:uuid:33333333-3333-4333-8333-333333333333',
        contextGraphId: 'docs',
        namespaces: ['/docs'],
        wikijs: { baseUrl: 'http://127.0.0.1:9000', siteId, token: 'x'.repeat(40) },
        dkg: { baseUrl: 'http://127.0.0.1:9200', token: 'dkg-token' }
      }
    ]
  })
  const workspace: WorkspaceConfig = config.workspaces[0]!
  const store = openStore({ dataDir: ':memory:' })
  const events: WebhookPayload[] = []
  const handler = createWebhookHandler({
    webhookToken,
    workspaces: config.workspaces,
    storeFor: () => store,
    onEvent: (payload) => {
      events.push(payload)
    },
    ...overrides
  })

  const server: Server = createServer((request, response) => {
    void handler(request, response)
  })
  const url = await new Promise<string>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') reject(new Error('no port'))
      else resolve(`http://127.0.0.1:${address.port}`)
    })
  })

  const harness: Harness = {
    url,
    events,
    store,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      )
  }
  harnesses.push(harness)
  expect(workspace.workspaceId).toBeTruthy()
  return harness
}

function post(
  url: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${webhookToken}`,
      'Content-Type': 'application/json',
      ...headers
    },
    body: JSON.stringify(body)
  })
}

describe('webhook ingest', () => {
  it('accepts an authenticated lifecycle event and dedupes the delivery', async () => {
    const harness = await start()
    const payload = { event: 'page:edit', siteId, pageId: '11111111-1111-4111-8111-111111111111' }

    const first = await post(harness.url, payload, { 'X-Webhook-Delivery': 'delivery-1' })
    expect(first.status).toBe(202)
    expect(await first.json()).toMatchObject({ accepted: true, duplicate: false, triggered: 1 })
    expect(harness.events).toHaveLength(1)
    expect(harness.events[0]).toMatchObject({ event: 'page:edit', pageId: payload.pageId })

    const replay = await post(harness.url, payload, { 'X-Webhook-Delivery': 'delivery-1' })
    expect(replay.status).toBe(200)
    expect(await replay.json()).toMatchObject({ accepted: true, duplicate: true, triggered: 0 })
    for (let attempt = 0; attempt < 99; attempt += 1) {
      const duplicate = await post(harness.url, payload, { 'X-Webhook-Delivery': 'delivery-1' })
      expect(duplicate.status).toBe(200)
    }
    expect(harness.events).toHaveLength(1)
  })

  it('accepts delete and rename events', async () => {
    const harness = await start()
    for (const event of ['page:delete', 'page:rename']) {
      const response = await post(
        harness.url,
        { event, siteId, pageId: '11111111-1111-4111-8111-111111111111' },
        { 'X-Webhook-Delivery': `delivery-${event}` }
      )
      expect(response.status).toBe(202)
    }
    expect(harness.events.map((entry) => entry.event)).toEqual(['page:delete', 'page:rename'])
  })

  it('accepts the Wiki.js 3.5.0 { event, sentAt, instance, data } payload', async () => {
    const harness = await start()
    const pageId = '11111111-1111-4111-8111-111111111111'
    const response = await post(
      harness.url,
      {
        event: 'page:edit',
        sentAt: '2026-11-21T10:00:00.000Z',
        instance: 'wiki.test',
        data: { siteId, pageId, path: 'docs/onboarding', locale: 'en' }
      },
      { 'X-Webhook-Delivery': 'delivery-3.5.0' }
    )
    expect(response.status).toBe(202)
    expect(harness.events[0]).toMatchObject({ event: 'page:edit', siteId, pageId })
  })

  it('refuses a wrong bearer token and an unknown event', async () => {
    const harness = await start()
    const unauthorized = await fetch(harness.url, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token', 'Content-Type': 'application/json' },
      body: '{}'
    })
    expect(unauthorized.status).toBe(401)

    const unknown = await post(harness.url, {
      event: 'page:explode',
      siteId,
      pageId: '11111111-1111-4111-8111-111111111111'
    })
    expect(unknown.status).toBe(400)
    expect(harness.events).toHaveLength(0)
  })

  it('caps the body and never triggers on an oversized payload', async () => {
    const harness = await start({ maxBodyBytes: 512 })
    const response = await post(harness.url, {
      event: 'page:edit',
      siteId,
      pageId: '11111111-1111-4111-8111-111111111111',
      padding: 'x'.repeat(2_000)
    })
    expect(response.status).toBe(413)
    expect(harness.events).toHaveLength(0)
  })

  it('ignores a delivery for another site', async () => {
    const harness = await start()
    const response = await post(harness.url, {
      event: 'page:edit',
      siteId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      pageId: '11111111-1111-4111-8111-111111111111'
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ duplicate: true, triggered: 0 })
    expect(harness.events).toHaveLength(0)
  })

  it('does not link a stale pre-approval revision when the capture is queued', async () => {
    const harness = await start({ onEvent: () => undefined })
    const wikiPageId = '22222222-2222-4222-8222-222222222222'
    const globalPageId = 'urn:uuid:77777777-7777-4777-8777-777777777777'
    const submissionId = 'submission-stale'
    const base = `sha256:${'a'.repeat(64)}`
    const stale = `sha256:${'e'.repeat(64)}`
    harness.store.upsertPageState({
      context_graph_id: 'docs',
      global_page_id: globalPageId,
      wiki_site_id: siteId,
      wiki_page_id: wikiPageId,
      path: '/docs/handbook',
      locale: 'en',
      is_private_flag: 0,
      accepted_head_ids_json: `["${stale}"]`,
      last_applied_rev_id: stale,
      last_exported_rev_id: stale,
      wiki_version_id: null,
      state: 'synced',
      last_error: null,
      updated_at: '2026-11-21T10:00:00.000Z'
    })
    harness.store.recordProposalSubmission({
      submission_id: submissionId,
      context_graph_id: 'docs',
      global_page_id: globalPageId,
      revision_id: base,
      wiki_page_id: wikiPageId,
      status: 'pending',
      rationale: 'Stale link guard',
      resulting_revision_id: null,
      content_hash: null,
      created_at: '2026-11-21T10:00:00.000Z',
      updated_at: '2026-11-21T10:00:00.000Z'
    })

    const response = await post(
      harness.url,
      { event: 'submission:approve', data: { siteId, submissionId } },
      { 'X-Webhook-Delivery': 'approval-stale' }
    )
    expect(response.status).toBe(202)

    const row = harness.store
      .listProposalSubmissions('docs')
      .find((entry) => entry.submission_id === submissionId)
    expect(row).toMatchObject({ status: 'approval-claimed', resulting_revision_id: null })
    expect(
      harness.store.db
        .prepare(`SELECT * FROM audit_log WHERE action = 'proposal_approve' AND submission_id = ?`)
        .get(submissionId)
    ).toMatchObject({ revision_id: base })
  })

  it('does not link an unrelated concurrent edit to a queued approval', async () => {
    const wikiPageId = '22222222-2222-4222-8222-222222222222'
    const globalPageId = 'urn:uuid:77777777-7777-4777-8777-777777777777'
    const submissionId = 'submission-unrelated'
    const base = `sha256:${'a'.repeat(64)}`
    const proposedHash = computeContentHash('# proposed\n')
    const unrelatedId = `sha256:${'c'.repeat(64)}`
    const harness = await start({
      onEvent: () => {
        const row: RevisionRow = {
          revision_id: unrelatedId,
          global_page_id: globalPageId,
          parents_json: JSON.stringify([base]),
          author_identity: 'did:dkg:agent:0xabc',
          origin_workspace_id: 'urn:uuid:33333333-3333-4333-8333-333333333333',
          schema_version: 2,
          path: '/docs/handbook',
          locale: 'en',
          title: 'Handbook',
          operation: 'update',
          deleted: 0,
          content_hash: computeContentHash('# unrelated human edit\n'),
          body: Buffer.from('# unrelated human edit\n', 'utf8'),
          chunk_hashes_json: '[]',
          ka_name: null,
          acceptance: 'accepted',
          received_at: '2026-11-22T10:01:00.000Z',
          applied_at: null
        }
        harness.store.appendRevision(row)
        const state = harness.store.getPageState('docs', globalPageId)!
        harness.store.upsertPageState({ ...state, last_exported_rev_id: unrelatedId })
      }
    })
    harness.store.upsertPageState({
      context_graph_id: 'docs',
      global_page_id: globalPageId,
      wiki_site_id: siteId,
      wiki_page_id: wikiPageId,
      path: '/docs/handbook',
      locale: 'en',
      is_private_flag: 0,
      accepted_head_ids_json: JSON.stringify([base]),
      last_applied_rev_id: base,
      last_exported_rev_id: base,
      wiki_version_id: null,
      state: 'synced',
      last_error: null,
      updated_at: '2026-11-22T10:00:00.000Z'
    })
    harness.store.recordProposalSubmission({
      submission_id: submissionId,
      context_graph_id: 'docs',
      global_page_id: globalPageId,
      revision_id: base,
      wiki_page_id: wikiPageId,
      status: 'pending',
      rationale: 'Unrelated edit guard',
      resulting_revision_id: null,
      content_hash: proposedHash,
      created_at: '2026-11-22T10:00:00.000Z',
      updated_at: '2026-11-22T10:00:00.000Z'
    })

    const response = await post(
      harness.url,
      { event: 'submission:approve', data: { siteId, submissionId } },
      { 'X-Webhook-Delivery': 'approval-unrelated' }
    )
    expect(response.status).toBe(202)
    const row = harness.store
      .listProposalSubmissions('docs')
      .find((entry) => entry.submission_id === submissionId)
    expect(row).toMatchObject({
      status: 'approval-claimed',
      resulting_revision_id: null
    })
  })

  it('keeps reordered approve/reject hints unverified and never links a revision', async () => {
    const wikiPageId = '22222222-2222-4222-8222-222222222222'
    const globalPageId = 'urn:uuid:77777777-7777-4777-8777-777777777777'
    const submissionId = 'submission-reordered'
    const base = `sha256:${'a'.repeat(64)}`
    const harness = await start()
    harness.store.recordProposalSubmission({
      submission_id: submissionId,
      context_graph_id: 'docs',
      global_page_id: globalPageId,
      revision_id: base,
      wiki_page_id: wikiPageId,
      status: 'pending',
      rationale: 'Reordered hints',
      resulting_revision_id: null,
      content_hash: computeContentHash('# proposed\n'),
      created_at: '2026-11-22T10:00:00.000Z',
      updated_at: '2026-11-22T10:00:00.000Z'
    })

    const approve = await post(
      harness.url,
      { event: 'submission:approve', data: { siteId, submissionId } },
      { 'X-Webhook-Delivery': 'approve-1' }
    )
    expect(approve.status).toBe(202)
    const reject = await post(
      harness.url,
      { event: 'submission:reject', data: { siteId, submissionId } },
      { 'X-Webhook-Delivery': 'reject-1' }
    )
    expect(reject.status).toBe(202)
    const duplicate = await post(
      harness.url,
      { event: 'submission:approve', data: { siteId, submissionId } },
      { 'X-Webhook-Delivery': 'approve-1' }
    )
    expect(duplicate.status).toBe(200)

    const row = harness.store
      .listProposalSubmissions('docs')
      .find((entry) => entry.submission_id === submissionId)
    expect(row).toMatchObject({
      status: 'rejection-claimed',
      resulting_revision_id: null
    })
    expect(
      (
        harness.store.db
          .prepare(
            `SELECT COUNT(*) AS count FROM audit_log
             WHERE submission_id = ? AND action IN ('proposal_approve', 'proposal_reject')`
          )
          .get(submissionId) as { count: number }
      ).count
    ).toBe(2)
  })
})
