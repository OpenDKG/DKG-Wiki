import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { parseConfig } from '../../src/config/index.js'
import { openStore } from '../../src/storage/store.js'
import { runCli } from '../../src/cli/index.js'
import { startFakeWikijs, type FakePage, type FakeServer } from '../helpers/fake-wikijs.js'
import { startFakeDkg } from '../helpers/fake-dkg.js'

const siteId = '0f8fad5b-d9cb-469f-a165-70867728950e'
const workspaceId = 'urn:uuid:44444444-4444-4444-8444-444444444444'
const token = 'x'.repeat(40)
const bodySentinel = 'BODY_SENTINEL_DO_NOT_PRINT'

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
let dkg: FakeServer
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

function writeConfig(directory: string): string {
  const path = join(directory, 'wikijs-dkg.config.json')
  writeFileSync(
    path,
    `${JSON.stringify(
      {
        dataDir: join(directory, 'data'),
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
      },
      null,
      2
    )}\n`,
    { mode: 0o600 }
  )
  chmodSync(path, 0o600)
  return path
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

describe('CLI integration against fake Wiki.js and DKG', () => {
  it('init writes an owner-only config and registers the workspace', async () => {
    const directory = temporaryDirectory()
    const configPath = join(directory, 'wikijs-dkg.config.json')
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
      autoExport: boolean
      workspace: { workspaceId: string; namespaces: string[] }
    }
    expect(report).toMatchObject({
      created: true,
      autoExport: false,
      workspace: { workspaceId, namespaces: ['/docs'] }
    })
    expect(result.out).not.toContain(token)

    expect(statSync(configPath).mode & 0o777).toBe(0o600)
    const config = parseConfig(JSON.parse(readFileSync(configPath, 'utf8')))
    expect(config.dataDir).toBe(join(directory, 'data'))
    expect(config.workspaces[0]!.excludePaths).toEqual(['/docs/private'])

    const dbFile = join(directory, 'data', `${workspaceId.replace('urn:uuid:', '')}.sqlite`)
    expect(existsSync(dbFile)).toBe(true)
    expect(forbiddenDkgRequests()).toEqual([])
    expect(dkg.requests.every((request) => request.method === 'GET')).toBe(true)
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
    expect(plan.totals).toEqual({ workspaces: 1, planned: 1, skipped: 2, errors: 0, chunks: 1 })
    expect(plan.workspaces[0]!.pages[0]).toMatchObject({
      path: '/docs/onboarding',
      chunks: 1
    })
    expect(plan.workspaces[0]!.skipped.map((entry) => entry.reason).sort()).toEqual([
      'EXCLUDED_PATH',
      'OUTSIDE_NAMESPACE'
    ])
    expect(first.out).not.toContain(bodySentinel)
    expect(dkg.requests.every((request) => request.method === 'GET')).toBe(true)
    expect(forbiddenDkgRequests()).toEqual([])

    const dbFile = join(directory, 'data', `${workspaceId.replace('urn:uuid:', '')}.sqlite`)
    const store = openStore({ dataDir: join(directory, 'data'), filename: `${workspaceId.replace('urn:uuid:', '')}.sqlite` })
    const state = store.getPageStateByWikiPage('docs', siteId, pages[0]!.id)
    expect(state?.is_private_flag).toBe(0)
    expect(state?.path).toBe('/docs/onboarding')
    const firstPageId = plan.workspaces[0]!.pages[0]!.pageId
    expect(state?.global_page_id).toBe(firstPageId)
    store.close()

    const second = await cli(['sync', '--dry-run', '--config', configPath, '--json'])
    const secondPlan = JSON.parse(second.out) as typeof plan
    expect(secondPlan.workspaces[0]!.pages[0]!.pageId).toBe(firstPageId)
    expect(secondPlan.workspaces[0]!.pages[0]!.revisionId).toBe(plan.workspaces[0]!.pages[0]!.revisionId)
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

  it('refuses a sync without --dry-run and writes nothing', async () => {
    const directory = temporaryDirectory()
    const configPath = writeConfig(directory)
    dkg.requests.length = 0
    const result = await cli(['sync', '--config', configPath])
    expect(result.code).toBe(1)
    expect(result.err).toContain('--dry-run')
    expect(dkg.requests).toHaveLength(0)
  })
})
