import type { LinkRelation, NodeEnvelope, NodeLink, NodeRevision, NodeType } from '@opendkg/shared'

export type { LinkRelation, NodeEnvelope, NodeLink, NodeRevision, NodeType }

export type Role = 'viewer' | 'member' | 'maintainer' | 'admin'

export interface SessionInfo {
  principal: {
    id: string
    kind: 'human' | 'agent' | 'system'
    displayName: string
    ownerPrincipalId: string | null
  }
  memberships: {
    workspaceId: string
    workspaceName: string | null
    role: Role
    moduleId: string | null
  }[]
}

export interface WorkspaceRow {
  id: string
  slug: string
  name: string
  createdAt: string
}

export interface ProjectRow {
  id: string
  workspaceId: string
  slug: string
  name: string
  createdAt: string
}

export interface ModuleRow {
  id: string
  projectId: string
  slug: string
  name: string
}

export interface ModuleSummaryRow {
  moduleId: string
  workspaceId: string
  summary: string
  updatedBy: string
  updatedAt: string
}

export interface RadarEntry {
  module: ModuleRow
  summary: ModuleSummaryRow | null
}

export interface MemberRow {
  membershipId: string
  principalId: string
  displayName: string
  kind: 'human' | 'agent' | 'system'
  role: Role
  moduleId: string | null
}

export interface AgentRow {
  id: string
  displayName: string
  ownerPrincipalId: string | null
  status: 'active' | 'suspended' | 'revoked'
  capabilities: string[]
  role: Role
}

export interface TreeNode {
  node: NodeEnvelope
  children: TreeNode[]
}

export interface ProposalRow {
  id: string
  nodeId: string
  workspaceId: string
  baseVersion: number
  body: string
  summary: string
  authorPrincipalId: string
  status: 'open' | 'accepted' | 'rejected' | 'superseded'
  decidedBy: string | null
  decidedAt: string | null
  decisionNote: string | null
  createdAt: string
}

export interface BacklinkItem {
  relation: LinkRelation
  node: NodeEnvelope
}

export interface ProvenanceInfo {
  nodeId: string
  version: number
  dkgRef: string | null
  deliveryState: 'LOCAL_ONLY' | 'QUEUED_FOR_PEER' | 'DELIVERED_ACKED' | 'FAILED_RETRY' | 'CONFIRMED'
  fidelity: 'local_only' | 'confirmed' | 'restored' | 'partial' | 'missing'
  latestRevision: {
    version: number
    authorPrincipalId: string
    createdAt: string
    hash: string | null
  } | null
  revisionCount: number
}

export interface GithubRepositoryRow {
  id: string
  workspaceId: string
  moduleId: string | null
  fullName: string
  defaultBranch: string
  createdAt: string
  lastSyncedAt: string | null
}

export interface GithubObjectRow {
  id: string
  repoId: string
  kind: 'issue' | 'pull_request'
  number: number
  state: string
  title: string
  authorLogin: string
  checks: string
  reviewState: string
  bodyDigest: string
  updatedAt: string
  createdAt: string
}

export interface LedgerEventRow {
  id: string
  seq: number
  type: string
  principalId: string
  nodeId: string | null
  nodeTitle: string | null
  nodeKey: string | null
  nodeType: string | null
  moduleId: string | null
  payload: Record<string, unknown>
  hash: string
  createdAt: string
}

export interface HeatmapCell {
  day: string
  bucket: string
  count: number
}

export interface ProblemDetail {
  type?: string
  title: string
  status: number
  code?: string
  detail?: string
}
