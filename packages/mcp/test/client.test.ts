import { describe, expect, it } from 'vitest'
import { OpenDkgClient, OpenDkgError } from '../src/index.js'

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
})
