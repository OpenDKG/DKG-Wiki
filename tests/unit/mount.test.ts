import { describe, expect, it } from 'vitest'
import {
  classifyMountedPath,
  isDraftPromotion,
  isSubgraphMounted,
  mountAssetPath,
  mountIndexPath,
  mountRootPath,
  mountSubgraphPath,
  sanitizeMountSlug,
  type DkgMountPolicy
} from '../../src/domain/workspaces/mount.js'

const baseMount: DkgMountPolicy = {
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
}

describe('DKG /dkg mount helpers', () => {
  it('builds canonical mount paths under /dkg', () => {
    expect(mountRootPath(baseMount)).toBe('/dkg/opendkg')
    expect(mountIndexPath(baseMount)).toBe('/dkg/opendkg/_index')
    expect(mountSubgraphPath(baseMount, 'axiom')).toBe('/dkg/opendkg/axiom')
    expect(mountAssetPath(baseMount, 'axiom', 'plans', 'phase-1')).toBe(
      '/dkg/opendkg/axiom/plans/phase-1'
    )
    expect(mountRootPath({ root: 'dkg/teams/', graphSlug: 'core' })).toBe('/dkg/teams/core')
  })

  it('sanitizes slugs and rejects empty or traversal inputs', () => {
    expect(sanitizeMountSlug('OpenDKG / Axiom v1.0')).toBe('opendkg-axiom-v1.0')
    expect(sanitizeMountSlug('  ---Hello_World---  ')).toBe('hello_world')
    for (const invalid of ['', '   ', '.', '..', '../secret', 'a/../b', '---', '.hidden']) {
      expect(() => sanitizeMountSlug(invalid)).toThrow(/Invalid mount slug/)
    }
  })

  it('checks subgraph allowlists and rejects internal or traversal names', () => {
    expect(isSubgraphMounted('axiom', { subgraphs: '*' })).toBe(true)
    expect(isSubgraphMounted('_meta', { subgraphs: '*' })).toBe(false)
    expect(isSubgraphMounted('_shared_memory', { subgraphs: ['_shared_memory'] })).toBe(false)
    expect(isSubgraphMounted('axiom/nested', { subgraphs: '*' })).toBe(false)
    expect(isSubgraphMounted('..', { subgraphs: '*' })).toBe(false)
    expect(isSubgraphMounted('axiom', { subgraphs: ['axiom', 'dkgswarm'] })).toBe(true)
    expect(isSubgraphMounted('tracabot', { subgraphs: ['axiom', 'dkgswarm'] })).toBe(false)
  })

  it('classifies index, WM drafts, collaborative SWM folders, and read-only boards', () => {
    expect(classifyMountedPath('/dkg/opendkg/_index', baseMount)).toEqual({
      inMount: true,
      role: 'index'
    })
    expect(classifyMountedPath('/dkg/opendkg/axiom/drafts/my-plan', baseMount)).toEqual({
      inMount: true,
      role: 'wm-draft',
      subGraphName: 'axiom',
      category: 'drafts',
      slug: 'my-plan'
    })
    expect(classifyMountedPath('/dkg/opendkg/axiom/plans/roadmap-v1', baseMount)).toEqual({
      inMount: true,
      role: 'swm-collaborative',
      subGraphName: 'axiom',
      category: 'plans',
      slug: 'roadmap-v1'
    })
    expect(classifyMountedPath('/dkg/opendkg/sessions/handoffs/2026/11/h1', baseMount)).toEqual({
      inMount: true,
      role: 'swm-collaborative',
      subGraphName: 'sessions',
      category: 'handoffs',
      slug: '2026/11/h1'
    })
    expect(classifyMountedPath('/dkg/opendkg/dkgswarm/decisions/adr-1', baseMount)).toEqual({
      inMount: true,
      role: 'swm-collaborative',
      subGraphName: 'dkgswarm',
      category: 'decisions',
      slug: 'adr-1'
    })
    expect(classifyMountedPath('/dkg/opendkg/axiom/orchestration/_board', baseMount)).toEqual({
      inMount: true,
      role: 'swm-readonly-board',
      subGraphName: 'axiom',
      category: 'orchestration',
      slug: '_board'
    })
  })

  it('returns inMount: false outside mount, for unmounted subgraphs, unknown folders, or traversal', () => {
    const restricted: DkgMountPolicy = { ...baseMount, subgraphs: ['axiom'] }
    expect(classifyMountedPath('/projects/axiom/overview', restricted)).toEqual({ inMount: false })
    expect(classifyMountedPath('/dkg/opendkg', restricted)).toEqual({ inMount: false })
    expect(classifyMountedPath('/dkg/other/axiom/plans/p1', restricted)).toEqual({ inMount: false })
    expect(classifyMountedPath('/dkg/opendkg/tracabot/plans/p1', restricted)).toEqual({
      inMount: false
    })
    expect(classifyMountedPath('/dkg/opendkg/_meta/plans/p1', baseMount)).toEqual({ inMount: false })
    expect(classifyMountedPath('/dkg/opendkg/axiom/unknown/p1', baseMount)).toEqual({
      inMount: false
    })
    expect(classifyMountedPath('/dkg/opendkg/axiom/plans/../drafts/p1', baseMount)).toEqual({
      inMount: false
    })
  })

  it('detects dual WM -> SWM draft promotions and blocks unsafe moves', () => {
    // 1. Publish inside drafts/
    expect(
      isDraftPromotion({
        previousPath: '/dkg/opendkg/axiom/drafts/new-plan',
        previousPublishState: 'draft',
        currentPath: '/dkg/opendkg/axiom/drafts/new-plan',
        currentPublishState: 'published',
        mount: baseMount
      })
    ).toEqual({
      promoted: true,
      reason: 'published-in-drafts',
      targetCategory: 'drafts'
    })

    // Already published in drafts/ does not re-trigger promotion
    expect(
      isDraftPromotion({
        previousPath: '/dkg/opendkg/axiom/drafts/new-plan',
        previousPublishState: 'published',
        currentPath: '/dkg/opendkg/axiom/drafts/new-plan',
        currentPublishState: 'published',
        mount: baseMount
      })
    ).toEqual({ promoted: false })

    // 2. Move out of drafts/ into plans/handoffs/decisions
    for (const category of ['plans', 'handoffs', 'decisions'] as const) {
      expect(
        isDraftPromotion({
          previousPath: '/dkg/opendkg/axiom/drafts/new-plan',
          previousPublishState: 'draft',
          currentPath: `/dkg/opendkg/axiom/${category}/new-plan`,
          currentPublishState: 'published',
          mount: baseMount
        })
      ).toEqual({
        promoted: true,
        reason: 'moved-out-of-drafts',
        targetCategory: category
      })
    }

    // Never promotes into read-only orchestration board or outside mount
    expect(
      isDraftPromotion({
        previousPath: '/dkg/opendkg/axiom/drafts/new-plan',
        previousPublishState: 'draft',
        currentPath: '/dkg/opendkg/axiom/orchestration/_board',
        currentPublishState: 'published',
        mount: baseMount
      })
    ).toEqual({ promoted: false })
    expect(
      isDraftPromotion({
        previousPath: '/dkg/opendkg/axiom/drafts/new-plan',
        previousPublishState: 'draft',
        currentPath: '/projects/axiom/new-plan',
        currentPublishState: 'published',
        mount: baseMount
      })
    ).toEqual({ promoted: false })

    // Respects disabled promotion flags
    const disabledPublish: DkgMountPolicy = {
      ...baseMount,
      wmDrafts: { enabled: true, promoteOnPublish: false, promoteOnMoveOutOfDrafts: false }
    }
    expect(
      isDraftPromotion({
        previousPath: '/dkg/opendkg/axiom/drafts/new-plan',
        previousPublishState: 'draft',
        currentPath: '/dkg/opendkg/axiom/drafts/new-plan',
        currentPublishState: 'published',
        mount: disabledPublish
      })
    ).toEqual({ promoted: false })
    expect(
      isDraftPromotion({
        previousPath: '/dkg/opendkg/axiom/drafts/new-plan',
        previousPublishState: 'draft',
        currentPath: '/dkg/opendkg/axiom/plans/new-plan',
        currentPublishState: 'published',
        mount: disabledPublish
      })
    ).toEqual({ promoted: false })
  })
})
