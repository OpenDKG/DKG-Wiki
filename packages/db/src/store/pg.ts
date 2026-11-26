// SPDX-License-Identifier: GPL-3.0-or-later
import { and, asc, desc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm'
import { uuidv7 } from '@opendkg/core'
import type { NodeEnvelope, NodeLink, NodeRevision } from '@opendkg/shared'
import type { PgHandle } from '../client.js'
import { events, nodeLinks, nodeRevisions, nodes, outbox, proposals } from '../schema.pg.js'
import {
  DuplicateLinkError,
  DuplicateNodeKeyError,
  NodeDeletedError,
  NodeNotFoundError,
  ProposalClosedError,
  ProposalNotFoundError,
  StaleProposalError,
  VersionConflictError,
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

type Tx = Parameters<Parameters<PgHandle['db']['transaction']>[0]>[0]

const META_KEY_RE = /^[a-zA-Z0-9_]+$/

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

function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current; depth += 1) {
    if (typeof current === 'object' && current !== null) {
      if ((current as { code?: string }).code === '23505') return true
      current = (current as { cause?: unknown }).cause
    } else {
      return false
    }
  }
  return false
}

export function createPgStore(handle: PgHandle): NodeStore {
  const { db, pool } = handle

  async function indexSearch(tx: Tx, node: NodeEnvelope): Promise<void> {
    const text = searchTextOf(node)
    await tx.execute(sql`
      INSERT INTO node_search (node_id, text, search_vector)
      VALUES (${node.id}, ${text}, to_tsvector('simple', ${text}))
      ON CONFLICT (node_id) DO UPDATE
        SET text = EXCLUDED.text, search_vector = EXCLUDED.search_vector
    `)
  }

  async function removeSearch(tx: Tx, id: string): Promise<void> {
    await tx.execute(sql`DELETE FROM node_search WHERE node_id = ${id}`)
  }

  async function record(
    tx: Tx,
    input: {
      workspaceId: string
      type: string
      principalId: string
      nodeId: string | null
      payload: Record<string, unknown>
      createdAt: string
    }
  ): Promise<AuditEvent> {
    // Serialise the hash chain per workspace for the duration of the transaction.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${input.workspaceId}))`)

    const last = (
      await tx
        .select({ seq: events.seq, hash: events.hash })
        .from(events)
        .where(eq(events.workspaceId, input.workspaceId))
        .orderBy(desc(events.seq))
        .limit(1)
    )[0]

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

    await tx.insert(events).values({
      id: event.id,
      workspaceId: event.workspaceId,
      seq: event.seq,
      type: event.type,
      principalId: event.principalId,
      nodeId: event.nodeId,
      payloadJson: event.payload,
      prevHash: event.prevHash,
      hash: event.hash,
      createdAt: event.createdAt
    })

    for (const consumer of event.consumers) {
      await tx.insert(outbox).values({
        id: uuidv7(),
        eventId: event.id,
        consumer,
        payloadJson: { eventId: event.id, seq: event.seq },
        attempts: 0,
        nextAttemptAt: event.createdAt,
        state: 'pending',
        createdAt: event.createdAt
      })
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

      try {
        return await db.transaction(async (tx) => {
          const [row] = await tx
            .insert(nodes)
            .values({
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
              metaJson: input.meta ?? {}
            })
            .returning()

          const envelope = toEnvelope(row!)

          await tx.insert(nodeRevisions).values({
            id: uuidv7(),
            nodeId: id,
            version: 1,
            snapshotJson: { ...envelope },
            diffJson: null,
            authorPrincipalId: input.createdBy,
            causeNodeId: input.causeNodeId ?? null,
            createdAt: now
          })

          await record(tx, {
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

          await indexSearch(tx, envelope)

          return envelope
        })
      } catch (error) {
        if (isUniqueViolation(error)) throw new DuplicateNodeKeyError(input.key)
        throw error
      }
    },

    async get(id) {
      const [row] = await db.select().from(nodes).where(eq(nodes.id, id)).limit(1)
      return row ? toEnvelope(row) : null
    },

    async getByKey(workspaceId, type, key) {
      const [row] = await db
        .select()
        .from(nodes)
        .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.type, type), eq(nodes.key, key)))
        .limit(1)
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
          const pathExpr = sql.raw(`'${key}'`)
          const expected = typeof value === 'boolean' ? String(value) : value
          conditions.push(sql`(${nodes.metaJson} ->> ${pathExpr}) = ${expected}`)
        }
      }
      if (!query.includeDeleted) conditions.push(isNull(nodes.deletedAt))

      const order =
        query.orderBy === 'created_asc'
          ? [asc(nodes.createdAt), asc(nodes.id)]
          : query.orderBy === 'created_desc'
            ? [desc(nodes.createdAt), desc(nodes.id)]
            : [desc(nodes.updatedAt), desc(nodes.id)]

      const rows = await db
        .select()
        .from(nodes)
        .where(and(...conditions))
        .orderBy(...order)
        .limit(query.limit ?? 50)
        .offset(query.offset ?? 0)

      return rows.map(toEnvelope)
    },

    async update(command) {
      const now = new Date().toISOString()

      try {
        return await db.transaction(async (tx) => {
          const [current] = await tx.select().from(nodes).where(eq(nodes.id, command.id)).limit(1)
          if (!current) throw new NodeNotFoundError(command.id)
          if (current.deletedAt !== null) throw new NodeDeletedError(command.id)
          if (current.version !== command.expectedVersion) {
            throw new VersionConflictError(command.id, command.expectedVersion, current.version)
          }

          const patch = command.patch
          const changes: Record<string, unknown> = {
            version: current.version + 1,
            updatedBy: command.authorPrincipalId,
            updatedAt: now
          }
          if (patch.key !== undefined) changes.key = patch.key
          if (patch.title !== undefined) changes.title = patch.title
          if (patch.body !== undefined) changes.body = patch.body
          if (patch.status !== undefined) changes.status = patch.status
          if (patch.moduleId !== undefined) changes.moduleId = patch.moduleId
          if (patch.meta !== undefined) changes.metaJson = patch.meta
          if (patch.dkgRef !== undefined) changes.dkgRef = patch.dkgRef

          const [updated] = await tx
            .update(nodes)
            .set(changes)
            .where(and(eq(nodes.id, command.id), eq(nodes.version, command.expectedVersion)))
            .returning()

          if (!updated) throw new VersionConflictError(command.id, command.expectedVersion, current.version)

          const envelope = toEnvelope(updated)
          const diff = computeDiff(toEnvelope(current), envelope)

          await tx.insert(nodeRevisions).values({
            id: uuidv7(),
            nodeId: command.id,
            version: envelope.version,
            snapshotJson: { ...envelope },
            diffJson: diff,
            authorPrincipalId: command.authorPrincipalId,
            causeNodeId: command.causeNodeId ?? null,
            createdAt: now
          })

          await record(tx, {
            workspaceId: envelope.workspaceId,
            type: command.eventType ?? 'node.updated',
            principalId: command.authorPrincipalId,
            nodeId: envelope.id,
            payload: { nodeId: envelope.id, version: envelope.version, changed: Object.keys(diff) },
            createdAt: now
          })

          await indexSearch(tx, envelope)

          return envelope
        })
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new DuplicateNodeKeyError(command.patch.key ?? '')
        }
        throw error
      }
    },

    async remove(command) {
      const now = new Date().toISOString()

      return db.transaction(async (tx) => {
        const [current] = await tx.select().from(nodes).where(eq(nodes.id, command.id)).limit(1)
        if (!current) throw new NodeNotFoundError(command.id)
        if (current.deletedAt !== null) throw new NodeDeletedError(command.id)
        if (current.version !== command.expectedVersion) {
          throw new VersionConflictError(command.id, command.expectedVersion, current.version)
        }

        const [updated] = await tx
          .update(nodes)
          .set({
            deletedAt: now,
            version: current.version + 1,
            updatedBy: command.authorPrincipalId,
            updatedAt: now
          })
          .where(and(eq(nodes.id, command.id), eq(nodes.version, command.expectedVersion)))
          .returning()

        if (!updated) throw new VersionConflictError(command.id, command.expectedVersion, current.version)
        const envelope = toEnvelope(updated)

        await tx.insert(nodeRevisions).values({
          id: uuidv7(),
          nodeId: command.id,
          version: envelope.version,
          snapshotJson: { ...envelope },
          diffJson: { deletedAt: { from: null, to: now } },
          authorPrincipalId: command.authorPrincipalId,
          causeNodeId: command.causeNodeId ?? null,
          createdAt: now
        })

        await record(tx, {
          workspaceId: envelope.workspaceId,
          type: 'node.deleted',
          principalId: command.authorPrincipalId,
          nodeId: envelope.id,
          payload: { nodeId: envelope.id, version: envelope.version },
          createdAt: now
        })

        await removeSearch(tx, envelope.id)

        return envelope
      })
    },

    async link(input) {
      const now = new Date().toISOString()
      const id = uuidv7()

      try {
        return await db.transaction(async (tx) => {
          await tx.insert(nodeLinks).values({
            id,
            fromNodeId: input.fromNodeId,
            toNodeId: input.toNodeId,
            relation: input.relation,
            createdBy: input.createdBy,
            createdAt: now,
            metaJson: input.meta ?? {}
          })

          const [from] = await tx
            .select({ workspaceId: nodes.workspaceId })
            .from(nodes)
            .where(eq(nodes.id, input.fromNodeId))
            .limit(1)

          await record(tx, {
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
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new DuplicateLinkError(input.fromNodeId, input.toNodeId, input.relation)
        }
        throw error
      }
    },

    async unlink(fromNodeId, toNodeId, relation) {
      const { rowCount } = await pool.query(
        'DELETE FROM node_links WHERE from_node_id = $1 AND to_node_id = $2 AND relation = $3',
        [fromNodeId, toNodeId, relation]
      )
      return (rowCount ?? 0) > 0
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

      const [outgoing, incoming] = await Promise.all([
        db.select().from(nodeLinks).where(eq(nodeLinks.fromNodeId, nodeId)),
        db.select().from(nodeLinks).where(eq(nodeLinks.toNodeId, nodeId))
      ])

      return { outgoing: outgoing.map(toLink), incoming: incoming.map(toLink) }
    },

    async workspaceLinks(workspaceId, limit = 500) {
      const { rows } = await pool.query(
        `SELECT DISTINCT l.id, l.from_node_id, l.to_node_id, l.relation, l.created_by, l.created_at, l.meta_json
           FROM node_links l
           JOIN nodes nf ON nf.id = l.from_node_id
           JOIN nodes nt ON nt.id = l.to_node_id
          WHERE nf.workspace_id = $1
            AND nt.workspace_id = $1
            AND nf.deleted_at IS NULL
            AND nt.deleted_at IS NULL
          ORDER BY l.created_at DESC
          LIMIT $2`,
        [workspaceId, limit]
      )
      return rows.map((row) => {
        const record = row as Record<string, unknown>
        return {
          id: String(record.id),
          fromNodeId: String(record.from_node_id),
          toNodeId: String(record.to_node_id),
          relation: String(record.relation) as NodeLink['relation'],
          createdBy: String(record.created_by),
          createdAt: normalizeTimestamp(
            record.created_at instanceof Date ? record.created_at.toISOString() : String(record.created_at)
          )!,
          meta: readJson<Record<string, unknown>>(record.meta_json, {})
        }
      })
    },

    async revisions(nodeId) {
      const rows = await db
        .select()
        .from(nodeRevisions)
        .where(eq(nodeRevisions.nodeId, nodeId))
        .orderBy(desc(nodeRevisions.version))

      return rows.map(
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
      return db.transaction(async (tx) => {
        const [proposal] = await tx.select().from(proposals).where(eq(proposals.id, input.proposalId)).limit(1)
        if (!proposal) throw new ProposalNotFoundError(input.proposalId)
        if (proposal.status !== 'open') throw new ProposalClosedError(input.proposalId)

        const [current] = await tx.select().from(nodes).where(eq(nodes.id, proposal.nodeId)).limit(1)
        if (!current) throw new NodeNotFoundError(proposal.nodeId)
        if (current.deletedAt !== null) throw new NodeDeletedError(proposal.nodeId)
        if (current.version !== proposal.baseVersion) throw new StaleProposalError(input.proposalId)

        const [claimed] = await tx
          .update(proposals)
          .set({
            status: 'accepted',
            decidedBy: input.decidedBy,
            decidedAt: now,
            decisionNote: input.note ?? null
          })
          .where(and(eq(proposals.id, input.proposalId), eq(proposals.status, 'open')))
          .returning()
        if (!claimed) throw new ProposalClosedError(input.proposalId)

        const [updated] = await tx
          .update(nodes)
          .set({
            body: proposal.body,
            version: current.version + 1,
            updatedBy: input.decidedBy,
            updatedAt: now
          })
          .where(and(eq(nodes.id, current.id), eq(nodes.version, proposal.baseVersion)))
          .returning()
        if (!updated) throw new StaleProposalError(input.proposalId)

        const envelope = toEnvelope(updated)
        const diff = computeDiff(toEnvelope(current), envelope)

        await tx.insert(nodeRevisions).values({
          id: uuidv7(),
          nodeId: current.id,
          version: envelope.version,
          snapshotJson: { ...envelope },
          diffJson: diff,
          authorPrincipalId: input.decidedBy,
          causeNodeId: null,
          createdAt: now
        })

        await record(tx, {
          workspaceId: envelope.workspaceId,
          type: 'node.updated',
          principalId: input.decidedBy,
          nodeId: envelope.id,
          payload: { nodeId: envelope.id, version: envelope.version, changed: Object.keys(diff) },
          createdAt: now
        })

        await indexSearch(tx, envelope)

        return { node: envelope, proposal: mapProposalRow(claimed) }
      })
    },

    async events(workspaceId, limit = 50) {
      const rows = await db
        .select()
        .from(events)
        .where(eq(events.workspaceId, workspaceId))
        .orderBy(desc(events.seq))
        .limit(limit)

      return rows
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
      const rows = await db
        .select()
        .from(events)
        .where(and(eq(events.workspaceId, workspaceId), gt(events.seq, afterSeq)))
        .orderBy(asc(events.seq))
        .limit(limit)

      return rows.map(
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
      const [row] = await db.select().from(events).where(eq(events.id, id)).limit(1)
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
      const rows = await db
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

      return rows as OutboxItem[]
    },

    async search(query) {
      const limit = query.limit ?? 20
      let moduleFilter = sql``
      if (query.moduleId) {
        moduleFilter = sql`AND n.module_id = ${query.moduleId}`
      } else if (query.allowedModuleIds !== undefined) {
        if (query.allowedModuleIds.length === 0) return []
        moduleFilter = sql`AND n.module_id IN (${sql.join(
          query.allowedModuleIds.map((id) => sql`${id}`),
          sql`, `
        )})`
      }
      const result = await db.execute(sql`
        SELECT s.node_id AS id
          FROM node_search s
          JOIN nodes n ON n.id = s.node_id
         WHERE s.search_vector @@ plainto_tsquery('simple', ${query.q})
           AND n.workspace_id = ${query.workspaceId}
           AND n.deleted_at IS NULL
           ${moduleFilter}
         ORDER BY ts_rank(s.search_vector, plainto_tsquery('simple', ${query.q})) DESC
         LIMIT ${limit}
      `)

      const rows = (result as unknown as { rows: { id: string }[] }).rows ?? []
      const results: NodeEnvelope[] = []
      for (const match of rows) {
        const [record] = await db.select().from(nodes).where(eq(nodes.id, match.id)).limit(1)
        if (record) results.push(toEnvelope(record))
      }
      return results
    },

    async claimOutbox(input) {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const { rows } = await client.query(
          `SELECT id, event_id AS "eventId", consumer, attempts
             FROM outbox
            WHERE (state = 'pending' AND next_attempt_at <= now())
               OR (state = 'leased' AND lease_expires_at <= now())
            ORDER BY next_attempt_at
            LIMIT $1
            FOR UPDATE SKIP LOCKED`,
          [input.limit ?? 20]
        )

        if (rows.length > 0) {
          const ids = rows.map((row: { id: string }) => row.id)
          await client.query(
            `UPDATE outbox
                SET state = 'leased',
                    lease_owner = $1,
                    lease_expires_at = now() + ($2::int * interval '1 millisecond')
              WHERE id = ANY($3)`,
            [input.leaseOwner, input.leaseMs ?? 30_000, ids]
          )
        }

        await client.query('COMMIT')
        return rows
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    },

    async completeOutbox(id) {
      await pool.query(
        `UPDATE outbox SET state = 'done', lease_owner = NULL, lease_expires_at = NULL WHERE id = $1`,
        [id]
      )
    },

    async failOutbox(input) {
      const { rows } = await pool.query<{ attempts: number }>(
        'SELECT attempts FROM outbox WHERE id = $1',
        [input.id]
      )
      const current = rows[0]
      if (!current) throw new Error(`outbox item ${input.id} not found`)

      const attempts = current.attempts + 1
      const maxAttempts = input.maxAttempts ?? 5

      if (attempts >= maxAttempts) {
        await pool.query(
          `UPDATE outbox
              SET state = 'failed', attempts = $2, last_error = $3,
                  lease_owner = NULL, lease_expires_at = NULL
            WHERE id = $1`,
          [input.id, attempts, input.error]
        )
        return 'failed'
      }

      const next = new Date(Date.now() + retryDelaySeconds(attempts) * 1000).toISOString()
      await pool.query(
        `UPDATE outbox
            SET state = 'pending', attempts = $2, last_error = $3,
                next_attempt_at = $4, lease_owner = NULL, lease_expires_at = NULL
          WHERE id = $1`,
        [input.id, attempts, input.error, next]
      )
      return 'retried'
    },

    async close() {
      await pool.end()
    }
  }
}
