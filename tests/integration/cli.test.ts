import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { parseConfig } from '../../src/config/index.js'
import { openStore } from '../../src/storage/store.js'
import { workspaceStoreFilename } from '../../src/cli/paths.js'
import { runCli } from '../../src/cli/index.js'
import { startFakeWikijs, type FakePage, type FakeServer } from '../helpers/fake-wikijs.js'
import { startFakeDkg, type FakeDkgServer } from '../helpers/fake-dkg.js'
import { foreignAuthor, seedRevision } from '../helpers/revisions.js'

const siteId = '0f8fad5b-d9cb-469f-a165-70867728950e'
const workspaceId = 'urn:uuid:44444444-4444-4444-8444-444444444444'
const token = 'x'.repeat(40)
const bodySentinel = 'BODY_SENTINEL_DO_NOT_PRINT'
const credentialSentinel = 'CREDENTIAL_SENTINEL_DO_NOT_PRINT_1234567890'
const webhookSentinel = 'WEBHOOK_CREDENTIAL_SENTINEL_DO_NOT_PRINT_1234567890'
const initTokenEnv = 'TEST_WIKIJS_TOKEN'
const initDkgTokenEnv = 'TEST_DKG_TOKEN'
const initWebhookTokenEnv = 'TEST_WIKIJS_WEBHOOK_TOKEN'
const initWebhookMissingEnv = 'TEST_WIKIJS_WEBHOOK_MISSING'
const initWebhookEmptyEnv = 'TEST_WIKIJS_WEBHOOK_EMPTY'
const initWebhookShortEnv = 'TEST_WIKIJS_WEBHOOK_SHORT'

const pages: FakePage[] = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    path: 'docs/onboarding',
    locale: 'en',
    title: 'Onboarding',
    description: 'How to start',
    content: `# Onboarding\n\n${bodySentinel}\n`,
    tags: ['docs'],
    publishState: 'published',
    updatedAt: '2026-11-21T10:04:05.000Z'
  },
  {
    id: '22222222-2222-4222-8222-222222222222',
    path: 'docs/private/keys',
    locale: 'en',
    title: 'Keys',
    description: 'Excluded',
    content: '# Keys\n',
    tags: [],
    publishState: 'published',
    updatedAt: '2026-11-21T10:03:00.000Z'
  },
  {
    id: '33333333-3333-4333-8333-333333333333',
    path: 'hr/salaries',
    locale: 'en',
    title: 'Salaries',
    description: 'Outside the allowlist',
    content: '# Salaries\n',
    tags: [],
    publishState: 'published',
    updatedAt: '2026-11-21T10:02:00.000Z'
  }
]

let wiki: FakeServer
let dkg: FakeDkgServer
const directories: string[] = []

beforeAll(async () => {
  wiki = await startFakeWikijs({ siteId, pages })
  dkg = await startFakeDkg()
})

afterAll(async () => {
  await wiki.close()
  await dkg.close()
})

afterEach(() => {
  delete process.env[initTokenEnv]
  delete process.env[initDkgTokenEnv]
  delete process.env[initWebhookTokenEnv]
  delete process.env[initWebhookMissingEnv]
  delete process.env[initWebhookEmptyEnv]
  delete process.env[initWebhookShortEnv]
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'wikijs-dkg-integration-'))
  directories.push(directory)
  return directory
}

async function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const code = await runCli(args, { out: (line) => out.push(line), err: (line) => err.push(line) })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

function writeJsonConfig(directory: string, config: unknown): string {
  const path = join(directory, 'wikijs-dkg.config.json')
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  chmodSync(path, 0o600)
  return path
}

function writeConfig(directory: string): string {
  return writeJsonConfig(directory, {
    dataDir: join(directory, 'data'),
    // Live tests opt in explicitly; planning remains the default.
    dryRun: false,
    workspaces: [
      {
        workspaceId,
        contextGraphId: 'docs',
        namespaces: ['/docs'],
        excludePaths: ['/docs/private'],
        wikijs: { baseUrl: wiki.url, siteId, token },
        dkg: { baseUrl: dkg.url, token: 'dkg-token' }
      }
    ]
  })
}

function fakePage(overrides: Partial<FakePage> & Pick<FakePage, 'id' | 'path'>): FakePage {
  return {
    locale: 'en',
    title: overrides.path,
    description: '',
    content: `# ${overrides.path}\n`,
    tags: [],
    publishState: 'published',
    updatedAt: '2026-11-21T10:00:00.000Z',
    ...overrides
  }
}

function forbiddenDkgRequests(): string[] {
  return dkg.requests
    .filter((request) =>
      ['vm/publish', 'wm/import-file', '/graphql', 'import-artifact'].some((needle) =>
        request.path.includes(needle)
      )
    )
    .map((request) => `${request.method} ${request.path}`)
}

function dkgMutations(server: FakeDkgServer): string[] {
  return server.requests
    .filter(
      (request) =>
        request.method !== 'GET' &&
        !(request.method === 'POST' && request.path === '/api/query')
    )
    .map((request) => `${request.method} ${request.path}`)
}

function wikiMutations(server: FakeServer): string[] {
  return server.requests
    .filter((request) => request.method !== 'GET')
    .map((request) => `${request.method} ${request.path}`)
}

describe('CLI integration against fake Wiki.js and DKG', () => {
  it('ships an example configuration that validates as Mode A', () => {
    const raw = JSON.parse(
      readFileSync(new URL('../../wikijs-dkg.config.example.json', import.meta.url), 'utf8')
    ) as unknown
    const config = parseConfig(raw, {
      WIKIJS_TOKEN: 'x'.repeat(40),
      DKG_TOKEN: 'dkg-token'
    })
    expect(config.mode).toBe('shared')
    expect(config.inbound.mode).toBe('proposals-only')
    expect(config.inbound.automaticPublishing).toBe(false)
    expect(config.write).toEqual({ enabled: false, paths: [], requireApprovalRules: true })
    expect(config.proposals.routeInbound).toBe(true)
    expect(config.dryRun).toBe(true)
  })

  it('init writes an owner-only config with credential references and registers the workspace', async () => {
    const directory = temporaryDirectory()
    const configPath = join(directory, 'wikijs-dkg.config.json')
    process.env[initTokenEnv] = token
    process.env[initDkgTokenEnv] = 'dkg-token'
    process.env[initWebhookTokenEnv] = webhookSentinel
    const result = await cli([
      'init',
      '--config',
      configPath,
      '--wikijs-url',
      wiki.url,
      '--site-id',
      siteId,
      '--token-env',
      initTokenEnv,
      '--dkg-url',
      dkg.url,
      '--dkg-token-env',
      initDkgTokenEnv,
      '--webhook-token-env',
      initWebhookTokenEnv,
      '--context-graph',
      'docs',
      '--namespace',
      '/docs',
      '--exclude',
      '/docs/private',
      '--workspace-id',
      workspaceId,
      '--data-dir',
      join(directory, 'data'),
      '--json'
    ])

    expect(result.err).toBe('')
    expect(result.code).toBe(0)
    const report = JSON.parse(result.out) as {
      created: boolean
      mode: string
      inboundMode: string
      workspace: { workspaceId: string; namespaces: string[] }
      credentialEnv: { wikijsToken: string; dkgToken: string; wikijsWebhookToken: string }
    }
    expect(report).toMatchObject({
      created: true,
      mode: 'shared',
      inboundMode: 'proposals-only',
      workspace: { workspaceId, namespaces: ['/docs'] },
      credentialEnv: {
        wikijsToken: initTokenEnv,
        dkgToken: initDkgTokenEnv,
        wikijsWebhookToken: initWebhookTokenEnv
      }
    })
    expect(result.out).not.toContain(token)
    expect(result.out).not.toContain(webhookSentinel)

    expect(statSync(configPath).mode & 0o777).toBe(0o600)
    const written = readFileSync(configPath, 'utf8')
    expect(written).not.toContain(token)
    expect(written).not.toContain('dkg-token')
    expect(written).not.toContain(webhookSentinel)
    expect(written).toContain(initTokenEnv)
    expect(written).toContain(initWebhookTokenEnv)
    const config = parseConfig(JSON.parse(written), process.env)
    expect(config.dataDir).toBe(join(directory, 'data'))
    expect(config.workspaces[0]!.wikijs.token).toBe(token)
    expect(config.workspaces[0]!.wikijs.webhookToken).toBe(webhookSentinel)
    expect(config.workspaces[0]!.dkg.token).toBe('dkg-token')
    expect(config.workspaces[0]!.excludePaths).toEqual(['/docs/private'])
    expect(config.dryRun).toBe(true)

    // --mode reaches the written configuration and validates.
    const federatedPath = join(directory, 'federated.config.json')
    const federated = await cli([
      'init',
      '--config',
      federatedPath,
      '--wikijs-url',
      wiki.url,
      '--site-id',
      siteId,
      '--token-env',
      initTokenEnv,
      '--dkg-url',
      dkg.url,
      '--dkg-token-env',
      initDkgTokenEnv,
      '--context-graph',
      'docs',
      '--namespace',
      '/docs',
      '--workspace-id',
      workspaceId,
      '--data-dir',
      join(directory, 'data'),
      '--mode',
      'federated',
      '--json'
    ])
    expect(federated.code).toBe(0)
    expect(parseConfig(JSON.parse(readFileSync(federatedPath, 'utf8')), process.env).mode).toBe(
      'federated'
    )

    const dbFile = join(directory, 'data', `${workspaceId.replace('urn:uuid:', '')}.sqlite`)
    expect(existsSync(dbFile)).toBe(true)
    expect(forbiddenDkgRequests()).toEqual([])
    expect(
      dkg.requests.every(
        (request) => request.method === 'GET' || (request.method === 'POST' && request.path === '/api/query')
      )
    ).toBe(true)
  })

  it('refuses an unusable webhook reference before clients, network or file writes', async () => {
    const directory = temporaryDirectory()
    const shortSentinel = 'SHORT_SENTINEL'
    const cases: Array<{
      name: string
      ref: string
      value?: string
      error: RegExp
      secrets: string[]
    }> = [
      {
        name: 'absent',
        ref: initWebhookMissingEnv,
        error: /TEST_WIKIJS_WEBHOOK_MISSING is not set or empty/,
        secrets: []
      },
      {
        name: 'empty',
        ref: initWebhookEmptyEnv,
        value: '',
        error: /TEST_WIKIJS_WEBHOOK_EMPTY is not set or empty/,
        secrets: []
      },
      {
        name: 'short',
        ref: initWebhookShortEnv,
        value: shortSentinel,
        error: /webhookToken/,
        secrets: [shortSentinel]
      },
      {
        name: 'malformed',
        ref: 'NOT-A-WEBHOOK-VARIABLE',
        error: /environment variable name/,
        secrets: []
      }
    ]

    for (const entry of cases) {
      const configPath = join(directory, `${entry.name}.config.json`)
      if (entry.value === undefined) delete process.env[entry.ref]
      else process.env[entry.ref] = entry.value
      wiki.requests.length = 0
      dkg.requests.length = 0
      const result = await cli([
        'init',
        '--config',
        configPath,
        '--wikijs-url',
        wiki.url,
        '--site-id',
        siteId,
        '--token',
        token,
        '--dkg-url',
        dkg.url,
        '--dkg-token',
        'dkg-token',
        '--webhook-token-env',
        entry.ref,
        '--context-graph',
        'docs',
        '--namespace',
        '/docs',
        '--workspace-id',
        workspaceId,
        '--data-dir',
        join(directory, 'data')
      ])
      expect(result.code, entry.name).toBe(1)
      expect(result.err, entry.name).toMatch(entry.error)
      for (const secret of entry.secrets) expect(result.err).not.toContain(secret)
      expect(wiki.requests, entry.name).toHaveLength(0)
      expect(dkg.requests, entry.name).toHaveLength(0)
      expect(existsSync(configPath), entry.name).toBe(false)
    }
  })

  it('init accepts legacy literal tokens for one check but persists references only', async () => {
    const directory = temporaryDirectory()
    const configPath = join(directory, 'legacy.config.json')
    const dkgSentinel = 'DKG_CREDENTIAL_SENTINEL_DO_NOT_PRINT_1234567890'
    const result = await cli([
      'init',
      '--config',
      configPath,
      '--wikijs-url',
      wiki.url,
      '--site-id',
      siteId,
      '--token',
      credentialSentinel,
      '--dkg-url',
      dkg.url,
      '--dkg-token',
      dkgSentinel,
      '--context-graph',
      'docs',
      '--namespace',
      '/docs',
      '--workspace-id',
      workspaceId,
      '--data-dir',
      join(directory, 'data')
    ])

    expect(result.err).toBe('')
    expect(result.code).toBe(0)
    expect(result.out).not.toContain(credentialSentinel)
    expect(result.out).not.toContain(dkgSentinel)
    expect(result.out).toContain('WIKIJS_TOKEN')
    expect(result.out).toContain('DKG_TOKEN')
    expect(result.out).toContain('not written')

    const written = readFileSync(configPath, 'utf8')
    expect(written).not.toContain(credentialSentinel)
    expect(written).not.toContain(dkgSentinel)
    const raw = JSON.parse(written) as {
      dryRun: boolean
      workspaces: Array<{
        wikijs: {
          token?: string
          tokenEnv?: string
          webhookToken?: string
          webhookTokenEnv?: string
        }
        dkg: { token?: string; tokenEnv?: string }
      }>
    }
    expect(raw.dryRun).toBe(true)
    expect(raw.workspaces[0]!.wikijs).toMatchObject({ tokenEnv: 'WIKIJS_TOKEN' })
    expect(raw.workspaces[0]!.dkg).toMatchObject({ tokenEnv: 'DKG_TOKEN' })
    expect(raw.workspaces[0]!.wikijs.token).toBeUndefined()
    expect(raw.workspaces[0]!.wikijs.webhookToken).toBeUndefined()
    expect(raw.workspaces[0]!.wikijs.webhookTokenEnv).toBeUndefined()
    expect(raw.workspaces[0]!.dkg.token).toBeUndefined()
    expect(() => parseConfig(raw, {})).toThrow(/WIKIJS_TOKEN is not set or empty/)
  })

  it('doctor, workspace list and sync --dry-run work end to end', async () => {
    const directory = temporaryDirectory()
    const configPath = writeConfig(directory)

    const doctor = await cli(['doctor', '--config', configPath, '--json'])
    const doctorReport = JSON.parse(doctor.out) as {
      ok: boolean
      checks: Array<{ name: string; status: string; detail: string }>
    }
    expect(doctor.code).toBe(0)
    expect(doctorReport.ok).toBe(true)
    expect(doctorReport.checks.some((check) => check.name === 'sqlite' && check.status === 'ok')).toBe(true)
    expect(doctorReport.checks.some((check) => check.name.startsWith('wikijs') && check.status === 'ok')).toBe(true)
    expect(doctorReport.checks.some((check) => check.name.startsWith('dkg agent') && check.status === 'ok')).toBe(true)

    const list = await cli(['workspace', 'list', '--config', configPath, '--json'])
    const listReport = JSON.parse(list.out) as {
      workspaces: Array<{ contextGraphId: string; member: string; contextGraphName: string }>
      contextGraphs: Array<{ id: string }>
    }
    expect(list.code).toBe(0)
    expect(listReport.workspaces[0]).toMatchObject({
      contextGraphId: 'docs',
      member: 'yes',
      contextGraphName: 'Documentation'
    })
    expect(listReport.contextGraphs.map((graph) => graph.id)).toContain('docs')

    dkg.requests.length = 0
    const first = await cli(['sync', '--dry-run', '--config', configPath, '--json'])
    expect(first.err).toBe('')
    expect(first.code).toBe(0)
    const plan = JSON.parse(first.out) as {
      dryRun: boolean
      totals: { planned: number; skipped: number; errors: number }
      workspaces: Array<{
        pages: Array<{ pageId: string; path: string; revisionId: string; chunks: number }>
        skipped: Array<{ path: string; reason: string }>
      }>
    }
    expect(plan.dryRun).toBe(true)
    expect(plan.totals).toEqual({ workspaces: 1, planned: 1, skipped: 1, errors: 0, chunks: 1 })
    expect(plan.workspaces[0]!.pages[0]).toMatchObject({
      path: '/docs/onboarding',
      chunks: 1
    })
    expect(plan.workspaces[0]!.skipped.map((entry) => entry.reason).sort()).toEqual([
      'EXCLUDED_PATH'
    ])
    expect(first.out).not.toContain(bodySentinel)
    expect(
      dkg.requests.every(
        (request) => request.method === 'GET' || (request.method === 'POST' && request.path === '/api/query')
      )
    ).toBe(true)
    expect(forbiddenDkgRequests()).toEqual([])

    const dbFile = join(directory, 'data', `${workspaceId.replace('urn:uuid:', '')}.sqlite`)
    const store = openStore({ dataDir: join(directory, 'data'), filename: `${workspaceId.replace('urn:uuid:', '')}.sqlite` })
    // A planning run writes no mapping: the first live sync mints the identity.
    expect(store.getPageStateByWikiPage('docs', siteId, pages[0]!.id)).toBeUndefined()
    expect(store.listPageStates()).toHaveLength(0)
    store.close()
    expect(plan.workspaces[0]!.pages[0]!.pageId).toMatch(/^urn:uuid:/)

    const second = await cli(['sync', '--dry-run', '--config', configPath, '--json'])
    const secondPlan = JSON.parse(second.out) as typeof plan
    expect(secondPlan.totals.planned).toBe(1)
    expect(existsSync(dbFile)).toBe(true)
  })

  it('doctor refuses a token with an administrator permission', async () => {
    const directory = temporaryDirectory()
    const badWiki = await startFakeWikijs({
      siteId,
      pages: [],
      permissions: ['read:pages', 'manage:pages']
    })
    try {
      const configPath = join(directory, 'config.json')
      writeFileSync(
        configPath,
        JSON.stringify({
          dataDir: join(directory, 'data'),
          workspaces: [
            {
              workspaceId,
              contextGraphId: 'docs',
              wikijs: { baseUrl: badWiki.url, siteId, token },
              dkg: { baseUrl: dkg.url, token: 'dkg-token' }
            }
          ]
        })
      )
      const result = await cli(['doctor', '--config', configPath, '--json'])
      const report = JSON.parse(result.out) as { ok: boolean; checks: Array<{ detail: string }> }
      expect(result.code).toBe(1)
      expect(report.ok).toBe(false)
      expect(report.checks.some((check) => check.detail.includes('forbidden permission'))).toBe(true)
    } finally {
      await badWiki.close()
    }
  })

  it('runs a live sync, writes the KA lifecycle, and replays as a no-op', async () => {
    const directory = temporaryDirectory()
    const configPath = writeConfig(directory)
    dkg.requests.length = 0
    dkg.state.kas.clear()

    const result = await cli(['sync', '--config', configPath, '--json'])
    expect(result.err).toBe('')
    expect(result.code).toBe(0)
    const report = JSON.parse(result.out) as {
      dryRun: boolean
      totals: { captured: number; exported: number; failed: number; heads: number }
      workspaces: Array<{ captured: Array<{ pageId: string }> }>
    }
    expect(report.dryRun).toBe(false)
    expect(report.totals.captured).toBe(1)
    expect(report.totals.exported).toBe(1)
    expect(report.totals.heads).toBe(1)
    expect(report.totals.failed).toBe(0)
    expect(result.out).not.toContain(bodySentinel)

    const calls = dkg.requests.map((request) => `${request.method} ${request.path}`)
    expect(calls).toContain('POST /api/knowledge-assets')
    expect(calls.some((call) => call.endsWith('/wm/finalize'))).toBe(true)
    expect(calls.some((call) => call.endsWith('/swm/share'))).toBe(true)
    expect(forbiddenDkgRequests()).toEqual([])

    const store = openStore({
      dataDir: join(directory, 'data'),
      filename: workspaceStoreFilename(workspaceId)
    })
    const done = store.db
      .prepare("SELECT COUNT(*) AS count FROM outbox WHERE state = 'done'")
      .get() as { count: number }
    expect(done.count).toBe(2)
    const revision = store.db
      .prepare('SELECT ka_name, deleted FROM revisions WHERE global_page_id = ?')
      .get(report.workspaces[0]!.captured[0]!.pageId ?? '') as
      | { ka_name: string; deleted: number }
      | undefined
    expect(revision?.ka_name).toMatch(/^wj-rev-/)
    expect(revision?.deleted).toBe(0)
    store.close()

    dkg.requests.length = 0
    const second = await cli(['sync', '--config', configPath, '--json'])
    expect(second.code).toBe(0)
    const secondReport = JSON.parse(second.out) as { totals: { captured: number; exported: number } }
    expect(secondReport.totals.captured).toBe(0)
    expect(secondReport.totals.exported).toBe(0)
    expect(
      dkg.requests.every(
        (request) => request.method === 'GET' || (request.method === 'POST' && request.path === '/api/query')
      )
    ).toBe(true)
  })

  it('defaults to planning and does not drain outbox, chat, heads or apply inbound', async () => {
    const directory = temporaryDirectory()
    const remotePageId = 'urn:uuid:77777777-7777-4777-8777-777777777777'
    const localPageId = '99999999-9999-4999-8999-999999999999'
    const local = await startFakeWikijs({
      siteId,
      pages: [fakePage({ id: localPageId, path: 'docs/remote', content: '# old\n' })],
      permissions: ['read:pages', 'pages']
    })
    const localDkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    try {
      seedRevision(localDkg, {
        pageId: remotePageId,
        content: '# remote\n',
        path: '/docs/remote',
        operation: 'create'
      })
      const configPath = writeJsonConfig(directory, {
        dataDir: join(directory, 'data'),
        mode: 'federated',
        inbound: { mode: 'federated-apply', automaticPublishing: false },
        recovery: { peers: ['12D3KooWPeer'] },
        workspaces: [
          {
            workspaceId,
            contextGraphId: 'docs',
            namespaces: ['/docs'],
            wikijs: { baseUrl: local.url, siteId, token },
            dkg: { baseUrl: localDkg.url, token: 'dkg-token' }
          }
        ]
      })
      const store = openStore({
        dataDir: join(directory, 'data'),
        filename: workspaceStoreFilename(workspaceId)
      })
      store.enqueueOutbox({
        id: 'pending-before-plan',
        idempotency_key: 'pending-before-plan',
        context_graph_id: 'docs',
        global_page_id: remotePageId,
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

      local.requests.length = 0
      localDkg.requests.length = 0
      const result = await cli(['sync', '--config', configPath, '--json'])
      expect(result.err).toBe('')
      expect(result.code).toBe(0)
      const report = JSON.parse(result.out) as {
        dryRun: boolean
        workspaces: Array<{ inbound?: { planned: number; applied: number } }>
      }
      expect(report.dryRun).toBe(true)
      expect(report.workspaces[0]!.inbound!.planned).toBeGreaterThan(0)
      expect(report.workspaces[0]!.inbound!.applied).toBe(0)
      expect(wikiMutations(local)).toEqual([])
      expect(dkgMutations(localDkg)).toEqual([])

      const after = openStore({
        dataDir: join(directory, 'data'),
        filename: workspaceStoreFilename(workspaceId)
      })
      expect(after.countOutboxByState()).toMatchObject({ pending: 1 })
      expect(after.countPeerAcks()).toBe(0)
      expect(after.listProposedRevisions()).toEqual([])
      after.close()
    } finally {
      await local.close()
      await localDkg.close()
    }
  })

  it('plans a shared-mode inbound proposal without creating a suggestion', async () => {
    const directory = temporaryDirectory()
    const remotePageId = 'urn:uuid:77777777-7777-4777-8777-777777777777'
    const localPageId = '99999999-9999-4999-8999-999999999999'
    const local = await startFakeWikijs({
      siteId,
      pages: [fakePage({ id: localPageId, path: 'docs/remote', content: '# old\n' })],
      permissions: ['read:pages', 'pages']
    })
    const localDkg = await startFakeDkg({ participants: { docs: [foreignAuthor] } })
    try {
      seedRevision(localDkg, {
        pageId: remotePageId,
        content: '# proposed\n',
        path: '/docs/remote',
        operation: 'create'
      })
      const configPath = writeJsonConfig(directory, {
        dataDir: join(directory, 'data'),
        workspaces: [
          {
            workspaceId,
            contextGraphId: 'docs',
            namespaces: ['/docs'],
            wikijs: { baseUrl: local.url, siteId, token },
            dkg: { baseUrl: localDkg.url, token: 'dkg-token' }
          }
        ]
      })

      local.requests.length = 0
      localDkg.requests.length = 0
      const result = await cli(['sync', '--direction', 'inbound', '--config', configPath, '--json'])
      expect(result.err).toBe('')
      expect(result.code).toBe(0)
      const report = JSON.parse(result.out) as {
        dryRun: boolean
        workspaces: Array<{ inbound?: { planned: number; proposed: number } }>
      }
      expect(report.dryRun).toBe(true)
      expect(report.workspaces[0]!.inbound!.planned).toBeGreaterThan(0)
      expect(report.workspaces[0]!.inbound!.proposed).toBe(0)
      expect(wikiMutations(local)).toEqual([])
      expect(dkgMutations(localDkg)).toEqual([])
    } finally {
      await local.close()
      await localDkg.close()
    }
  })

  it('keeps the urn:uuid identity across a path rename', async () => {
    const directory = temporaryDirectory()
    const page = fakePage({
      id: 'aaaaaaa1-1111-4111-8111-111111111111',
      path: 'docs/onboarding'
    })
    const firstWiki = await startFakeWikijs({ siteId, pages: [page] })
    let secondWiki: FakeServer | undefined
    try {
      const configPath = writeJsonConfig(directory, {
        dataDir: join(directory, 'data'),
        dryRun: false,
        workspaces: [
          {
            workspaceId,
            contextGraphId: 'docs',
            namespaces: ['/docs'],
            wikijs: { baseUrl: firstWiki.url, siteId, token },
            dkg: { baseUrl: dkg.url, token: 'dkg-token' }
          }
        ]
      })

      const first = await cli(['sync', '--config', configPath, '--json'])
      expect(first.code).toBe(0)
      const firstPlan = JSON.parse(first.out) as {
        workspaces: Array<{ captured: Array<{ pageId: string }> }>
      }
      const globalId = firstPlan.workspaces[0]!.captured[0]!.pageId

      secondWiki = await startFakeWikijs({
        siteId,
        pages: [{ ...page, path: 'docs/renamed', updatedAt: '2026-11-21T11:00:00.000Z' }]
      })
      const renamedPath = writeJsonConfig(directory, {
        dataDir: join(directory, 'data'),
        workspaces: [
          {
            workspaceId,
            contextGraphId: 'docs',
            namespaces: ['/docs'],
            wikijs: { baseUrl: secondWiki.url, siteId, token },
            dkg: { baseUrl: dkg.url, token: 'dkg-token' }
          }
        ]
      })

      const second = await cli(['sync', '--dry-run', '--config', renamedPath, '--json'])
      expect(second.code).toBe(0)
      const secondPlan = JSON.parse(second.out) as {
        workspaces: Array<{ pages: Array<{ pageId: string; path: string; operation: string }> }>
      }
      expect(secondPlan.workspaces[0]!.pages[0]).toMatchObject({
        pageId: globalId,
        path: '/docs/renamed',
        operation: 'rename'
      })

      const store = openStore({
        dataDir: join(directory, 'data'),
        filename: workspaceStoreFilename(workspaceId)
      })
      // A dry run reports the rename without moving the stored mapping.
      expect(store.getPageState('docs', globalId)?.path).toBe('/docs/onboarding')
      store.close()
    } finally {
      await firstWiki.close()
      if (secondWiki) await secondWiki.close()
    }
  })

  it('resumes a partial full-site scan from the saved cursor', async () => {
    const directory = temporaryDirectory()
    const local = await startFakeWikijs({
      siteId,
      pages: [
        fakePage({ id: 'bbbbbbb1-1111-4111-8111-111111111111', path: 'docs/a', updatedAt: '2026-11-21T10:03:00.000Z' }),
        fakePage({ id: 'bbbbbbb2-2222-4222-8222-222222222222', path: 'docs/b', updatedAt: '2026-11-21T10:02:00.000Z' }),
        fakePage({ id: 'bbbbbbb3-3333-4333-8333-333333333333', path: 'docs/c', updatedAt: '2026-11-21T10:01:00.000Z' })
      ]
    })
    try {
      const configPath = writeJsonConfig(directory, {
        dataDir: join(directory, 'data'),
        workspaces: [
          {
            workspaceId,
            contextGraphId: 'docs',
            namespaces: ['/docs'],
            wikijs: { baseUrl: local.url, siteId, token },
            dkg: { baseUrl: dkg.url, token: 'dkg-token' }
          }
        ]
      })

      const dataDir = join(directory, 'data')
      const filename = workspaceStoreFilename(workspaceId)
      const store = openStore({ dataDir, filename })
      store.setCursor(`scan:${workspaceId}`, '1')
      store.close()

      const resumed = await cli(['sync', '--dry-run', '--config', configPath, '--json'])
      const resumedPlan = JSON.parse(resumed.out) as {
        totals: { planned: number }
        workspaces: Array<{ pages: Array<{ path: string }> }>
      }
      expect(resumedPlan.totals.planned).toBe(2)
      expect(resumedPlan.workspaces[0]!.pages.map((page) => page.path)).toEqual([
        '/docs/b',
        '/docs/c'
      ])

      const afterCursor = openStore({ dataDir, filename })
      expect(afterCursor.getCursor(`scan:${workspaceId}`)).toBe('0')
      afterCursor.close()

      const full = await cli(['sync', '--dry-run', '--config', configPath, '--json'])
      const fullPlan = JSON.parse(full.out) as { totals: { planned: number } }
      expect(fullPlan.totals.planned).toBe(3)
    } finally {
      await local.close()
    }
  })

  it('skips edit-locked, password-locked and draft pages', async () => {
    const directory = temporaryDirectory()
    const local = await startFakeWikijs({
      siteId,
      pages: [
        fakePage({ id: 'ccccccc1-1111-4111-8111-111111111111', path: 'docs/open' }),
        fakePage({
          id: 'ccccccc2-2222-4222-8222-222222222222',
          path: 'docs/edit-locked',
          isEditLocked: true
        }),
        fakePage({
          id: 'ccccccc3-3333-4333-8333-333333333333',
          path: 'docs/password-locked',
          isLocked: true
        }),
        fakePage({
          id: 'ccccccc4-4444-4444-8444-444444444444',
          path: 'docs/draft',
          publishState: 'draft'
        })
      ]
    })
    try {
      const configPath = writeJsonConfig(directory, {
        dataDir: join(directory, 'data'),
        workspaces: [
          {
            workspaceId,
            contextGraphId: 'docs',
            namespaces: ['/docs'],
            wikijs: { baseUrl: local.url, siteId, token },
            dkg: { baseUrl: dkg.url, token: 'dkg-token' }
          }
        ]
      })
      const result = await cli(['sync', '--dry-run', '--config', configPath, '--json'])
      const plan = JSON.parse(result.out) as {
        totals: { planned: number }
        workspaces: Array<{ skipped: Array<{ reason: string }> }>
      }
      expect(plan.totals.planned).toBe(1)
      expect(plan.workspaces[0]!.skipped.map((entry) => entry.reason).sort()).toEqual([
        'DRAFT_PAGE',
        'PRIVATE_PAGE',
        'PRIVATE_PAGE'
      ])
    } finally {
      await local.close()
    }
  })

  it('blocks a cross-graph move and honours allowCrossGraphMove', async () => {
    const directory = temporaryDirectory()
    const pageId = 'ddddddd1-1111-4111-8111-111111111111'
    const firstWiki = await startFakeWikijs({ siteId, pages: [fakePage({ id: pageId, path: 'docs/guide' })] })
    let secondWiki: FakeServer | undefined
    try {
      const handbookId = 'urn:uuid:55555555-5555-4555-8555-555555555555'
      const config = (wikiUrl: string, allowCrossGraphMove: string[] = []) => ({
        dataDir: join(directory, 'data'),
        dryRun: false,
        workspaces: [
          {
            workspaceId,
            contextGraphId: 'docs',
            namespaces: ['/docs'],
            allowCrossGraphMove,
            wikijs: { baseUrl: wikiUrl, siteId, token },
            dkg: { baseUrl: dkg.url, token: 'dkg-token' }
          },
          {
            workspaceId: handbookId,
            contextGraphId: 'handbook',
            namespaces: ['/handbook'],
            wikijs: { baseUrl: wikiUrl, siteId, token },
            dkg: { baseUrl: dkg.url, token: 'dkg-token' }
          }
        ]
      })

      const configPath = writeJsonConfig(directory, config(firstWiki.url))
      await cli(['sync', '--config', configPath, '--json'])

      secondWiki = await startFakeWikijs({
        siteId,
        pages: [{ ...fakePage({ id: pageId, path: 'handbook/guide' }), updatedAt: '2026-11-21T11:00:00.000Z' }]
      })
      const movedPath = writeJsonConfig(directory, config(secondWiki.url))

      const blocked = await cli(['sync', '--dry-run', '--config', movedPath, '--json'])
      const blockedPlan = JSON.parse(blocked.out) as {
        workspaces: Array<{
          contextGraphId: string
          pages: unknown[]
          skipped: Array<{ reason: string; fromContextGraphId?: string; toContextGraphId?: string }>
        }>
      }
      const handbookPlan = blockedPlan.workspaces.find(
        (workspace) => workspace.contextGraphId === 'handbook'
      )!
      expect(handbookPlan.pages).toHaveLength(0)
      expect(handbookPlan.skipped[0]).toMatchObject({
        reason: 'CROSS_GRAPH_MOVE_BLOCKED',
        fromContextGraphId: 'docs',
        toContextGraphId: 'handbook'
      })

      const handbookStore = openStore({
        dataDir: join(directory, 'data'),
        filename: workspaceStoreFilename(handbookId)
      })
      expect(
        handbookStore.db
          .prepare(
            `SELECT context_graph_id, target_context_graph_id FROM audit_log
             WHERE error_code = 'CROSS_GRAPH_MOVE_BLOCKED'`
          )
          .get()
      ).toBeUndefined()
      handbookStore.close()

      const allowedPath = writeJsonConfig(directory, config(secondWiki.url, ['/handbook']))
      const allowed = await cli(['sync', '--dry-run', '--config', allowedPath, '--json'])
      const allowedPlan = JSON.parse(allowed.out) as {
        workspaces: Array<{ contextGraphId: string; pages: Array<{ path: string }>; skipped: unknown[] }>
      }
      const allowedHandbook = allowedPlan.workspaces.find(
        (workspace) => workspace.contextGraphId === 'handbook'
      )!
      expect(allowedHandbook.pages.map((entry) => entry.path)).toEqual(['/handbook/guide'])
      expect(allowedHandbook.skipped).toHaveLength(0)
    } finally {
      await firstWiki.close()
      if (secondWiki) await secondWiki.close()
    }
  })

  it('detects a path conflict for a different wiki page at an already-mapped path', async () => {
    const directory = temporaryDirectory()
    const firstWiki = await startFakeWikijs({
      siteId,
      pages: [fakePage({ id: 'eeeeeee1-1111-4111-8111-111111111111', path: 'docs/guide' })]
    })
    let secondWiki: FakeServer | undefined
    try {
      const config = (wikiUrl: string) => ({
        dataDir: join(directory, 'data'),
        dryRun: false,
        workspaces: [
          {
            workspaceId,
            contextGraphId: 'docs',
            namespaces: ['/docs'],
            wikijs: { baseUrl: wikiUrl, siteId, token },
            dkg: { baseUrl: dkg.url, token: 'dkg-token' }
          }
        ]
      })
      const configPath = writeJsonConfig(directory, config(firstWiki.url))
      await cli(['sync', '--config', configPath, '--json'])

      secondWiki = await startFakeWikijs({
        siteId,
        pages: [fakePage({ id: 'eeeeeee2-2222-4222-8222-222222222222', path: 'docs/guide' })]
      })
      const conflictPath = writeJsonConfig(directory, config(secondWiki.url))
      const result = await cli(['sync', '--dry-run', '--config', conflictPath, '--json'])
      const plan = JSON.parse(result.out) as {
        workspaces: Array<{ pages: unknown[]; skipped: Array<{ reason: string }> }>
      }
      expect(plan.workspaces[0]!.pages).toHaveLength(0)
      expect(plan.workspaces[0]!.skipped).toEqual([{ workspaceId, path: '/docs/guide', reason: 'PATH_CONFLICT' }])

      const store = openStore({
        dataDir: join(directory, 'data'),
        filename: workspaceStoreFilename(workspaceId)
      })
      expect(
        store.db
          .prepare(`SELECT error_code FROM audit_log WHERE error_code = 'PATH_CONFLICT'`)
          .get()
      ).toMatchObject({ error_code: 'PATH_CONFLICT' })
      store.close()
    } finally {
      await firstWiki.close()
      if (secondWiki) await secondWiki.close()
    }
  })

  it('refuses a dry-run whose bootstrap permissions include manage:* or use:mcp', async () => {
    const directory = temporaryDirectory()
    const local = await startFakeWikijs({
      siteId,
      pages: [],
      permissions: ['read:pages', 'manage:pages', 'use:mcp']
    })
    try {
      const configPath = writeJsonConfig(directory, {
        dataDir: join(directory, 'data'),
        workspaces: [
          {
            workspaceId,
            contextGraphId: 'docs',
            namespaces: ['/docs'],
            wikijs: { baseUrl: local.url, siteId, token },
            dkg: { baseUrl: dkg.url, token: 'dkg-token' }
          }
        ]
      })
      dkg.requests.length = 0
      const result = await cli(['sync', '--dry-run', '--config', configPath, '--json'])
      expect(result.code).toBe(1)
      expect(result.err).toMatch(/forbidden permission\(s\): .*manage:pages/)
      expect(dkg.requests).toHaveLength(0)
    } finally {
      await local.close()
    }
  })

  it('refuses a sync whose bootstrap reports an unauthenticated token', async () => {
    const directory = temporaryDirectory()
    const local = await startFakeWikijs({ siteId, pages: [], authenticated: false })
    try {
      const configPath = writeJsonConfig(directory, {
        dataDir: join(directory, 'data'),
        workspaces: [
          {
            workspaceId,
            contextGraphId: 'docs',
            namespaces: ['/docs'],
            wikijs: { baseUrl: local.url, siteId, token },
            dkg: { baseUrl: dkg.url, token: 'dkg-token' }
          }
        ]
      })
      dkg.requests.length = 0
      const result = await cli(['sync', '--dry-run', '--config', configPath, '--json'])
      expect(result.code).toBe(1)
      expect(result.err).toMatch(/is not authenticated/)
      expect(dkg.requests).toHaveLength(0)
    } finally {
      await local.close()
    }
  })

  it('refuses ambiguous credential references before any HTTP request', async () => {
    const directory = temporaryDirectory()
    const local = await startFakeWikijs({ siteId, pages: [] })
    const localDkg = await startFakeDkg()
    try {
      const configPath = writeJsonConfig(directory, {
        dataDir: join(directory, 'data'),
        dryRun: false,
        workspaces: [
          {
            workspaceId,
            contextGraphId: 'docs',
            namespaces: ['/docs'],
            wikijs: { baseUrl: local.url, siteId, token: credentialSentinel, tokenEnv: 'ANY_TOKEN' },
            dkg: { baseUrl: localDkg.url, token: 'dkg-token' }
          }
        ]
      })
      const result = await cli(['sync', '--config', configPath, '--json'])
      expect(result.code).toBe(1)
      expect(result.err).toMatch(/exactly one of token or tokenEnv/)
      expect(result.err).not.toContain(credentialSentinel)
      expect(local.requests).toHaveLength(0)
      expect(localDkg.requests).toHaveLength(0)
    } finally {
      await local.close()
      await localDkg.close()
    }
  })

  it('refuses a non-loopback DKG url before issuing any HTTP request', async () => {
    const directory = temporaryDirectory()
    const local = await startFakeWikijs({ siteId, pages: [] })
    try {
      const configPath = join(directory, 'wikijs-dkg.config.json')
      const result = await cli([
        'init',
        '--config',
        configPath,
        '--wikijs-url',
        local.url,
        '--site-id',
        siteId,
        '--token',
        token,
        '--dkg-url',
        'http://203.0.113.10:9200',
        '--dkg-token',
        'dkg-token',
        '--context-graph',
        'docs',
        '--namespace',
        '/docs',
        '--workspace-id',
        workspaceId,
        '--data-dir',
        join(directory, 'data')
      ])
      expect(result.code).toBe(1)
      expect(result.err).toMatch(/dkg\.baseUrl: must be loopback/)
      expect(local.requests).toHaveLength(0)
      expect(existsSync(configPath)).toBe(false)
    } finally {
      await local.close()
    }
  })
})
