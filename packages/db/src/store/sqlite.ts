// SPDX-License-Identifier: GPL-3.0-or-later
import { and, asc, desc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm'
import { uuidv7 } from '@opendkg/core'
import type { NodeEnvelope, NodeLink, NodeRevision } from '@opendkg/shared'
import type { SqliteHandle } from '../client.js'
import { events, nodeLinks, nodeRevisions, nodes, outbox, proposals } from '../schema.js'
import {
  DuplicateLinkError,
  DuplicateNodeKeyError,
  NodeDeletedError,
  NodeNotFoundError,
  ProposalClosedError,
  ProposalNotFoundError,
  StaleProposalError,
  VersionConflictError,
  buildFtsQuery,
  computeDiff,
  nextEvent,
  normalizeTimestamp,
  readJson,
  retryDelaySeconds,
  searchTextOf,
  toEnvelope,
  type AuditEvent,
  type NodeStore,
  type OutboxItem
} from './contract.js'
import type { ProposalRow } from './proposals.js'

type Tx = Parameters<Parameters<SqliteHandle['db']['transaction']>[0]>[0]

const META_KEY_RE = /^[a-zA-Z0-9_]+$/

function isSqliteUnique(error: unknown): boolean {
  return error instanceof Error && error.message.includes('UNIQUE constraint failed')
}

function mapProposalRow(row: typeof proposals.$inferSelect): ProposalRow {
  return {
    id: row.id,
    nodeId: row.nodeId,
    workspaceId: row.workspaceId,
    baseVersion: row.baseVersion,
    body: row.body,
    summary: row.summary,
    authorPrincipalId: row.authorPrincipalId,
    status: row.status,
    decidedBy: row.decidedBy ?? null,
    decidedAt: normalizeTimestamp(row.decidedAt ?? null),
    decisionNote: row.decisionNote ?? null,
    createdAt: normalizeTimestamp(row.createdAt)!
  }
}

export function createSqliteStore(handle: SqliteHandle): NodeStore {
  const { db } = handle

  function indexSearch(node: NodeEnvelope): void {
    handle.raw.prepare('DELETE FROM node_search WHERE node_id = ?').run(node.id)
    handle.raw
      .prepare('INSERT INTO node_search (node_id, text) VALUES (?, ?)')
      .run(node.id, searchTextOf(node))
  }

  function removeSearch(id: string): void {
    handle.raw.prepare('DELETE FROM node_search WHERE node_id = ?').run(id)
  }

  function record(
    tx: Tx,
    input: {
      workspaceId: string
      type: string
      principalId: string
      nodeId: string | null
      payload: Record<string, unknown>
      createdAt: string
    }
  ): AuditEvent {
    const last = tx
      .select({ seq: events.seq, hash: events.hash })
      .from(events)
      .where(eq(events.workspaceId, input.workspaceId))
      .orderBy(desc(events.seq))
      .limit(1)
      .all()[0]

    const event = nextEvent({
      workspaceId: input.workspaceId,
      seq: (last?.seq ?? 0) + 1,
      prevHash: last?.hash ?? null,
      type: input.type,
      principalId: input.principalId,
      nodeId: input.nodeId,
      payload: input.payload,
      createdAt: input.createdAt
    })

    tx.insert(events)
      .values({
        id: event.id,
        workspaceId: event.workspaceId,
        seq: event.seq,
        type: event.type,
        principalId: event.principalId,
        nodeId: event.nodeId,
        payloadJson: JSON.stringify(event.payload),
        prevHash: event.prevHash,
        hash: event.hash,
        createdAt: event.createdAt
      })
      .run()

    for (const consumer of event.consumers) {
      tx.insert(outbox)
        .values({
          id: uuidv7(),
          eventId: event.id,
          consumer,
          payloadJson: JSON.stringify({ eventId: event.id, seq: event.seq }),
          attempts: 0,
          nextAttemptAt: event.createdAt,
          state: 'pending',
          createdAt: event.createdAt
        })
        .run()
    }

    return {
      id: event.id,
      workspaceId: event.workspaceId,
      seq: event.seq,
      type: event.type,
      principalId: event.principalId,
      nodeId: event.nodeId,
      payload: event.payload,
      prevHash: event.prevHash,
      hash: event.hash,
      createdAt: event.createdAt
    }
  }

  return {
    async create(input) {
      const now = new Date().toISOString()
      const id = uuidv7()
      const row = {
        id,
        type: input.type,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        moduleId: input.moduleId ?? null,
        key: input.key,
        title: input.title ?? '',
        body: input.body ?? '',
        status: input.status,
        version: 1,
        createdBy: input.createdBy,
        updatedBy: input.createdBy,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        dkgRef: null,
        leaseOwner: null,
        leaseExpiresAt: null,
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

        record(tx, {
          workspaceId: input.workspaceId,
          type: 'node.created',
          principalId: input.createdBy,
          nodeId: id,
          payload: {
            nodeId: id,
            nodeType: input.type,
            key: input.key,
            version: 1,
            ...(typeof input.meta?.threadNodeId === 'string' ? { threadNodeId: input.meta.threadNodeId } : {})
          },
          createdAt: now
        })

        indexSearch(envelope)

        return envelope
      })
    },

    async get(id) {
      const row = db.select().from(nodes).where(eq(nodes.id, id)).all()[0]
      return row ? toEnvelope(row) : null
    },

    async getByKey(workspaceId, type, key) {
      const row = db
        .select()
        .from(nodes)
        .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.type, type), eq(nodes.key, key)))
        .all()[0]
      return row ? toEnvelope(row) : null
    },

    async list(query) {
      if (query.allowedModuleIds !== undefined && query.allowedModuleIds.length === 0) return []
      const conditions = [eq(nodes.workspaceId, query.workspaceId)]
      if (query.type) conditions.push(eq(nodes.type, query.type))
      if (query.moduleId) conditions.push(eq(nodes.moduleId, query.moduleId))
      else if (query.allowedModuleIds) conditions.push(inArray(nodes.moduleId, query.allowedModuleIds))
      if (query.status) conditions.push(eq(nodes.status, query.status))
      if (query.excludeStatus) conditions.push(ne(nodes.status, query.excludeStatus))
      if (query.metaEquals) {
        for (const [key, value] of Object.entries(query.metaEquals)) {
          if (!META_KEY_RE.test(key)) throw new Error(`invalid meta filter key: ${key}`)
          const path = `$.${key}`
          const expected = typeof value === 'boolean' ? (value ? 1 : 0) : value
          conditions.push(sql`json_extract(${nodes.metaJson}, ${path}) = ${expected}`)
        }
      }
      if (!query.includeDeleted) conditions.push(isNull(nodes.deletedAt))

      const order =
        query.orderBy === 'created_asc'
          ? [asc(nodes.createdAt), asc(nodes.id)]
          : query.orderBy === 'created_desc'
            ? [desc(nodes.createdAt), desc(nodes.id)]
            : [desc(nodes.updatedAt), desc(nodes.id)]

      return db
        .select()
        .from(nodes)
        .where(and(...conditions))
        .orderBy(...order)
        .limit(query.limit ?? 50)
        .offset(query.offset ?? 0)
        .all()
        .map(toEnvelope)
    },

    async update(command) {
      const now = new Date().toISOString()

      return db.transaction((tx) => {
        const current = tx.select().from(nodes).where(eq(nodes.id, command.id)).all()[0]
        if (!current) throw new NodeNotFoundError(command.id)
        if (current.deletedAt !== null) throw new NodeDeletedError(command.id)
        if (current.version !== command.expectedVersion) {
          throw new VersionConflictError(command.id, command.expectedVersion, current.version)
        }

        const changes: Record<string, unknown> = {
          version: current.version + 1,
          updatedBy: command.authorPrincipalId,
          updatedAt: now
        }
        const patch = command.patch
        if (patch.key !== undefined) changes.key = patch.key
        if (patch.title !== undefined) changes.title = patch.title
        if (patch.body !== undefined) changes.body = patch.body
        if (patch.status !== undefined) changes.status = patch.status
        if (patch.moduleId !== undefined) changes.moduleId = patch.moduleId
        if (patch.meta !== undefined) changes.metaJson = JSON.stringify(patch.meta)
        if (patch.dkgRef !== undefined) changes.dkgRef = patch.dkgRef

        try {
          tx.update(nodes)
            .set(changes)
            .where(and(eq(nodes.id, command.id), eq(nodes.version, command.expectedVersion)))
            .run()
        } catch (error) {
          if (isSqliteUnique(error)) {
            throw new DuplicateNodeKeyError(patch.key ?? current.key)
          }
          throw error
        }

        const updated = tx.select().from(nodes).where(eq(nodes.id, command.id)).all()[0]!
        const envelope = toEnvelope(updated)
        const diff = computeDiff(toEnvelope(current), envelope)

        tx.insert(nodeRevisions)
          .values({
            id: uuidv7(),
            nodeId: command.id,
            version: envelope.version,
            snapshotJson: JSON.stringify(envelope),
            diffJson: JSON.stringify(diff),
            authorPrincipalId: command.authorPrincipalId,
            causeNodeId: command.causeNodeId ?? null,
            createdAt: now
          })
          .run()

        record(tx, {
          workspaceId: envelope.workspaceId,
          type: command.eventType ?? 'node.updated',
          principalId: command.authorPrincipalId,
          nodeId: envelope.id,
          payload: { nodeId: envelope.id, version: envelope.version, changed: Object.keys(diff) },
          createdAt: now
        })

        indexSearch(envelope)

        return envelope
      })
    },

    async remove(command) {
      const now = new Date().toISOString()

      return db.transaction((tx) => {
        const current = tx.select().from(nodes).where(eq(nodes.id, command.id)).all()[0]
        if (!current) throw new NodeNotFoundError(command.id)
        if (current.deletedAt !== null) throw new NodeDeletedError(command.id)
        if (current.version !== command.expectedVersion) {
          throw new VersionConflictError(command.id, command.expectedVersion, current.version)
        }

        tx.update(nodes)
          .set({
            deletedAt: now,
            version: current.version + 1,
            updatedBy: command.authorPrincipalId,
            updatedAt: now
          })
          .where(and(eq(nodes.id, command.id), eq(nodes.version, command.expectedVersion)))
          .run()

        const updated = tx.select().from(nodes).where(eq(nodes.id, command.id)).all()[0]!
        const envelope = toEnvelope(updated)

        tx.insert(nodeRevisions)
          .values({
            id: uuidv7(),
            nodeId: command.id,
            version: envelope.version,
            snapshotJson: JSON.stringify(envelope),
            diffJson: JSON.stringify({ deletedAt: { from: null, to: now } }),
            authorPrincipalId: command.authorPrincipalId,
            causeNodeId: command.causeNodeId ?? null,
            createdAt: now
          })
          .run()

        record(tx, {
          workspaceId: envelope.workspaceId,
          type: 'node.deleted',
          principalId: command.authorPrincipalId,
          nodeId: envelope.id,
          payload: { nodeId: envelope.id, version: envelope.version },
          createdAt: now
        })

        removeSearch(envelope.id)

        return envelope
      })
    },

    async link(input) {
      const now = new Date().toISOString()
      const id = uuidv7()

      return db.transaction((tx) => {
        try {
          tx.insert(nodeLinks)
            .values({
              id,
              fromNodeId: input.fromNodeId,
              toNodeId: input.toNodeId,
              relation: input.relation,
              createdBy: input.createdBy,
              createdAt: now,
              metaJson: JSON.stringify(input.meta ?? {})
            })
            .run()
        } catch (error) {
          if (isSqliteUnique(error)) {
            throw new DuplicateLinkError(input.fromNodeId, input.toNodeId, input.relation)
          }
          throw error
        }

        const from = tx.select({ workspaceId: nodes.workspaceId }).from(nodes).where(eq(nodes.id, input.fromNodeId)).all()[0]

        record(tx, {
          workspaceId: from?.workspaceId ?? '',
          type: 'node.linked',
          principalId: input.createdBy,
          nodeId: input.fromNodeId,
          payload: { from: input.fromNodeId, to: input.toNodeId, relation: input.relation },
          createdAt: now
        })

        return {
          id,
          fromNodeId: input.fromNodeId,
          toNodeId: input.toNodeId,
          relation: input.relation,
          createdBy: input.createdBy,
          createdAt: now,
          meta: input.meta ?? {}
        }
      })
    },

    async unlink(fromNodeId, toNodeId, relation) {
      const info = handle.raw
        .prepare('DELETE FROM node_links WHERE from_node_id = ? AND to_node_id = ? AND relation = ?')
        .run(fromNodeId, toNodeId, relation)
      return info.changes > 0
    },

    async links(nodeId) {
      const toLink = (row: typeof nodeLinks.$inferSelect): NodeLink => ({
        id: row.id,
        fromNodeId: row.fromNodeId,
        toNodeId: row.toNodeId,
        relation: row.relation as NodeLink['relation'],
        createdBy: row.createdBy,
        createdAt: normalizeTimestamp(row.createdAt)!,
        meta: readJson<Record<string, unknown>>(row.metaJson, {})
      })

      return {
        outgoing: db.select().from(nodeLinks).where(eq(nodeLinks.fromNodeId, nodeId)).all().map(toLink),
        incoming: db.select().from(nodeLinks).where(eq(nodeLinks.toNodeId, nodeId)).all().map(toLink)
      }
    },

    async workspaceLinks(workspaceId, limit = 500) {
      const rows = handle.raw
        .prepare(
          `SELECT DISTINCT l.id, l.from_node_id, l.to_node_id, l.relation, l.created_by, l.created_at, l.meta_json
             FROM node_links l
             JOIN nodes nf ON nf.id = l.from_node_id
             JOIN nodes nt ON nt.id = l.to_node_id
            WHERE nf.workspace_id = ?
              AND nt.workspace_id = ?
              AND nf.deleted_at IS NULL
              AND nt.deleted_at IS NULL
            ORDER BY l.created_at DESC
            LIMIT ?`
        )
        .all(workspaceId, workspaceId, limit) as Record<string, unknown>[]
      return rows.map((row) => ({
        id: String(row.id),
        fromNodeId: String(row.from_node_id),
        toNodeId: String(row.to_node_id),
        relation: String(row.relation) as NodeLink['relation'],
        createdBy: String(row.created_by),
        createdAt: normalizeTimestamp(String(row.created_at))!,
        meta: readJson<Record<string, unknown>>(row.meta_json, {})
      }))
    },

    async revisions(nodeId) {
      return db
        .select()
        .from(nodeRevisions)
        .where(eq(nodeRevisions.nodeId, nodeId))
        .orderBy(desc(nodeRevisions.version))
        .all()
        .map(
          (row): NodeRevision => ({
            id: row.id,
            nodeId: row.nodeId,
            version: row.version,
            snapshot: readJson<Record<string, unknown>>(row.snapshotJson, {}),
            diff: row.diffJson ? readJson<Record<string, unknown>>(row.diffJson, {}) : null,
            authorPrincipalId: row.authorPrincipalId,
            causeNodeId: row.causeNodeId,
            createdAt: normalizeTimestamp(row.createdAt)!
          })
        )
    },

    async acceptProposal(input) {
      const now = new Date().toISOString()
      return db.transaction((tx) => {
        const proposal = tx.select().from(proposals).where(eq(proposals.id, input.proposalId)).all()[0]
        if (!proposal) throw new ProposalNotFoundError(input.proposalId)
        if (proposal.status !== 'open') throw new ProposalClosedError(input.proposalId)

        const current = tx.select().from(nodes).where(eq(nodes.id, proposal.nodeId)).all()[0]
        if (!current) throw new NodeNotFoundError(proposal.nodeId)
        if (current.deletedAt !== null) throw new NodeDeletedError(proposal.nodeId)
        if (current.version !== proposal.baseVersion) throw new StaleProposalError(input.proposalId)

        const claimed = tx
          .update(proposals)
          .set({
            status: 'accepted',
            decidedBy: input.decidedBy,
            decidedAt: now,
            decisionNote: input.note ?? null
          })
          .where(and(eq(proposals.id, input.proposalId), eq(proposals.status, 'open')))
          .run()
        if (claimed.changes !== 1) throw new ProposalClosedError(input.proposalId)

        const nodeUpd = tx
          .update(nodes)
          .set({
            body: proposal.body,
            version: current.version + 1,
            updatedBy: input.decidedBy,
            updatedAt: now
          })
          .where(and(eq(nodes.id, current.id), eq(nodes.version, proposal.baseVersion)))
          .run()
        if (nodeUpd.changes !== 1) throw new StaleProposalError(input.proposalId)

        const updatedNodeRow = tx.select().from(nodes).where(eq(nodes.id, current.id)).all()[0]!
        const updatedPropRow = tx.select().from(proposals).where(eq(proposals.id, input.proposalId)).all()[0]!
        const envelope = toEnvelope(updatedNodeRow)
        const diff = computeDiff(toEnvelope(current), envelope)

        tx.insert(nodeRevisions)
          .values({
            id: uuidv7(),
            nodeId: current.id,
            version: envelope.version,
            snapshotJson: JSON.stringify(envelope),
            diffJson: JSON.stringify(diff),
            authorPrincipalId: input.decidedBy,
            causeNodeId: null,
            createdAt: now
          })
          .run()

        record(tx, {
          workspaceId: envelope.workspaceId,
          type: 'node.updated',
          principalId: input.decidedBy,
          nodeId: envelope.id,
          payload: { nodeId: envelope.id, version: envelope.version, changed: Object.keys(diff) },
          createdAt: now
        })

        indexSearch(envelope)

        return { node: envelope, proposal: mapProposalRow(updatedPropRow) }
      })
    },

    async events(workspaceId, limit = 50) {
      return db
        .select()
        .from(events)
        .where(eq(events.workspaceId, workspaceId))
        .orderBy(desc(events.seq))
        .limit(limit)
        .all()
        .map(
          (row): AuditEvent => ({
            id: row.id,
            workspaceId: row.workspaceId,
            seq: row.seq,
            type: row.type,
            principalId: row.principalId,
            nodeId: row.nodeId,
            payload: readJson<Record<string, unknown>>(row.payloadJson, {}),
            prevHash: row.prevHash,
            hash: row.hash,
            createdAt: normalizeTimestamp(row.createdAt)!
          })
        )
        .reverse()
    },

    async eventsAfter(workspaceId, afterSeq, limit = 200) {
      return db
        .select()
        .from(events)
        .where(and(eq(events.workspaceId, workspaceId), gt(events.seq, afterSeq)))
        .orderBy(asc(events.seq))
        .limit(limit)
        .all()
        .map(
          (row): AuditEvent => ({
            id: row.id,
            workspaceId: row.workspaceId,
            seq: row.seq,
            type: row.type,
            principalId: row.principalId,
            nodeId: row.nodeId,
            payload: readJson<Record<string, unknown>>(row.payloadJson, {}),
            prevHash: row.prevHash,
            hash: row.hash,
            createdAt: normalizeTimestamp(row.createdAt)!
          })
        )
    },

    async getEvent(id) {
      const row = db.select().from(events).where(eq(events.id, id)).all()[0]
      if (!row) return null
      return {
        id: row.id,
        workspaceId: row.workspaceId,
        seq: row.seq,
        type: row.type,
        principalId: row.principalId,
        nodeId: row.nodeId,
        payload: readJson<Record<string, unknown>>(row.payloadJson, {}),
        prevHash: row.prevHash,
        hash: row.hash,
        createdAt: normalizeTimestamp(row.createdAt)!
      }
    },

    async recordEvent(input) {
      const now = new Date().toISOString()
      return db.transaction((tx) =>
        record(tx, {
          workspaceId: input.workspaceId,
          type: input.type,
          principalId: input.principalId,
          nodeId: input.nodeId ?? null,
          payload: input.payload,
          createdAt: now
        })
      )
    },

    async outbox(workspaceId, limit = 100) {
      return db
        .select({
          id: outbox.id,
          eventId: outbox.eventId,
          consumer: outbox.consumer,
          state: outbox.state,
          attempts: outbox.attempts,
          nextAttemptAt: outbox.nextAttemptAt
        })
        .from(outbox)
        .innerJoin(events, eq(outbox.eventId, events.id))
        .where(eq(events.workspaceId, workspaceId))
        .limit(limit)
        .all() as OutboxItem[]
    },

    async search(query) {
      const fts = buildFtsQuery(query.q)
      if (!fts) return []

      const params: unknown[] = [fts, query.workspaceId]
      let moduleFilter = ''
      if (query.moduleId) {
        moduleFilter = 'AND n.module_id = ?'
        params.push(query.moduleId)
      } else if (query.allowedModuleIds !== undefined) {
        if (query.allowedModuleIds.length === 0) return []
        moduleFilter = `AND n.module_id IN (${query.allowedModuleIds.map(() => '?').join(', ')})`
        params.push(...query.allowedModuleIds)
      }
      params.push(query.limit ?? 20)

      const rows = handle.raw
        .prepare(
          `SELECT s.node_id AS id
             FROM node_search s
             JOIN nodes n ON n.id = s.node_id
            WHERE node_search MATCH ?
              AND n.workspace_id = ?
              AND n.deleted_at IS NULL
              ${moduleFilter}
            ORDER BY bm25(node_search), s.node_id
            LIMIT ?`
        )
        .all(...params) as { id: string }[]

      const results: NodeEnvelope[] = []
      for (const row of rows) {
        const found = db.select().from(nodes).where(eq(nodes.id, row.id)).all()[0]
        if (found) results.push(toEnvelope(found))
      }
      return results
    },

    async claimOutbox(input) {
      const now = new Date().toISOString()
      const expires = new Date(Date.now() + (input.leaseMs ?? 30_000)).toISOString()

      return db.transaction(() => {
        const rows = handle.raw
          .prepare(
            `SELECT id, event_id AS eventId, consumer, attempts
               FROM outbox
              WHERE (state = 'pending' AND next_attempt_at <= ?)
                 OR (state = 'leased' AND lease_expires_at <= ?)
              ORDER BY next_attempt_at
              LIMIT ?`
          )
          .all(now, now, input.limit ?? 20) as {
          id: string
          eventId: string
          consumer: string
          attempts: number
        }[]

        const lease = handle.raw.prepare(
          `UPDATE outbox SET state = 'leased', lease_owner = ?, lease_expires_at = ? WHERE id = ?`
        )
        for (const row of rows) lease.run(input.leaseOwner, expires, row.id)
        return rows
      })
    },

    async completeOutbox(id) {
      handle.raw
        .prepare(
          `UPDATE outbox SET state = 'done', lease_owner = NULL, lease_expires_at = NULL WHERE id = ?`
        )
        .run(id)
    },

    async failOutbox(input) {
      const row = handle.raw.prepare('SELECT attempts FROM outbox WHERE id = ?').get(input.id) as
        | { attempts: number }
        | undefined
      if (!row) throw new Error(`outbox item ${input.id} not found`)

      const attempts = row.attempts + 1
      const maxAttempts = input.maxAttempts ?? 5
      const exhausted = attempts >= maxAttempts

      if (exhausted) {
        handle.raw
          .prepare(
            `UPDATE outbox SET state = 'failed', attempts = ?, last_error = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?`
          )
          .run(attempts, input.error, input.id)
        return 'failed'
      }

      const next = new Date(Date.now() + retryDelaySeconds(attempts) * 1000).toISOString()
      handle.raw
        .prepare(
          `UPDATE outbox SET state = 'pending', attempts = ?, last_error = ?, next_attempt_at = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?`
        )
        .run(attempts, input.error, next, input.id)
      return 'retried'
    },

    async close() {
      handle.raw.close()
    }
  }
}
