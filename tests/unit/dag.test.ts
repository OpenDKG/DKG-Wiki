import { describe, expect, it } from 'vitest'
import {
  classifyIncomingRevision,
  DagError,
  validateMergeParents,
  type RevisionRef
} from '../../src/domain/revisions/dag.js'

const rev = (id: string, parents: string[], contentHash = `hash-${id}`): RevisionRef => ({
  revisionId: `sha256:${id.padEnd(64, '0')}`,
  parentRevisionIds: parents,
  contentHash
})

const r1 = rev('1', [])
const r2 = rev('2', [r1.revisionId])
const r3 = rev('3', [r1.revisionId])

describe('revision DAG', () => {
  it('applies a genesis revision with no accepted tips', () => {
    expect(classifyIncomingRevision(r1, [], new Set())).toEqual({ kind: 'fast-forward' })
  })

  it('classifies a single-parent extension as fast-forward', () => {
    expect(classifyIncomingRevision(r2, [r1], new Set([r1.revisionId]))).toEqual({
      kind: 'fast-forward'
    })
  })

  it('classifies a revision citing every tip as a merge', () => {
    const merge = rev('9', [r1.revisionId, r2.revisionId], 'merged')
    expect(
      classifyIncomingRevision(merge, [r1, r2], new Set([r1.revisionId, r2.revisionId]))
    ).toEqual({ kind: 'merge' })
  })

  it('marks a same-parent, same-content sibling as content-equal', () => {
    const sibling = rev('8', [r1.revisionId], r2.contentHash)
    expect(
      classifyIncomingRevision(sibling, [r2], new Set([r1.revisionId, r2.revisionId]))
    ).toEqual({ kind: 'content-equal', revisionId: r2.revisionId })
  })

  it('retains a sibling with different content as divergent', () => {
    expect(
      classifyIncomingRevision(r3, [r2], new Set([r1.revisionId, r2.revisionId]))
    ).toEqual({ kind: 'divergent' })
  })

  it('reports an unknown parent as a gap before any other decision', () => {
    const missing = 'sha256:' + 'f'.repeat(64)
    const incoming = rev('7', [missing], r2.contentHash)
    expect(classifyIncomingRevision(incoming, [r2], new Set([r2.revisionId]))).toEqual({
      kind: 'missing-parent',
      missingParentIds: [missing]
    })
  })

  it('refuses a merge that drops a tip', () => {
    expect(() => validateMergeParents([r1.revisionId], [r1.revisionId, r2.revisionId])).toThrow(
      DagError
    )
    try {
      validateMergeParents([r1.revisionId], [r1.revisionId, r2.revisionId])
    } catch (error) {
      expect((error as DagError).code).toBe('MERGE_MISSING_TIP')
    }
    expect(() =>
      validateMergeParents([r1.revisionId, r2.revisionId], [r1.revisionId, r2.revisionId])
    ).not.toThrow()
  })
})
