import { and, desc, eq, isNull } from 'drizzle-orm'
import type { LinkRelation, NodeEnvelope, NodeLink, NodeRevision, NodeType } from '@opendkg/shared'
import { uuidv7 } from '@opendkg/core'
import type { Db } from '../client.js'
import { nodes, nodeLinks, nodeRevisions } from '../schema.js'

type NodeRow = typeof nodes.$inferSelect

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

function toEnvelope(row: NodeRow): NodeEnvelope {
  return {
    id: row.id,
    type: row.type as NodeType,
    workspaceId: row.workspaceId,
    projectId: row.projectId,
    moduleId: row.moduleId,
    key: row.key,
    title: row.title,
    status: row.status,
    version: row.version,
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
    dkgRef: row.dkgRef,
    meta: JSON.parse(row.metaJson) as Record<string, unknown>
  }
}

export interface CreateNodeInput {
  type: NodeType
  workspaceId: string
  projectId: string
  moduleId?: string | null
  key: string
  title?: string
  status: string
  createdBy: string
  meta?: Record<string, unknown>
  causeNodeId?: string | null
}

/** Create a node and its first revision in one transaction. */
export function createNode(db: Db, input: CreateNodeInput): NodeEnvelope {
  const now = new Date().toISOString()
  const id = uuidv7()
  const row: NodeRow = {
    id,
    type: input.type,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    moduleId: input.moduleId ?? null,
    key: input.key,
    title: input.title ?? '',
    status: input.status,
    version: 1,
    createdBy: input.createdBy,
    updatedBy: input.createdBy,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    dkgRef: null,
    metaJson: JSON.stringify(input.meta ?? {})
  }

  return db.transaction((tx) => {
    try {
      tx.insert(nodes).values(row).run()
    } catch (error) {
      if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
        throw new DuplicateNodeKeyError(input.key)
      }
      throw error
    }

    const envelope = toEnvelope(row)
    tx.insert(nodeRevisions)
      .values({
        id: uuidv7(),
        nodeId: id,
        version: 1,
        snapshotJson: JSON.stringify(envelope),
        diffJson: null,
        authorPrincipalId: input.createdBy,
        causeNodeId: input.causeNodeId ?? null,
        createdAt: now
      })
      .run()

    return envelope
  })
}

export function getNode(db: Db, id: string): NodeEnvelope | null {
  const row = db.select().from(nodes).where(eq(nodes.id, id)).all()[0]
  return row ? toEnvelope(row) : null
}

export function getNodeByKey(
  db: Db,
  workspaceId: string,
  type: NodeType,
  key: string
): NodeEnvelope | null {
  const row = db
    .select()
    .from(nodes)
    .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.type, type), eq(nodes.key, key)))
    .all()[0]
  return row ? toEnvelope(row) : null
}

export interface ListNodesQuery {
  workspaceId: string
  type?: NodeType
  moduleId?: string
  includeDeleted?: boolean
  limit?: number
}

export function listNodes(db: Db, query: ListNodesQuery): NodeEnvelope[] {
  const conditions = [eq(nodes.workspaceId, query.workspaceId)]
  if (query.type) conditions.push(eq(nodes.type, query.type))
  if (query.moduleId) conditions.push(eq(nodes.moduleId, query.moduleId))
  if (!query.includeDeleted) conditions.push(isNull(nodes.deletedAt))

  return db
    .select()
    .from(nodes)
    .where(and(...conditions))
    .orderBy(desc(nodes.updatedAt), desc(nodes.id))
    .limit(query.limit ?? 50)
    .all()
    .map(toEnvelope)
}

export interface UpdateNodePatch {
  title?: string
  status?: string
  moduleId?: string | null
  meta?: Record<string, unknown>
  dkgRef?: string | null
}

/** Optimistic update: fails when the stored version is not the expected one (03 §4.1). */
export function updateNode(
  db: Db,
  id: string,
  expectedVersion: number,
  patch: UpdateNodePatch,
  authorPrincipalId: string,
  causeNodeId: string | null = null
): NodeEnvelope {
  const now = new Date().toISOString()

  return db.transaction((tx) => {
    const current = tx.select().from(nodes).where(eq(nodes.id, id)).all()[0]
    if (!current) throw new Error(`node ${id} not found`)
    if (current.version !== expectedVersion) {
      throw new VersionConflictError(id, expectedVersion, current.version)
    }

    const nextVersion = current.version + 1
    const changes: Partial<NodeRow> = {
      version: nextVersion,
      updatedBy: authorPrincipalId,
      updatedAt: now
    }
    if (patch.title !== undefined) changes.title = patch.title
    if (patch.status !== undefined) changes.status = patch.status
    if (patch.moduleId !== undefined) changes.moduleId = patch.moduleId
    if (patch.meta !== undefined) changes.metaJson = JSON.stringify(patch.meta)
    if (patch.dkgRef !== undefined) changes.dkgRef = patch.dkgRef

    const result = tx
      .update(nodes)
      .set(changes)
      .where(and(eq(nodes.id, id), eq(nodes.version, expectedVersion)))
      .run()
    if (result.changes === 0) throw new VersionConflictError(id, expectedVersion, current.version)

    const updated = tx.select().from(nodes).where(eq(nodes.id, id)).all()[0]!
    const envelope = toEnvelope(updated)

    tx.insert(nodeRevisions)
      .values({
        id: uuidv7(),
        nodeId: id,
        version: nextVersion,
        snapshotJson: JSON.stringify(envelope),
        diffJson: JSON.stringify(computeDiff(toEnvelope(current), envelope)),
        authorPrincipalId,
        causeNodeId,
        createdAt: now
      })
      .run()

    return envelope
  })
}

function computeDiff(before: NodeEnvelope, after: NodeEnvelope): Record<string, { from: unknown; to: unknown }> {
  const diff: Record<string, { from: unknown; to: unknown }> = {}
  for (const field of ['title', 'status', 'moduleId', 'dkgRef'] as const) {
    if (JSON.stringify(before[field]) !== JSON.stringify(after[field])) {
      diff[field] = { from: before[field], to: after[field] }
    }
  }
  if (JSON.stringify(before.meta) !== JSON.stringify(after.meta)) {
    diff.meta = { from: before.meta, to: after.meta }
  }
  return diff
}

/** Soft delete. History and links survive; the row keeps its identity. */
export function deleteNode(
  db: Db,
  id: string,
  expectedVersion: number,
  authorPrincipalId: string,
  causeNodeId: string | null = null
): NodeEnvelope {
  const now = new Date().toISOString()

  return db.transaction((tx) => {
    const current = tx.select().from(nodes).where(eq(nodes.id, id)).all()[0]
    if (!current) throw new Error(`node ${id} not found`)
    if (current.version !== expectedVersion) {
      throw new VersionConflictError(id, expectedVersion, current.version)
    }

    const nextVersion = current.version + 1
    tx.update(nodes)
      .set({ deletedAt: now, version: nextVersion, updatedBy: authorPrincipalId, updatedAt: now })
      .where(and(eq(nodes.id, id), eq(nodes.version, expectedVersion)))
      .run()

    const updated = tx.select().from(nodes).where(eq(nodes.id, id)).all()[0]!
    const envelope = toEnvelope(updated)
    tx.insert(nodeRevisions)
      .values({
        id: uuidv7(),
        nodeId: id,
        version: nextVersion,
        snapshotJson: JSON.stringify(envelope),
        diffJson: JSON.stringify({ deletedAt: { from: null, to: now } }),
        authorPrincipalId,
        causeNodeId,
        createdAt: now
      })
      .run()

    return envelope
  })
}

export interface CreateLinkInput {
  fromNodeId: string
  toNodeId: string
  relation: LinkRelation
  createdBy: string
  meta?: Record<string, unknown>
}

export function linkNodes(db: Db, input: CreateLinkInput): NodeLink {
  const now = new Date().toISOString()
  const row = {
    id: uuidv7(),
    fromNodeId: input.fromNodeId,
    toNodeId: input.toNodeId,
    relation: input.relation,
    createdBy: input.createdBy,
    createdAt: now,
    metaJson: JSON.stringify(input.meta ?? {})
  }
  db.insert(nodeLinks).values(row).run()
  return {
    id: row.id,
    fromNodeId: row.fromNodeId,
    toNodeId: row.toNodeId,
    relation: row.relation as LinkRelation,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    meta: input.meta ?? {}
  }
}

export function listLinks(db: Db, nodeId: string): { outgoing: NodeLink[]; incoming: NodeLink[] } {
  const map = (rows: (typeof nodeLinks.$inferSelect)[]): NodeLink[] =>
    rows.map((row) => ({
      id: row.id,
      fromNodeId: row.fromNodeId,
      toNodeId: row.toNodeId,
      relation: row.relation as LinkRelation,
      createdBy: row.createdBy,
      createdAt: row.createdAt,
      meta: JSON.parse(row.metaJson) as Record<string, unknown>
    }))

  return {
    outgoing: map(db.select().from(nodeLinks).where(eq(nodeLinks.fromNodeId, nodeId)).all()),
    incoming: map(db.select().from(nodeLinks).where(eq(nodeLinks.toNodeId, nodeId)).all())
  }
}

export function listRevisions(db: Db, nodeId: string): NodeRevision[] {
  return db
    .select()
    .from(nodeRevisions)
    .where(eq(nodeRevisions.nodeId, nodeId))
    .orderBy(desc(nodeRevisions.version))
    .all()
    .map((row) => ({
      id: row.id,
      nodeId: row.nodeId,
      version: row.version,
      snapshot: JSON.parse(row.snapshotJson) as Record<string, unknown>,
      diff: row.diffJson ? (JSON.parse(row.diffJson) as Record<string, unknown>) : null,
      authorPrincipalId: row.authorPrincipalId,
      causeNodeId: row.causeNodeId,
      createdAt: row.createdAt
    }))
}
