import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { RecordedRequest } from './fake-wikijs.js'

export interface FakeSubGraph {
  name: string
  uri?: string
  description?: string
  createdBy?: string
  createdAt?: string
  entityCount: number
  tripleCount: number
}

export interface FakeDkgOptions {
  version?: string
  agentAddress?: string
  agentDid?: string
  graphs?: Array<{ id: string; name: string; subscribed: boolean; callerInvolved: boolean }>
  participants?: Record<string, string[]>
  subGraphs?: Record<string, Array<{ name: string; entityCount?: number; tripleCount?: number }>>
  /** Extra routes for negative tests; a handler that returns undici is not needed here. */
  failStatus?: number
  /** Await before answering a route; used to hold one in-flight mutation for shutdown tests. */
  beforeRequest?: (request: { method: string; path: string }) => Promise<void> | void
}

export interface FakeQuad {
  subject: string
  predicate: string
  object: string | { value: string; datatype?: string; language?: string }
}

export interface FakeKa {
  name: string
  contextGraphId: string
  subGraphName?: string
  state: 'created' | 'finalized' | 'swm-shared'
  quads: FakeQuad[]
}

export interface FakeJob {
  jobId: string
  state: 'queued' | 'running' | 'succeeded' | 'failed'
  contextGraphId: string
  kaName: string
}

/** One-shot fault consumed by the next `swm/share` (optionally only for one KA name). */
export type FakeDkgFault = (
  | { kind: 'recovery' }
  | { kind: 'conflict'; mutation?: 'same' | 'different' }
  | { kind: 'oversized' }
  /** 207 Multi-Status: the WM is sealed but the SWM layer is incomplete. */
  | { kind: 'partial' }
  /** 200 that never confirms the SWM layer. */
  | { kind: 'unshared' }
) & { kaName?: string }

export interface FakeDkgState {
  kas: Map<string, FakeKa>
  jobs: Map<string, FakeJob>
  subGraphs: Map<string, Map<string, FakeSubGraph>>
  faults: FakeDkgFault[]
  shareCalls: number
  chat: Array<{ to: string; text: string }>
  /** Inbound `/api/messages` rows a test wants `pollChat` to read. */
  messages: Array<{
    id: string
    peerId?: string
    /** Sender agent identity; defaults to `peerId` when the node does not distinguish. */
    from?: string
    peer?: string
    direction: 'in' | 'out'
    ts: number
    text: string
  }>
  agents: Array<Record<string, unknown>>
  /** When true, the participants route answers 503 to simulate an outage. */
  participantsUnavailable: boolean
  /** SSE frames waiting for a subscriber (or already flushed to one). */
  sseEvents: Array<{ event: string; data: unknown }>
  sseConnections: number
  emit(event: string, data: unknown): void
  dropStreams(): void
  completeJobs(): void
}

export interface FakeDkgServer {
  url: string
  requests: RecordedRequest[]
  state: FakeDkgState
  close(): Promise<void>
}

function send(response: import('node:http').ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload)
  })
  response.end(payload)
}

function writeSse(response: ServerResponse, event: string, data: unknown): void {
  if (response.writableEnded) return
  response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
  }
  if (chunks.length === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

async function readText(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
  }
  return Buffer.concat(chunks).toString('utf8')
}

function literalText(object: FakeQuad['object']): string {
  if (typeof object !== 'string') return object.value
  if (!object.startsWith('"')) return object
  const match = /^"((?:[^"\\]|\\.)*)"(?:@[^^\s]+|\^\^<[^>]+>)?$/.exec(object)
  if (!match) return object
  try {
    return JSON.parse(`"${match[1]}"`) as string
  } catch {
    return object
  }
}

function revisionIdOf(ka: FakeKa): string | undefined {
  // A layer may answer JSON-LD nodes (`@id`) rather than S-P-O quads.
  const quad = ka.quads.find(
    (entry) => typeof entry.predicate === 'string' && entry.predicate.endsWith('#revisionId')
  )
  if (!quad) return undefined
  return literalText(quad.object)
}

function setRevisionId(ka: FakeKa, revisionId: string): void {
  const quad = ka.quads.find((entry) => entry.predicate.endsWith('#revisionId'))
  if (quad) quad.object = { value: revisionId }
}

function kaBody(ka: FakeKa): Record<string, unknown> {
  return {
    name: ka.name,
    contextGraphId: ka.contextGraphId,
    state: ka.state,
    revisionId: revisionIdOf(ka),
    quads: ka.quads
  }
}

export async function startFakeDkg(options: FakeDkgOptions = {}): Promise<FakeDkgServer> {
  const requests: RecordedRequest[] = []
  const version = options.version ?? '10.0.27'
  const agentAddress = options.agentAddress ?? '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01'
  const agentDid = options.agentDid ?? `did:dkg:agent:${agentAddress}`
  const graphs = options.graphs ?? [
    { id: 'docs', name: 'Documentation', subscribed: true, callerInvolved: true }
  ]
  const participants = options.participants ?? { docs: [agentAddress] }

  let jobCounter = 0
  const sseClients = new Set<ServerResponse>()
  const subGraphs = new Map<string, Map<string, FakeSubGraph>>()
  for (const [graphId, entries] of Object.entries(options.subGraphs ?? {})) {
    const map = new Map<string, FakeSubGraph>()
    for (const entry of entries) {
      map.set(entry.name, {
        name: entry.name,
        uri: `did:dkg:context-graph:${graphId}/${entry.name}`,
        entityCount: entry.entityCount ?? 0,
        tripleCount: entry.tripleCount ?? 0
      })
    }
    subGraphs.set(graphId, map)
  }
  const state: FakeDkgState = {
    kas: new Map(),
    jobs: new Map(),
    subGraphs,
    faults: [],
    shareCalls: 0,
    chat: [],
    messages: [],
    agents: [],
    participantsUnavailable: false,
    sseEvents: [],
    sseConnections: 0,
    emit(event, data) {
      if (sseClients.size === 0) {
        state.sseEvents.push({ event, data })
        return
      }
      for (const client of sseClients) writeSse(client, event, data)
    },
    dropStreams() {
      for (const client of sseClients) client.end()
      sseClients.clear()
    },
    completeJobs() {
      for (const job of state.jobs.values()) {
        job.state = 'succeeded'
        // A completed share is what the SWM layer read will see afterwards.
        const ka = state.kas.get(job.kaName)
        if (ka) ka.state = 'swm-shared'
      }
    }
  }

  const server: Server = createServer(async (request: IncomingMessage, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    requests.push({ method: request.method ?? 'GET', path: url.pathname, query: url.search })
    await options.beforeRequest?.({ method: request.method ?? 'GET', path: url.pathname })

    if (options.failStatus) {
      send(response, options.failStatus, { error: 'simulated failure' })
      return
    }
    if (url.pathname === '/api/status') {
      send(response, 200, { version, peerId: '12D3KooWExamplePeer' })
      return
    }
    if (url.pathname === '/api/agent/identity') {
      send(response, 200, { agentAddress, agentDid, peerId: '12D3KooWExamplePeer' })
      return
    }
    if (url.pathname === '/api/context-graph/create' && request.method === 'POST') {
      const body = await readJson(request)
      const name = typeof body.name === 'string' ? body.name : 'Project Graph'
      const id = typeof body.id === 'string' ? body.id : name.toLowerCase().replace(/[^a-z0-9-]+/g, '-')
      if (!graphs.some((g) => g.id === id)) {
        graphs.push({ id, name, subscribed: true, callerInvolved: true })
        participants[id] = [agentAddress]
      }
      send(response, 200, { ok: true, id, name })
      return
    }
    const signJoinMatch = url.pathname.match(/^\/api\/context-graph\/([^/]+)\/sign-join$/)
    if (signJoinMatch && request.method === 'POST') {
      send(response, 200, { ok: true, delegation: { signed: true, contextGraphId: decodeURIComponent(signJoinMatch[1]!) } })
      return
    }
    const requestJoinMatch = url.pathname.match(/^\/api\/context-graph\/([^/]+)\/request-join$/)
    if (requestJoinMatch && request.method === 'POST') {
      send(response, 200, { ok: true, status: 'pending', contextGraphId: decodeURIComponent(requestJoinMatch[1]!) })
      return
    }
    if (url.pathname === '/api/context-graph/list') {
      const listed = options.graphs
        ? graphs
        : graphs.map((g) => ({
            ...g,
            callerInvolved: (participants[g.id] ?? []).some(
              (address) => address.toLowerCase() === agentAddress.toLowerCase()
            )
          }))
      send(response, 200, { contextGraphs: listed })
      return
    }
    const participantsMatch = url.pathname.match(/^\/api\/context-graph\/([^/]+)\/participants$/)
    if (participantsMatch) {
      if (state.participantsUnavailable) {
        send(response, 503, { error: 'participants unavailable', code: 'UNAVAILABLE' })
        return
      }
      const id = decodeURIComponent(participantsMatch[1]!)
      send(response, 200, { contextGraphId: id, allowedAgents: participants[id] ?? [] })
      return
    }
    if (url.pathname === '/api/sub-graph/list' && request.method === 'GET') {
      const contextGraphId = url.searchParams.get('contextGraphId')
      if (!contextGraphId) {
        send(response, 400, { error: 'Missing "contextGraphId"' })
        return
      }
      const entries = state.subGraphs.get(contextGraphId)
      send(response, 200, {
        contextGraphId,
        subGraphs: entries ? Array.from(entries.values()) : []
      })
      return
    }
    if (url.pathname === '/api/sub-graph/create' && request.method === 'POST') {
      const body = await readJson(request)
      const contextGraphId = typeof body.contextGraphId === 'string' ? body.contextGraphId : undefined
      const subGraphName = typeof body.subGraphName === 'string' ? body.subGraphName : undefined
      if (!contextGraphId || !subGraphName) {
        send(response, 400, { error: 'Missing "contextGraphId" or "subGraphName"' })
        return
      }
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(subGraphName) || subGraphName.startsWith('_')) {
        send(response, 400, { error: `Invalid "subGraphName": ${subGraphName}` })
        return
      }
      let entries = state.subGraphs.get(contextGraphId)
      if (!entries) {
        entries = new Map()
        state.subGraphs.set(contextGraphId, entries)
      }
      if (entries.has(subGraphName)) {
        send(response, 400, { error: `Sub-graph "${subGraphName}" already exists` })
        return
      }
      entries.set(subGraphName, {
        name: subGraphName,
        uri: `did:dkg:context-graph:${contextGraphId}/${subGraphName}`,
        entityCount: 0,
        tripleCount: 0
      })
      send(response, 200, { created: subGraphName, contextGraphId })
      return
    }
    if (url.pathname === '/api/events') {
      state.sseConnections += 1
      response.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      })
      response.write('event: connected\ndata: {}\n\n')
      for (const frame of state.sseEvents.splice(0)) {
        writeSse(response, frame.event, frame.data)
      }
      sseClients.add(response)
      request.on('close', () => sseClients.delete(response))
      return
    }
    if (url.pathname === '/api/chat') {
      const raw = await readText(request)
      if (Buffer.byteLength(raw, 'utf8') > 256 * 1024) {
        send(response, 413, {
          error: 'Request body too large',
          code: 'PAYLOAD_TOO_LARGE',
          limitBytes: 262144
        })
        return
      }
      let body: Record<string, unknown> = {}
      try {
        const parsed = JSON.parse(raw) as unknown
        if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>
      } catch {
        body = {}
      }
      if (typeof body.to === 'string' && typeof body.text === 'string') {
        state.chat.push({ to: body.to, text: body.text })
      }
      send(response, 200, { ok: true, messageId: `msg-${state.chat.length}` })
      return
    }
    if (url.pathname === '/api/messages') {
      const direction = url.searchParams.get('direction')
      const peer = url.searchParams.get('peer')
      const since = Number.parseInt(url.searchParams.get('since') ?? '', 10)
      const limit = Number.parseInt(url.searchParams.get('limit') ?? '100', 10)
      let rows = state.messages.filter(
        (message) =>
          (direction === null || message.direction === direction) &&
          (peer === null ||
            message.from === peer ||
            message.peer === peer ||
            message.peerId === peer) &&
          (!Number.isFinite(since) || message.ts >= since)
      )
      rows = [...rows].sort((left, right) => left.ts - right.ts)
      // The real node names the sender; `peerId` alone is the network peer, not a member.
      send(response, 200, {
        messages: rows.slice(0, Number.isFinite(limit) ? limit : 100).map((message) => ({
          ...message,
          from: message.from ?? message.peer ?? message.peerId
        }))
      })
      return
    }
    if (url.pathname === '/api/agents') {
      send(response, 200, { agents: state.agents })
      return
    }
    if (url.pathname === '/api/query') {
      const body = await readJson(request)
      const sparql = typeof body.sparql === 'string' ? body.sparql : ''
      const graph = typeof body.contextGraphId === 'string' ? body.contextGraphId : undefined
      const subGraphName = typeof body.subGraphName === 'string' ? body.subGraphName : undefined
      const view = typeof body.view === 'string' ? body.view : undefined

      if (!sparql.includes('revisionId') && /\?s\s+\?p\s+\?o/.test(sparql)) {
        const bindings: Array<Record<string, string>> = []
        for (const ka of state.kas.values()) {
          if (graph !== undefined && ka.contextGraphId !== graph) continue
          if (subGraphName !== undefined && ka.subGraphName !== subGraphName) continue
          if (view === 'shared-working-memory' && ka.state !== 'swm-shared') continue
          if (view === 'working-memory' && ka.state === 'swm-shared' && body.includeSharedMemory !== true) {
            continue
          }
          const gUri = `did:dkg:context-graph:${ka.contextGraphId}/${ka.subGraphName ?? 'default'}/assertion/${agentAddress}/${ka.name}`
          for (const quad of ka.quads) {
            const o =
              typeof quad.object === 'string'
                ? quad.object
                : quad.object.datatype
                  ? `${JSON.stringify(quad.object.value)}^^<${quad.object.datatype}>`
                  : quad.object.language
                    ? `${JSON.stringify(quad.object.value)}@${quad.object.language}`
                    : JSON.stringify(quad.object.value)
            bindings.push({ g: gUri, s: quad.subject, p: quad.predicate, o })
          }
        }
        send(response, 200, { bindings })
        return
      }

      const specific = /<([^>\s]+#rev\/[^>\s]+)>/.exec(sparql)?.[1]
      const sinceMatch = />= "([^"]+)"/.exec(sparql)
      const sinceMs = sinceMatch === null ? undefined : Date.parse(sinceMatch[1]!)

      const bindings: Array<Record<string, string>> = []
      for (const ka of state.kas.values()) {
        if (graph !== undefined && ka.contextGraphId !== graph) continue
        if (subGraphName !== undefined && ka.subGraphName !== subGraphName) continue
        const bySubject = new Map<string, FakeQuad[]>()
        for (const quad of ka.quads) {
          const list = bySubject.get(quad.subject)
          if (list) list.push(quad)
          else bySubject.set(quad.subject, [quad])
        }
        for (const [subject, quads] of bySubject) {
          const values = (suffix: string): string[] =>
            quads
              .filter((entry) => entry.predicate.endsWith(`#${suffix}`))
              .map((entry) => literalText(entry.object))
          const revisionId = values('revisionId')[0]
          if (revisionId === undefined) continue
          if (specific !== undefined && subject !== specific) continue
          const createdAt = values('createdAt')[0]
          if (sinceMs !== undefined && createdAt !== undefined && Date.parse(createdAt) < sinceMs) {
            continue
          }
          const pageId = values('pageId')[0] ?? ''
          const parents = values('parentRevisionId')
          const rows = parents.length === 0 ? [undefined] : parents
          for (const parent of rows) {
            bindings.push({
              ka: subject,
              revisionId,
              pageId,
              createdAt: createdAt ?? '',
              ...(parent === undefined ? {} : { parentRevisionId: parent })
            })
          }
        }
      }
      send(response, 200, { bindings })
      return
    }
    if (url.pathname === '/api/knowledge-assets' && request.method === 'POST') {
      const body = await readJson(request)
      const name = typeof body.name === 'string' ? body.name : undefined
      const contextGraphId =
        typeof body.contextGraphId === 'string' ? body.contextGraphId : 'docs'
      if (!name) {
        send(response, 400, { error: 'name is required', code: 'INVALID_REQUEST' })
        return
      }
      if (state.kas.has(name)) {
        send(response, 409, { error: 'Knowledge asset already exists', code: 'KA_ALREADY_EXISTS' })
        return
      }
      const quads = Array.isArray(body.quads) ? (body.quads as FakeQuad[]) : []
      const subGraphName = typeof body.subGraphName === 'string' ? body.subGraphName : undefined
      state.kas.set(name, {
        name,
        contextGraphId,
        ...(subGraphName === undefined ? {} : { subGraphName }),
        state: body.finalize === true ? 'finalized' : 'created',
        quads: [...quads]
      })
      send(response, 201, {
        name,
        contextGraphId,
        state: body.finalize === true ? 'finalized' : 'created',
        wmDraft: 'open'
      })
      return
    }

    const layerMatch = url.pathname.match(
      /^\/api\/knowledge-assets\/([^/]+)\/(wm|swm|vm)$/
    )
    if (layerMatch && request.method === 'GET') {
      const ka = state.kas.get(decodeURIComponent(layerMatch[1]!))
      if (!ka) {
        send(response, 404, { error: 'Knowledge asset not found', code: 'NOT_FOUND' })
        return
      }
      // Only a shared KA has an SWM layer; a WM-only KA answers 404, like the node.
      if (layerMatch[2] === 'swm' && ka.state !== 'swm-shared') {
        send(response, 404, { error: 'Layer not shared', code: 'LAYER_NOT_FOUND' })
        return
      }
      send(response, 200, { ...kaBody(ka), layer: layerMatch[2] })
      return
    }

    const kaMatch = url.pathname.match(/^\/api\/knowledge-assets\/([^/]+)$/)
    if (kaMatch && request.method === 'GET') {
      const ka = state.kas.get(decodeURIComponent(kaMatch[1]!))
      if (!ka) {
        send(response, 404, { error: 'Knowledge asset not found', code: 'NOT_FOUND' })
        return
      }
      send(response, 200, kaBody(ka))
      return
    }

    const writeMatch = url.pathname.match(/^\/api\/knowledge-assets\/([^/]+)\/wm\/write$/)
    if (writeMatch && request.method === 'POST') {
      const ka = state.kas.get(decodeURIComponent(writeMatch[1]!))
      if (!ka) {
        send(response, 404, { error: 'Knowledge asset not found', code: 'NOT_FOUND' })
        return
      }
      const body = await readJson(request)
      if (Array.isArray(body.quads)) ka.quads.push(...(body.quads as FakeQuad[]))
      send(response, 200, { ok: true })
      return
    }

    const finalizeMatch = url.pathname.match(/^\/api\/knowledge-assets\/([^/]+)\/wm\/finalize$/)
    if (finalizeMatch && request.method === 'POST') {
      const ka = state.kas.get(decodeURIComponent(finalizeMatch[1]!))
      if (!ka) {
        send(response, 404, { error: 'Knowledge asset not found', code: 'NOT_FOUND' })
        return
      }
      await readJson(request)
      ka.state = 'finalized'
      send(response, 200, {
        assertionUri: `did:dkg:assertion:${ka.contextGraphId}:${ka.name}`,
        merkleRoot: '0xabc123',
        authorAddress: agentAddress,
        schemeVersion: 1,
        chainId: '20430',
        kav10Address: '0x0000000000000000000000000000000000000001',
        eip712Digest: '0xdef456',
        kaUal: `did:dkg:ka:${ka.contextGraphId}:1`,
        assertionVersion: 1
      })
      return
    }

    const pullMatch = url.pathname.match(/^\/api\/knowledge-assets\/([^/]+)\/wm\/pull-from$/)
    if (pullMatch && request.method === 'POST') {
      const ka = state.kas.get(decodeURIComponent(pullMatch[1]!))
      if (!ka) {
        send(response, 404, { error: 'Knowledge asset not found', code: 'NOT_FOUND' })
        return
      }
      await readJson(request)
      send(response, 200, { ok: true, quads: ka.quads })
      return
    }

    const discardMatch = url.pathname.match(/^\/api\/knowledge-assets\/([^/]+)\/wm\/discard$/)
    if (discardMatch && request.method === 'POST') {
      const ka = state.kas.get(decodeURIComponent(discardMatch[1]!))
      if (!ka) {
        send(response, 404, { error: 'Knowledge asset not found', code: 'NOT_FOUND' })
        return
      }
      ka.quads = []
      ka.state = 'created'
      send(response, 200, { ok: true })
      return
    }

    const shareMatch = url.pathname.match(/^\/api\/knowledge-assets\/([^/]+)\/swm\/share$/)
    if (shareMatch && request.method === 'POST') {
      const name = decodeURIComponent(shareMatch[1]!)
      const ka = state.kas.get(name)
      if (!ka) {
        send(response, 404, { error: 'Knowledge asset not found', code: 'NOT_FOUND' })
        return
      }
      await readJson(request)
      state.shareCalls += 1
      const faultIndex = state.faults.findIndex(
        (candidate) => candidate.kaName === undefined || candidate.kaName === name
      )
      const fault = faultIndex >= 0 ? state.faults.splice(faultIndex, 1)[0] : undefined
      if (fault?.kind === 'recovery') {
        jobCounter += 1
        const jobId = `job-${jobCounter}`
        state.jobs.set(jobId, {
          jobId,
          state: 'running',
          contextGraphId: ka.contextGraphId,
          kaName: name
        })
        send(response, 503, {
          error: 'Share needs recovery',
          code: 'PROMOTE_RETRYABLE_FAILURE',
          partial: true,
          failedPhase: 'gossip',
          retryable: true,
          recoveryJobId: jobId,
          recoveryStatusUrl: `/api/knowledge-assets/swm/share-jobs/${jobId}`
        })
        return
      }
      if (fault?.kind === 'oversized') {
        send(response, 400, {
          error: 'RDF literal exceeds the storage limit',
          code: 'OVERSIZED_RDF_LITERAL',
          limitBytes: 60000,
          actualBytes: 70000
        })
        return
      }
      if (fault?.kind === 'partial') {
        send(response, 207, {
          state: 'wm-sealed',
          status: 'wm-sealed',
          swmShared: false,
          partial: true,
          failedPhase: 'swm-write',
          code: 'SWM_SHARE_PARTIAL',
          retryable: true,
          error: 'Share is partial'
        })
        return
      }
      if (fault?.kind === 'unshared') {
        send(response, 200, { state: 'finalized', kaName: name, swmShared: false })
        return
      }
      if (fault?.kind === 'conflict') {
        if (fault.mutation === 'different') {
          setRevisionId(ka, `sha256:${'f'.repeat(64)}`)
        }
        send(response, 409, {
          error: 'Share owner conflict',
          code: 'SHARE_OWNER_CONFLICT',
          retryable: false
        })
        return
      }
      ka.state = 'swm-shared'
      send(response, 201, {
        state: 'swm-shared',
        kaName: name,
        contextGraphId: ka.contextGraphId,
        localOnly: true,
        swmShared: true
      })
      return
    }

    const jobMatch = url.pathname.match(/^\/api\/knowledge-assets\/swm\/share-jobs\/([^/]+)$/)
    if (jobMatch && request.method === 'GET') {
      const job = state.jobs.get(decodeURIComponent(jobMatch[1]!))
      if (!job) {
        send(response, 404, { error: 'Share job not found', code: 'NOT_FOUND' })
        return
      }
      send(response, 200, job)
      return
    }

    send(response, 404, { error: 'Unhandled route' })
  })

  const url = await new Promise<string>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        reject(new Error('server did not bind a port'))
        return
      }
      resolve(`http://127.0.0.1:${address.port}`)
    })
  })

  return {
    url,
    requests,
    state,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      )
  }
}
