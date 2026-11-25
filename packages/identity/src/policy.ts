import type { IdentityStore, PrincipalRow } from '@opendkg/db'

export const ROLES = ['viewer', 'member', 'maintainer', 'admin'] as const
export type Role = (typeof ROLES)[number]

const RANK: Record<Role, number> = { viewer: 1, member: 2, maintainer: 3, admin: 4 }

export const ACTIONS = ['read', 'write', 'admin'] as const
export type Action = (typeof ACTIONS)[number]

const REQUIRED: Record<Action, number> = { read: 1, write: 2, admin: 4 }

export interface Resource {
  workspaceId: string
  /** A module-scoped grant only applies to that module; null/undefined = workspace. */
  moduleId?: string | null
}

/**
 * Effective rank is the intersection along the ownership chain: an agent can
 * never hold more than both its own grants and its owner's. Zero-privilege
 * escalation (09 §5) is this function, and it is the only place it lives.
 */
export async function effectiveRank(
  store: IdentityStore,
  principalId: string,
  resource: Resource
): Promise<number> {
  let rank = Number.POSITIVE_INFINITY
  let current: PrincipalRow | null = await store.getPrincipal(principalId)
  const seen = new Set<string>()

  for (let depth = 0; current && depth < 5; depth += 1) {
    if (seen.has(current.id)) break
    seen.add(current.id)

    if (current.status !== 'active') return 0

    const memberships = await store.listMemberships(current.id, resource.workspaceId)
    const relevant = memberships.filter(
      (membership) =>
        membership.moduleId === null ||
        (resource.moduleId !== undefined && resource.moduleId !== null && membership.moduleId === resource.moduleId)
    )
    const local = relevant.reduce((max, membership) => Math.max(max, RANK[membership.role]), 0)
    rank = Math.min(rank, local)

    if (!current.ownerPrincipalId) break
    current = await store.getPrincipal(current.ownerPrincipalId)
  }

  return Number.isFinite(rank) ? rank : 0
}

export async function authorize(
  store: IdentityStore,
  principalId: string,
  action: Action,
  resource: Resource
): Promise<boolean> {
  if (!resource.workspaceId) return false
  const rank = await effectiveRank(store, principalId, resource)
  return rank >= REQUIRED[action]
}

/** Token → principal. Revoked, expired, unknown and suspended all fail closed. */
export async function principalForToken(
  store: IdentityStore,
  tokenHash: string,
  now: Date = new Date()
): Promise<PrincipalRow | null> {
  const token = await store.findToken(tokenHash)
  if (!token) return null
  if (token.revokedAt) return null
  if (token.expiresAt && new Date(token.expiresAt).getTime() <= now.getTime()) return null

  const principal = await store.getPrincipal(token.principalId)
  if (!principal || principal.status !== 'active') return null
  return principal
}
