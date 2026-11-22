import { describe, expect, it } from 'vitest'
import { loadConfig, loadConfigFromEnv, parseConfig } from '../../src/config/index.js'

const config = (raw: unknown) => parseConfig(raw, {})

const workspace = (overrides: Record<string, unknown> = {}) => ({
  workspaceId: 'urn:uuid:33333333-3333-4333-8333-333333333333',
  contextGraphId: 'docs',
  namespaces: ['/docs/'],
  excludePaths: ['/hr/'],
  wikijs: {
    baseUrl: 'https://wiki.example.org',
    siteId: '0f8fad5b-d9cb-469f-a165-70867728950e',
    token: 'x'.repeat(40)
  },
  dkg: { token: 'dkg-token' },
  ...overrides
})

describe('config', () => {
  it('accepts multiple workspace/context-graph mappings', () => {
    const parsed = config({
      workspaces: [
        workspace(),
        workspace({
          workspaceId: 'urn:uuid:44444444-4444-4444-8444-444444444444',
          contextGraphId: 'handbook',
          namespaces: ['/handbook/'],
          excludePaths: []
        })
      ]
    })
    expect(parsed.workspaces).toHaveLength(2)
    expect(parsed.workspaces[0]!.dkg.baseUrl).toBe('http://127.0.0.1:9200')
    expect(parsed.dataDir).toBe('./data')
  })

  it('refuses a non-loopback DKG url unless allowRemote is true', () => {
    const remote = { dkg: { baseUrl: 'http://dkg.internal:9200', token: 'dkg-token' } }
    expect(() => config({ workspaces: [workspace(remote)] })).toThrow(/loopback/)
    expect(() =>
      config({ allowRemote: true, workspaces: [workspace(remote)] })
    ).not.toThrow()
  })

  it('refuses forbidden administrator scopes when declared', () => {
    for (const scope of ['manage:system', 'manage:users', 'manage:pages', 'use:mcp']) {
      expect(() =>
        config({
          workspaces: [
            workspace({
              wikijs: {
                ...workspace().wikijs,
                scopes: ['pages:read', scope]
              }
            })
          ]
        })
      ).toThrow(/refusing forbidden scope/)
    }
  })

  it('rejects duplicate workspace ids and duplicate site/graph pairs', () => {
    expect(() =>
      config({ workspaces: [workspace(), workspace({ contextGraphId: 'other' })] })
    ).toThrow(/duplicate workspaceId/)

    expect(() =>
      config({
        workspaces: [
          workspace(),
          workspace({ workspaceId: 'urn:uuid:44444444-4444-4444-8444-444444444444', namespaces: [] })
        ]
      })
    ).toThrow(/duplicate \(siteId, contextGraphId\)/)
  })

  it('rejects duplicate namespace prefixes and embedded credentials', () => {
    expect(() =>
      config({
        workspaces: [
          workspace(),
          workspace({
            workspaceId: 'urn:uuid:44444444-4444-4444-8444-444444444444',
            contextGraphId: 'other',
            excludePaths: []
          })
        ]
      })
    ).toThrow(/duplicate namespace prefix/)

    expect(() =>
      config({
        workspaces: [
          workspace({
            wikijs: {
              ...workspace().wikijs,
              baseUrl: 'https://user:secret@wiki.example.org'
            }
          })
        ]
      })
    ).toThrow(/credentials/)
  })

  it('rejects a chunk budget above the DKG ceiling', () => {
    expect(() => config({ chunkBudgetBytes: 60_001, workspaces: [workspace()] })).toThrow(
      /Invalid configuration/
    )
  })

  it('reports a missing file without inventing a config', () => {
    expect(() => loadConfig({ configPath: '/nonexistent/wikijs-dkg.json' })).toThrow(
      /Configuration file not found/
    )
  })

  it('loads a single workspace from the environment and rejects a non-numeric poll interval', () => {
    const env = {
      WIKIJS_WORKSPACE_ID: 'urn:uuid:33333333-3333-4333-8333-333333333333',
      DKG_CONTEXT_GRAPH_ID: 'docs',
      WIKIJS_BASE_URL: 'https://wiki.example.org',
      WIKIJS_SITE_ID: '0f8fad5b-d9cb-469f-a165-70867728950e',
      WIKIJS_TOKEN: 'x'.repeat(40),
      WIKIJS_NAMESPACES: '/docs,/handbook',
      WIKIJS_POLL_INTERVAL_MS: '5000',
      DKG_TOKEN: 'dkg-token'
    }

    const config = loadConfigFromEnv(env)
    expect(config.workspaces).toHaveLength(1)
    expect(config.workspaces[0]!.namespaces).toEqual(['/docs', '/handbook'])
    expect(config.workspaces[0]!.pollIntervalMs).toBe(5000)

    expect(() =>
      loadConfigFromEnv({ ...env, WIKIJS_POLL_INTERVAL_MS: 'not-a-number' })
    ).toThrow(/WIKIJS_POLL_INTERVAL_MS must be a number/)
  })

  it('normalises namespace prefixes before the duplicate check', () => {
    expect(() =>
      config({
        workspaces: [
          workspace({ namespaces: ['/docs/', 'docs'] }),
          workspace({
            workspaceId: 'urn:uuid:44444444-4444-4444-8444-444444444444',
            contextGraphId: 'other',
            namespaces: [],
            excludePaths: []
          })
        ]
      })
    ).toThrow(/duplicate namespace prefix \/docs/)
  })
})
