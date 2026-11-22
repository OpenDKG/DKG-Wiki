import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'
import { parseConfig, type Config } from '../../src/config/index.js'
import { openStore } from '../../src/storage/store.js'
import { workspaceStoreFilename } from '../../src/cli/paths.js'
import { createLogger } from '../../src/logger.js'
import { startService, type ServiceHandle } from '../../src/service/server.js'
import { startFakeWikijs, type FakePage, type FakeServer } from '../helpers/fake-wikijs.js'
import { startFakeDkg, type FakeDkgServer } from '../helpers/fake-dkg.js'

const root = fileURLToPath(new URL('../..', import.meta.url))
const bodySentinel = 'BODY_SENTINEL_SERVICE_DO_NOT_PRINT'
const titleSentinel = 'TITLE_SENTINEL_SERVICE_DO_NOT_PRINT'
const credentialSentinel = 'CREDENTIAL_SENTINEL_SERVICE_DO_NOT_PRINT_1234567890'
const agentAddress = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01'

const services: ServiceHandle[] = []
const wikis: FakeServer[] = []
const dkgs: FakeDkgServer[] = []
const directories: string[] = []

afterEach(async () => {
  for (const service of services.splice(0)) await service.close()
  for (const wiki of wikis.splice(0)) await wiki.close()
  for (const dkg of dkgs.splice(0)) await dkg.close()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'wikijs-dkg-service-'))
  directories.push(directory)
  return directory
}

function uuid(n: number): string {
  return `urn:uuid:${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`
}

function site(n: number): string {
  return `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`
}

interface Spec {
  workspaceId: string
  contextGraphId: string
  namespace: string
  wikiUrl: string
  dkgUrl: string
  siteId: string
  webhookToken?: string
  pollIntervalMs?: number
}

function configFor(dataDir: string, specs: readonly Spec[], extra: Record<string, unknown> = {}): Config {
  const config = parseConfig({
    dataDir,
    ...extra,
    workspaces: specs.map((spec) => ({
      workspaceId: spec.workspaceId,
      contextGraphId: spec.contextGraphId,
      namespaces: [spec.namespace],
      wikijs: {
        baseUrl: spec.wikiUrl,
        siteId: spec.siteId,
        token: credentialSentinel,
        ...(spec.webhookToken === undefined ? {} : { webhookToken: spec.webhookToken })
      },
      dkg: { baseUrl: spec.dkgUrl, token: 'dkg-token' }
    }))
  })
  config.workspaces.forEach((workspace, index) => {
    workspace.pollIntervalMs = specs[index]?.pollIntervalMs ?? 30_000
  })
  return config
}

function page(id: string, path: string, content: string, title = titleSentinel): FakePage {
  return {
    id,
    path,
    locale: 'en',
    title,
    description: '',
    content,
    tags: [],
    publishState: 'published',
    updatedAt: '2026-11-22T10:00:00.000Z'
  }
}

async function start(
  config: Config,
  onCycle?: (summary: { workspaceIds: string[]; ok: boolean; startedAt: string; finishedAt: string; code?: string }) => void
): Promise<ServiceHandle> {
  const service = await startService(config, { port: 0, ...(onCycle === undefined ? {} : { onCycle }) })
  services.push(service)
  return service
}

async function json(url: string): Promise<{ status: number; body: Record<string, unknown>; text: string }> {
  const response = await fetch(url)
  const text = await response.text()
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown>, text }
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('condition not reached')
}

function mutations(server: FakeServer | FakeDkgServer): string[] {
  return server.requests
    .filter(
      (request) =>
        request.method !== 'GET' &&
        !(request.method === 'POST' && request.path === '/api/query')
    )
    .map((request) => `${request.method} ${request.path}`)
}

function pendingOutbox(config: Config, workspaceId: string): void {
  const store = openStore({
    dataDir: config.dataDir,
    filename: workspaceStoreFilename(workspaceId)
  })
  store.enqueueOutbox({
    id: 'pending-before-service',
    idempotency_key: 'pending-before-service',
    context_graph_id: 'docs',
    global_page_id: uuid(9),
    kind: 'revision',
    payload_json: '{}',
    state: 'pending',
    attempts: 0,
    next_attempt_at: null,
    recovery_job_id: null,
    last_error: null,
    created_at: '2026-11-22T10:00:00.000Z',
    updated_at: '2026-11-22T10:00:00.000Z'
  })
  store.close()
}

function outboxStates(config: Config, workspaceId: string): Record<string, number> {
  const store = openStore({
    dataDir: config.dataDir,
    filename: workspaceStoreFilename(workspaceId)
  })
  const states = store.countOutboxByState()
  store.close()
  return states
}

describe('service runtime (fake Wiki.js + DKG)', () => {
  it('starts in planning, keeps a pending outbox untouched and exposes counts-only status', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({
      siteId: site(1),
      pages: [page('11111111-1111-4111-8111-111111111111', 'docs/onboarding', `# ${bodySentinel}\n`)]
    })
    const dkg = await startFakeDkg()
    wikis.push(wiki)
    dkgs.push(dkg)
    const config = configFor(directory, [
      {
        workspaceId: uuid(1),
        contextGraphId: 'docs',
        namespace: '/docs',
        wikiUrl: wiki.url,
        dkgUrl: dkg.url,
        siteId: site(1)
      }
    ])
    pendingOutbox(config, uuid(1))
    const logs: string[] = []
    const service = await startService(config, {
      port: 0,
      // An explicit live option cannot override config.dryRun: true.
      dryRun: false,
      logger: createLogger({ level: 'info', destination: { write: (line) => logs.push(line) } })
    })
    services.push(service)

    await until(async () => (await json(`${service.url}/readyz`)).status === 200)
    const health = await json(`${service.url}/healthz`)
    expect(health.status).toBe(200)
    const ready = await json(`${service.url}/readyz`)
    expect(ready.body).toMatchObject({ ready: true, plannerOnly: true })
    const status = await json(`${service.url}/status`)
    expect(status.body).toMatchObject({
      state: 'ready',
      mode: 'shared',
      inboundMode: 'proposals-only',
      effectiveDryRun: true,
      plannerOnly: true
    })
    const workspaces = status.body.workspaces as Array<Record<string, unknown>>
    expect(workspaces[0]).toMatchObject({ contextGraphId: 'docs', outboxPending: 1 })
    expect(status.text).not.toContain(bodySentinel)
    expect(status.text).not.toContain(titleSentinel)
    expect(status.text).not.toContain(credentialSentinel)
    expect(logs.join('')).not.toContain(bodySentinel)
    expect(logs.join('')).not.toContain(credentialSentinel)

    expect(mutations(wiki)).toEqual([])
    expect(mutations(dkg)).toEqual([])
    const store = openStore({
      dataDir: config.dataDir,
      filename: workspaceStoreFilename(uuid(1))
    })
    expect(store.countOutboxByState()).toMatchObject({ pending: 1 })
    store.close()

    const disabled = await fetch(`${service.url}/webhook`, {
      method: 'POST',
      headers: { Authorization: 'Bearer any-token-123456' },
      body: '{}'
    })
    expect(disabled.status).toBe(404)
  })

  it('runs one explicit live cycle and then repeats as a no-op', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({
      siteId: site(2),
      pages: [page('22222222-2222-4222-8222-222222222222', 'live/one', '# live\n')]
    })
    const dkg = await startFakeDkg()
    wikis.push(wiki)
    dkgs.push(dkg)
    const config = configFor(
      directory,
      [
        {
          workspaceId: uuid(2),
          contextGraphId: 'docs',
          namespace: '/live',
          wikiUrl: wiki.url,
          dkgUrl: dkg.url,
          siteId: site(2),
          pollIntervalMs: 30
        }
      ],
      { dryRun: false }
    )
    const cycles: string[][] = []
    const service = await start(config, (summary) => cycles.push(summary.workspaceIds))
    await until(() => cycles.length >= 2)
    expect(dkg.state.kas.size).toBeGreaterThan(0)
    const kas = dkg.state.kas.size
    wiki.requests.length = 0
    dkg.requests.length = 0
    await until(() => cycles.length >= 3)
    expect(wiki.requests.filter((request) => request.method !== 'GET')).toEqual([])
    expect(mutations(dkg)).toEqual([])
    expect(dkg.state.kas.size).toBe(kas)
    const ready = await json(`${service.url}/readyz`)
    expect(ready.status).toBe(200)
    expect(ready.body.plannerOnly).toBe(false)
    expect(service.url).toBeTruthy()
  })

  it('honours per-workspace intervals without overlapping cycles', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({
      siteId: site(3),
      pages: [
        page('33333333-3333-4333-8333-333333333333', 'a/one', '# a\n'),
        page('44444444-4444-4444-8444-444444444444', 'b/one', '# b\n')
      ]
    })
    const dkg = await startFakeDkg({
      participants: { a: [agentAddress], b: [agentAddress] }
    })
    wikis.push(wiki)
    dkgs.push(dkg)
    const config = configFor(directory, [
      {
        workspaceId: uuid(3),
        contextGraphId: 'a',
        namespace: '/a',
        wikiUrl: wiki.url,
        dkgUrl: dkg.url,
        siteId: site(3),
        pollIntervalMs: 30
      },
      {
        workspaceId: uuid(4),
        contextGraphId: 'b',
        namespace: '/b',
        wikiUrl: wiki.url,
        dkgUrl: dkg.url,
        siteId: site(3),
        pollIntervalMs: 120
      }
    ])
    const cycles: Array<{ workspaceIds: string[]; startedAt: string; finishedAt: string }> = []
    await start(config, (summary) => cycles.push(summary))
    await until(() => cycles.length >= 8)
    const a = cycles.filter((cycle) => cycle.workspaceIds.includes(uuid(3))).length
    const b = cycles.filter((cycle) => cycle.workspaceIds.includes(uuid(4))).length
    expect(a).toBeGreaterThan(b)
    for (let index = 1; index < cycles.length; index += 1) {
      expect(Date.parse(cycles[index]!.startedAt)).toBeGreaterThanOrEqual(
        Date.parse(cycles[index - 1]!.finishedAt)
      )
    }
  })

  it('scopes each webhook token to its own workspaces and coalesces bursts', async () => {
    const directory = temporaryDirectory()
    const wikiA = await startFakeWikijs({
      siteId: site(5),
      pages: [page('55555555-5555-4555-8555-555555555555', 'a/one', '# a\n')]
    })
    const wikiB = await startFakeWikijs({
      siteId: site(6),
      pages: [page('66666666-6666-4666-8666-666666666666', 'b/one', '# b\n')]
    })
    const dkg = await startFakeDkg({ participants: { a: [agentAddress], b: [agentAddress] } })
    wikis.push(wikiA, wikiB)
    dkgs.push(dkg)
    const tokenA = 'webhook-token-aaaaaaaaaaaaaaaa'
    const tokenB = 'webhook-token-bbbbbbbbbbbbbbbb'
    const config = configFor(directory, [
      {
        workspaceId: uuid(5),
        contextGraphId: 'a',
        namespace: '/a',
        wikiUrl: wikiA.url,
        dkgUrl: dkg.url,
        siteId: site(5),
        webhookToken: tokenA,
        pollIntervalMs: 60_000
      },
      {
        workspaceId: uuid(6),
        contextGraphId: 'b',
        namespace: '/b',
        wikiUrl: wikiB.url,
        dkgUrl: dkg.url,
        siteId: site(6),
        webhookToken: tokenB,
        pollIntervalMs: 60_000
      }
    ])
    const cycles: string[][] = []
    const service = await start(config, (summary) => cycles.push(summary.workspaceIds))
    await until(() => cycles.length >= 1)
    const baseline = cycles.length

    const post = (token: string, siteId: string, pageId: string, delivery: string): Promise<Response> =>
      fetch(`${service.url}/webhook`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'X-Webhook-Delivery': delivery
        },
        body: JSON.stringify({ event: 'page:edit', siteId, pageId })
      })

    const forgedSite = await post(tokenA, site(6), '66666666-6666-4666-8666-666666666666', 'forged-site')
    expect(forgedSite.status).toBe(200)
    expect(await forgedSite.json()).toMatchObject({ duplicate: true, triggered: 0 })
    const forgedToken = await post('wrong-token-1234567890', site(5), '55555555-5555-4555-8555-555555555555', 'forged-token')
    expect(forgedToken.status).toBe(401)

    const accepted = await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        post(tokenA, site(5), '55555555-5555-4555-8555-555555555555', `burst-${index}`)
      )
    )
    expect(accepted.every((response) => response.status === 202 || response.status === 200)).toBe(true)
    await until(() => cycles.length > baseline)
    await new Promise((resolve) => setTimeout(resolve, 150))
    const afterBurst = cycles.slice(baseline)
    // 25 deliveries collapse into a handful of cycles; one active cycle plus one
    // pending wakeup is the design, and transport jitter may add a wave.
    expect(afterBurst.length).toBeLessThanOrEqual(4)
    expect(afterBurst.every((ids) => ids.length === 1 && ids[0] === uuid(5))).toBe(true)
    expect(afterBurst.some((ids) => ids.includes(uuid(6)))).toBe(false)
  })

  it('goes degraded on a membership outage, recovers, and stops on revocation', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({
      siteId: site(7),
      pages: [page('77777777-7777-4777-8777-777777777777', 'docs/one', `# ${bodySentinel}\n`)]
    })
    const participants: Record<string, string[]> = { docs: [agentAddress] }
    const dkg = await startFakeDkg({ participants, agentAddress })
    wikis.push(wiki)
    dkgs.push(dkg)
    const config = configFor(
      directory,
      [
        {
          workspaceId: uuid(7),
          contextGraphId: 'docs',
          namespace: '/docs',
          wikiUrl: wiki.url,
          dkgUrl: dkg.url,
          siteId: site(7),
          pollIntervalMs: 30
        }
      ],
      { dryRun: false }
    )
    dkg.state.participantsUnavailable = true
    const logs: string[] = []
    const service = await startService(config, {
      port: 0,
      logger: createLogger({ level: 'info', destination: { write: (line) => logs.push(line) } })
    })
    services.push(service)

    await until(async () => {
      const status = await json(`${service.url}/status`)
      return (status.body.lastCycle as { code?: string } | undefined)?.code === 'MEMBERSHIP_UNAVAILABLE'
    })
    const degraded = await json(`${service.url}/status`)
    expect(degraded.body).toMatchObject({ state: 'degraded' })
    expect((await json(`${service.url}/readyz`)).status).toBe(503)
    expect((degraded.body.lastCycle as { code: string }).code).toBe('MEMBERSHIP_UNAVAILABLE')
    expect(mutations(wiki)).toEqual([])
    expect(dkg.state.shareCalls).toBe(0)

    dkg.state.participantsUnavailable = false
    await until(async () => (await json(`${service.url}/readyz`)).status === 200)
    await until(() => dkg.state.shareCalls > 0)
    const shares = dkg.state.shareCalls

    participants.docs = []
    wiki.pages[0]!.content = '# changed while revoked\n'
    wiki.pages[0]!.updatedAt = '2026-11-22T11:00:00.000Z'
    await until(async () => {
      const status = await json(`${service.url}/status`)
      return (status.body.lastCycle as { code?: string } | undefined)?.code === 'NOT_A_MEMBER'
    })
    expect(dkg.state.shareCalls).toBe(shares)

    participants.docs = [agentAddress]
    await until(() => dkg.state.shareCalls > shares)
    expect(logs.join('')).not.toContain(bodySentinel)
    expect(logs.join('')).not.toContain(credentialSentinel)
  })

  it('fails closed on unauthenticated or forbidden Wiki tokens before queued or live writes', async () => {
    const directory = temporaryDirectory()
    const permissions = ['read:pages', 'pages']
    const siteA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const wsA = `urn:uuid:${siteA}`
    const wiki = await startFakeWikijs({
      siteId: siteA,
      pages: [page('11111111-1111-4111-8111-111111111111', 'docs/one', '# auth\n')],
      permissions,
      authenticated: false
    })
    const dkg = await startFakeDkg({ participants: { docs: [agentAddress] }, agentAddress })
    wikis.push(wiki)
    dkgs.push(dkg)
    const config = configFor(
      directory,
      [
        {
          workspaceId: wsA,
          contextGraphId: 'docs',
          namespace: '/docs',
          wikiUrl: wiki.url,
          dkgUrl: dkg.url,
          siteId: siteA,
          pollIntervalMs: 30
        }
      ],
      { dryRun: false }
    )
    pendingOutbox(config, wsA)
    const service = await start(config)

    await until(async () => {
      const status = await json(`${service.url}/status`)
      return (status.body.lastCycle as { code?: string } | undefined)?.code === 'TOKEN_UNAUTHENTICATED'
    })
    expect((await json(`${service.url}/readyz`)).status).toBe(503)
    expect(dkg.state.shareCalls).toBe(0)
    expect(mutations(wiki)).toEqual([])
    expect(outboxStates(config, wsA)).toMatchObject({ pending: 1 })

    permissions.push('manage:pages')
    wiki.setAuthenticated(true)
    await until(async () => {
      const status = await json(`${service.url}/status`)
      return (status.body.lastCycle as { code?: string } | undefined)?.code === 'FORBIDDEN_SCOPE'
    })
    expect((await json(`${service.url}/readyz`)).status).toBe(503)
    expect(dkg.state.shareCalls).toBe(0)
    expect(outboxStates(config, wsA)).toMatchObject({ pending: 1 })

    // The synthetic row would fail its own drain; drop it so recovery proves readiness.
    const store = openStore({
      dataDir: config.dataDir,
      filename: workspaceStoreFilename(wsA)
    })
    store.db.prepare('DELETE FROM outbox').run()
    store.close()
    permissions.splice(permissions.indexOf('manage:pages'), 1)
    await until(async () => (await json(`${service.url}/readyz`)).status === 200)
    await until(() => dkg.state.shareCalls > 0)
  })

  it('treats a 401 bootstrap as an unauthenticated token and recovers', async () => {
    const directory = temporaryDirectory()
    const siteA = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const wiki = await startFakeWikijs({
      siteId: siteA,
      pages: [page('33333333-3333-4333-8333-333333333333', 'docs/one', '# 401\n')],
      bootstrapStatus: 401
    })
    const dkg = await startFakeDkg({ participants: { docs: [agentAddress] }, agentAddress })
    wikis.push(wiki)
    dkgs.push(dkg)
    const config = configFor(
      directory,
      [
        {
          workspaceId: `urn:uuid:${siteA}`,
          contextGraphId: 'docs',
          namespace: '/docs',
          wikiUrl: wiki.url,
          dkgUrl: dkg.url,
          siteId: siteA,
          pollIntervalMs: 30
        }
      ],
      { dryRun: false }
    )
    const service = await start(config)

    await until(async () => {
      const status = await json(`${service.url}/status`)
      return (status.body.lastCycle as { code?: string } | undefined)?.code === 'TOKEN_UNAUTHENTICATED'
    })
    expect((await json(`${service.url}/readyz`)).status).toBe(503)
    expect(dkg.state.shareCalls).toBe(0)
    expect(mutations(wiki)).toEqual([])

    wiki.setBootstrapStatus(undefined)
    await until(async () => (await json(`${service.url}/readyz`)).status === 200)
    await until(() => dkg.state.shareCalls > 0)
  })

  it('admits a curator/open graph with empty allowedAgents when callerInvolved is true', async () => {
    const directory = temporaryDirectory()
    const siteA = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const wiki = await startFakeWikijs({
      siteId: siteA,
      pages: [page('44444444-4444-4444-8444-444444444444', 'docs/open', '# Open CG\n')]
    })
    const dkg = await startFakeDkg({
      agentAddress,
      participants: { docs: [] },
      graphs: [{ id: 'docs', name: 'Documentation', subscribed: true, callerInvolved: true }]
    })
    wikis.push(wiki)
    dkgs.push(dkg)
    const config = configFor(
      directory,
      [
        {
          workspaceId: `urn:uuid:${siteA}`,
          contextGraphId: 'docs',
          namespace: '/docs',
          wikiUrl: wiki.url,
          dkgUrl: dkg.url,
          siteId: siteA,
          pollIntervalMs: 30
        }
      ],
      { dryRun: false }
    )
    const service = await start(config)

    await until(async () => (await json(`${service.url}/readyz`)).status === 200)
    await until(() => dkg.state.shareCalls > 0)
  })

  it('keeps readiness degraded across multi-workspace cycles until failed workspaces recover', async () => {
    const directory = temporaryDirectory()
    const siteA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const siteB = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const wikiA = await startFakeWikijs({
      siteId: siteA,
      pages: [page('11111111-1111-4111-8111-111111111111', 'docs/a', '# a\n')]
    })
    const wikiB = await startFakeWikijs({
      siteId: siteB,
      pages: [page('22222222-2222-4222-8222-222222222222', 'handbook/b', '# b\n')]
    })
    const participants: Record<string, string[]> = { docs: [agentAddress], handbook: [] }
    const dkg = await startFakeDkg({ participants, agentAddress })
    wikis.push(wikiA, wikiB)
    dkgs.push(dkg)
    const config = configFor(
      directory,
      [
        {
          workspaceId: `urn:uuid:${siteA}`,
          contextGraphId: 'docs',
          namespace: '/docs',
          wikiUrl: wikiA.url,
          dkgUrl: dkg.url,
          siteId: siteA,
          pollIntervalMs: 30
        },
        {
          workspaceId: `urn:uuid:${siteB}`,
          contextGraphId: 'handbook',
          namespace: '/handbook',
          wikiUrl: wikiB.url,
          dkgUrl: dkg.url,
          siteId: siteB,
          pollIntervalMs: 5_000
        }
      ],
      { dryRun: false }
    )
    const cycles: string[][] = []
    const service = await start(config, (summary) => cycles.push(summary.workspaceIds))
    await until(() => cycles.length >= 3)
    expect((await json(`${service.url}/readyz`)).status).toBe(503)
    expect((await json(`${service.url}/status`)).body.state).toBe('degraded')
  })

  it('rejects proxy headers, non-loopback Origin and malformed Host on service endpoints', async () => {
    const directory = temporaryDirectory()
    const siteA = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const wiki = await startFakeWikijs({ siteId: siteA, pages: [] })
    const dkg = await startFakeDkg()
    wikis.push(wiki)
    dkgs.push(dkg)
    const webhookToken = 'service-loopback-webhook-token'
    const config = configFor(directory, [
      {
        workspaceId: `urn:uuid:${siteA}`,
        contextGraphId: 'docs',
        namespace: '/docs',
        wikiUrl: wiki.url,
        dkgUrl: dkg.url,
        siteId: siteA,
        webhookToken
      }
    ])
    const service = await start(config)

    const forwarded = await rawHttp(service.url, 'GET', '/status', {
      'X-Forwarded-For': '203.0.113.10'
    })
    expect(forwarded).toBe(403)
    const evilOrigin = await rawHttp(service.url, 'POST', '/webhook', {
      Authorization: `Bearer ${webhookToken}`,
      Origin: 'http://evil.example'
    })
    expect(evilOrigin).toBe(403)
    const evilHost = await rawHttp(service.url, 'GET', '/status', {
      Host: '127.0.0.1:80@evil.com'
    })
    expect(evilHost).toBe(403)
  })

  it('closes twice while an issued share finishes, then stops', async () => {
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({
      siteId: site(8),
      pages: [page('88888888-8888-4888-8888-888888888888', 'docs/one', '# close\n')]
    })
    let releaseShare!: () => void
    const shareGate = new Promise<void>((resolve) => {
      releaseShare = resolve
    })
    let shareStarted!: () => void
    const started = new Promise<void>((resolve) => {
      shareStarted = resolve
    })
    let held = false
    const dkg = await startFakeDkg({
      beforeRequest: async ({ path }) => {
        if (!held && path.endsWith('/swm/share')) {
          held = true
          shareStarted()
          await shareGate
        }
      }
    })
    wikis.push(wiki)
    dkgs.push(dkg)
    const config = configFor(
      directory,
      [
        {
          workspaceId: uuid(8),
          contextGraphId: 'docs',
          namespace: '/docs',
          wikiUrl: wiki.url,
          dkgUrl: dkg.url,
          siteId: site(8),
          pollIntervalMs: 30
        }
      ],
      { dryRun: false }
    )
    const service = await start(config)
    await started
    const first = service.close()
    expect(service.close()).toBe(first)
    releaseShare()
    await first
    expect(dkg.state.shareCalls).toBeGreaterThan(0)
    const requests = dkg.requests.length
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(dkg.requests.length).toBe(requests)
    await expect(fetch(`${service.url}/healthz`)).rejects.toThrow()
  }, 20_000)

  it('exits cleanly on SIGTERM with the durable queue intact', async () => {
    ensureBuilt()
    const directory = temporaryDirectory()
    const wiki = await startFakeWikijs({
      siteId: site(9),
      pages: [page('99999999-9999-4999-8999-999999999999', 'docs/one', '# child\n')]
    })
    const dkg = await startFakeDkg()
    wikis.push(wiki)
    dkgs.push(dkg)
    const config = configFor(directory, [
      {
        workspaceId: uuid(9),
        contextGraphId: 'docs',
        namespace: '/docs',
        wikiUrl: wiki.url,
        dkgUrl: dkg.url,
        siteId: site(9),
        pollIntervalMs: 30
      }
    ])
    pendingOutbox(config, uuid(9))
    const configPath = join(directory, 'wikijs-dkg.config.json')
    // The child revalidates the file, so it must use schema-valid intervals.
    const fileConfig = {
      ...config,
      workspaces: config.workspaces.map((workspace) => ({ ...workspace, pollIntervalMs: 5_000 }))
    }
    writeFileSync(configPath, `${JSON.stringify(fileConfig, null, 2)}\n`, { mode: 0o600 })

    await runChild(configPath)
    await runChild(configPath)

    const store = openStore({
      dataDir: config.dataDir,
      filename: workspaceStoreFilename(uuid(9))
    })
    expect(store.countOutboxByState()).toMatchObject({ pending: 1 })
    store.close()
  }, 30_000)
})

async function runChild(configPath: string): Promise<void> {
  const child = spawn(
    process.execPath,
    [join(root, 'dist/cli/index.js'), 'serve', '--config', configPath, '--port', '0'],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }
  )
  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8')
  })
  await waitForListening(child)
  child.kill('SIGTERM')
  const [code, signal] = (await once(child, 'exit')) as [number | null, string | null]
  expect(code, `signal=${signal} stderr=${stderr}`).toBe(0)
}

function waitForListening(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`child did not listen: ${output}`))
    }, 5_000)
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8')
      if (output.includes('wikijs-dkg serve listening on')) {
        clearTimeout(timer)
        resolve()
      }
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`child exited before listening (${code}): ${output}`))
    })
  })
}

let built = false

function ensureBuilt(): void {
  if (built) return
  const entry = join(root, 'dist/cli/index.js')
  const newestSource = newestMtime(join(root, 'src'))
  const entryMtime = existsSync(entry) ? statSync(entry).mtimeMs : 0
  if (entryMtime < newestSource) {
    execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'], {
      cwd: root,
      stdio: 'ignore'
    })
  }
  built = true
}

function newestMtime(directory: string): number {
  let newest = 0
  for (const name of readdirSync(directory)) {
    const path = join(directory, name)
    const stat = statSync(path)
    if (stat.isDirectory()) newest = Math.max(newest, newestMtime(path))
    else newest = Math.max(newest, stat.mtimeMs)
  }
  return newest
}

function rawHttp(
  baseUrl: string,
  method: 'GET' | 'POST',
  path: string,
  headers: Record<string, string>
): Promise<number> {
  const url = new URL(baseUrl)
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path,
        method,
        headers
      },
      (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode ?? 0))
      }
    )
    req.on('error', reject)
    req.end(method === 'POST' ? '{}' : undefined)
  })
}
