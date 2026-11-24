import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import type { NodeEnvelope } from '@opendkg/shared'
import { createApiServer } from '../src/server.js'

let server: Server | undefined

async function start(options: Parameters<typeof createApiServer>[0]): Promise<string> {
  server = createApiServer(options)
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}`
}

afterEach(async () => {
  if (!server) return
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = undefined
})

const node: NodeEnvelope = {
  id: '0192f3a4-7c1e-7a3b-9d21-4f6c2b8e5a10',
  type: 'page',
  workspaceId: 'ws_1',
  projectId: 'prj_1',
  moduleId: null,
  key: 'onboarding/getting-started',
  title: 'Getting started',
  status: 'draft',
  version: 1,
  createdBy: 'prn_1',
  updatedBy: 'prn_1',
  createdAt: '2026-11-24T22:40:00Z',
  updatedAt: '2026-11-24T22:40:00Z',
  deletedAt: null,
  dkgRef: null,
  meta: {}
}

describe('api server', () => {
  it('reports liveness without touching dependencies', async () => {
    const base = await start({ version: '0.0.0', listNodes: () => [] })
    const response = await fetch(`${base}/healthz`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'ok', version: '0.0.0' })
  })

  it('reports readiness from the injected probe', async () => {
    const base = await start({ version: '0.0.0', listNodes: () => [], isReady: () => false })
    const response = await fetch(`${base}/readyz`)
    expect(response.status).toBe(503)
    expect(response.headers.get('content-type')).toContain('application/problem+json')
  })

  it('lists nodes from the injected read model', async () => {
    const base = await start({ version: '0.0.0', listNodes: () => [node] })
    const response = await fetch(`${base}/api/v1/nodes`)
    expect(response.status).toBe(200)
    const body = (await response.json()) as { items: NodeEnvelope[]; nextCursor: null }
    expect(body.items).toHaveLength(1)
    expect(body.items[0]!.key).toBe('onboarding/getting-started')
    expect(body.nextCursor).toBeNull()
  })

  it('answers unknown routes with a problem document', async () => {
    const base = await start({ version: '0.0.0', listNodes: () => [] })
    const response = await fetch(`${base}/api/v1/unknown`)
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ status: 404, code: 'not_found' })
  })
})
