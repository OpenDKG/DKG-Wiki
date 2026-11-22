export interface RevisionRef {
  revisionId: string
  parentRevisionIds: readonly string[]
  contentHash: string
}

export type IncomingClassification =
  | { kind: 'fast-forward' }
  | { kind: 'merge' }
  | { kind: 'content-equal'; revisionId: string }
  | { kind: 'divergent' }
  | { kind: 'missing-parent'; missingParentIds: string[] }

export type DagErrorCode = 'MERGE_MISSING_TIP'

export class DagError extends Error {
  readonly code: DagErrorCode

  constructor(code: DagErrorCode, message: string) {
    super(message)
    this.name = 'DagError'
    this.code = code
  }
}

function sameParentSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const set = new Set(left)
  return right.every((id) => set.has(id))
}

/**
 * Inbound decision table from DATA_MODEL §4. A gap dominates every other
 * answer: an unverified parent means the history cannot be applied yet.
 */
export function classifyIncomingRevision(
  incoming: RevisionRef,
  acceptedTips: readonly RevisionRef[],
  knownRevisionIds: ReadonlySet<string>
): IncomingClassification {
  const missingParentIds = incoming.parentRevisionIds.filter(
    (parentId) => !knownRevisionIds.has(parentId)
  )
  if (missingParentIds.length > 0) return { kind: 'missing-parent', missingParentIds }

  const tipIds = acceptedTips.map((tip) => tip.revisionId)
  const citesEveryTip = tipIds.every((tipId) => incoming.parentRevisionIds.includes(tipId))

  if (acceptedTips.length === 0) {
    return incoming.parentRevisionIds.length === 0
      ? { kind: 'fast-forward' }
      : { kind: 'divergent' }
  }

  if (citesEveryTip) {
    // Citing more parents than the tip set is a merge even when one tip exists:
    // that is how a retained `proposed` branch is resolved.
    if (incoming.parentRevisionIds.length > acceptedTips.length) return { kind: 'merge' }
    return acceptedTips.length === 1 ? { kind: 'fast-forward' } : { kind: 'merge' }
  }

  const equal = acceptedTips.find(
    (tip) =>
      tip.contentHash === incoming.contentHash &&
      sameParentSet(tip.parentRevisionIds, incoming.parentRevisionIds)
  )
  if (equal) return { kind: 'content-equal', revisionId: equal.revisionId }

  return { kind: 'divergent' }
}

/** A merge must cite every current tip; otherwise a branch would be lost silently. */
export function validateMergeParents(
  parentRevisionIds: readonly string[],
  acceptedTipIds: readonly string[]
): void {
  const missing = acceptedTipIds.filter((tipId) => !parentRevisionIds.includes(tipId))
  if (missing.length > 0) {
    throw new DagError(
      'MERGE_MISSING_TIP',
      `merge does not cite accepted tip(s): ${missing.join(', ')}`
    )
  }
}

/**
 * Merge parents are ordered by revision id, never by arrival or wall-clock
 * (DATA_MODEL §4). Callers that build a merge use this; a received merge keeps
 * the order it was hashed with.
 */
export function sortedRevisionIds(ids: Iterable<string>): string[] {
  return [...new Set(ids)].sort()
}

/** Sorted every-tip parent list for a new merge, refusing a dropped branch. */
export function mergeParentIds(
  allTipIds: readonly string[],
  extraParentIds: readonly string[] = []
): string[] {
  const parents = sortedRevisionIds([...allTipIds, ...extraParentIds])
  validateMergeParents(parents, allTipIds)
  return parents
}
