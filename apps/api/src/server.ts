import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { LinkRelation } from '@opendkg/shared'
import {
  DuplicateNodeKeyError,
  NodeNotFoundError,
  VersionConflictError,
  type NodeStore
} from '@opendkg/db'
import type { EventBus } from './ws.js'

export interface ApiOptions {
  readonly version: string
  readonly store: NodeStore
  readonly isReady?: () => boolean | Promise<boolean>
  readonly bus?: EventBus
}

async function publishLatest(bus: EventBus | undefined, store: NodeStore, workspaceId: string): Promise<void> {
  if (!bus) return
  const [event] = await store.events(workspaceId, 1)
  if (event) bus.publish(event)
}

const MAX_BODY_BYTES = 1024 * 1024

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
  title: string,
  detail?: string
): void {
  const payload = JSON.stringify({ type: 'about:blank', title, status, code, detail })
  response.writeHead(status, {
    'content-type': 'application/problem+json; charset=utf-8',
    'content-length': Buffer.byteLength(payload)
  })
  response.end(payload)
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new Error('body_too_large')
    chunks.push(buffer)
  }
  if (size === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function principalOf(request: IncomingMessage): string | null {
  const value = request.headers['x-principal-id']
  return typeof value === 'string' && value.length > 0 ? value : null
}

function asRecord(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error('body_must_be_object')
  }
  return body as Record<string, unknown>
}

function requiredString(body: Record<string, unknown>, key: string): string {
  const value = body[key]
  if (typeof value !== 'string' || value.length === 0) throw new Error(`missing_${key}`)
  return value
}

function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key]
  return typeof value === 'string' ? value : undefined
}

export function createApiServer(options: ApiOptions): Server {
  const { store } = options

  return createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://localhost')
      const segments = url.pathname.split('/').filter(Boolean)

      if (request.method === 'GET' && url.pathname === '/healthz') {
        sendJson(response, 200, { status: 'ok', version: options.version })
        return
      }

      if (request.method === 'GET' && url.pathname === '/readyz') {
        const ready = (await options.isReady?.()) ?? true
        if (ready) sendJson(response, 200, { status: 'ready' })
        else sendProblem(response, 503, 'not_ready', 'Service is not ready')
        return
      }

      if (request.method === 'GET' && url.pathname === '/api/v1/search') {
        const workspaceId = url.searchParams.get('workspaceId')
        const q = url.searchParams.get('q')
        if (!workspaceId || !q) {
          return sendProblem(response, 400, 'missing_query', 'workspaceId and q are required')
        }
        const items = await store.search({
          workspaceId,
          q,
          limit: Number(url.searchParams.get('limit') ?? 20)
        })
        sendJson(response, 200, { items })
        return
      }

      const isNodes = segments[0] === 'api' && segments[1] === 'v1' && segments[2] === 'nodes'

      if (isNodes && segments.length === 3 && request.method === 'GET') {
        const workspaceId = url.searchParams.get('workspaceId')
        if (!workspaceId) return sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
        const items = await store.list({
          workspaceId,
          type: (url.searchParams.get('type') as never) ?? undefined,
          moduleId: url.searchParams.get('moduleId') ?? undefined,
          includeDeleted: url.searchParams.get('includeDeleted') === 'true',
          limit: Number(url.searchParams.get('limit') ?? 50)
        })
        sendJson(response, 200, { items, nextCursor: null })
        return
      }

      if (isNodes && segments.length === 3 && request.method === 'POST') {
        const principalId = principalOf(request)
        if (!principalId) return sendProblem(response, 401, 'missing_principal', 'x-principal-id is required')
        const body = asRecord(await readJsonBody(request))
        const node = await store.create({
          type: requiredString(body, 'type') as never,
          workspaceId: requiredString(body, 'workspaceId'),
          projectId: requiredString(body, 'projectId'),
          moduleId: optionalString(body, 'moduleId') ?? null,
          key: requiredString(body, 'key'),
          title: optionalString(body, 'title'),
          status: requiredString(body, 'status'),
          createdBy: principalId,
          meta: (body.meta as Record<string, unknown> | undefined) ?? {},
          causeNodeId: optionalString(body, 'causeNodeId') ?? null
        })
        await publishLatest(options.bus, store, node.workspaceId)
        sendJson(response, 201, node, { etag: `"${node.version}"`, location: `/api/v1/nodes/${node.id}` })
        return
      }

      if (isNodes && segments.length >= 4) {
        const id = segments[3]!
        const child = segments[4]

        if (!child && request.method === 'GET') {
          const node = await store.get(id)
          if (!node) return sendProblem(response, 404, 'not_found', 'Node not found')
          sendJson(response, 200, node, { etag: `"${node.version}"` })
          return
        }

        if (!child && (request.method === 'PATCH' || request.method === 'DELETE')) {
          const principalId = principalOf(request)
          if (!principalId) return sendProblem(response, 401, 'missing_principal', 'x-principal-id is required')
          const ifMatch = request.headers['if-match']
          const expectedVersion = Number(String(ifMatch ?? '').replaceAll('"', ''))
          if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
            return sendProblem(response, 428, 'precondition_required', 'If-Match with the node version is required')
          }

          if (request.method === 'DELETE') {
            const removed = await store.remove({ id, expectedVersion, authorPrincipalId: principalId })
          await publishLatest(options.bus, store, removed.workspaceId)
            sendJson(response, 200, removed)
            return
          }

          const body = asRecord(await readJsonBody(request))
          const updated = await store.update({
            id,
            expectedVersion,
            authorPrincipalId: principalId,
            causeNodeId: optionalString(body, 'causeNodeId') ?? null,
            patch: {
              title: optionalString(body, 'title'),
              status: optionalString(body, 'status'),
              meta: body.meta as Record<string, unknown> | undefined
            }
          })
          await publishLatest(options.bus, store, updated.workspaceId)
          sendJson(response, 200, updated, { etag: `"${updated.version}"` })
          return
        }

        if (child === 'links' && request.method === 'GET') {
          sendJson(response, 200, await store.links(id))
          return
        }

        if (child === 'links' && request.method === 'POST') {
          const principalId = principalOf(request)
          if (!principalId) return sendProblem(response, 401, 'missing_principal', 'x-principal-id is required')
          const body = asRecord(await readJsonBody(request))
          const link = await store.link({
            fromNodeId: id,
            toNodeId: requiredString(body, 'toNodeId'),
            relation: requiredString(body, 'relation') as LinkRelation,
            createdBy: principalId
          })
          const from = await store.get(id)
          await publishLatest(options.bus, store, from?.workspaceId ?? '')
          sendJson(response, 201, link)
          return
        }

        if (child === 'revisions' && request.method === 'GET') {
          sendJson(response, 200, { items: await store.revisions(id) })
          return
        }
      }

      sendProblem(response, 404, 'not_found', 'Not found')
    })().catch((error: unknown) => {
      if (response.headersSent) {
        response.end()
        return
      }
      if (error instanceof VersionConflictError) {
        sendProblem(response, 409, 'version_conflict', 'Node changed', error.message)
        return
      }
      if (error instanceof DuplicateNodeKeyError) {
        sendProblem(response, 409, 'duplicate_key', 'Key already exists', error.message)
        return
      }
      if (error instanceof NodeNotFoundError) {
        sendProblem(response, 404, 'not_found', 'Node not found', error.message)
        return
      }
      if (error instanceof Error) {
        const known = ['body_too_large', 'body_must_be_object']
        const missing = error.message.startsWith('missing_') || error.message === 'body_too_large'
        if (known.includes(error.message) || missing) {
          sendProblem(response, 400, error.message, 'Invalid request')
          return
        }
      }
      sendProblem(response, 500, 'internal_error', 'Internal error')
    })
  })
}
