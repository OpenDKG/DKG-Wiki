import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  checkDkgVersion,
  compareVersions,
  DkgClient,
  DkgError,
  type DkgEvent
} from '../../src/adapters/dkg/client.js'
import { fixture, fixtureText, jsonResponse } from '../helpers/fixtures.js'

const client = () => new DkgClient({ baseUrl: 'http://127.0.0.1:9200/', token: 'dkg-token' })

interface Recorded {
  url: URL
  method: string
  body: unknown
}

function stub(handler: (request: Recorded) => Response | Promise<Response>): Recorded[] {
  const calls: Recorded[] = []
  vi.stubGlobal('fetch', async (input: URL | string, init: RequestInit = {}) => {
    const request: Recorded = {
      url: new URL(String(input)),
      method: init.method ?? 'GET',
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    }
    calls.push(request)
    return handler(request)
  })
  return calls
}

afterEach(() => vi.unstubAllGlobals())

describe('DKG v10.0.27 contract', () => {
  it('checks the version floor and warns below 10.1.2', () => {
    expect(compareVersions('10.0.23', '10.0.23')).toBe(0)
    expect(compareVersions('v10.1.2', '10.0.23')).toBe(1)
    expect(compareVersions('9.9.9', '10.0.23')).toBe(-1)
    expect(compareVersions('10.1.2-rc.1', '10.1.2')).toBe(-1)
    expect(checkDkgVersion('10.0.23')).toMatchObject({ ok: true })
    expect(checkDkgVersion('10.0.23').warning).toMatch(/10\.1\.2/)
    expect(checkDkgVersion('10.0.27')).toMatchObject({ ok: true })
    expect(checkDkgVersion('10.0.27').warning).toMatch(/10\.1\.2/)
    expect(checkDkgVersion('10.1.2')).toEqual({
      ok: true,
      version: '10.1.2',
      warning: undefined
    })
    expect(checkDkgVersion('10.0.22')).toMatchObject({ ok: false })
  })

  it('reads status, identity, context graphs and participants', async () => {
    stub((request) => {
      if (request.url.pathname === '/api/status') return jsonResponse(fixture('dkg-10.0.27', 'status.json'))
      if (request.url.pathname === '/api/agent/identity') {
        return jsonResponse(fixture('dkg-10.0.27', 'agent-identity.json'))
      }
      if (request.url.pathname === '/api/context-graph/list') {
        return jsonResponse(fixture('dkg-10.0.27', 'context-graph-list.json'))
      }
      if (request.url.pathname === '/api/context-graph/docs/participants') {
        return jsonResponse(fixture('dkg-10.0.27', 'participants.json'))
      }
      return jsonResponse({ error: 'unexpected' }, 404)
    })

    const dkg = client()
    expect((await dkg.getStatus()).version).toBe('10.0.27')
    expect((await dkg.getAgentIdentity()).agentDid).toMatch(/^did:dkg:agent:/)
    const graphs = await dkg.listContextGraphs()
    expect(graphs.map((graph) => graph.id)).toContain('docs')
    expect(graphs[0]!.callerInvolved).toBe(true)
    expect((await dkg.listParticipants('docs')).allowedAgents).toHaveLength(1)
  })

  it('sends the lifecycle routes with quads, finalize and share options', async () => {
    const calls = stub((request) => {
      if (request.url.pathname === '/api/knowledge-assets') {
        return jsonResponse(fixture('dkg-10.0.27', 'ka-create.json'), 201)
      }
      if (request.url.pathname.endsWith('/wm/finalize')) {
        return jsonResponse(fixture('dkg-10.0.27', 'wm-finalize.json'))
      }
      if (request.url.pathname.endsWith('/wm/write')) return jsonResponse({ ok: true })
      if (request.url.pathname.endsWith('/swm/share')) {
        return jsonResponse(
          { state: 'swm-shared', kaName: 'wj-rev-1', localOnly: true, swmShared: true },
          201
        )
      }
      if (request.url.pathname === '/api/knowledge-assets/swm/share-jobs/job-123') {
        return jsonResponse(fixture('dkg-10.0.27', 'share-job.json'))
      }
      if (request.url.pathname === '/api/query') return jsonResponse({ bindings: [] })
      return jsonResponse({ error: 'unexpected' }, 404)
    })

    const dkg = client()
    const created = await dkg.createKnowledgeAsset({
      contextGraphId: 'docs',
      name: 'wj-rev-1',
      quads: [{ subject: 's', predicate: 'p', object: 'o' }],
      finalize: false,
      alsoShareSwm: false
    })
    expect(created).toMatchObject({ name: 'wj-rev-1a2b3c4d5e6f7788-9f3c2a1b4d5e6f70' })
    await dkg.writeWm('wj-rev-1', {
      contextGraphId: 'docs',
      quads: [{ subject: 's', predicate: 'p', object: 'o' }]
    })
    const finalized = await dkg.finalizeWm('wj-rev-1', { contextGraphId: 'docs' })
    expect(finalized.kaUal).toBe('did:dkg:ka:docs:1')
    const shared = await dkg.shareSwm('wj-rev-1', { contextGraphId: 'docs' })
    expect(shared).toMatchObject({ state: 'swm-shared', localOnly: true, swmShared: true })
    expect((await dkg.getShareJob('job-123')).state).toBe('succeeded')
    await dkg.querySparql({
      sparql: 'SELECT * WHERE { ?s ?p ?o }',
      contextGraphId: 'docs',
      view: 'shared-working-memory'
    })

    expect(calls[0]!.body).toMatchObject({
      contextGraphId: 'docs',
      name: 'wj-rev-1',
      quads: [{ subject: 's', predicate: 'p', object: 'o' }],
      finalize: false,
      alsoShareSwm: false
    })
    expect(calls[1]!.body).toMatchObject({
      contextGraphId: 'docs',
      quads: [{ subject: 's', predicate: 'p', object: 'o' }]
    })
    expect(calls[5]!.body).toMatchObject({
      contextGraphId: 'docs',
      view: 'shared-working-memory'
    })
  })

  it('serializes object-form RDF literals into DKG v10.0.27 writable quad strings', async () => {
    const calls = stub((request) => {
      if (request.url.pathname === '/api/knowledge-assets') {
        return jsonResponse(fixture('dkg-10.0.27', 'ka-create.json'), 201)
      }
      if (request.url.pathname.endsWith('/wm/write')) return jsonResponse({ ok: true })
      return jsonResponse({ error: 'unexpected' }, 404)
    })

    const dkg = client()
    const quads = [
      {
        subject: 'https://wikijs-dkg.opendkg.org/ns#rev/1',
        predicate: 'https://wikijs-dkg.opendkg.org/ns#title',
        object: { value: 'Line 1\n"Quoted"' }
      },
      {
        subject: 'https://wikijs-dkg.opendkg.org/ns#rev/1',
        predicate: 'https://wikijs-dkg.opendkg.org/ns#chunkCount',
        object: { value: '2', datatype: 'http://www.w3.org/2001/XMLSchema#integer' }
      },
      {
        subject: 'https://wikijs-dkg.opendkg.org/ns#rev/1',
        predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
        object: 'https://wikijs-dkg.opendkg.org/ns#PageRevision'
      }
    ]
    await dkg.createKnowledgeAsset({ contextGraphId: 'docs', name: 'wj-rev-1', quads })
    await dkg.writeWm('wj-rev-1', { contextGraphId: 'docs', quads })

    const expected = [
      {
        subject: 'https://wikijs-dkg.opendkg.org/ns#rev/1',
        predicate: 'https://wikijs-dkg.opendkg.org/ns#title',
        object: '"Line 1\\n\\"Quoted\\""'
      },
      {
        subject: 'https://wikijs-dkg.opendkg.org/ns#rev/1',
        predicate: 'https://wikijs-dkg.opendkg.org/ns#chunkCount',
        object: '"2"^^<http://www.w3.org/2001/XMLSchema#integer>'
      },
      {
        subject: 'https://wikijs-dkg.opendkg.org/ns#rev/1',
        predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
        object: 'https://wikijs-dkg.opendkg.org/ns#PageRevision'
      }
    ]
    expect(calls[0]!.body).toMatchObject({ quads: expected })
    expect(calls[1]!.body).toMatchObject({ quads: expected })
  })

  it('accepts DKG v10.0.27 create status-only and string assertionVersion responses', async () => {
    stub((request) => {
      if (request.url.pathname === '/api/knowledge-assets') {
        return jsonResponse({ name: 'wj-rev-1', status: 'draft-open', written: 1 }, 201)
      }
      if (request.url.pathname.endsWith('/wm/finalize')) {
        return jsonResponse({
          ...(fixture('dkg-10.0.27', 'wm-finalize.json') as Record<string, unknown>),
          assertionVersion: '1'
        })
      }
      return jsonResponse({ error: 'unexpected' }, 404)
    })

    const dkg = client()
    const created = await dkg.createKnowledgeAsset({ contextGraphId: 'docs', name: 'wj-rev-1' })
    expect(created.state).toBe('draft-open')
    const finalized = await dkg.finalizeWm('wj-rev-1', { contextGraphId: 'docs' })
    expect(finalized.assertionVersion).toBe('1')
  })

  it('reads KA state and per-layer quads with typed schemas', async () => {
    stub((request) => {
      if (request.url.pathname === '/api/knowledge-assets/wj-rev-1') {
        return jsonResponse(fixture('dkg-10.0.27', 'ka-state.json'))
      }
      if (request.url.pathname === '/api/knowledge-assets/wj-rev-1/swm') {
        return jsonResponse({
          ...(fixture('dkg-10.0.27', 'ka-state.json') as Record<string, unknown>),
          layer: 'swm',
          revisionId: 'sha256:9f3c',
          quads: [
            {
              subject: 's',
              predicate: 'https://wikijs-dkg.opendkg.org/ns#revisionId',
              object: { value: 'sha256:9f3c' }
            }
          ]
        })
      }
      return jsonResponse({ error: 'unexpected' }, 404)
    })

    expect((await client().getKnowledgeAsset('wj-rev-1', 'docs')).state).toBe('finalized')
    const layer = await client().getKnowledgeAssetLayer('wj-rev-1', 'swm', 'docs')
    expect(layer).toMatchObject({ layer: 'swm', revisionId: 'sha256:9f3c' })
    const layerQuads = Array.isArray(layer.quads) ? layer.quads : []
    expect(layerQuads[0]?.predicate).toMatch(/#revisionId$/)
  })

  it('maps share recovery and oversized-literal failures to typed errors', async () => {
    stub((request) => {
      if (request.url.pathname.endsWith('/swm/share')) {
        return jsonResponse(fixture('dkg-10.0.27', 'swm-share-503.json'), 503)
      }
      if (request.url.pathname === '/api/knowledge-assets') {
        return jsonResponse(fixture('dkg-10.0.27', 'oversized-literal-400.json'), 400)
      }
      return jsonResponse({ error: 'unexpected' }, 404)
    })

    const shareError = await client()
      .shareSwm('wj-rev-1', { contextGraphId: 'docs' })
      .catch((caught: unknown) => caught)
    expect(shareError).toBeInstanceOf(DkgError)
    expect(shareError).toMatchObject({
      status: 503,
      code: 'PROMOTE_RETRYABLE_FAILURE',
      retryable: true,
      recoveryJobId: 'job-123',
      recoveryStatusUrl: '/api/knowledge-assets/swm/share-jobs/job-123',
      partial: true,
      failedPhase: 'gossip'
    })

    const literalError = await client()
      .createKnowledgeAsset({ contextGraphId: 'docs', name: 'too-big' })
      .catch((caught: unknown) => caught)
    expect(literalError).toMatchObject({
      status: 400,
      code: 'OVERSIZED_RDF_LITERAL',
      limitBytes: 60_000,
      actualBytes: 70_000
    })
  })

  it('rejects a 207 partial share and an unconfirmed SWM layer', async () => {
    stub((request) => {
      if (request.url.pathname.includes('/partial/')) {
        return jsonResponse(
          {
            state: 'wm-sealed',
            swmShared: false,
            partial: true,
            failedPhase: 'swm-write',
            code: 'SWM_SHARE_PARTIAL',
            error: 'Share is partial',
            recoveryJobId: 'job-9'
          },
          207
        )
      }
      if (request.url.pathname.endsWith('/swm/share')) {
        return jsonResponse({ state: 'finalized', ok: true }, 200)
      }
      return jsonResponse({ error: 'unexpected' }, 404)
    })

    const partial = await client()
      .shareSwm('partial', { contextGraphId: 'docs' })
      .catch((caught: unknown) => caught)
    expect(partial).toBeInstanceOf(DkgError)
    expect(partial).toMatchObject({
      status: 207,
      code: 'SWM_SHARE_PARTIAL',
      partial: true,
      failedPhase: 'swm-write',
      swmShared: false,
      recoveryJobId: 'job-9'
    })

    const unconfirmed = await client()
      .shareSwm('wj-rev-1', { contextGraphId: 'docs' })
      .catch((caught: unknown) => caught)
    expect(unconfirmed).toBeInstanceOf(DkgError)
    expect(unconfirmed).toMatchObject({ status: 207, code: 'SWM_NOT_SHARED', swmShared: undefined })
  })

  it('types SHARE_OWNER_CONFLICT without inventing recovery metadata', async () => {
    stub(() => jsonResponse({ error: 'Owner conflict', code: 'SHARE_OWNER_CONFLICT' }, 409))

    const error = await client()
      .shareSwm('wj-rev-1', { contextGraphId: 'docs' })
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DkgError)
    expect(error).toMatchObject({
      status: 409,
      code: 'SHARE_OWNER_CONFLICT',
      retryable: false,
      recoveryJobId: undefined
    })
  })

  it('parses SSE frames and ignores heartbeats', async () => {
    stub(
      () =>
        new Response(fixtureText('dkg-10.0.27', 'sse-memory-graph-changed.txt'), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' }
        })
    )
    const events: DkgEvent[] = []
    for await (const event of client().connectEventsSse()) events.push(event)

    expect(events.map((event) => event.event)).toEqual(['connected', 'memory_graph_changed'])
    expect(events[1]!.data).toMatchObject({ contextGraphId: 'docs', layers: ['swm'] })
  })

  it('parses CRLF SSE frame separators', async () => {
    stub(
      () =>
        new Response(
          'event: connected\r\ndata: {}\r\n\r\nevent: memory_graph_changed\r\ndata: {"contextGraphId":"docs"}\r\n\r\n',
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
        )
    )
    const events: DkgEvent[] = []
    for await (const event of client().connectEventsSse()) events.push(event)

    expect(events.map((event) => event.event)).toEqual(['connected', 'memory_graph_changed'])
    expect(events[1]!.data).toEqual({ contextGraphId: 'docs' })
  })

  it('reads messages and maps the chat body limit', async () => {
    stub((request) => {
      if (request.url.pathname === '/api/messages') return jsonResponse(fixture('dkg-10.0.27', 'messages.json'))
      if (request.url.pathname === '/api/chat') {
        return jsonResponse(fixture('dkg-10.0.27', 'chat-body-limit-413.json'), 413)
      }
      return jsonResponse({ error: 'unexpected' }, 404)
    })

    expect(await client().readMessages({ direction: 'in' })).toHaveProperty('messages')
    await expect(client().sendChat({ to: 'peer', text: 'x' })).rejects.toMatchObject({
      status: 413,
      code: 'PAYLOAD_TOO_LARGE'
    })
  })

  it('lists and creates subgraphs and forwards subGraphName and WM query filters', async () => {
    const cg = '0x6c6ad1453153ea0dc5e0c86524e1756aa279C1Ad/opendkg'
    const calls = stub((request) => {
      if (request.url.pathname === '/api/sub-graph/list') {
        expect(request.url.searchParams.get('contextGraphId')).toBe(cg)
        return jsonResponse(fixture('dkg-10.0.27', 'sub-graph-list.json'))
      }
      if (request.url.pathname === '/api/sub-graph/create') {
        if ((request.body as { subGraphName?: string }).subGraphName === 'existing') {
          return jsonResponse({ error: 'Sub-graph "existing" already exists' }, 400)
        }
        return jsonResponse(fixture('dkg-10.0.27', 'sub-graph-create.json'))
      }
      if (request.url.pathname === '/api/query') {
        return jsonResponse({ bindings: [] })
      }
      return jsonResponse({ error: 'unexpected' }, 404)
    })

    const dkg = client()
    const subGraphs = await dkg.listSubGraphs(cg)
    expect(subGraphs.map((sg) => sg.name)).toEqual(['axiom', 'dkgswarm'])
    expect(subGraphs[0]).toMatchObject({ entityCount: 11, tripleCount: 84 })

    const created = await dkg.createSubGraph(cg, 'sessions')
    expect(created).toEqual({ created: 'sessions', contextGraphId: cg })

    await expect(dkg.createSubGraph(cg, 'existing')).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/already exists/)
    })

    await dkg.querySparql({
      sparql: 'SELECT * WHERE { ?s ?p ?o }',
      contextGraphId: cg,
      view: 'working-memory',
      subGraphName: 'axiom',
      assertionName: 'ag-plan-1',
      includeSharedMemory: true
    })

    expect(calls[3]!.body).toEqual({
      sparql: 'SELECT * WHERE { ?s ?p ?o }',
      contextGraphId: cg,
      view: 'working-memory',
      subGraphName: 'axiom',
      assertionName: 'ag-plan-1',
      includeSharedMemory: true
    })
  })
})
