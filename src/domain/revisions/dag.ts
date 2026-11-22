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

export interface PlacedRevision extends RevisionRef {
  acceptance: string
}

interface LocalRevisionRow {
  revision_id: string
  parents_json: string
  acceptance: string
}

/**
 * Local rows whose whole ancestry is present, so they can be trusted as parents.
 * `accepted`/`superseded` rows are verified; a `proposed` row only once every
 * parent is. A retained gap and everything below it stay unverified (SYNC_PROTOCOL §5).
 */
export function verifiedReachableRevisionIds(rows: readonly LocalRevisionRow[]): Set<string> {
  const ids = new Set(rows.map((row) => row.revision_id))
  const verified = new Set(
    rows.filter((row) => row.acceptance !== 'proposed').map((row) => row.revision_id)
  )
  const dependents = new Map<string, string[]>()
  const remaining = new Map<string, number>()
  for (const row of rows) {
    if (verified.has(row.revision_id)) continue
    const parents = JSON.parse(row.parents_json) as string[]
    // A parent missing from the page is a hole no arrival here can close.
    if (parents.some((parentId) => !ids.has(parentId))) continue
    const unresolved = parents.filter((parentId) => !verified.has(parentId))
    remaining.set(row.revision_id, unresolved.length)
    for (const parentId of unresolved) {
      dependents.set(parentId, [...(dependents.get(parentId) ?? []), row.revision_id])
    }
  }
  const stack = rows
    .filter((row) => remaining.get(row.revision_id) === 0)
    .map((row) => row.revision_id)
  for (const revisionId of stack) verified.add(revisionId)
  while (stack.length > 0) {
    const revisionId = stack.pop()!
    for (const child of dependents.get(revisionId) ?? []) {
      const left = (remaining.get(child) ?? 1) - 1
      remaining.set(child, left)
      if (left === 0 && !verified.has(child)) {
        verified.add(child)
        stack.push(child)
      }
    }
  }
  return verified
}

/**
 * A revision whose parent is not local has unverified history. It is a gap to
 * recover, never a diverged branch, so it must not become an active tip.
 */
export function activeTipIds(
  rows: readonly LocalRevisionRow[],
  acceptedHeadIds: readonly string[]
): string[] {
  const known = new Set([...verifiedReachableRevisionIds(rows), ...acceptedHeadIds])
  const cited = new Set(rows.flatMap((row) => JSON.parse(row.parents_json) as string[]))
  const ids = new Set(acceptedHeadIds)
  for (const row of rows) {
    if (row.acceptance !== 'proposed' || cited.has(row.revision_id)) continue
    const parents = JSON.parse(row.parents_json) as string[]
    if (parents.some((parentId) => !known.has(parentId))) continue
    ids.add(row.revision_id)
  }
  return sortedRevisionIds(ids)
}

/**
 * An accepted duplicate of a tip (same parents, same content) is not a branch:
 * citing it is equivalent to citing the tip it duplicates.
 */
export function contentEqualAliases(
  revisions: readonly PlacedRevision[],
  tips: readonly RevisionRef[]
): Map<string, string> {
  const aliases = new Map<string, string>()
  const tipIds = new Set(tips.map((tip) => tip.revisionId))
  for (const row of revisions) {
    if (row.acceptance !== 'accepted' || tipIds.has(row.revisionId)) continue
    const tip = tips.find(
      (candidate) =>
        candidate.contentHash === row.contentHash &&
        sameParentSet(candidate.parentRevisionIds, row.parentRevisionIds)
    )
    if (tip) aliases.set(row.revisionId, tip.revisionId)
  }
  return aliases
}

export interface ClassifyOptions {
  /** A `divergent` page is resolved only by a merge citing every tip. */
  divergent?: boolean
  /** revisionId -> tip it duplicates; citing the duplicate cites the tip. */
  tipAliases?: ReadonlyMap<string, string>
}

/**
 * Inbound decision table from DATA_MODEL §4. A gap dominates every other
 * answer: an unverified parent means the history cannot be applied yet.
 */
export function classifyIncomingRevision(
  incoming: RevisionRef,
  acceptedTips: readonly RevisionRef[],
  knownRevisionIds: ReadonlySet<string>,
  options: ClassifyOptions = {}
): IncomingClassification {
  const missingParentIds = incoming.parentRevisionIds.filter(
    (parentId) => !knownRevisionIds.has(parentId)
  )
  if (missingParentIds.length > 0) return { kind: 'missing-parent', missingParentIds }

  const parents = [
    ...new Set(incoming.parentRevisionIds.map(
      (parentId) => options.tipAliases?.get(parentId) ?? parentId
    ))
  ]
  const tipIds = acceptedTips.map((tip) => tip.revisionId)
  const citesEveryTip = tipIds.every((tipId) => parents.includes(tipId))

  if (acceptedTips.length === 0) {
    return incoming.parentRevisionIds.length === 0
      ? { kind: 'fast-forward' }
      : { kind: 'divergent' }
  }

  if (citesEveryTip) {
    // Citing more parents than the tip set is a merge even when one tip exists:
    // that is how a retained `proposed` branch is resolved.
    if (parents.length > acceptedTips.length || acceptedTips.length > 1) return { kind: 'merge' }
    // An unaware peer citing only the accepted tip would silently overwrite a branch.
    if (options.divergent === true) return { kind: 'divergent' }
    return { kind: 'fast-forward' }
  }

  const equal = acceptedTips.find(
    (tip) =>
      tip.contentHash === incoming.contentHash &&
      sameParentSet(tip.parentRevisionIds, parents)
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
