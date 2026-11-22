import { describe, expect, it } from 'vitest'
import { DkgClient } from '../../src/adapters/dkg/client.js'
import { canonicalJson } from '../../src/canonical/jcs.js'
import { sha256Hex } from '../../src/canonical/chunker.js'
import { openStore } from '../../src/storage/store.js'
import {
  CHAT_BODY_LIMIT_BYTES,
  buildInventoryMessages,
  inventoryDigest,
  pollChat,
  queueRecoveryRequest,
  queueReplicaAck,
  verifyInventoryDigest
} from '../../src/sync/chat.js'
import { startFakeDkg } from '../helpers/fake-dkg.js'

const workspaceId = 'urn:uuid:55555555-5555-4555-8555-555555555555'

describe('P4 chat coordination', () => {
  it('pages a large inventory strictly below the chat cap with a verifiable digest', () => {
    const pages = Array.from({ length: 60 }, (_, index) => ({
      pageId: `urn:uuid:${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`,
      tips: Array.from(
        { length: 80 },
        (_, tip) => `sha256:${String(index * 100 + tip).padStart(64, 'a')}`
      ),
      revisionCount: index + 1
    }))
    const messages = buildInventoryMessages({
      contextGraphId: 'docs',
      workspaceId,
      generatedAt: '2026-11-21T10:00:00.000Z',
      pages
    })
    expect(messages.length).toBeGreaterThan(1)
    for (const message of messages) {
      expect(Buffer.byteLength(JSON.stringify(message), 'utf8')).toBeLessThan(
        CHAT_BODY_LIMIT_BYTES
      )
      expect(verifyInventoryDigest(message)).toBe(true)
    }
    expect(messages.flatMap((message) => message.pages)).toHaveLength(pages.length)

    // Truncation or a changed tip breaks the digest.
    const tampered = {
      ...messages[0]!,
      pages: messages[0]!.pages.slice(0, Math.max(0, messages[0]!.pages.length - 1))
    }
    expect(verifyInventoryDigest(tampered)).toBe(false)
  })

  it('keeps a heavily escaped inventory below the serialised chat body cap', () => {
    const nested = `"${'\\"'.repeat(12)}`
    const pages = Array.from({ length: 80 }, (_, index) => ({
      pageId: `urn:uuid:${String(index).padStart(8, '0')}${nested}`,
      tips: Array.from(
        { length: 40 },
        (_, tip) => `sha256:${String(index * 100 + tip).padStart(32, 'a')}${nested}`
      ),
      revisionCount: index
    }))
    const messages = buildInventoryMessages({
      contextGraphId: 'docs',
      workspaceId,
      generatedAt: '2026-11-21T10:00:00.000Z',
      pages
    })
    expect(messages.length).toBeGreaterThan(1)
    for (const message of messages) {
      // The size that matters is the body `POST /api/chat` carries, escaping included.
      const body = Buffer.byteLength(
        JSON.stringify({
          to: 'did:dkg:agent:' + '0'.repeat(64),
          text: JSON.stringify(message),
          contextGraphId: 'docs'
        }),
        'utf8'
      )
      expect(body).toBeLessThanOrEqual(CHAT_BODY_LIMIT_BYTES)
      expect(verifyInventoryDigest(message)).toBe(true)
    }
    expect(messages.flatMap((message) => message.pages)).toHaveLength(pages.length)
  })

  it('computes the digest over JCS of the payload without the digest', () => {
    const payload = {
      kind: 'workspace-inventory' as const,
      contextGraphId: 'docs',
      workspaceId,
      generatedAt: '2026-11-21T10:00:00.000Z',
      pages: [{ pageId: 'urn:uuid:1', tips: ['sha256:b', 'sha256:a'], revisionCount: 2 }]
    }
    const expected = `sha256:${sha256Hex(
      canonicalJson({
        ...payload,
        pages: [{ pageId: 'urn:uuid:1', tips: ['sha256:a', 'sha256:b'], revisionCount: 2 }]
      })
    )}`
    expect(inventoryDigest(payload)).toBe(expected)
  })

  it('dedupes peer messages and records acks idempotently', () => {
    const store = openStore({ dataDir: ':memory:' })
    const message = {
      message_id: 'msg-1',
      peer_id: 'peer-a',
      kind: 'replica-ack',
      received_at: '2026-11-21T10:00:00.000Z',
      payload_json: '{}',
      handled: 0
    }
    expect(store.recordPeerMessage(message)).toBe(true)
    expect(store.recordPeerMessage(message)).toBe(false)
    expect(store.hasPeerMessage('msg-1')).toBe(true)
    store.markPeerMessageHandled('msg-1')
    const stored = store.db
      .prepare('SELECT handled FROM peer_message WHERE message_id = ?')
      .get('msg-1') as { handled: number }
    expect(stored.handled).toBe(1)

    const ack = {
      peer_id: 'peer-a',
      workspace_id: workspaceId,
      global_page_id: 'urn:uuid:77777777-7777-4777-8777-777777777777',
      revision_id: 'sha256:' + 'a'.repeat(64),
      acked_at: '2026-11-21T10:00:00.000Z'
    }
    store.upsertPeerAck(ack)
    store.upsertPeerAck({ ...ack, acked_at: '2026-11-21T11:00:00.000Z' })
    expect(store.listPeerAcksByPage(ack.global_page_id)).toHaveLength(1)
    expect(store.listPeerAcksByRevision(ack.revision_id)[0]!.acked_at).toBe(
      '2026-11-21T11:00:00.000Z'
    )
    expect(store.countPeerAcks()).toBe(1)
    store.close()
  })

  it('queues one ack and one recovery request per distinct payload', () => {
    const store = openStore({ dataDir: ':memory:' })
    const args = {
      workspaceId,
      contextGraphId: 'docs',
      pageId: 'urn:uuid:77777777-7777-4777-8777-777777777777',
      revisionId: 'sha256:' + 'a'.repeat(64),
      appliedAt: '2026-11-21T10:00:00.000Z'
    }
    expect(queueReplicaAck(store, args)).toBe(true)
    expect(queueReplicaAck(store, args)).toBe(false)

    const want = new Map([[args.pageId, new Set(['sha256:' + 'b'.repeat(64)])]])
    expect(
      queueRecoveryRequest(store, {
        workspaceId,
        contextGraphId: 'docs',
        want,
        now: '2026-11-21T10:00:00.000Z'
      })
    ).toBe(true)
    expect(
      queueRecoveryRequest(store, {
        workspaceId,
        contextGraphId: 'docs',
        want,
        now: '2026-11-21T10:00:00.000Z'
      })
    ).toBe(false)
    const counts = store.db
      .prepare(`SELECT kind, COUNT(*) AS count FROM outbox GROUP BY kind ORDER BY kind`)
      .all() as Array<{ kind: string; count: number }>
    expect(counts).toEqual([
      { kind: 'ack', count: 1 },
      { kind: 'recovery', count: 1 }
    ])
    store.close()
  })

  it('leaves revision pointers and recovery requests unhandled for P5', async () => {
    const peerId = '0xpeer'
    const dkg = await startFakeDkg({ participants: { docs: [peerId] } })
    const store = openStore({ dataDir: ':memory:' })
    try {
      const ts = 1763720000000
      dkg.state.messages.push(
        {
          id: 'msg-available',
          peerId,
          direction: 'in',
          ts,
          text: JSON.stringify({
            kind: 'revision-available',
            contextGraphId: 'docs',
            workspaceId: 'urn:uuid:66666666-6666-4666-8666-666666666666',
            pageId: 'urn:uuid:77777777-7777-4777-8777-777777777777',
            revisionId: 'sha256:' + 'a'.repeat(64),
            kaName: 'wj-rev-a'
          })
        },
        {
          id: 'msg-recovery',
          peerId,
          direction: 'in',
          ts: ts + 1000,
          text: JSON.stringify({
            kind: 'recovery-request',
            contextGraphId: 'docs',
            workspaceId: 'urn:uuid:66666666-6666-4666-8666-666666666666',
            want: [
              {
                pageId: 'urn:uuid:77777777-7777-4777-8777-777777777777',
                revisionIds: ['sha256:' + 'b'.repeat(64)]
              }
            ]
          })
        }
      )
      const report = await pollChat({
        store,
        dkg: new DkgClient({ baseUrl: dkg.url, token: 'dkg-token' }),
        workspace: { workspaceId, contextGraphId: 'docs' },
        peers: [peerId]
      })

      expect(report).toMatchObject({ received: 2, handled: 0, available: 1, requests: 1 })
      expect(
        store.db
          .prepare('SELECT message_id, handled FROM peer_message ORDER BY message_id')
          .all()
      ).toEqual([
        { message_id: 'msg-available', handled: 0 },
        { message_id: 'msg-recovery', handled: 0 }
      ])
      expect(store.getCursor('chat:since')).toBe(String(ts + 1000))
    } finally {
      store.close()
      await dkg.close()
    }
  })
})
