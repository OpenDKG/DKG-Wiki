import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, describe, expect, it } from 'vitest'
import { DkgClient } from '../../src/adapters/dkg/client.js'
import { WikiJsClient } from '../../src/adapters/wikijs/client.js'
import { runCli } from '../../src/cli/index.js'
import { workspaceStoreFilename } from '../../src/cli/paths.js'
import { loadConfig, type Config } from '../../src/config/index.js'
import type { WorkspacePolicy } from '../../src/domain/workspaces/policy.js'
import { startMcpHttp, type McpHttpServer } from '../../src/mcp/server.js'
import { openStore, type Store } from '../../src/storage/store.js'
import { capturePage } from '../../src/sync/capture.js'
import { drainOutbox } from '../../src/sync/outbox.js'
import { createWebhookHandler, type WebhookPayload } from '../../src/sync/webhook.js'
import { startFakeDkg, type FakeDkgServer } from '../helpers/fake-dkg.js'
import { startFakeWikijs, type FakePage, type FakeServer } from '../helpers/fake-wikijs.js'

const siteId = '0f8fad5b-d9cb-469f-a165-70867728950e'
const workspaceId = 'urn:uuid:44444444-4444-4444-8444-444444444444'
const wikiPageId = '22222222-2222-4222-8222-222222222222'
const token = 'x'.repeat(40)
const webhookToken = 'webhook-token-1234567890'

const directories: string[] = []
const servers: Array<FakeServer | FakeDkgServer> = []
const httpServers: McpHttpServer[] = []
const clients: Client[] = []
const stores: Store[] = []

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close()
  for (const server of httpServers.splice(0)) await server.close()
  for (const store of stores.splice(0)) store.close()
  for (const server of servers.splice(0)) await server.close()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), 'wikijs-dkg-mcp-http-'))
  directories.push(path)
  return path
}

function page(overrides: Partial<FakePage> = {}): FakePage {
  return {
    id: wikiPageId,
    path: 'docs/remote',
    locale: 'en',
    title: 'Remote',
    description: '',
    content: '# v1\n',
    tags: [],
    publishState: 'published',
    updatedAt: '2026-11-21T10:00:00.000Z',
    editor: 'Bridge',
    ...overrides
  }
}

function writeConfig(data: string, wikiUrl: string, dkgUrl: string): string {
  const path = join(data, 'wikijs-dkg.config.json')
  writeFileSync(
    path,
    JSON.stringify({
      dataDir: join(data, 'store'),
      dryRun: false,
      mode: 'shared',
      inbound: { mode: 'proposals-only', automaticPublishing: false },
      workspaces: [
        {
          workspaceId,
          contextGraphId: 'docs',
          namespaces: ['/docs'],
          wikijs: { baseUrl: wikiUrl, siteId, token, webhookToken },
          dkg: { baseUrl: dkgUrl, token: 'dkg-token-http' }
        }
      ]
    })
  )
  return path
}

async function syncOutbound(configPath: string): Promise<void> {
  const code = await runCli(['sync', '--direction', 'outbound', '--config', configPath, '--json'], {
    out: () => undefined,
    err: () => undefined
  })
  expect(code).toBe(0)
}

async function connect(url: string): Promise<Client> {
  const client = new Client({ name: 'mcp-http', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url)))
  clients.push(client)
  return client
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  const response = await client.callTool({ name, arguments: args })
  const text = (response.content as Array<{ type: string; text?: string }>).find(
    (entry) => entry.type === 'text'
  )?.text
  return JSON.parse(text ?? '{}') as Record<string, unknown>
}

function policiesOf(config: Config): WorkspacePolicy[] {
  return config.workspaces.map((workspace) => ({
    workspaceId: workspace.workspaceId,
    contextGraphId: workspace.contextGraphId,
    namespaces: workspace.namespaces,
    excludePaths: workspace.excludePaths,
    privateDeny: config.private.deny
  }))
}

describe('bridge MCP HTTP transport', () => {
  it('refuses a non-loopback bind address', async () => {
    const data = directory()
    const wiki = await startFakeWikijs({ siteId, pages: [page()] })
    const dkg = await startFakeDkg()
    servers.push(wiki, dkg)
    const config = loadConfig({ configPath: writeConfig(data, wiki.url, dkg.url) })

    await expect(startMcpHttp(config, { host: '0.0.0.0', port: 0 })).rejects.toThrow(
      /127\.0\.0\.1 or ::1/
    )
  })

  it('refuses forwarded proxy headers and non-loopback origins with 403', async () => {
    const data = directory()
    const wiki = await startFakeWikijs({ siteId, pages: [page()] })
    const dkg = await startFakeDkg()
    servers.push(wiki, dkg)
    const config = loadConfig({ configPath: writeConfig(data, wiki.url, dkg.url) })
    const server = await startMcpHttp(config, { host: '127.0.0.1', port: 0 })
    httpServers.push(server)

    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'probe', version: '1.0.0' }
      }
    })
    const forwarded = await fetch(server.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.9'
      },
      body
    })
    expect(forwarded.status).toBe(403)

    const realIp = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.9' },
      body
    })
    expect(realIp.status).toBe(403)

    const origin = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
      body
    })
    expect(origin.status).toBe(403)

    const client = await connect(server.url)
    const tools = await client.listTools()
    expect(tools.tools).toHaveLength(12)
  })

  it('refuses a Host header that smuggles loopback userinfo', async () => {    const data = directory()
    const wiki = await startFakeWikijs({ siteId, pages: [page()] })
    const dkg = await startFakeDkg()
    servers.push(wiki, dkg)
    const config = loadConfig({ configPath: writeConfig(data, wiki.url, dkg.url) })
    const server = await startMcpHttp(config, { host: '127.0.0.1', port: 0 })
    httpServers.push(server)

    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(
        {
          host: '127.0.0.1',
          port: server.port,
          path: '/',
          method: 'POST',
          headers: { host: '127.0.0.1:80@evil.com', 'content-type': 'application/json' }
        },
        (response) => {
          response.resume()
          resolve(response.statusCode ?? 0)
        }
      )
      request.on('error', reject)
      request.end('{}')
    })
    expect(status).toBe(403)
  })

  it('rejects malformed Host authorities and accepts the bare IPv6 loopback', async () => {
    const data = directory()
    const wiki = await startFakeWikijs({ siteId, pages: [page()] })
    const dkg = await startFakeDkg()
    servers.push(wiki, dkg)
    const config = loadConfig({ configPath: writeConfig(data, wiki.url, dkg.url) })
    const server = await startMcpHttp(config, { host: '127.0.0.1', port: 0 })
    httpServers.push(server)

    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'host-probe', version: '1.0.0' }
      }
    })
    const postWithHost = (host: string, method = 'POST'): Promise<number> =>
      new Promise<number>((resolve, reject) => {
        const request = httpRequest(
          {
            host: '127.0.0.1',
            port: server.port,
            path: '/',
            method,
            headers: { host, 'content-type': 'application/json' }
          },
          (response) => {
            response.resume()
            resolve(response.statusCode ?? 0)
          }
        )
        request.on('error', reject)
        request.end(method === 'POST' ? body : undefined)
      })

    for (const hostile of ['127.0.0.1/evil', '127.0.0.1?evil', '[::1]:1234/evil']) {
      expect(await postWithHost(hostile), hostile).toBe(403)
    }
    // A valid authority reaches the method check; malformed ones never do.
    expect(await postWithHost('[::1]', 'GET')).toBe(405)
    expect(await postWithHost('::1', 'GET')).toBe(405)
  })

  it('refuses MCP startup with a forbidden Wiki token scope', async () => {
    const data = directory()
    const wiki = await startFakeWikijs({
      siteId,
      pages: [page()],
      permissions: ['read:pages', 'pages', 'manage:users']
    })
    const dkg = await startFakeDkg()
    servers.push(wiki, dkg)
    const config = loadConfig({ configPath: writeConfig(data, wiki.url, dkg.url) })

    await expect(startMcpHttp(config, { host: '127.0.0.1', port: 0 })).rejects.toThrow(
      /MCP startup refused/
    )
  })

  it('records an approval hint as a claim, not a verified approval or resulting revision', async () => {
    const data = directory()
    const wiki = await startFakeWikijs({
      siteId,
      pages: [page()],
      permissions: ['read:pages', 'pages', 'approvals']
    })
    const dkg = await startFakeDkg()
    servers.push(wiki, dkg)
    const configPath = writeConfig(data, wiki.url, dkg.url)
    await syncOutbound(configPath)
    const config = loadConfig({ configPath })

    const store = openStore({
      dataDir: config.dataDir,
      filename: workspaceStoreFilename(workspaceId)
    })
    stores.push(store)
    const pageId = (
      store.db.prepare('SELECT global_page_id FROM page_state LIMIT 1').get() as {
        global_page_id: string
      }
    ).global_page_id

    const server = await startMcpHttp(config, { host: '127.0.0.1', port: 0 })
    httpServers.push(server)
    const client = await connect(server.url)

    const proposed = await call(client, 'wiki_propose_edit', {
      pageId,
      markdown: '# v2 approved\n',
      rationale: 'Approval trace test'
    })
    expect(proposed).toMatchObject({ status: 'proposed', untrusted: true })
    const submissionId = proposed.submissionId as string
    expect(submissionId).toBeTruthy()

    const pending = await call(client, 'wiki_get_pending_proposals', { pageId })
    expect((pending.proposals as Array<Record<string, unknown>>)[0]).toMatchObject({
      submissionId,
      status: 'pending'
    })

    wiki.approveSuggestion(submissionId, 'Reviewer Alice')

    const workspace = config.workspaces[0]!
    const policies = policiesOf(config)
    const events: WebhookPayload[] = []
    const handler = createWebhookHandler({
      webhookToken,
      workspaces: config.workspaces,
      storeFor: () => store,
      onEvent: async (payload, target) => {
        events.push(payload)
        const dkgClient = new DkgClient({
          baseUrl: target.dkg.baseUrl,
          token: target.dkg.token
        })
        const identity = await dkgClient.getAgentIdentity()
        await capturePage(
          {
            config,
            workspace: target,
            policies,
            wiki: new WikiJsClient({
              baseUrl: target.wikijs.baseUrl,
              siteId: target.wikijs.siteId,
              token: target.wikijs.token
            }),
            store,
            authorIdentity: identity.agentDid ?? `did:dkg:agent:${identity.agentAddress}`,
            nodeIdentity: identity.peerId ?? identity.agentAddress,
            knownPages: new Map()
          },
          payload.pageId,
          { mode: 'enqueue' }
        )
        await drainOutbox({
          dkg: dkgClient,
          store,
          workspace: target,
          concurrency: 1,
          maxKaBytes: config.maxKaBytes
        })
      }
    })
    const { createServer } = await import('node:http')
    const webhook = createServer((request, response) => void handler(request, response))
    await new Promise<void>((resolve) => webhook.listen(0, '127.0.0.1', () => resolve()))
    const address = webhook.address()
    if (address === null || typeof address === 'string') throw new Error('no webhook port')
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${webhookToken}`,
          'Content-Type': 'application/json',
          'X-Webhook-Delivery': 'approval-1'
        },
        body: JSON.stringify({
          event: 'submission:approve',
          data: { siteId, submissionId, pageId: wikiPageId }
        })
      })
      expect(response.status).toBe(202)
    } finally {
      await new Promise<void>((resolve) => webhook.close(() => resolve()))
    }

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ event: 'submission:approve', pageId: wikiPageId })

    const approved = await call(client, 'wiki_get_pending_proposals', { pageId })
    const row = (approved.proposals as Array<Record<string, unknown>>)[0]!
    expect(row).toMatchObject({
      status: 'approval-claimed',
      approvalVerified: false,
      resultingRevisionId: null
    })

    const proposalRow = store.findProposalBySubmissionId(submissionId)!
    const captured = store
      .listRevisionsByPage(pageId)
      .filter(
        (revision) =>
          revision.acceptance === 'accepted' &&
          revision.revision_id !== proposalRow.revision_id
      )
    expect(captured.length).toBeGreaterThan(0)
    expect(
      store.db
        .prepare(
          `SELECT * FROM audit_log
           WHERE action = 'proposal_approve' AND submission_id = ?`
        )
        .get(submissionId)
    ).toMatchObject({
      submission_id: submissionId,
      revision_id: proposalRow.revision_id,
      outcome: 'approval-claimed'
    })

    // The bridge only wrote a suggestion; approval capture read the page, never PATCHed it.
    expect(
      wiki.requests.filter(
        (entry) =>
          (entry.method === 'PATCH' || entry.method === 'DELETE') &&
          entry.path.includes('/pages/')
      )
    ).toHaveLength(0)

    // Rejections are recorded as claims and never trigger a capture.
    // The cooldown is wall-clock; age the prior submission so the retry is allowed.
    store.db
      .prepare('UPDATE proposal_submission SET created_at = ?')
      .run('2020-01-01T00:00:00.000Z')
    const second = await call(client, 'wiki_propose_edit', {
      pageId,
      markdown: '# v3 rejected\n',
      rationale: 'Reject trace test',
      baseRevisionId: captured.at(-1)!.revision_id
    })
    const secondId = second.submissionId as string
    wiki.rejectSuggestion(secondId)
    const revisionCount = store.listRevisionsByPage(pageId).length
    const rejectHandler = createWebhookHandler({
      webhookToken,
      workspaces: config.workspaces,
      storeFor: () => store,
      onEvent: () => {
        throw new Error('a rejected submission must not capture')
      }
    })
    const rejectServer = createServer((request, response) =>
      void rejectHandler(request, response)
    )
    await new Promise<void>((resolve) => rejectServer.listen(0, '127.0.0.1', () => resolve()))
    const rejectAddress = rejectServer.address()
    if (rejectAddress === null || typeof rejectAddress === 'string') {
      throw new Error('no reject port')
    }
    try {
      const response = await fetch(`http://127.0.0.1:${rejectAddress.port}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${webhookToken}`,
          'Content-Type': 'application/json',
          'X-Webhook-Delivery': 'rejection-1'
        },
        body: JSON.stringify({
          event: 'submission:reject',
          data: { siteId, submissionId: secondId }
        })
      })
      expect(response.status).toBe(202)
    } finally {
      await new Promise<void>((resolve) => rejectServer.close(() => resolve()))
    }
    expect(store.listRevisionsByPage(pageId)).toHaveLength(revisionCount)
    const afterReject = await call(client, 'wiki_get_pending_proposals', { pageId })
    expect(
      (afterReject.proposals as Array<Record<string, unknown>>).find(
        (entry) => entry.submissionId === secondId
      )
    ).toMatchObject({ status: 'rejection-claimed', resultingRevisionId: null })
  })
})
