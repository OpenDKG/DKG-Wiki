import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { FakeServer, RecordedRequest } from './fake-wikijs.js'

export interface FakeDkgOptions {
  version?: string
  agentAddress?: string
  agentDid?: string
  graphs?: Array<{ id: string; name: string; subscribed: boolean; callerInvolved: boolean }>
  participants?: Record<string, string[]>
  /** Extra routes for negative tests; a handler that returns undici is not needed here. */
  failStatus?: number
}

function send(response: import('node:http').ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload)
  })
  response.end(payload)
}

export async function startFakeDkg(options: FakeDkgOptions = {}): Promise<FakeServer> {
  const requests: RecordedRequest[] = []
  const version = options.version ?? '10.0.27'
  const agentAddress = options.agentAddress ?? '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01'
  const agentDid = options.agentDid ?? `did:dkg:agent:${agentAddress}`
  const graphs = options.graphs ?? [
    { id: 'docs', name: 'Documentation', subscribed: true, callerInvolved: true }
  ]
  const participants = options.participants ?? { docs: [agentAddress] }

  const server: Server = createServer((request: IncomingMessage, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    requests.push({ method: request.method ?? 'GET', path: url.pathname, query: url.search })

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
    if (url.pathname === '/api/context-graph/list') {
      send(response, 200, { contextGraphs: graphs })
      return
    }
    const participantsMatch = url.pathname.match(/^\/api\/context-graph\/([^/]+)\/participants$/)
    if (participantsMatch) {
      const id = decodeURIComponent(participantsMatch[1]!)
      send(response, 200, {
        contextGraphId: id,
        allowedAgents: participants[id] ?? []
      })
      return
    }
    if (url.pathname === '/api/events') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write('event: connected\ndata: {}\n\n')
      response.end()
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
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      )
  }
}
