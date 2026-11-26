// SPDX-License-Identifier: GPL-3.0-or-later
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { HttpDkgV10Adapter, runDkgLiveSmoke } from '../src/index.js'

interface RecordedRequest {
  method: string
  url: string
  authorization?: string
  body: Record<string, unknown> | null
}

const requests: RecordedRequest[] = []
const assets = new Map<string, { content?: string; assertion?: { public?: string[]; private?: string[] } }>()
const archived = new Map<string, { content?: string; assertion?: { public?: string[]; private?: string[] } }>()
let failNextArchive = false

function readBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      if (chunks.length === 0) return resolve(null)
      resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
    })
  })
}

function send(res: ServerResponse, status: number, payload: unknown): void {
  const json = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(json) })
  res.end(json)
}

const mockServer = createServer((req, res) => {
  void (async () => {
    const body = await readBody(req)
    const url = req.url ?? '/'
    requests.push({
      method: req.method ?? 'GET',
      url,
      authorization: req.headers.authorization,
      body
    })

    if (req.method === 'POST' && url === '/v1/working-memory') {
      const revisionId = String(body?.revisionId)
      assets.set(revisionId, { assertion: body?.assertion as { public?: string[]; private?: string[] } })
      return send(res, 200, { dkgRef: `wm://node/${revisionId}` })
    }

    if (req.method === 'POST' && url === '/v1/swm/share') {
      const revisionId = String(body?.revisionId)
      assets.set(revisionId, { assertion: body?.assertion as { public?: string[]; private?: string[] } })
      return send(res, 200, { dkgRef: `swm://${String(body?.subgraph)}/${revisionId}` })
    }

    if (req.method === 'POST' && url === '/v1/archive/publish') {
      if (failNextArchive) {
        failNextArchive = false
        return send(res, 502, { error: 'chain timeout' })
      }
      const revisionId = String(body?.revisionId)
      archived.set(revisionId, { assertion: body?.assertion as { public?: string[]; private?: string[] } })
      return send(res, 200, { ual: `did:dkg:otp:2043/0xabc/${revisionId}` })
    }

    if (req.method === 'GET' && url === '/info') {
      return send(res, 200, { version: '10.1.2-mock' })
    }

    if (req.method === 'GET' && url.startsWith('/v1/assets/')) {
      const revisionId = decodeURIComponent(url.slice('/v1/assets/'.length))
      const found = assets.get(revisionId)
      if (!found) return send(res, 404, { error: 'not_found' })
      return send(res, 200, found)
    }

    if (req.method === 'GET' && url.startsWith('/v1/archive/')) {
      const revisionId = decodeURIComponent(url.slice('/v1/archive/'.length))
      const found = archived.get(revisionId)
      if (!found) return send(res, 404, { error: 'not_found' })
      return send(res, 200, found)
    }

    send(res, 404, { error: 'unknown_route' })
  })()
})

let baseUrl = ''

beforeAll(async () => {
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve))
  const { port } = mockServer.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => mockServer.close(() => resolve()))
})

beforeEach(() => {
  requests.length = 0
  assets.clear()
  archived.clear()
  failNextArchive = false
})

describe('HttpDkgV10Adapter', () => {
  it('sends Assertion N-Quads with bearer key and reconstructs content on fetch and fetchArchive', async () => {
    const adapter = new HttpDkgV10Adapter({ baseUrl, apiKey: 'secret-key', epochsNum: 3 })
    const content = '# Spec\n\nWith DEL:\x7F and "quotes".'

    const wm = await adapter.putWorking({
      revisionId: 'rev-1',
      content,
      nodeId: 'node-1',
      workspaceId: 'ws-1',
      subgraph: 'module/api'
    })
    expect(wm.dkgRef).toBe('wm://node/rev-1')

    const swm = await adapter.shareToSwm({
      revisionId: 'rev-1',
      content,
      subgraph: 'module/api',
      peers: ['peer-a']
    })
    expect(swm.dkgRef).toBe('swm://module/api/rev-1')

    const arch = await adapter.archive({
      revisionId: 'rev-1',
      content,
      subgraph: 'module/api'
    })
    expect(arch.dkgRef).toBe('did:dkg:otp:2043/0xabc/rev-1')

    expect(requests[0]?.authorization).toBe('Bearer secret-key')
    expect((requests[2]?.body?.assertion as { private: string[] }).private.join('\n')).toContain('\\u007F')

    expect(await adapter.fetch('rev-1')).toEqual({ content })
    expect(await adapter.fetchArchive('rev-1')).toEqual({ content })
    expect(await adapter.fetch('missing-rev')).toBeNull()
    expect(await adapter.fetchArchive('missing-rev')).toBeNull()
  })

  it('throws on HTTP failures and missing archive references', async () => {
    const adapter = new HttpDkgV10Adapter({ baseUrl })
    failNextArchive = true

    await expect(
      adapter.archive({ revisionId: 'rev-err', content: 'hello', subgraph: 'module/api' })
    ).rejects.toThrow('DKG V10 HTTP 502')

    const emptyRefAdapter = new HttpDkgV10Adapter({
      baseUrl: 'http://mock.local',
      fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    await expect(
      emptyRefAdapter.archive({ revisionId: 'rev-empty', content: 'hello', subgraph: 'module/api' })
    ).rejects.toThrow('missing dkgRef or UAL')
  })

  it('executes runDkgLiveSmoke end-to-end against DKG HTTP endpoints', async () => {
    const result = await runDkgLiveSmoke({ baseUrl, apiKey: 'smoke-key' })
    expect(result).toMatchObject({
      ok: true,
      nodeVersion: '10.1.2-mock',
      deliveryState: 'DELIVERED_ACKED',
      archiveState: 'CONFIRMED',
      rehydrated: true,
      fetchedMatch: true,
      archiveFetchedMatch: true
    })
    expect(result.dkgRef).toMatch(/^did:dkg:otp:2043\/0xabc\/smoke-/)
  })

  if (process.env.DKG_URL) {
    it('connects to live DKG_URL node (opt-in)', async () => {
      const live = new HttpDkgV10Adapter({
        baseUrl: process.env.DKG_URL!,
        apiKey: process.env.DKG_API_KEY
      })
      const revisionId = `live-${Date.now()}`
      const res = await live.putWorking({ revisionId, content: 'live smoke test' })
      expect(res.dkgRef).toBeTruthy()
    })
  }
})
