import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import type { LinkRelation, NodeEnvelope, NodeLink, NodeRevision } from '@opendkg/shared'
import {
  DuplicateNodeKeyError,
  NodeNotFoundError,
  VersionConflictError,
  type AuditEvent,
  type NodeStore,
  type OutboxItem
} from '@opendkg/db'
import { createApiServer } from '../src/server.js'

function fakeStore(): NodeStore {
  const records = new Map<string, NodeEnvelope>()
  const links: NodeLink[] = []
  let counter = 0

  const revision = (node: NodeEnvelope, diff: Record<string, unknown> | null): NodeRevision => ({
    id: `rev_${++counter}`,
    nodeId: node.id,
    version: node.version,
    snapshot: { ...node },
    diff,
    authorPrincipalId: node.updatedBy,
    causeNodeId: null,
    createdAt: node.updatedAt
  })

  const revisions = new Map<string, NodeRevision[]>()

  return {
    async create(input) {
      const key = `${input.workspaceId}|${input.type}|${input.key}`
      for (const node of records.values()) {
        if (`${node.workspaceId}|${node.type}|${node.key}` === key) throw new DuplicateNodeKeyError(input.key)
      }
      const now = new Date().toISOString()
      const node: NodeEnvelope = {
        id: `node_${++counter}`,
        type: input.type,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        moduleId: input.moduleId ?? null,
        key: input.key,
        title: input.title ?? '',
        status: input.status,
        version: 1,
        createdBy: input.createdBy,
        updatedBy: input.createdBy,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        dkgRef: null,
        meta: input.meta ?? {}
      }
      records.set(node.id, node)
      revisions.set(node.id, [revision(node, null)])
      return node
    },
    async get(id) {
      return records.get(id) ?? null
    },
    async getByKey(workspaceId, type, key) {
      return (
        [...records.values()].find(
          (node) => node.workspaceId === workspaceId && node.type === type && node.key === key
        ) ?? null
      )
    },
    async list(query) {
      return [...records.values()].filter(
        (node) =>
          node.workspaceId === query.workspaceId &&
          (!query.type || node.type === query.type) &&
          (!query.moduleId || node.moduleId === query.moduleId) &&
          (query.includeDeleted || node.deletedAt === null)
      )
    },
    async update(command) {
      const current = records.get(command.id)
      if (!current) throw new NodeNotFoundError(command.id)
      if (current.version !== command.expectedVersion) {
        throw new VersionConflictError(command.id, command.expectedVersion, current.version)
      }
      const updated: NodeEnvelope = {
        ...current,
        ...command.patch,
        version: current.version + 1,
        updatedAt: new Date().toISOString(),
        updatedBy: command.authorPrincipalId
      }
      records.set(command.id, updated)
      revisions.get(command.id)!.unshift(revision(updated, command.patch))
      return updated
    },
    async remove(command) {
      const current = records.get(command.id)
      if (!current) throw new NodeNotFoundError(command.id)
      if (current.version !== command.expectedVersion) {
        throw new VersionConflictError(command.id, command.expectedVersion, current.version)
      }
      const removed = { ...current, deletedAt: new Date().toISOString(), version: current.version + 1 }
      records.set(command.id, removed)
      return removed
    },
    async link(input) {
      const link: NodeLink = {
        id: `link_${++counter}`,
        fromNodeId: input.fromNodeId,
        toNodeId: input.toNodeId,
        relation: input.relation,
        createdBy: input.createdBy,
        createdAt: new Date().toISOString(),
        meta: input.meta ?? {}
      }
      links.push(link)
      return link
    },
    async links(nodeId) {
      return {
        outgoing: links.filter((link) => link.fromNodeId === nodeId),
        incoming: links.filter((link) => link.toNodeId === nodeId)
      }
    },
    async revisions(nodeId) {
      return revisions.get(nodeId) ?? []
    },
    async events(): Promise<AuditEvent[]> {
      return []
    },
    async outbox(): Promise<OutboxItem[]> {
      return []
    },
    async search(query) {
      const needle = query.q.toLowerCase()
      return [...records.values()].filter(
        (node) =>
          node.workspaceId === query.workspaceId &&
          node.deletedAt === null &&
          (node.title.toLowerCase().includes(needle) || node.key.toLowerCase().includes(needle))
      )
    },
    async claimOutbox() {
      return []
    },
    async completeOutbox() {},
    async failOutbox() {
      return 'retried' as const
    },
    async close() {}
  }
}

let server: Server | undefined

async function start(overrides: Partial<Parameters<typeof createApiServer>[0]> = {}): Promise<string> {
  server = createApiServer({ version: '0.0.0', store: fakeStore(), ...overrides })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}`
}

afterEach(async () => {
  if (!server) return
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = undefined
})

const headers = { 'content-type': 'application/json', 'x-principal-id': 'prn_1' }

function createBody(key = 'onboarding/getting-started') {
  return JSON.stringify({
    type: 'page',
    workspaceId: 'ws_1',
    projectId: 'prj_1',
    moduleId: 'mod_1',
    key,
    title: 'Getting started',
    status: 'draft'
  })
}

describe('api server', () => {
  it('reports liveness and readiness', async () => {
    const base = await start({ isReady: () => false })
    expect(await (await fetch(`${base}/healthz`)).json()).toEqual({ status: 'ok', version: '0.0.0' })

    const notReady = await fetch(`${base}/readyz`)
    expect(notReady.status).toBe(503)
    expect(notReady.headers.get('content-type')).toContain('application/problem+json')
  })

  it('requires a workspace for listing and a principal for writing', async () => {
    const base = await start()
    expect((await fetch(`${base}/api/v1/nodes`)).status).toBe(400)

    const noPrincipal = await fetch(`${base}/api/v1/nodes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: createBody()
    })
    expect(noPrincipal.status).toBe(401)
  })

  it('creates, reads and lists a node', async () => {
    const base = await start()
    const created = await fetch(`${base}/api/v1/nodes`, { method: 'POST', headers, body: createBody() })
    expect(created.status).toBe(201)
    expect(created.headers.get('etag')).toBe('"1"')

    const node = (await created.json()) as NodeEnvelope
    expect(node.key).toBe('onboarding/getting-started')

    const read = await fetch(`${base}/api/v1/nodes/${node.id}`)
    expect(((await read.json()) as NodeEnvelope).id).toBe(node.id)

    const list = await fetch(`${base}/api/v1/nodes?workspaceId=ws_1&type=page`)
    const body = (await list.json()) as { items: NodeEnvelope[] }
    expect(body.items).toHaveLength(1)
  })

  it('requires If-Match and rejects a stale write', async () => {
    const base = await start()
    const node = (await (
      await fetch(`${base}/api/v1/nodes`, { method: 'POST', headers, body: createBody() })
    ).json()) as NodeEnvelope

    const missing = await fetch(`${base}/api/v1/nodes/${node.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ title: 'No precondition' })
    })
    expect(missing.status).toBe(428)

    const ok = await fetch(`${base}/api/v1/nodes/${node.id}`, {
      method: 'PATCH',
      headers: { ...headers, 'if-match': '"1"' },
      body: JSON.stringify({ title: 'Welcome' })
    })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('etag')).toBe('"2"')

    const stale = await fetch(`${base}/api/v1/nodes/${node.id}`, {
      method: 'PATCH',
      headers: { ...headers, 'if-match': '"1"' },
      body: JSON.stringify({ title: 'Stale' })
    })
    expect(stale.status).toBe(409)
    expect((await stale.json()) as { code: string }).toMatchObject({ code: 'version_conflict' })
  })

  it('answers unknown nodes and duplicate keys as problems', async () => {
    const base = await start()
    expect((await fetch(`${base}/api/v1/nodes/missing`)).status).toBe(404)

    await fetch(`${base}/api/v1/nodes`, { method: 'POST', headers, body: createBody() })
    const duplicate = await fetch(`${base}/api/v1/nodes`, { method: 'POST', headers, body: createBody() })
    expect(duplicate.status).toBe(409)
    expect((await duplicate.json()) as { code: string }).toMatchObject({ code: 'duplicate_key' })
  })

  it('links nodes and returns both directions', async () => {
    const base = await start()
    const first = (await (
      await fetch(`${base}/api/v1/nodes`, { method: 'POST', headers, body: createBody('a') })
    ).json()) as NodeEnvelope
    const second = (await (
      await fetch(`${base}/api/v1/nodes`, { method: 'POST', headers, body: createBody('b') })
    ).json()) as NodeEnvelope

    const created = await fetch(`${base}/api/v1/nodes/${first.id}/links`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ toNodeId: second.id, relation: 'references' as LinkRelation })
    })
    expect(created.status).toBe(201)

    const links = (await (await fetch(`${base}/api/v1/nodes/${second.id}/links`)).json()) as {
      incoming: NodeLink[]
    }
    expect(links.incoming).toHaveLength(1)
  })

  it('searches inside a workspace and rejects an incomplete query', async () => {
    const base = await start()
    await fetch(`${base}/api/v1/nodes`, { method: 'POST', headers, body: createBody() })

    const found = (await (
      await fetch(`${base}/api/v1/search?workspaceId=ws_1&q=getting`)
    ).json()) as { items: NodeEnvelope[] }
    expect(found.items).toHaveLength(1)

    expect((await fetch(`${base}/api/v1/search?workspaceId=ws_1`)).status).toBe(400)
  })

  it('returns revision history', async () => {    const base = await start()
    const node = (await (
      await fetch(`${base}/api/v1/nodes`, { method: 'POST', headers, body: createBody() })
    ).json()) as NodeEnvelope

    const history = (await (await fetch(`${base}/api/v1/nodes/${node.id}/revisions`)).json()) as {
      items: NodeRevision[]
    }
    expect(history.items).toHaveLength(1)
    expect(history.items[0]!.version).toBe(1)
  })
})
