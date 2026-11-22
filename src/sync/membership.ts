import type { DkgClient } from '../adapters/dkg/client.js'
import type { WorkspaceConfig } from '../config/index.js'

export type MembershipErrorCode = 'NOT_A_MEMBER' | 'MEMBERSHIP_UNAVAILABLE'

/** A live authorization refusal; a revoked member is never treated as a cached grant. */
export class MembershipError extends Error {
  readonly code: MembershipErrorCode

  constructor(code: MembershipErrorCode) {
    super(code)
    this.name = 'MembershipError'
    this.code = code
  }
}

export function normalizeAgentIdentity(value: string): string {
  const lower = value.trim().toLowerCase()
  return lower.startsWith('did:dkg:agent:') ? lower.slice('did:dkg:agent:'.length) : lower
}

/**
 * Current DKG membership is authority; cached config and SQLite rows are not.
 * An unavailable participants endpoint fails closed as `MEMBERSHIP_UNAVAILABLE`.
 */
export async function assertCurrentMembership(
  dkg: DkgClient,
  workspace: Pick<WorkspaceConfig, 'contextGraphId'>
): Promise<void> {
  let identity: Awaited<ReturnType<DkgClient['getAgentIdentity']>>
  let participants: Awaited<ReturnType<DkgClient['listParticipants']>>
  try {
    identity = await dkg.getAgentIdentity()
    participants = await dkg.listParticipants(workspace.contextGraphId)
  } catch {
    throw new MembershipError('MEMBERSHIP_UNAVAILABLE')
  }
  const self = normalizeAgentIdentity(
    identity.agentDid ?? `did:dkg:agent:${identity.agentAddress}`
  )
  const members = new Set(participants.allowedAgents.map(normalizeAgentIdentity))
  if (members.has(self)) return

  // On DKG v10.0.27, `/participants` only lists curated allowlist entries; the CG
  // curator or an open/public CG member reports `callerInvolved: true` in `/list`.
  let graphs: Awaited<ReturnType<DkgClient['listContextGraphs']>>
  try {
    graphs = await dkg.listContextGraphs()
  } catch {
    throw new MembershipError('MEMBERSHIP_UNAVAILABLE')
  }
  const graph = graphs.find((entry) => entry.id === workspace.contextGraphId)
  if (graph?.callerInvolved === true) return
  throw new MembershipError('NOT_A_MEMBER')
}
