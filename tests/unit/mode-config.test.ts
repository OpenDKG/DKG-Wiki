import { describe, expect, it } from 'vitest'
import { loadConfigFromEnv, parseConfig } from '../../src/config/index.js'

const workspace = {
  workspaceId: 'urn:uuid:33333333-3333-4333-8333-333333333333',
  contextGraphId: 'docs',
  namespaces: ['/docs/'],
  wikijs: {
    baseUrl: 'https://wiki.example.org',
    siteId: '0f8fad5b-d9cb-469f-a165-70867728950e',
    token: 'x'.repeat(40)
  },
  dkg: { token: 'dkg-token' }
}

describe('mode configuration', () => {
  it('defaults to a Shared Wiki that never applies inbound revisions', () => {
    const config = parseConfig({ workspaces: [workspace] }, {})
    expect(config.mode).toBe('shared')
    expect(config.inbound).toEqual({ mode: 'proposals-only', automaticPublishing: false })
  })

  it('refuses federated-apply in shared and protected mode', () => {
    for (const mode of ['shared', 'protected'] as const) {
      expect(() =>
        parseConfig(
          { mode, inbound: { mode: 'federated-apply' }, workspaces: [workspace] },
          {}
        )
      ).toThrow(/federated-apply requires mode "federated"/)
    }
  })

  it('accepts federated-apply only in federated mode', () => {
    const config = parseConfig(
      {
        mode: 'federated',
        inbound: { mode: 'federated-apply', automaticPublishing: false },
        workspaces: [workspace]
      },
      {}
    )
    expect(config.mode).toBe('federated')
    expect(config.inbound.mode).toBe('federated-apply')
  })

  it('refuses automatic publishing and unknown modes', () => {
    expect(() =>
      parseConfig(
        { inbound: { automaticPublishing: true }, workspaces: [workspace] },
        {}
      )
    ).toThrow(/automaticPublishing/)
    expect(() => parseConfig({ mode: 'auto', workspaces: [workspace] }, {})).toThrow(/mode/)
  })

  it('reads BRIDGE_MODE and BRIDGE_INBOUND_MODE from the environment', () => {
    const env = {
      WIKIJS_WORKSPACE_ID: workspace.workspaceId,
      DKG_CONTEXT_GRAPH_ID: 'docs',
      WIKIJS_BASE_URL: 'https://wiki.example.org',
      WIKIJS_SITE_ID: workspace.wikijs.siteId,
      WIKIJS_TOKEN: workspace.wikijs.token,
      DKG_TOKEN: 'dkg-token',
      BRIDGE_MODE: 'shared',
      BRIDGE_INBOUND_MODE: 'federated-apply'
    }
    expect(() => loadConfigFromEnv(env)).toThrow(/federated-apply requires mode "federated"/)
    const federated = loadConfigFromEnv({ ...env, BRIDGE_MODE: 'federated' })
    expect(federated.mode).toBe('federated')
    expect(federated.inbound.mode).toBe('federated-apply')
  })

  it('accepts collaborative mode with dkg-mount and fills defaults', () => {
    const config = parseConfig(
      {
        mode: 'collaborative',
        inbound: { mode: 'dkg-mount', automaticPublishing: false },
        workspaces: [
          {
            ...workspace,
            mount: { graphSlug: 'opendkg' }
          }
        ]
      },
      {}
    )
    expect(config.mode).toBe('collaborative')
    expect(config.inbound.mode).toBe('dkg-mount')
    expect(config.workspaces[0]!.mount).toEqual({
      root: '/dkg',
      graphSlug: 'opendkg',
      subgraphs: '*',
      categories: {
        drafts: 'drafts',
        plans: 'plans',
        handoffs: 'handoffs',
        decisions: 'decisions',
        orchestration: 'orchestration'
      },
      wmDrafts: {
        enabled: true,
        promoteOnPublish: true,
        promoteOnMoveOutOfDrafts: true
      },
      swmRefresh: {
        enabled: true,
        activeOnly: true,
        recentHandoffsLimit: 10,
        refreshBeforeTtlDays: 7
      }
    })
  })

  it('refuses cross-mode mismatches between collaborative, dkg-mount, and federated-apply', () => {
    for (const mode of ['shared', 'protected', 'federated'] as const) {
      expect(() =>
        parseConfig(
          {
            mode,
            inbound: { mode: 'dkg-mount' },
            workspaces: [{ ...workspace, mount: { graphSlug: 'opendkg' } }]
          },
          {}
        )
      ).toThrow(/dkg-mount requires mode "collaborative"/)
    }

    expect(() =>
      parseConfig(
        {
          mode: 'collaborative',
          inbound: { mode: 'federated-apply' },
          workspaces: [{ ...workspace, mount: { graphSlug: 'opendkg' } }]
        },
        {}
      )
    ).toThrow(/federated-apply requires mode "federated"/)
  })

  it('requires mount under dkg-mount and refuses invalid, non-/dkg, or overlapping mounts', () => {
    expect(() =>
      parseConfig(
        {
          mode: 'collaborative',
          inbound: { mode: 'dkg-mount' },
          workspaces: [workspace]
        },
        {}
      )
    ).toThrow(/mount is required when inbound\.mode is "dkg-mount"/)

    expect(() =>
      parseConfig(
        {
          mode: 'collaborative',
          inbound: { mode: 'dkg-mount' },
          workspaces: [{ ...workspace, mount: { root: '/docs', graphSlug: 'opendkg' } }]
        },
        {}
      )
    ).toThrow(/must live under \/dkg/)

    expect(() =>
      parseConfig(
        {
          mode: 'collaborative',
          inbound: { mode: 'dkg-mount' },
          workspaces: [{ ...workspace, mount: { root: '/dkg/../etc', graphSlug: 'opendkg' } }]
        },
        {}
      )
    ).toThrow(/traversal/)

    expect(() =>
      parseConfig(
        {
          mode: 'collaborative',
          inbound: { mode: 'dkg-mount' },
          workspaces: [{ ...workspace, mount: { graphSlug: 'opendkg', subgraphs: ['_meta'] } }]
        },
        {}
      )
    ).toThrow(/non-internal subgraph/)

    expect(() =>
      parseConfig(
        {
          mode: 'collaborative',
          inbound: { mode: 'dkg-mount' },
          workspaces: [
            {
              ...workspace,
              mount: {
                graphSlug: 'opendkg',
                categories: { drafts: 'plans', plans: 'plans' }
              }
            }
          ]
        },
        {}
      )
    ).toThrow(/duplicate mount category folder/)

    const secondWorkspace = {
      ...workspace,
      workspaceId: 'urn:uuid:44444444-4444-4444-8444-444444444444',
      contextGraphId: 'other',
      namespaces: ['/other/'],
      mount: { graphSlug: 'opendkg' }
    }
    expect(() =>
      parseConfig(
        {
          mode: 'collaborative',
          inbound: { mode: 'dkg-mount' },
          workspaces: [{ ...workspace, mount: { graphSlug: 'opendkg' } }, secondWorkspace]
        },
        {}
      )
    ).toThrow(/overlapping mount root \/dkg\/opendkg/)
  })
})
