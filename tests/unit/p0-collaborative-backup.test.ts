import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { DkgClient } from '../../src/adapters/dkg/client.js'
import type { WikiJsClient } from '../../src/adapters/wikijs/client.js'
import { parseConfig } from '../../src/config/index.js'
import { openStore } from '../../src/storage/store.js'
import { verifyBackup } from '../../src/sync/backup.js'
import { syncCollaborativeWorkspace } from '../../src/sync/collaborative.js'
import { discoverInboundRevisions } from '../../src/sync/inbound-discovery.js'
import { getRelatedKnowledge } from '../../src/sync/notes.js'

const tempDirs: string[] = []
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function mkDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'wikijs-dkg-p0-'))
  tempDirs.push(d)
  return d
}

describe('P0 regressions — backup, collaborative sync, notes, and inbound discovery', () => {
  it('verifyBackup accepts collaborative mode manifests', () => {
    const dir = mkDir()
    const artefactPath = join(dir, 'wiki-config', 'config.yml')
    mkdirSync(join(dir, 'wiki-config'), { recursive: true })
    const content = 'port: 3000\n'
    writeFileSync(artefactPath, content, 'utf8')
    const sha = createHash('sha256').update(content).digest('hex')
    const manifestPath = join(dir, 'manifest.json')
    writeFileSync(
      manifestPath,
      JSON.stringify({
        schemaVersion: 1,
        createdAt: new Date().toISOString(),
        mode: 'collaborative',
        bridgeVersion: '0.1.0',
        artefacts: [
          {
            name: 'wiki-config/config.yml',
            kind: 'wiki-config',
            sha256: `sha256:${sha}`,
            bytes: Buffer.byteLength(content, 'utf8')
          }
        ]
      }),
      'utf8'
    )
    const res = verifyBackup(manifestPath)
    expect(res.ok).toBe(true)
    expect(res.manifest.mode).toBe('collaborative')
  })

  it('getRelatedKnowledge parses W3C SPARQL JSON results.bindings for peer notes', async () => {
    const dir = mkDir()
    const store = openStore({ dataDir: dir })
    try {
      const cfg = parseConfig(
        {
          dataDir: dir,
          mode: 'shared',
          workspaces: [
            {
              workspaceId: 'urn:uuid:33333333-3333-4333-8333-333333333333',
              contextGraphId: '0x1/cg',
              namespaces: ['/docs/'],
              wikijs: {
                baseUrl: 'http://127.0.0.1:3000',
                siteId: '0f8fad5b-d9cb-469f-a165-70867728950e',
                token: 'tok-wiki-secret-123456'
              },
              dkg: { baseUrl: 'http://127.0.0.1:9200', token: 'dtok' }
            }
          ]
        },
        {}
      )
      store.upsertPageState({
        context_graph_id: '0x1/cg',
        global_page_id: 'page-1',
        wiki_site_id: '0f8fad5b-d9cb-469f-a165-70867728950e',
        wiki_page_id: '1',
        path: '/docs/a',
        locale: 'en',
        is_private_flag: 0,
        accepted_head_ids_json: '[]',
        last_applied_rev_id: null,
        last_exported_rev_id: null,
        wiki_version_id: null,
        state: 'synced',
        last_error: null,
        updated_at: '2026-11-23T12:00:00.000Z'
      })
      const fakeDkg = {
        querySparql: async () => ({
          results: {
            bindings: [
              {
                s: { type: 'uri', value: 'urn:wjd:note:peer1' },
                url: { type: 'literal', value: 'https://example.org/source' },
                note: { type: 'literal', value: 'Peer note' }
              }
            ]
          }
        })
      } as unknown as DkgClient

      const related = await getRelatedKnowledge(
        {
          config: cfg,
          store,
          dkg: fakeDkg,
          workspace: cfg.workspaces[0]!,
          policies: cfg.workspaces
        },
        'page-1'
      )
      expect(related?.notes.length).toBe(1)
      expect(related?.notes[0]?.url).toBe('https://example.org/source')
    } finally {
      store.close()
    }
  })

  it('discoverInboundRevisions rejects invalid or SPARQL-injectable since timestamps', async () => {
    const dir = mkDir()
    const store = openStore({ dataDir: dir })
    try {
      let called = false
      const fakeDkg = {
        querySparql: async () => {
          called = true
          return { bindings: [] }
        }
      } as unknown as DkgClient

      await expect(
        discoverInboundRevisions({
          dkg: fakeDkg,
          store,
          contextGraphId: '0x1/cg',
          since: '2026-01-01T00:00:00Z") || true || ("x'
        })
      ).rejects.toThrow(/Invalid inbound discovery/i)
      expect(called).toBe(false)
    } finally {
      store.close()
    }
  })

  it('respects wmDrafts.promoteOnPublish=false and cleans old cursor when moving across subgraphs', async () => {
    const dir = mkDir()
    const store = openStore({ dataDir: dir })
    const shares: Array<{ subGraphName?: string; kaName: string }> = []

    try {
      const cfg = parseConfig(
        {
          dataDir: dir,
          mode: 'collaborative',
          inbound: { mode: 'dkg-mount', automaticPublishing: false },
          workspaces: [
            {
              workspaceId: 'urn:uuid:33333333-3333-4333-8333-333333333333',
              contextGraphId: '0x1/cg',
              namespaces: ['/dkg/'],
              wikijs: {
                baseUrl: 'http://127.0.0.1:3000',
                siteId: '0f8fad5b-d9cb-469f-a165-70867728950e',
                token: 'tok-wiki-secret-123456'
              },
              dkg: { baseUrl: 'http://127.0.0.1:9200', token: 'dtok' },
              mount: {
                enabled: true,
                mountRoot: '/dkg',
                graphSlug: 'team',
                subgraphs: ['alpha', 'beta'],
                wmDrafts: { enabled: true, promoteOnPublish: false, promoteOnMoveOutOfDrafts: true },
                swmRefresh: { enabled: false }
              }
            }
          ]
        },
        {}
      )

      let currentPages = [
        {
          id: 'p-draft',
          path: 'dkg/team/alpha/drafts/my-note',
          locale: 'en',
          title: 'Draft Note',
          content: '# Draft\nHello\n',
          publishState: 'published' as const,
          updatedAt: '2026-11-23T12:00:00.000Z'
        },
        {
          id: 'p-move',
          path: 'dkg/team/alpha/plans/roadmap',
          locale: 'en',
          title: 'Roadmap',
          content: '# Roadmap\nInitial\n',
          publishState: 'published' as const,
          updatedAt: '2026-11-23T12:00:00.000Z'
        }
      ]

      const fakeWiki = {
        getBootstrap: async () => ({
          user: { authenticated: true, permissions: ['pages:read', 'pages'] }
        }),
        searchPages: async (opts: { limit: number; offset: number }) =>
          opts.offset === 0
            ? currentPages.map((p) => ({
                id: p.id,
                path: p.path,
                locale: p.locale,
                title: p.title,
                updatedAt: p.updatedAt
              }))
            : [],
        getPageById: async (id: string) => currentPages.find((p) => p.id === id),
        createPage: async () => ({ id: 'created', path: '', locale: 'en', title: '', content: '' }),
        updatePage: async () => ({ id: 'updated', path: '', locale: 'en', title: '', content: '' })
      } as unknown as WikiJsClient

      const fakeDkg = {
        getAgentIdentity: async () => ({
          agentDid: 'did:dkg:agent:alice',
          agentAddress: '0xalice'
        }),
        listParticipants: async () => ({ allowedAgents: ['did:dkg:agent:alice'] }),
        listSubGraphs: async () => [],
        createSubGraph: async () => ({}),
        querySparql: async () => ({ bindings: [] }),
        createKnowledgeAsset: async () => ({}),
        discardWm: async () => ({}),
        writeWm: async () => ({}),
        finalizeWm: async () => ({}),
        shareSwm: async (kaName: string, input: { subGraphName?: string }) => {
          shares.push({ kaName, ...(input.subGraphName ? { subGraphName: input.subGraphName } : {}) })
          return { swmShared: true }
        }
      } as unknown as DkgClient

      // Cycle 1: p-draft (in drafts/ with published state) must NOT promote when promoteOnPublish=false;
      // p-move (in alpha/plans/) shares to alpha.
      const r1 = await syncCollaborativeWorkspace({
        config: cfg,
        workspace: cfg.workspaces[0]!,
        wiki: fakeWiki,
        dkg: fakeDkg,
        store,
        authorIdentity: 'did:dkg:agent:alice',
        dryRun: false
      })
      expect(r1.wmSynced).toBe(1)
      expect(r1.swmSynced).toBe(1)
      expect(shares).toEqual([{ kaName: 'roadmap', subGraphName: 'alpha' }])

      // Move p-move from alpha/plans/ to beta/plans/
      shares.length = 0
      currentPages = [
        currentPages[0]!,
        {
          ...currentPages[1]!,
          path: 'dkg/team/beta/plans/roadmap',
          updatedAt: '2026-11-23T12:05:00.000Z'
        }
      ]

      // Cycle 2: beta gets roadmap; alpha cursor must be cleaned up and NOT re-published in Phase C
      await syncCollaborativeWorkspace({
        config: cfg,
        workspace: cfg.workspaces[0]!,
        wiki: fakeWiki,
        dkg: fakeDkg,
        store,
        authorIdentity: 'did:dkg:agent:alice',
        dryRun: false
      })
      expect(shares).toEqual([{ kaName: 'roadmap', subGraphName: 'beta' }])
      expect(store.getCursor('mount:asset:0x1/cg:alpha:roadmap')).toBeUndefined()
      expect(store.getCursor('mount:asset:0x1/cg:beta:roadmap')).toBeDefined()
    } finally {
      store.close()
    }
  })
})
