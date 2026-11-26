// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createMcpServer, OpenDkgClient, OpenDkgError } from '../src/index.js'

interface Call {
  url: string
  method: string
  body?: string
  authorization?: string
}

function fakeFetch(status: number, payload: unknown) {
  const calls: Call[] = []
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method ?? 'GET',
      body: init?.body as string | undefined,
      authorization: (init?.headers as Record<string, string> | undefined)?.authorization
    })
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' }
    })
  }) as unknown as typeof fetch
  return { impl, calls }
}

describe('OpenDkgClient', () => {
  it('authenticates every call and hits the documented path', async () => {
    const { impl, calls } = fakeFetch(200, { principal: { id: 'prn_1' }, memberships: [] })
    const client = new OpenDkgClient({ baseUrl: 'http://127.0.0.1:3929/', token: 'opd_test', fetchImpl: impl })

    await client.session()

    expect(calls[0]!.url).toBe('http://127.0.0.1:3929/api/v1/session')
    expect(calls[0]!.authorization).toBe('Bearer opd_test')
  })

  it('encodes search parameters', async () => {
    const { impl, calls } = fakeFetch(200, { items: [] })
    const client = new OpenDkgClient({ baseUrl: 'http://api', token: 't', fetchImpl: impl })

    await client.search('ws 1', 'memory engine')

    expect(calls[0]!.url).toContain('/api/v1/search?workspaceId=ws%201')
    expect(calls[0]!.url).toContain('q=memory%20engine')
  })

  it('sends guarded transitions as JSON', async () => {
    const { impl, calls } = fakeFetch(200, { id: 'task_1', status: 'in_progress' })
    const client = new OpenDkgClient({ baseUrl: 'http://api', token: 't', fetchImpl: impl })

    await client.transitionTask('task_1', 'in_progress')

    expect(calls[0]!.method).toBe('POST')
    expect(JSON.parse(calls[0]!.body!)).toEqual({ to: 'in_progress' })
  })

  it('passes a complete handoff payload through unchanged', async () => {
    const { impl, calls } = fakeFetch(201, { id: 'handoff_1' })
    const client = new OpenDkgClient({ baseUrl: 'http://api', token: 't', fetchImpl: impl })

    await client.sendHandoff({
      workspaceId: 'ws',
      projectId: 'prj',
      toPrincipalId: 'prn_2',
      summary: 'review auth',
      nextSteps: ['read 09']
    })

    expect(JSON.parse(calls[0]!.body!)).toMatchObject({
      toPrincipalId: 'prn_2',
      summary: 'review auth',
      nextSteps: ['read 09']
    })
  })

  it('turns a problem document into a typed error', async () => {
    const { impl } = fakeFetch(409, { code: 'lease_held', title: 'Another principal holds the lease' })
    const client = new OpenDkgClient({ baseUrl: 'http://api', token: 't', fetchImpl: impl })

    await expect(client.claimTask('task_1')).rejects.toMatchObject({
      name: 'OpenDkgError',
      status: 409,
      code: 'lease_held'
    })
    await expect(client.claimTask('task_1')).rejects.toBeInstanceOf(OpenDkgError)
  })

  it('calls task delegation and agent heartbeat endpoints', async () => {
    const { impl, calls } = fakeFetch(201, { id: 'task_child', status: 'assigned' })
    const client = new OpenDkgClient({ baseUrl: 'http://api', token: 't', fetchImpl: impl })

    await client.delegateTask('task_parent', {
      title: 'Child task',
      acceptanceCriteria: ['Done'],
      assignee: 'prn_agent',
      delegatedCapabilities: ['github.comment']
    })

    expect(calls[0]!.url).toBe('http://api/api/v1/tasks/task_parent/delegate')
    expect(calls[0]!.method).toBe('POST')
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      title: 'Child task',
      acceptanceCriteria: ['Done'],
      assignee: 'prn_agent',
      delegatedCapabilities: ['github.comment']
    })

    const hb = fakeFetch(200, {
      agentId: 'prn_agent',
      presence: 'online',
      lastHeartbeatAt: '2026-11-25T00:00:00.000Z',
      currentTaskId: 'task_child',
      note: 'Working'
    })
    const hbClient = new OpenDkgClient({ baseUrl: 'http://api', token: 't', fetchImpl: hb.impl })
    await hbClient.heartbeatAgent('prn_agent', {
      status: 'online',
      currentTaskId: 'task_child',
      note: 'Working'
    })

    expect(hb.calls[0]!.url).toBe('http://api/api/v1/agents/prn_agent/heartbeat')
    expect(hb.calls[0]!.method).toBe('POST')
    expect(JSON.parse(hb.calls[0]!.body!)).toEqual({
      status: 'online',
      currentTaskId: 'task_child',
      note: 'Working'
    })
  })
})

describe('createMcpServer tools (#43)', () => {
  it('registers and executes task_delegate and agent_heartbeat tools', async () => {
    const calls: { url: string; method: string; body?: string }[] = []
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body as string | undefined })
      if (String(url).includes('/delegate')) {
        return new Response(JSON.stringify({ id: 'sub_1', title: 'Sub', status: 'assigned' }), {
          status: 201,
          headers: { 'content-type': 'application/json' }
        })
      }
      return new Response(
        JSON.stringify({
          agentId: 'agent_1',
          presence: 'online',
          lastHeartbeatAt: '2026-11-25T00:00:00.000Z',
          currentTaskId: 'sub_1',
          note: 'Active'
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }) as unknown as typeof fetch

    const apiClient = new OpenDkgClient({ baseUrl: 'http://api', token: 't', fetchImpl })
    const server = createMcpServer(apiClient)
    const mcpClient = new Client({ name: 'test-client', version: '0.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()

    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)])

    const listed = await mcpClient.listTools()
    const toolNames = listed.tools.map((t) => t.name)
    expect(toolNames).toContain('task_delegate')
    expect(toolNames).toContain('agent_heartbeat')

    const delegateRes = await mcpClient.callTool({
      name: 'task_delegate',
      arguments: { taskId: 'parent_1', title: 'Sub', assignee: 'agent_1' }
    })
    expect(delegateRes.isError).toBeFalsy()
    expect(calls[0]!.url).toBe('http://api/api/v1/tasks/parent_1/delegate')

    const hbRes = await mcpClient.callTool({
      name: 'agent_heartbeat',
      arguments: { agentId: 'agent_1', status: 'online', currentTaskId: 'sub_1', note: 'Active' }
    })
    expect(hbRes.isError).toBeFalsy()
    expect(calls[1]!.url).toBe('http://api/api/v1/agents/agent_1/heartbeat')

    await mcpClient.close()
    await server.close()
  })
})
