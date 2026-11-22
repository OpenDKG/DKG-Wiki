import { describe, expect, it } from 'vitest'
import {
  detectCrossGraphMove,
  evaluatePageForExport,
  isExcludedPath,
  matchPagePath,
  matchWorkspace,
  normalizePath,
  type WorkspacePolicy
} from '../../src/domain/workspaces/policy.js'

const docs: WorkspacePolicy = {
  workspaceId: 'urn:uuid:33333333-3333-4333-8333-333333333333',
  contextGraphId: 'docs',
  namespaces: ['/docs', '/docs/api'],
  excludePaths: ['/docs/private']
}
const handbook: WorkspacePolicy = {
  workspaceId: 'urn:uuid:44444444-4444-4444-8444-444444444444',
  contextGraphId: 'handbook',
  namespaces: ['/handbook'],
  excludePaths: []
}
const workspaces = [docs, handbook]

describe('workspace policy', () => {
  it('normalises paths before matching', () => {
    expect(normalizePath('docs//onboarding/')).toBe('/docs/onboarding')
    expect(normalizePath('/')).toBe('/')
    expect(normalizePath('//handbook///a//')).toBe('/handbook/a')
  })

  it('uses the longest namespace prefix across workspaces', () => {
    expect(matchWorkspace('/docs/api/v1', workspaces)?.contextGraphId).toBe('docs')
    expect(matchWorkspace('/handbook/a', workspaces)?.contextGraphId).toBe('handbook')
    expect(matchWorkspace('/hr/salaries', workspaces)).toBeUndefined()
    expect(matchWorkspace('/docsx/a', workspaces)).toBeUndefined()
  })

  it('excludes explicit path prefixes only', () => {
    expect(isExcludedPath('/docs/private/plan', docs)).toBe(true)
    expect(isExcludedPath('/docs/privateer', docs)).toBe(false)
    expect(isExcludedPath('/docs/public', docs)).toBe(false)
  })

  it('skips pages outside the allowlist, excluded, private, locked or not published', () => {
    const allowed = evaluatePageForExport(
      { path: '/docs/guide', publishState: 'published' },
      workspaces
    )
    expect(allowed).toEqual({ allowed: true, workspace: docs })

    expect(evaluatePageForExport({ path: '/hr/salaries' }, workspaces)).toEqual({
      allowed: false,
      reason: 'OUTSIDE_NAMESPACE'
    })
    expect(evaluatePageForExport({ path: '/docs/private/x' }, workspaces)).toEqual({
      allowed: false,
      reason: 'EXCLUDED_PATH'
    })
    expect(
      evaluatePageForExport({ path: '/docs/guide', isPrivate: true, publishState: 'published' }, workspaces)
    ).toEqual({ allowed: false, reason: 'PRIVATE_PAGE' })
    expect(
      evaluatePageForExport({ path: '/docs/guide', isLocked: true, publishState: 'published' }, workspaces)
    ).toEqual({ allowed: false, reason: 'PRIVATE_PAGE' })
    expect(
      evaluatePageForExport({ path: '/docs/guide', isEditLocked: true, publishState: 'published' }, workspaces)
    ).toEqual({ allowed: false, reason: 'PRIVATE_PAGE' })
    expect(evaluatePageForExport({ path: '/docs/guide' }, workspaces)).toEqual({
      allowed: false,
      reason: 'DRAFT_PAGE'
    })
    for (const publishState of ['draft', 'scheduled', 'unknown']) {
      expect(evaluatePageForExport({ path: '/docs/guide', publishState }, workspaces)).toEqual({
        allowed: false,
        reason: 'DRAFT_PAGE'
      })
    }
  })

  it('prefilters paths without granting export permission', () => {
    expect(matchPagePath('/docs/guide', workspaces)).toEqual({ allowed: true, workspace: docs })
    expect(matchPagePath('/hr/salaries', workspaces)).toEqual({
      allowed: false,
      reason: 'OUTSIDE_NAMESPACE'
    })
    expect(matchPagePath('/docs/private/x', workspaces)).toEqual({
      allowed: false,
      reason: 'EXCLUDED_PATH'
    })
  })

  it('blocks a move between two mapped context graphs', () => {
    expect(detectCrossGraphMove('/docs/guide', '/docs/reference', workspaces)).toEqual({
      allowed: true
    })
    expect(detectCrossGraphMove('/docs/guide', '/handbook/guide', workspaces)).toEqual({
      allowed: false,
      code: 'CROSS_GRAPH_MOVE_BLOCKED',
      fromContextGraphId: 'docs',
      toContextGraphId: 'handbook'
    })
    // Leaving the managed set is a removal, not a disclosure to another graph.
    expect(detectCrossGraphMove('/docs/guide', '/unmanaged/guide', workspaces)).toEqual({
      allowed: true
    })
    expect(
      detectCrossGraphMove('/docs/guide', '/handbook/guide', [
        { ...docs, allowCrossGraphMove: ['/handbook/guide'] },
        handbook
      ])
    ).toEqual({ allowed: true })
  })
})
