import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { LinkRelation } from '@opendkg/shared'
import {
  DuplicateNodeKeyError,
  NodeNotFoundError,
  VersionConflictError,
  type IdentityStore,
  type NodeStore,
  type PrincipalRow
} from '@opendkg/db'
import { authorize, hashToken, principalForToken, type Action } from '@opendkg/identity'

export interface ApiOptions {
  readonly version: string
  readonly store: NodeStore
  readonly identity: IdentityStore
  readonly isReady?: () => boolean | Promise<boolean>
  readonly bus?: { publish(event: unknown): void }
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

async function authenticate(
  request: IncomingMessage,
  identity: IdentityStore
): Promise<PrincipalRow | null> {
  const header = request.headers.authorization
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null
  const token = header.slice('Bearer '.length).trim()
  if (token.length === 0) return null
  return principalForToken(identity, hashToken(token))
}

async function publishLatest(
  bus: ApiOptions['bus'],
  store: NodeStore,
  workspaceId: string
): Promise<void> {
  if (!bus) return
  const [event] = await store.events(workspaceId, 1)
  if (event) bus.publish(event)
}

export function createApiServer(options: ApiOptions): Server {
  const { store, identity } = options

  return createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://localhost')
      const segments = url.pathname.split('/').filter(Boolean)

      const principal = await authenticate(request, identity)

      const denied = async (action: Action, workspaceId: string, moduleId?: string | null) => {
        if (!principal) {
          sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
          return true
        }
        const allowed = await authorize(identity, principal.id, action, { workspaceId, moduleId })
        if (!allowed) {
          sendProblem(response, 403, 'forbidden', `Requires ${action} in this workspace`)
          return true
        }
        return false
      }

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

      if (request.method === 'GET' && url.pathname === '/api/v1/session') {
        if (!principal) {
          sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
          return
        }
        const memberships = await identity.listMembershipsForPrincipal(principal.id)
        const enriched = []
        for (const membership of memberships) {
          const workspace = await identity.getWorkspace(membership.workspaceId)
          enriched.push({
            workspaceId: membership.workspaceId,
            workspaceName: workspace?.name ?? null,
            role: membership.role,
            moduleId: membership.moduleId
          })
        }
        sendJson(response, 200, {
          principal: {
            id: principal.id,
            kind: principal.kind,
            displayName: principal.displayName,
            ownerPrincipalId: principal.ownerPrincipalId
          },
          memberships: enriched
        })
        return
      }

      if (request.method === 'GET' && url.pathname === '/api/v1/search') {
        const workspaceId = url.searchParams.get('workspaceId')
        const q = url.searchParams.get('q')
        if (!workspaceId || !q) {
          return sendProblem(response, 400, 'missing_query', 'workspaceId and q are required')
        }
        if (await denied('read', workspaceId, url.searchParams.get('moduleId'))) return
        sendJson(response, 200, {
          items: await store.search({
            workspaceId,
            q,
            limit: Number(url.searchParams.get('limit') ?? 20)
          })
        })
        return
      }

      const isNodes = segments[0] === 'api' && segments[1] === 'v1' && segments[2] === 'nodes'

      if (isNodes && segments.length === 3 && request.method === 'GET') {
        const workspaceId = url.searchParams.get('workspaceId')
        if (!workspaceId) return sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
        if (await denied('read', workspaceId, url.searchParams.get('moduleId'))) return
        sendJson(response, 200, {
          items: await store.list({
            workspaceId,
            type: (url.searchParams.get('type') as never) ?? undefined,
            moduleId: url.searchParams.get('moduleId') ?? undefined,
            includeDeleted: url.searchParams.get('includeDeleted') === 'true',
            limit: Number(url.searchParams.get('limit') ?? 50)
          }),
          nextCursor: null
        })
        return
      }

      if (isNodes && segments.length === 3 && request.method === 'POST') {
        if (!principal) {
          sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
          return
        }
        const body = asRecord(await readJsonBody(request))
        const workspaceId = requiredString(body, 'workspaceId')
        const moduleId = optionalString(body, 'moduleId') ?? null
        if (await denied('write', workspaceId, moduleId)) return

        const node = await store.create({
          type: requiredString(body, 'type') as never,
          workspaceId,
          projectId: requiredString(body, 'projectId'),
          moduleId,
          key: requiredString(body, 'key'),
          title: optionalString(body, 'title'),
          status: requiredString(body, 'status'),
          createdBy: principal.id,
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
        const node = await store.get(id)
        if (!node) return sendProblem(response, 404, 'not_found', 'Node not found')

        if (!child && request.method === 'GET') {
          if (await denied('read', node.workspaceId, node.moduleId)) return
          sendJson(response, 200, node, { etag: `"${node.version}"` })
          return
        }

        if (!child && (request.method === 'PATCH' || request.method === 'DELETE')) {
          if (await denied('write', node.workspaceId, node.moduleId)) return
          const ifMatch = request.headers['if-match']
          const expectedVersion = Number(String(ifMatch ?? '').replaceAll('"', ''))
          if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
            return sendProblem(response, 428, 'precondition_required', 'If-Match with the node version is required')
          }

          if (request.method === 'DELETE') {
            const removed = await store.remove({
              id,
              expectedVersion,
              authorPrincipalId: principal!.id
            })
            await publishLatest(options.bus, store, removed.workspaceId)
            sendJson(response, 200, removed)
            return
          }

          const body = asRecord(await readJsonBody(request))
          const updated = await store.update({
            id,
            expectedVersion,
            authorPrincipalId: principal!.id,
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
          if (await denied('read', node.workspaceId, node.moduleId)) return
          sendJson(response, 200, await store.links(id))
          return
        }

        if (child === 'links' && request.method === 'POST') {
          if (await denied('write', node.workspaceId, node.moduleId)) return
          const body = asRecord(await readJsonBody(request))
          const link = await store.link({
            fromNodeId: id,
            toNodeId: requiredString(body, 'toNodeId'),
            relation: requiredString(body, 'relation') as LinkRelation,
            createdBy: principal!.id
          })
          await publishLatest(options.bus, store, node.workspaceId)
          sendJson(response, 201, link)
          return
        }

        if (child === 'revisions' && request.method === 'GET') {
          if (await denied('read', node.workspaceId, node.moduleId)) return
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
        const missing = error.message.startsWith('missing_') || error.message === 'body_too_large'
        if (missing || error.message === 'body_must_be_object') {
          sendProblem(response, 400, error.message, 'Invalid request')
          return
        }
      }
      sendProblem(response, 500, 'internal_error', 'Internal error')
    })
  })
}
