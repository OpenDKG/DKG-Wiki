import { normalizePath } from './policy.js'

export const MOUNT_CATEGORIES = [
  'drafts',
  'plans',
  'handoffs',
  'decisions',
  'orchestration'
] as const

export type MountCategory = (typeof MOUNT_CATEGORIES)[number]

export type MountFolderRole =
  | 'index'
  | 'wm-draft'
  | 'swm-collaborative'
  | 'swm-readonly-board'

export const MOUNT_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

export interface MountCategoryFolders {
  drafts: string
  plans: string
  handoffs: string
  decisions: string
  orchestration: string
}

export interface DkgMountPolicy {
  root: string
  graphSlug: string
  subgraphs: '*' | string[]
  categories: MountCategoryFolders
  wmDrafts: {
    enabled: boolean
    promoteOnPublish: boolean
    promoteOnMoveOutOfDrafts: boolean
  }
  swmRefresh: {
    enabled: boolean
    activeOnly: boolean
    recentHandoffsLimit: number
    refreshBeforeTtlDays: number
  }
}

export type MountedPathClassification =
  | { inMount: false }
  | {
      inMount: true
      role: 'index'
      subGraphName?: undefined
      category?: undefined
      slug?: undefined
    }
  | {
      inMount: true
      role: Exclude<MountFolderRole, 'index'>
      subGraphName: string
      category: MountCategory
      slug: string
    }

export interface DraftPromotionDecision {
  promoted: boolean
  reason?: 'published-in-drafts' | 'moved-out-of-drafts'
  targetCategory?: MountCategory
}

function hasTraversalSegment(raw: string): boolean {
  return raw
    .replace(/\\/g, '/')
    .split('/')
    .some((segment) => segment === '.' || segment === '..')
}

/** Normalize an arbitrary name into a safe single-segment mount slug. */
export function sanitizeMountSlug(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  if (trimmed === '' || trimmed === '.' || trimmed === '..' || trimmed.includes('..')) {
    throw new Error(`Invalid mount slug: ${raw}`)
  }
  const slug = trimmed
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '')
  if (!MOUNT_SLUG_PATTERN.test(slug)) {
    throw new Error(`Invalid mount slug: ${raw}`)
  }
  return slug
}

/** Canonical Wiki.js folder root for a mounted Context Graph (e.g. `/dkg/opendkg`). */
export function mountRootPath(mount: Pick<DkgMountPolicy, 'root' | 'graphSlug'>): string {
  return normalizePath(`${normalizePath(mount.root)}/${mount.graphSlug}`)
}

export function mountIndexPath(mount: Pick<DkgMountPolicy, 'root' | 'graphSlug'>): string {
  return `${mountRootPath(mount)}/_index`
}

export function mountSubgraphPath(
  mount: Pick<DkgMountPolicy, 'root' | 'graphSlug'>,
  subGraphName: string
): string {
  return `${mountRootPath(mount)}/${subGraphName}`
}

export function mountAssetPath(
  mount: Pick<DkgMountPolicy, 'root' | 'graphSlug' | 'categories'>,
  subGraphName: string,
  category: MountCategory,
  slug: string
): string {
  return `${mountSubgraphPath(mount, subGraphName)}/${mount.categories[category]}/${slug}`
}

/** Internal `_`-prefixed daemon subgraphs and traversal names are never mounted. */
export function isSubgraphMounted(
  subGraphName: string,
  mount: Pick<DkgMountPolicy, 'subgraphs'>
): boolean {
  if (
    subGraphName === '' ||
    subGraphName.startsWith('_') ||
    subGraphName.includes('/') ||
    subGraphName.includes('\\') ||
    hasTraversalSegment(subGraphName)
  ) {
    return false
  }
  return mount.subgraphs === '*' || mount.subgraphs.includes(subGraphName)
}

function categoryRole(category: MountCategory): Exclude<MountFolderRole, 'index'> {
  if (category === 'drafts') return 'wm-draft'
  if (category === 'orchestration') return 'swm-readonly-board'
  return 'swm-collaborative'
}

/** Classify a Wiki.js page path against a workspace's `/dkg/<graphSlug>` mount policy. */
export function classifyMountedPath(
  path: string,
  mount: DkgMountPolicy
): MountedPathClassification {
  if (hasTraversalSegment(path)) return { inMount: false }

  const normalized = normalizePath(path)
  const root = mountRootPath(mount)
  if (!normalized.startsWith(`${root}/`)) return { inMount: false }

  const relative = normalized.slice(root.length + 1)
  if (relative === '_index') return { inMount: true, role: 'index' }

  const segments = relative.split('/')
  if (segments.length < 3) return { inMount: false }

  const subGraphName = segments[0]
  const folder = segments[1]
  const slug = segments.slice(2).join('/')
  if (!subGraphName || !folder || !slug) return { inMount: false }
  if (!isSubgraphMounted(subGraphName, mount)) return { inMount: false }

  const category = MOUNT_CATEGORIES.find((entry) => mount.categories[entry] === folder)
  if (category === undefined) return { inMount: false }

  return {
    inMount: true,
    role: categoryRole(category),
    subGraphName,
    category,
    slug
  }
}

/**
 * Determine whether a Wiki.js edit or move promotes a Working Memory draft into
 * Shared Working Memory (ADR-0015). Only drafts inside `drafts/` can promote, and
 * moves into `orchestration/` or outside the mount never trigger promotion.
 */
export function isDraftPromotion(input: {
  previousPath: string
  previousPublishState?: string
  currentPath: string
  currentPublishState?: string
  mount: DkgMountPolicy
}): DraftPromotionDecision {
  const previous = classifyMountedPath(input.previousPath, input.mount)
  const current = classifyMountedPath(input.currentPath, input.mount)

  if (!previous.inMount || previous.role !== 'wm-draft' || !current.inMount) {
    return { promoted: false }
  }

  if (current.role === 'wm-draft') {
    if (
      input.mount.wmDrafts.promoteOnPublish &&
      input.previousPublishState !== 'published' &&
      input.currentPublishState === 'published'
    ) {
      return { promoted: true, reason: 'published-in-drafts', targetCategory: 'drafts' }
    }
    return { promoted: false }
  }

  if (current.role === 'swm-collaborative') {
    if (input.mount.wmDrafts.promoteOnMoveOutOfDrafts) {
      return {
        promoted: true,
        reason: 'moved-out-of-drafts',
        targetCategory: current.category
      }
    }
    return { promoted: false }
  }

  return { promoted: false }
}
