// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest'
import {
  CloudflareRelayDkgAdapter,
  decryptWikiPayload,
  encryptWikiPayload
} from '../src/relay-adapter.js'

describe('CloudflareRelayDkgAdapter', () => {
  it('enforces HTTPS-only for remote relay URLs', () => {
    expect(
      () => new CloudflareRelayDkgAdapter({ relayUrl: 'http://relay.example.com' })
    ).toThrow(/https/i)

    const local = new CloudflareRelayDkgAdapter({ relayUrl: 'http://127.0.0.1:8787' })
    expect(local.relayUrl).toBe('http://127.0.0.1:8787')
  })

  it('encrypts and decrypts payloads client-side so the relay never sees plaintext', async () => {
    const swmStore = new Map<string, string>()
    const archiveStore = new Map<string, string>()
    const acks: Array<{ subgraph: string; revisionId: string; peerId: string; signature: string; receivedAt: string }> = []

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()

      const swmPutMatch = url.pathname.match(/^\/v1\/wiki\/swm\/([^/]+)\/([^/]+)$/)
      if (swmPutMatch && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { content: string }
        swmStore.set(swmPutMatch[2]!, body.content)
        return new Response(
          JSON.stringify({ ok: true, dkgRef: `swm://${swmPutMatch[1]}/${swmPutMatch[2]}` }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }

      const swmGetMatch = url.pathname.match(/^\/v1\/wiki\/swm\/([^/]+)$/)
      if (swmGetMatch && method === 'GET') {
        const content = swmStore.get(swmGetMatch[1]!)
        if (!content) return new Response(JSON.stringify({ ok: false }), { status: 404 })
        return new Response(JSON.stringify({ ok: true, content }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }

      const archPostMatch = url.pathname.match(/^\/v1\/wiki\/archive\/([^/]+)\/([^/]+)$/)
      if (archPostMatch && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { content: string }
        archiveStore.set(archPostMatch[2]!, body.content)
        return new Response(
          JSON.stringify({ ok: true, dkgRef: `ual://opendkg-relay/${archPostMatch[1]}/${archPostMatch[2]}` }),
          { status: 201, headers: { 'content-type': 'application/json' } }
        )
      }

      const archGetMatch = url.pathname.match(/^\/v1\/wiki\/archive\/([^/]+)$/)
      if (archGetMatch && method === 'GET') {
        const content = archiveStore.get(archGetMatch[1]!)
        if (!content) return new Response(JSON.stringify({ ok: false }), { status: 404 })
        return new Response(JSON.stringify({ ok: true, content }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }

      if (url.pathname === '/v1/wiki/acks' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          subgraph: string
          revisionId: string
          peerId: string
          signature: string
        }
        acks.push({ ...body, receivedAt: new Date().toISOString() })
        return new Response(JSON.stringify({ ok: true }), { status: 201 })
      }

      if (url.pathname === '/v1/wiki/acks' && method === 'GET') {
        const sg = url.searchParams.get('subgraph')
        const rev = url.searchParams.get('revisionId')
        return new Response(
          JSON.stringify({ ok: true, acks: acks.filter((a) => a.subgraph === sg && a.revisionId === rev) }),
          { status: 200 }
        )
      }

      return new Response(JSON.stringify({ ok: false }), { status: 404 })
    }) as typeof fetch

    const secretText = 'Confidential team roadmap Q4'
    const cipherSample = encryptWikiPayload(secretText, 'team-secret-passphrase')
    expect(cipherSample).not.toContain('Confidential')
    expect(decryptWikiPayload(cipherSample, 'team-secret-passphrase')).toBe(secretText)

    const writer = new CloudflareRelayDkgAdapter({
      relayUrl: 'https://relay.opendkg.org',
      encryptionKey: 'team-secret-passphrase',
      fetchImpl: mockFetch
    })
    const reader = new CloudflareRelayDkgAdapter({
      relayUrl: 'https://relay.opendkg.org',
      encryptionKey: 'team-secret-passphrase',
      fetchImpl: mockFetch
    })

    const shared = await writer.shareToSwm({
      revisionId: 'rev-42',
      content: secretText,
      subgraph: 'core-team',
      peers: ['peer-2']
    })
    expect(shared.dkgRef).toBe('swm://core-team/rev-42')

    // Verify relay stored ciphertext, never plaintext
    expect(swmStore.get('rev-42')).not.toContain('Confidential')
    expect(swmStore.get('rev-42')).toMatch(/^e2ee:aes256gcm:v1:/)

    const fetched = await reader.fetch('rev-42')
    expect(fetched?.content).toBe(secretText)

    const archived = await writer.archive({
      revisionId: 'rev-42',
      content: secretText,
      subgraph: 'core-team'
    })
    expect(archived.dkgRef).toBe('ual://opendkg-relay/core-team/rev-42')
    expect((await reader.fetchArchive('rev-42'))?.content).toBe(secretText)

    expect(
      await reader.submitAck({
        subgraph: 'core-team',
        revisionId: 'rev-42',
        peerId: 'peer-2',
        signature: 'sig-123'
      })
    ).toBe(true)
    const ackList = await writer.listAcks('core-team', 'rev-42')
    expect(ackList).toHaveLength(1)
    expect(ackList[0]!.peerId).toBe('peer-2')
  })
})
