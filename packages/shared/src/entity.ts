// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The Unified Entity model (03-SYSTEM_ARCHITECTURE §2).
 *
 * Every workspace object is a node with the same envelope. Adding a type or a
 * relation is a schema change, not an improvisation: the unions below are the
 * single source of truth for packages, the API and the UI.
 */

export const NODE_TYPES = [
  'page',
  'note',
  'notebook',
  'source',
  'task',
  'handoff',
  'message',
  'decision',
  'file',
  'github_issue',
  'github_pull_request',
  'whiteboard',
  'card'
] as const

export type NodeType = (typeof NODE_TYPES)[number]

export const PRINCIPAL_KINDS = ['human', 'agent', 'system'] as const

export type PrincipalKind = (typeof PRINCIPAL_KINDS)[number]

export const LINK_RELATIONS = [
  'parent',
  'references',
  'cites',
  'implements',
  'blocks',
  'attached_to',
  'produced',
  'mentions',
  'duplicate_of'
] as const

export type LinkRelation = (typeof LINK_RELATIONS)[number]

export interface Principal {
  readonly id: string
  readonly kind: PrincipalKind
  readonly displayName: string
  /** An agent always has an owner; a human does not. */
  readonly ownerPrincipalId: string | null
  readonly status: 'active' | 'suspended'
}

export interface NodeEnvelope {
  readonly id: string
  readonly type: NodeType
  readonly workspaceId: string
  readonly projectId: string
  readonly moduleId: string | null
  readonly key: string
  readonly title: string
  /** The document body. Empty for types that carry their payload in `meta`. */
  readonly body: string
  /** Per-type state machine; the closed set lives beside each type. */
  readonly status: string
  /** Monotonic per node; the value behind ETag and If-Match. */
  readonly version: number
  readonly createdBy: string
  readonly updatedBy: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly deletedAt: string | null
  /** Set only once the revision reached persistent provenance. */
  readonly dkgRef: string | null
  /** Operational lease for tasks; not part of the entity version. */
  readonly leaseOwner: string | null
  readonly leaseExpiresAt: string | null
  readonly meta: Readonly<Record<string, unknown>>
}

export interface NodeLink {
  readonly id: string
  readonly fromNodeId: string
  readonly toNodeId: string
  readonly relation: LinkRelation
  readonly createdBy: string
  readonly createdAt: string
  readonly meta: Readonly<Record<string, unknown>>
}

export interface NodeRevision {
  readonly id: string
  readonly nodeId: string
  readonly version: number
  readonly snapshot: Readonly<Record<string, unknown>>
  readonly diff: Readonly<Record<string, unknown>> | null
  readonly authorPrincipalId: string
  /** The task, handoff or pull request that justified the change. */
  readonly causeNodeId: string | null
  readonly createdAt: string
}

/** Memory delivery state (04-DKG_MEMORY_ARCHITECTURE). */
export const DELIVERY_STATES = [
  'LOCAL_ONLY',
  'QUEUED_FOR_PEER',
  'DELIVERED_ACKED',
  'FAILED_RETRY'
] as const

export type DeliveryState = (typeof DELIVERY_STATES)[number]

export const FIDELITIES = ['confirmed', 'restored', 'partial', 'missing'] as const

export type Fidelity = (typeof FIDELITIES)[number]

export const SMART_CARD_LABELS = [
  'module',
  'document',
  'task',
  'issue',
  'pull_request',
  'decision',
  'asset'
] as const

export type SmartCardLabel = (typeof SMART_CARD_LABELS)[number]
