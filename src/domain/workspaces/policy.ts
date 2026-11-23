/** Deployment shape (ADR-0011, ADR-0015). `shared`/`protected` keep Wiki.js authoritative. */
export const BRIDGE_MODES = ['shared', 'protected', 'federated', 'collaborative'] as const
export type BridgeMode = (typeof BRIDGE_MODES)[number]

/** `federated-apply` is Mode C multi-master; `dkg-mount` is collaborative `/dkg` projection. */
export const INBOUND_MODES = ['proposals-only', 'dkg-mount', 'federated-apply'] as const
export type InboundMode = (typeof INBOUND_MODES)[number]

/** Direct Wiki.js writes need both the federated deployment and its apply policy. */
export function isFederatedApplyAllowed(mode: BridgeMode, inboundMode: InboundMode): boolean {
  return mode === 'federated' && inboundMode === 'federated-apply'
}

/** DKG folder mount projection needs both collaborative mode and dkg-mount inbound policy. */
export function isDkgMountAllowed(mode: BridgeMode, inboundMode: InboundMode): boolean {
  return mode === 'collaborative' && inboundMode === 'dkg-mount'
}

export interface WorkspacePolicy {
  workspaceId: string
  contextGraphId: string
  namespaces: string[]
  excludePaths: string[]
  /** Deployment-level `private.deny`; merged with `excludePaths` for every check. */
  privateDeny?: readonly string[]
  /** Destination paths or prefixes the operator explicitly allows across graphs. */
  allowCrossGraphMove?: readonly string[]
}

export interface PolicyPage {
  path: string
  locale?: string
  /** Unknown privacy is not permission to export. */
  isPrivate?: boolean
  isLocked?: boolean
  isEditLocked?: boolean
  publishState?: string
}

export type PolicyReason =
  | 'OUTSIDE_NAMESPACE'
  | 'EXCLUDED_PATH'
  | 'PRIVATE_PAGE'
  | 'DRAFT_PAGE'
  | 'PATH_CONFLICT'

export type PolicyDecision =
  | { allowed: true; workspace: WorkspacePolicy }
  | { allowed: false; reason: PolicyReason }

export type CrossGraphMoveDecision =
  | { allowed: true }
  | {
      allowed: false
      code: 'CROSS_GRAPH_MOVE_BLOCKED'
      fromContextGraphId: string
      toContextGraphId: string
    }

/** Canonical wiki path: leading slash, no duplicate or trailing slash. */
export function normalizePath(raw: string): string {
  let path = raw.trim()
  if (!path.startsWith('/')) path = `/${path}`
  path = path.replace(/\/{2,}/g, '/')
  if (path.length > 1) path = path.replace(/\/+$/, '')
  return path
}

function matchesPrefix(path: string, prefix: string): boolean {
  const normalized = normalizePath(prefix)
  return normalized === '/' || path === normalized || path.startsWith(`${normalized}/`)
}

/** Longest-prefix match; ties resolve to the first configured workspace. */
export function matchWorkspace(
  path: string,
  workspaces: readonly WorkspacePolicy[]
): WorkspacePolicy | undefined {
  const normalized = normalizePath(path)
  let best: WorkspacePolicy | undefined
  let bestLength = -1

  for (const workspace of workspaces) {
    for (const prefix of workspace.namespaces) {
      const length = normalizePath(prefix).length
      if (matchesPrefix(normalized, prefix) && length > bestLength) {
        best = workspace
        bestLength = length
      }
    }
  }
  return best
}

export function isExcludedPath(path: string, workspace: WorkspacePolicy): boolean {
  const normalized = normalizePath(path)
  return [...workspace.excludePaths, ...(workspace.privateDeny ?? [])].some((prefix) =>
    matchesPrefix(normalized, prefix)
  )
}

export function isPrivatePage(page: PolicyPage): boolean {
  return page.isPrivate === true || page.isLocked === true || page.isEditLocked === true
}

/**
 * Namespace/exclusion only, for search and tree items that carry no privacy or
 * lifecycle fields. Never a permission to export on its own.
 */
export function matchPagePath(
  path: string,
  workspaces: readonly WorkspacePolicy[]
): PolicyDecision {
  const workspace = matchWorkspace(path, workspaces)
  if (!workspace) return { allowed: false, reason: 'OUTSIDE_NAMESPACE' }
  if (isExcludedPath(path, workspace)) return { allowed: false, reason: 'EXCLUDED_PATH' }
  return { allowed: true, workspace }
}

/**
 * Full-page eligibility. Fails closed: an unknown publish state is a draft, and a
 * page that is locked or has edit locks never leaves the wiki.
 */
export function evaluatePageForExport(
  page: PolicyPage,
  workspaces: readonly WorkspacePolicy[]
): PolicyDecision {
  const pathDecision = matchPagePath(page.path, workspaces)
  if (!pathDecision.allowed) return pathDecision
  if (isPrivatePage(page)) return { allowed: false, reason: 'PRIVATE_PAGE' }
  if (page.publishState !== 'published') return { allowed: false, reason: 'DRAFT_PAGE' }
  return pathDecision
}

/**
 * A move between two mapped Context Graphs is a disclosure event, never a
 * rename. Moving out of the managed set (destination unmapped) is a removal.
 */
export function detectCrossGraphMove(
  fromPath: string,
  toPath: string,
  workspaces: readonly WorkspacePolicy[]
): CrossGraphMoveDecision {
  const from = matchWorkspace(fromPath, workspaces)
  const to = matchWorkspace(toPath, workspaces)
  if (!from || !to || from.contextGraphId === to.contextGraphId) return { allowed: true }
  if (from.allowCrossGraphMove?.some((prefix) => matchesPrefix(normalizePath(toPath), prefix))) {
    return { allowed: true }
  }
  return {
    allowed: false,
    code: 'CROSS_GRAPH_MOVE_BLOCKED',
    fromContextGraphId: from.contextGraphId,
    toContextGraphId: to.contextGraphId
  }
}
