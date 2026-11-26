// SPDX-License-Identifier: GPL-3.0-or-later
export const GITHUB_CAPABILITIES = [
  'github.read',
  'github.comment',
  'github.modify_labels_state',
  'github.open_pr',
  'github.merge_pr'
] as const

export type GithubCapability = (typeof GITHUB_CAPABILITIES)[number]

export interface CapabilityPrincipal {
  kind: 'human' | 'agent' | 'system'
  capabilities: readonly string[]
}

/**
 * Capability policy from 07-GITHUB_INTEGRATION §3.
 *
 * Humans hold every capability subject to their workspace role (checked by
 * `authorize()` before this runs). Agents only hold what their owner granted,
 * and merge is never granted: it is not a capability an agent can hold.
 */
export function hasCapability(principal: CapabilityPrincipal, capability: GithubCapability): boolean {
  if (capability === 'github.merge_pr') return principal.kind === 'human'
  if (principal.kind === 'human') return true
  return principal.capabilities.includes(capability)
}

export function capabilitiesFor(principal: CapabilityPrincipal): GithubCapability[] {
  return GITHUB_CAPABILITIES.filter((capability) => hasCapability(principal, capability))
}

export type GithubAction = 'comment' | 'modify_labels_state' | 'open_pr' | 'merge_pr'

export function capabilityForAction(action: GithubAction): GithubCapability {
  switch (action) {
    case 'comment':
      return 'github.comment'
    case 'modify_labels_state':
      return 'github.modify_labels_state'
    case 'open_pr':
      return 'github.open_pr'
    case 'merge_pr':
      return 'github.merge_pr'
  }
}
