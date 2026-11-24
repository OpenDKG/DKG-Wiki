import { createServer, type Server, type ServerResponse } from 'node:http'
import type { NodeEnvelope } from '@opendkg/shared'

export interface ApiOptions {
  readonly version: string
  /** Read model for nodes; the in-memory store until packages/db lands. */
  readonly listNodes: () => readonly NodeEnvelope[]
  /** Readiness probe for database, migrations and DKG reachability. */
  readonly isReady?: () => boolean | Promise<boolean>
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    ...headers
  })
  response.end(payload)
}

function sendProblem(
  response: ServerResponse,
  status: number,
  code: string,
  title: string
): void {
  const payload = JSON.stringify({ type: 'about:blank', title, status, code })
  response.writeHead(status, {
    'content-type': 'application/problem+json; charset=utf-8',
    'content-length': Buffer.byteLength(payload)
  })
  response.end(payload)
}

export function createApiServer(options: ApiOptions): Server {
  return createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://localhost')

      if (request.method === 'GET' && url.pathname === '/healthz') {
        sendJson(response, 200, { status: 'ok', version: options.version })
        return
      }

      if (request.method === 'GET' && url.pathname === '/readyz') {
        const ready = (await options.isReady?.()) ?? true
        if (ready) {
          sendJson(response, 200, { status: 'ready' })
        } else {
          sendProblem(response, 503, 'not_ready', 'Service is not ready')
        }
        return
      }

      if (request.method === 'GET' && url.pathname === '/api/v1/nodes') {
        sendJson(response, 200, { items: options.listNodes(), nextCursor: null })
        return
      }

      sendProblem(response, 404, 'not_found', 'Not found')
    })().catch(() => {
      if (!response.headersSent) sendProblem(response, 500, 'internal_error', 'Internal error')
      else response.end()
    })
  })
}
