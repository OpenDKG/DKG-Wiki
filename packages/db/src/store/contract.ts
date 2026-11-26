// SPDX-License-Identifier: GPL-3.0-or-later
import { canonicalJson, sha256Hex, uuidv7 } from '@opendkg/core'
import type { LinkRelation, NodeEnvelope, NodeLink, NodeRevision, NodeType } from '@opendkg/shared'
import type { ProposalRow } from './proposals.js'

/** One repository interface, two dialects. Every method is async so the API
 *  does not care whether the store is SQLite (sync driver) or PostgreSQL. */
export interface NodeStore {
  create(input: CreateNodeInput): Promise<NodeEnvelope>
  get(id: string): Promise<NodeEnvelope | null>
  getByKey(workspaceId: string, type: NodeType, key: string): Promise<NodeEnvelope | null>
  list(query: ListNodesQuery): Promise<NodeEnvelope[]>
  update(command: UpdateNodeCommand): Promise<NodeEnvelope>
  remove(command: RemoveNodeCommand): Promise<NodeEnvelope>
  link(input: CreateLinkInput): Promise<NodeLink>
  unlink(fromNodeId: string, toNodeId: string, relation: LinkRelation): Promise<boolean>
  links(nodeId: string): Promise<{ outgoing: NodeLink[]; incoming: NodeLink[] }>
  workspaceLinks(workspaceId: string, limit?: number): Promise<NodeLink[]>
  revisions(nodeId: string): Promise<NodeRevision[]>
  acceptProposal(input: {
    proposalId: string
    decidedBy: string
    note?: string | null
  }): Promise<{ node: NodeEnvelope; proposal: ProposalRow }>
  events(workspaceId: string, limit?: number): Promise<AuditEvent[]>
  eventsAfter(workspaceId: string, afterSeq: number, limit?: number): Promise<AuditEvent[]>
  getEvent(id: string): Promise<AuditEvent | null>
  recordEvent(input: RecordEventInput): Promise<AuditEvent>
  outbox(workspaceId: string, limit?: number): Promise<OutboxItem[]>
  search(query: SearchQuery): Promise<NodeEnvelope[]>
  claimOutbox(input: ClaimOutboxInput): Promise<OutboxClaim[]>
  completeOutbox(id: string): Promise<void>
  failOutbox(input: FailOutboxInput): Promise<'retried' | 'failed'>
  close(): Promise<void>
}

export interface RecordEventInput {
  workspaceId: string
  type: string
  principalId: string
  nodeId?: string | null
  payload: Record<string, unknown>
}

export interface SearchQuery {
  workspaceId: string
  moduleId?: string | null
  allowedModuleIds?: string[]
  q: string
  limit?: number
}

export interface ClaimOutboxInput {
  leaseOwner: string
  limit?: number
  leaseMs?: number
}

export interface OutboxClaim {
  id: string
  eventId: string
  consumer: string
  attempts: number
}

export interface FailOutboxInput {
  id: string
  error: string
  maxAttempts?: number
}

export interface CreateNodeInput {
  type: NodeType
  workspaceId: string
  projectId: string
  moduleId?: string | null
  key: string
  title?: string
  body?: string
  status: string
  createdBy: string
  meta?: Record<string, unknown>
  causeNodeId?: string | null
}

export interface ListNodesQuery {
  workspaceId: string
  type?: NodeType
  moduleId?: string | null
  allowedModuleIds?: string[]
  status?: string
  excludeStatus?: string
  metaEquals?: Record<string, string | boolean>
  orderBy?: 'updated_desc' | 'created_asc' | 'created_desc'
  includeDeleted?: boolean
  limit?: number
  offset?: number
}

export interface UpdateNodeCommand {
  id: string
  expectedVersion: number
  authorPrincipalId: string
  causeNodeId?: string | null
  /** `node.reverted` when the change restores an earlier revision. */
  eventType?: 'node.updated' | 'node.reverted'
  patch: {
    key?: string
    title?: string
    body?: string
    status?: string
    moduleId?: string | null
    meta?: Record<string, unknown>
    dkgRef?: string | null
  }
}

export interface RemoveNodeCommand {
  id: string
  expectedVersion: number
  authorPrincipalId: string
  causeNodeId?: string | null
}

export interface CreateLinkInput {
  fromNodeId: string
  toNodeId: string
  relation: LinkRelation
  createdBy: string
  meta?: Record<string, unknown>
}

export interface AuditEvent {
  id: string
  workspaceId: string
  seq: number
  type: string
  principalId: string
  nodeId: string | null
  payload: Record<string, unknown>
  prevHash: string | null
  hash: string
  createdAt: string
}

export interface OutboxItem {
  id: string
  eventId: string
  consumer: string
  state: 'pending' | 'leased' | 'done' | 'failed'
  attempts: number
  nextAttemptAt: string
}

export class VersionConflictError extends Error {
  constructor(
    readonly nodeId: string,
    readonly expected: number,
    readonly actual: number
  ) {
    super(`node ${nodeId} changed: expected version ${expected}, found ${actual}`)
    this.name = 'VersionConflictError'
  }
}

export class DuplicateNodeKeyError extends Error {
  constructor(readonly key: string) {
    super(`a node with key "${key}" already exists in this workspace and type`)
    this.name = 'DuplicateNodeKeyError'
  }
}

export class NodeNotFoundError extends Error {
  constructor(readonly nodeId: string) {
    super(`node ${nodeId} not found`)
    this.name = 'NodeNotFoundError'
  }
}

export class NodeDeletedError extends Error {
  constructor(readonly nodeId: string) {
    super(`node ${nodeId} has been deleted`)
    this.name = 'NodeDeletedError'
  }
}

export class DuplicateLinkError extends Error {
  constructor(
    readonly fromNodeId: string,
    readonly toNodeId: string,
    readonly relation: LinkRelation
  ) {
    super(`link ${relation} from ${fromNodeId} to ${toNodeId} already exists`)
    this.name = 'DuplicateLinkError'
  }
}

export class ProposalNotFoundError extends Error {
  constructor(readonly proposalId: string) {
    super(`proposal ${proposalId} not found`)
    this.name = 'ProposalNotFoundError'
  }
}

export class ProposalClosedError extends Error {
  constructor(readonly proposalId: string) {
    super(`proposal ${proposalId} is no longer open`)
    this.name = 'ProposalClosedError'
  }
}

export class StaleProposalError extends Error {
  constructor(readonly proposalId: string) {
    super(`node changed after proposal ${proposalId} was written`)
    this.name = 'StaleProposalError'
  }
}

/** Row shape shared by both dialects. `metaJson` is a string in SQLite and an
 *  object in PostgreSQL; the mapper handles both. */
export interface NodeRowLike {
  id: string
  type: string
  workspaceId: string
  projectId: string
  moduleId: string | null
  key: string
  title: string
  body: string
  status: string
  version: number
  createdBy: string
  updatedBy: string
  createdAt: string
  updatedAt: string
  deletedAt: string | null
  dkgRef: string | null
  leaseOwner: string | null
  leaseExpiresAt: string | null
  metaJson: unknown
}

export function readJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback
  if (typeof value === 'string') return JSON.parse(value) as T
  return value as T
}

/**
 * PostgreSQL returns `timestamptz` in its own rendering; the audit hash is
 * computed over ISO-8601, so every timestamp is normalised on read. Idempotent
 * for SQLite, which already stores ISO strings.
 */
export function normalizeTimestamp(value: string | null): string | null {
  if (value === null) return null
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString()
}

export function toEnvelope(row: NodeRowLike): NodeEnvelope {
  return {
    id: row.id,
    type: row.type as NodeType,
    workspaceId: row.workspaceId,
    projectId: row.projectId,
    moduleId: row.moduleId,
    key: row.key,
    title: row.title,
    body: row.body,
    status: row.status,
    version: row.version,
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
    createdAt: normalizeTimestamp(row.createdAt)!,
    updatedAt: normalizeTimestamp(row.updatedAt)!,
    deletedAt: normalizeTimestamp(row.deletedAt),
    dkgRef: row.dkgRef,
    leaseOwner: row.leaseOwner,
    leaseExpiresAt: normalizeTimestamp(row.leaseExpiresAt),
    meta: readJson<Record<string, unknown>>(row.metaJson, {})
  }
}

export function computeDiff(
  before: NodeEnvelope,
  after: NodeEnvelope
): Record<string, { from: unknown; to: unknown }> {
  const diff: Record<string, { from: unknown; to: unknown }> = {}
  for (const field of ['key', 'title', 'body', 'status', 'moduleId', 'dkgRef'] as const) {
    if (JSON.stringify(before[field]) !== JSON.stringify(after[field])) {
      diff[field] = { from: before[field], to: after[field] }
    }
  }
  if (JSON.stringify(before.meta) !== JSON.stringify(after.meta)) {
    diff.meta = { from: before.meta, to: after.meta }
  }
  return diff
}

/** Which workers react to an event (03 §9). */export function consumersFor(eventType: string): readonly string[] {
  switch (eventType) {
    case 'node.created':
    case 'node.updated':
    case 'node.reverted':
      return ['memory.publish', 'search.index', 'ledger.rollup']
    case 'node.deleted':
    case 'node.linked':
      return ['search.index', 'ledger.rollup']
    default:
      return ['ledger.rollup']
  }
}

export interface EventHashInput {
  workspaceId: string
  seq: number
  type: string
  principalId: string
  nodeId: string | null
  payload: Record<string, unknown>
  prevHash: string | null
  createdAt: string
}

/** Hash chain over the audit log (09 §8). */
export function eventHash(input: EventHashInput): string {
  return `sha256:${sha256Hex(canonicalJson(input))}`
}

export function nextEvent(input: {
  workspaceId: string
  seq: number
  prevHash: string | null
  type: string
  principalId: string
  nodeId: string | null
  payload: Record<string, unknown>
  createdAt: string
}): AuditEvent & { consumers: readonly string[] } {
  const hash = eventHash(input)
  return {
    id: uuidv7(),
    workspaceId: input.workspaceId,
    seq: input.seq,
    type: input.type,
    principalId: input.principalId,
    nodeId: input.nodeId,
    payload: input.payload,
    prevHash: input.prevHash,
    hash,
    createdAt: input.createdAt,
    consumers: consumersFor(input.type)
  }
}

/** Text projection indexed for keyword search until pages carry a body column. */
export function searchTextOf(node: Pick<NodeEnvelope, 'title' | 'key' | 'body' | 'meta'>): string {
  const extra = typeof node.meta.search === 'string' ? node.meta.search : ''
  return [node.title, node.key, node.body, extra].filter((part) => part.length > 0).join(' ')
}

/** Turn user input into a safe FTS5 prefix query: quoted tokens, OR-joined. */
export function buildFtsQuery(input: string): string {
  const tokens = input
    .split(/\s+/)
    .map((token) => token.replace(/["*:^()-]/g, '').trim())
    .filter((token) => token.length > 0)
    .slice(0, 8)
  return tokens.map((token) => `"${token}"*`).join(' OR ')
}

/** Exponential retry in seconds, capped at five minutes. */
export function retryDelaySeconds(attempts: number): number {
  return Math.min(300, 2 ** Math.min(attempts, 8))
}
