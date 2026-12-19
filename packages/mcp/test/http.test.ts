// SPDX-License-Identifier: GPL-3.0-or-later
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { handleMcpHttpRequest } from '../src/http.js'

describe('handleMcpHttpRequest', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('serves initialize, tools/list, and workspace_context over stateless Streamable HTTP', async () => {
    let base = ''
    const server = createServer((req, res) => {
      if (req.url === '/api/v1/session' && req.method === 'GET') {
        expect(req.headers.authorization).toBe('Bearer opd_http_test')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            principal: {
              id: 'prn_agent_1',
              kind: 'agent',
              displayName: 'HTTP Test Agent',
              ownerPrincipalId: 'prn_human_1'
            },
            memberships: [
              {
                workspaceId: 'ws_1',
                workspaceName: 'Test Workspace',
                role: 'member',
                moduleId: null
              }
            ]
          })
        )
        return
      }

      if (req.url === '/mcp') {
        void handleMcpHttpRequest(req, res, {
          baseUrl: base,
          token: 'opd_http_test',
          version: '1.2.3'
        })
        return
      }

      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as AddressInfo
    base = `http://127.0.0.1:${addr.port}`
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))

    const postMcp = async (payload: unknown, accept = 'application/json') => {
      const response = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept
        },
        body: JSON.stringify(payload)
      })
      return { status: response.status, body: (await response.json()) as Record<string, unknown> }
    }

    const init = await postMcp({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'vitest', version: '1.0.0' }
      }
    })
    expect(init.status).toBe(200)
    expect((init.body.result as { serverInfo: { name: string } }).serverInfo.name).toBe('opendkg-workspace')

    const listed = await postMcp({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    expect(listed.status).toBe(200)
    const tools = (listed.body.result as { tools: Array<{ name: string }> }).tools
    expect(tools.length).toBe(30)
    expect(tools.map((t) => t.name)).toContain('workspace_context')

    const called = await postMcp({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'workspace_context', arguments: {} }
    })
    expect(called.status).toBe(200)
    const contentText = (called.body.result as { content: Array<{ text: string }> }).content[0]!.text
    const session = JSON.parse(contentText) as { principal: { id: string; displayName: string } }
    expect(session.principal).toMatchObject({ id: 'prn_agent_1', displayName: 'HTTP Test Agent' })
  })
})
