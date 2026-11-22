import { describe, expect, it } from 'vitest'
import { loadConfig, loadConfigFromEnv, parseConfig } from '../../src/config/index.js'

const config = (raw: unknown, env: NodeJS.ProcessEnv = {}) => parseConfig(raw, env)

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

  it('resolves per-workspace credential references without changing literal configs', () => {
    const env = {
      DOCS_WIKI_TOKEN: 'd'.repeat(40),
      DOCS_DKG_TOKEN: 'docs-dkg-token',
      DOCS_WEBHOOK_TOKEN: 'w'.repeat(20),
      HANDBOOK_WIKI_TOKEN: 'h'.repeat(40),
      HANDBOOK_DKG_TOKEN: 'handbook-dkg-token'
    }
    const parsed = config(
      {
        workspaces: [
          workspace({
            wikijs: {
              baseUrl: 'https://wiki.example.org',
              siteId: '0f8fad5b-d9cb-469f-a165-70867728950e',
              tokenEnv: 'DOCS_WIKI_TOKEN',
              webhookTokenEnv: 'DOCS_WEBHOOK_TOKEN'
            },
            dkg: { tokenEnv: 'DOCS_DKG_TOKEN' }
          }),
          workspace({
            workspaceId: 'urn:uuid:44444444-4444-4444-8444-444444444444',
            contextGraphId: 'handbook',
            namespaces: ['/handbook/'],
            excludePaths: [],
            wikijs: {
              baseUrl: 'https://wiki.example.org',
              siteId: '0f8fad5b-d9cb-469f-a165-70867728950e',
              tokenEnv: 'HANDBOOK_WIKI_TOKEN'
            },
            dkg: { tokenEnv: 'HANDBOOK_DKG_TOKEN' }
          })
        ]
      },
      env
    )
    expect(parsed.workspaces[0]!.wikijs.token).toBe(env.DOCS_WIKI_TOKEN)
    expect(parsed.workspaces[0]!.wikijs.webhookToken).toBe(env.DOCS_WEBHOOK_TOKEN)
    expect(parsed.workspaces[0]!.dkg.token).toBe(env.DOCS_DKG_TOKEN)
    expect(parsed.workspaces[1]!.wikijs.token).toBe(env.HANDBOOK_WIKI_TOKEN)
    expect(parsed.workspaces[1]!.dkg.token).toBe(env.HANDBOOK_DKG_TOKEN)

    // A literal value remains supported and is not treated as ambiguity.
    expect(config({ workspaces: [workspace()] }).workspaces[0]!.wikijs.token).toBe('x'.repeat(40))
    expect(config({ workspaces: [workspace()] }).dryRun).toBe(true)
  })

  it('refuses ambiguous, missing, empty and malformed credential references without echoing values', () => {
    const sentinel = 'CREDENTIAL_SENTINEL_DO_NOT_PRINT_1234567890'
    const referenced = workspace({
      wikijs: {
        baseUrl: 'https://wiki.example.org',
        siteId: '0f8fad5b-d9cb-469f-a165-70867728950e',
        tokenEnv: 'MISSING_WIKI_TOKEN'
      },
      dkg: { tokenEnv: 'MISSING_DKG_TOKEN' }
    })

    const ambiguous = (() => {
      try {
        config({
          workspaces: [
            workspace({
              wikijs: { ...workspace().wikijs, tokenEnv: 'SOME_WIKI_TOKEN' }
            })
          ]
        })
      } catch (error) {
        return (error as Error).message
      }
      return ''
    })()
    expect(ambiguous).toMatch(/exactly one of token or tokenEnv/)
    expect(ambiguous).not.toContain(sentinel)

    const missing = (() => {
      try {
        config({ workspaces: [referenced] })
      } catch (error) {
        return (error as Error).message
      }
      return ''
    })()
    expect(missing).toMatch(/MISSING_WIKI_TOKEN is not set or empty/)
    expect(missing).not.toContain(sentinel)

    expect(() =>
      config({ workspaces: [referenced] }, { MISSING_WIKI_TOKEN: '', MISSING_DKG_TOKEN: sentinel })
    ).toThrow(/MISSING_WIKI_TOKEN is not set or empty/)

    expect(() =>
      config({
        workspaces: [
          workspace({
            wikijs: {
              baseUrl: 'https://wiki.example.org',
              siteId: '0f8fad5b-d9cb-469f-a165-70867728950e',
              tokenEnv: 'NOT-AN-ENV-NAME'
            }
          })
        ]
      })
    ).toThrow(/environment variable name/)

    // Webhook remains optional, but a configured reference must resolve.
    expect(
      config({ workspaces: [workspace()] }, { MISSING_WIKI_TOKEN: sentinel }).workspaces[0]!.wikijs
        .webhookToken
    ).toBeUndefined()
    expect(() =>
      config({
        workspaces: [
          workspace({
            wikijs: { ...workspace().wikijs, webhookTokenEnv: 'MISSING_WEBHOOK_TOKEN' }
          })
        ]
      })
    ).toThrow(/MISSING_WEBHOOK_TOKEN is not set or empty/)
  })

  it('loads environment-form credential references and probes each referenced variable', () => {
    const parsed = loadConfigFromEnv({
      WIKIJS_WORKSPACE_ID: 'urn:uuid:33333333-3333-4333-8333-333333333333',
      DKG_CONTEXT_GRAPH_ID: 'docs',
      WIKIJS_BASE_URL: 'https://wiki.example.org',
      WIKIJS_SITE_ID: '0f8fad5b-d9cb-469f-a165-70867728950e',
      WIKIJS_TOKEN_ENV: 'WIKIJS_TOKEN_REF',
      WIKIJS_TOKEN_REF: 'r'.repeat(40),
      WIKIJS_WEBHOOK_TOKEN_ENV: 'WIKIJS_WEBHOOK_TOKEN_REF',
      WIKIJS_WEBHOOK_TOKEN_REF: 'w'.repeat(20),
      DKG_TOKEN_ENV: 'DKG_TOKEN_REF',
      DKG_TOKEN_REF: 'dkg-ref-token'
    })
    expect(parsed.workspaces[0]!.wikijs.token).toBe('r'.repeat(40))
    expect(parsed.workspaces[0]!.wikijs.webhookToken).toBe('w'.repeat(20))
    expect(parsed.workspaces[0]!.dkg.token).toBe('dkg-ref-token')
    expect(parsed.dryRun).toBe(true)

    expect(
      loadConfigFromEnv.bind(null, {
        WIKIJS_WORKSPACE_ID: 'urn:uuid:33333333-3333-4333-8333-333333333333',
        DKG_CONTEXT_GRAPH_ID: 'docs',
        WIKIJS_BASE_URL: 'https://wiki.example.org',
        WIKIJS_SITE_ID: '0f8fad5b-d9cb-469f-a165-70867728950e',
        WIKIJS_TOKEN_ENV: 'MISSING_WIKI_TOKEN',
        DKG_TOKEN: 'dkg-token'
      })
    ).toThrow(/MISSING_WIKI_TOKEN is not set or empty/)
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
