// SPDX-License-Identifier: GPL-3.0-or-later
import * as Y from 'yjs'
import type { PoolClient } from 'pg'
import { uuidv7 } from '@opendkg/core'
import type { NodeEnvelope } from '@opendkg/shared'
import type { DbHandle } from '../client.js'
import { nextEvent, normalizeTimestamp, searchTextOf, toEnvelope, type AuditEvent, type NodeRowLike } from './contract.js'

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

export const DEFAULT_SNAPSHOT_COMPACT_THRESHOLD = 200

export interface WhiteboardRow {
  id: string
  nodeId: string
  workspaceId: string
  projectId: string
  moduleId: string | null
  title: string
  sceneId: string
  snapshotRevision: number
  pendingUpdatesCount: number
  createdBy: string
  createdAt: string
  updatedAt: string
}

export interface WhiteboardSnapshotRow {
  id: string
  whiteboardId: string
  revision: number
  stateBase64: string
  elementCount: number
  restoredFromRevision: number | null
  reason: string
  authorPrincipalId: string
  createdAt: string
}

export interface WhiteboardUpdateRow {
  id: string
  whiteboardId: string
  seq: number
  updateBase64: string
  authorPrincipalId: string
  createdAt: string
}

export interface WhiteboardCardRow {
  id: string
  whiteboardId: string
  cardNodeId: string
  elementId: string
  refNodeId: string | null
  label: SmartCardLabel
  x: number
  y: number
  w: number
  h: number
  createdBy: string
  createdAt: string
  updatedAt: string
}

export interface CreateWhiteboardInput {
  workspaceId: string
  projectId: string
  moduleId?: string | null
  title: string
  key?: string
  createdBy: string
}

export interface UpdateWhiteboardPatch {
  title?: string
  updatedBy: string
}

export interface AppendWhiteboardUpdateInput {
  whiteboardId: string
  updateBase64: string
  authorPrincipalId: string
  compactThreshold?: number
}

export interface CreateWhiteboardSnapshotInput {
  whiteboardId: string
  authorPrincipalId: string
  reason?: string
  stateBase64?: string
}

export interface RestoreWhiteboardSnapshotInput {
  whiteboardId: string
  targetRevision: number
  authorPrincipalId: string
}

export interface UpsertWhiteboardCardInput {
  whiteboardId: string
  elementId: string
  refNodeId: string | null
  label: SmartCardLabel
  x: number
  y: number
  w: number
  h: number
  authorPrincipalId: string
}

export interface WhiteboardState {
  whiteboard: WhiteboardRow
  latestSnapshot: WhiteboardSnapshotRow | null
  updates: WhiteboardUpdateRow[]
  stateBase64: string
}

export class WhiteboardNotFoundError extends Error {
  constructor(readonly whiteboardId: string) {
    super(`whiteboard ${whiteboardId} not found`)
    this.name = 'WhiteboardNotFoundError'
  }
}

export class WhiteboardSnapshotNotFoundError extends Error {
  constructor(
    readonly whiteboardId: string,
    readonly revision: number
  ) {
    super(`snapshot revision ${revision} for whiteboard ${whiteboardId} not found`)
    this.name = 'WhiteboardSnapshotNotFoundError'
  }
}

export class InvalidYjsUpdateError extends Error {
  constructor(message = 'invalid Yjs update payload') {
    super(message)
    this.name = 'InvalidYjsUpdateError'
  }
}

export interface WhiteboardStore {
  createWhiteboard(input: CreateWhiteboardInput): Promise<{
    whiteboard: WhiteboardRow
    node: NodeEnvelope
    snapshot: WhiteboardSnapshotRow
  }>
  getWhiteboard(id: string): Promise<WhiteboardRow | null>
  getWhiteboardByNodeId(nodeId: string): Promise<WhiteboardRow | null>
  listWhiteboards(
    workspaceId: string,
    moduleId?: string | null,
    allowedModuleIds?: string[]
  ): Promise<WhiteboardRow[]>
  updateWhiteboard(id: string, patch: UpdateWhiteboardPatch): Promise<WhiteboardRow | null>
  appendUpdate(input: AppendWhiteboardUpdateInput): Promise<{
    update: WhiteboardUpdateRow
    snapshotCreated: WhiteboardSnapshotRow | null
    whiteboard: WhiteboardRow
  }>
  getState(whiteboardId: string): Promise<WhiteboardState | null>
  createSnapshot(input: CreateWhiteboardSnapshotInput): Promise<{
    snapshot: WhiteboardSnapshotRow
    whiteboard: WhiteboardRow
    event: AuditEvent
  }>
  listSnapshots(whiteboardId: string): Promise<WhiteboardSnapshotRow[]>
  getSnapshot(whiteboardId: string, revision: number): Promise<WhiteboardSnapshotRow | null>
  restoreSnapshot(input: RestoreWhiteboardSnapshotInput): Promise<{
    snapshot: WhiteboardSnapshotRow
    whiteboard: WhiteboardRow
    event: AuditEvent
  }>
  upsertCard(input: UpsertWhiteboardCardInput): Promise<WhiteboardCardRow>
  listCards(whiteboardId: string): Promise<WhiteboardCardRow[]>
  getCard(whiteboardId: string, cardId: string): Promise<WhiteboardCardRow | null>
  unlinkCard(whiteboardId: string, cardId: string, principalId: string): Promise<WhiteboardCardRow | null>
  deleteCard(whiteboardId: string, cardId: string, principalId: string): Promise<boolean>
}

type RawTs = string | Date | null

function iso(value: RawTs): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  return normalizeTimestamp(value)
}

function mapWhiteboard(row: Record<string, unknown>): WhiteboardRow {
  return {
    id: String(row.id),
    nodeId: String(row.node_id),
    workspaceId: String(row.workspace_id),
    projectId: String(row.project_id),
    moduleId: (row.module_id ?? null) as string | null,
    title: String(row.title),
    sceneId: String(row.scene_id),
    snapshotRevision: Number(row.snapshot_revision),
    pendingUpdatesCount: Number(row.pending_updates_count),
    createdBy: String(row.created_by),
    createdAt: iso(row.created_at as RawTs)!,
    updatedAt: iso(row.updated_at as RawTs)!
  }
}

function mapSnapshot(row: Record<string, unknown>): WhiteboardSnapshotRow {
  return {
    id: String(row.id),
    whiteboardId: String(row.whiteboard_id),
    revision: Number(row.revision),
    stateBase64: String(row.state_base64),
    elementCount: Number(row.element_count),
    restoredFromRevision:
      row.restored_from_revision === null || row.restored_from_revision === undefined
        ? null
        : Number(row.restored_from_revision),
    reason: String(row.reason),
    authorPrincipalId: String(row.author_principal_id),
    createdAt: iso(row.created_at as RawTs)!
  }
}

function mapUpdate(row: Record<string, unknown>): WhiteboardUpdateRow {
  return {
    id: String(row.id),
    whiteboardId: String(row.whiteboard_id),
    seq: Number(row.seq),
    updateBase64: String(row.update_base64),
    authorPrincipalId: String(row.author_principal_id),
    createdAt: iso(row.created_at as RawTs)!
  }
}

function mapCard(row: Record<string, unknown>): WhiteboardCardRow {
  return {
    id: String(row.id),
    whiteboardId: String(row.whiteboard_id),
    cardNodeId: String(row.card_node_id),
    elementId: String(row.element_id),
    refNodeId: (row.ref_node_id ?? null) as string | null,
    label: String(row.label) as SmartCardLabel,
    x: Number(row.x),
    y: Number(row.y),
    w: Number(row.w),
    h: Number(row.h),
    createdBy: String(row.created_by),
    createdAt: iso(row.created_at as RawTs)!,
    updatedAt: iso(row.updated_at as RawTs)!
  }
}

/** Decode base64 to Uint8Array and validate it parses as a Yjs update. */
export function decodeYjsPayload(base64: string): Uint8Array {
  if (typeof base64 !== 'string' || base64.length === 0) {
    throw new InvalidYjsUpdateError('Yjs payload must be a non-empty base64 string')
  }
  const bytes = Uint8Array.from(Buffer.from(base64, 'base64'))
  if (bytes.length === 0) {
    throw new InvalidYjsUpdateError('Yjs payload decoded to 0 bytes')
  }
  return bytes
}

export function encodeEmptyYjsState(): string {
  const doc = new Y.Doc()
  doc.getMap('elements')
  doc.getArray('order')
  const state = Y.encodeStateAsUpdate(doc)
  doc.destroy()
  return Buffer.from(state).toString('base64')
}

export function mergeYjsState(
  snapshotBase64: string | null,
  updatesBase64: string[]
): { stateBase64: string; elementCount: number } {
  const doc = new Y.Doc()
  try {
    if (snapshotBase64) {
      Y.applyUpdate(doc, decodeYjsPayload(snapshotBase64))
    }
    for (const upd of updatesBase64) {
      Y.applyUpdate(doc, decodeYjsPayload(upd))
    }
    const elements = doc.getMap('elements')
    const state = Y.encodeStateAsUpdate(doc)
    return {
      stateBase64: Buffer.from(state).toString('base64'),
      elementCount: elements.size
    }
  } catch (error) {
    if (error instanceof InvalidYjsUpdateError) throw error
    throw new InvalidYjsUpdateError(error instanceof Error ? error.message : 'corrupt Yjs payload')
  } finally {
    doc.destroy()
  }
}

export function validateYjsUpdate(updateBase64: string): void {
  const doc = new Y.Doc()
  try {
    Y.applyUpdate(doc, decodeYjsPayload(updateBase64))
  } catch (error) {
    if (error instanceof InvalidYjsUpdateError) throw error
    throw new InvalidYjsUpdateError(error instanceof Error ? error.message : 'corrupt Yjs update')
  } finally {
    doc.destroy()
  }
}

function buildNodeRowLike(input: {
  id: string
  type: 'whiteboard' | 'card'
  workspaceId: string
  projectId: string
  moduleId: string | null
  key: string
  title: string
  createdBy: string
  now: string
  meta: Record<string, unknown>
}): NodeRowLike {
  return {
    id: input.id,
    type: input.type,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    moduleId: input.moduleId,
    key: input.key,
    title: input.title,
    body: '',
    status: 'active',
    version: 1,
    createdBy: input.createdBy,
    updatedBy: input.createdBy,
    createdAt: input.now,
    updatedAt: input.now,
    deletedAt: null,
    dkgRef: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    metaJson: input.meta
  }
}

function createSqliteWhiteboardStore(handle: Extract<DbHandle, { dialect: 'sqlite' }>): WhiteboardStore {
  const { raw } = handle

  function recordEventSqlite(input: {
    workspaceId: string
    type: string
    principalId: string
    nodeId: string | null
    payload: Record<string, unknown>
    createdAt: string
  }): AuditEvent {
    const last = raw
      .prepare('SELECT seq, hash FROM events WHERE workspace_id = ? ORDER BY seq DESC LIMIT 1')
      .get(input.workspaceId) as { seq: number; hash: string } | undefined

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

    raw
      .prepare(
        `INSERT INTO events (id, workspace_id, seq, type, principal_id, node_id, payload_json, prev_hash, hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        event.id,
        event.workspaceId,
        event.seq,
        event.type,
        event.principalId,
        event.nodeId,
        JSON.stringify(event.payload),
        event.prevHash,
        event.hash,
        event.createdAt
      )

    for (const consumer of event.consumers) {
      raw
        .prepare(
          `INSERT INTO outbox (id, event_id, consumer, payload_json, attempts, next_attempt_at, state, created_at)
           VALUES (?, ?, ?, ?, 0, ?, 'pending', ?)`
        )
        .run(
          uuidv7(),
          event.id,
          consumer,
          JSON.stringify({ eventId: event.id, seq: event.seq }),
          event.createdAt,
          event.createdAt
        )
    }

    return event
  }

  function insertNodeSqlite(input: {
    id: string
    type: 'whiteboard' | 'card'
    workspaceId: string
    projectId: string
    moduleId: string | null
    key: string
    title: string
    createdBy: string
    now: string
    meta: Record<string, unknown>
  }): NodeEnvelope {
    const rowLike = buildNodeRowLike(input)
    const envelope = toEnvelope(rowLike)
    raw
      .prepare(
        `INSERT INTO nodes (
           id, type, workspace_id, project_id, module_id, key, title, body, status, version,
           created_by, updated_by, created_at, updated_at, deleted_at, dkg_ref, lease_owner, lease_expires_at, meta_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?)`
      )
      .run(
        envelope.id,
        envelope.type,
        envelope.workspaceId,
        envelope.projectId,
        envelope.moduleId,
        envelope.key,
        envelope.title,
        envelope.body,
        envelope.status,
        envelope.version,
        envelope.createdBy,
        envelope.updatedBy,
        envelope.createdAt,
        envelope.updatedAt,
        JSON.stringify(envelope.meta)
      )

    raw
      .prepare(
        `INSERT INTO node_revisions (id, node_id, version, snapshot_json, diff_json, author_principal_id, cause_node_id, created_at)
         VALUES (?, ?, 1, ?, NULL, ?, NULL, ?)`
      )
      .run(uuidv7(), envelope.id, JSON.stringify(envelope), input.createdBy, input.now)

    recordEventSqlite({
      workspaceId: envelope.workspaceId,
      type: 'node.created',
      principalId: input.createdBy,
      nodeId: envelope.id,
      payload: {
        nodeId: envelope.id,
        nodeType: envelope.type,
        key: envelope.key,
        version: 1
      },
      createdAt: input.now
    })

    raw.prepare('DELETE FROM node_search WHERE node_id = ?').run(envelope.id)
    raw.prepare('INSERT INTO node_search (node_id, text) VALUES (?, ?)').run(envelope.id, searchTextOf(envelope))

    return envelope
  }

  function compactSnapshotSqlite(input: {
    whiteboard: WhiteboardRow
    authorPrincipalId: string
    reason: string
    overrideStateBase64?: string
    restoredFromRevision?: number | null
  }): { snapshot: WhiteboardSnapshotRow; whiteboard: WhiteboardRow; event: AuditEvent } {
    const now = new Date().toISOString()
    const latestSnapRow = raw
      .prepare('SELECT * FROM whiteboard_snapshots WHERE whiteboard_id = ? ORDER BY revision DESC LIMIT 1')
      .get(input.whiteboard.id) as Record<string, unknown> | undefined
    const latestSnap = latestSnapRow ? mapSnapshot(latestSnapRow) : null

    const updateRows = raw
      .prepare('SELECT * FROM whiteboard_updates WHERE whiteboard_id = ? ORDER BY seq ASC')
      .all(input.whiteboard.id) as Record<string, unknown>[]
    const updates = updateRows.map(mapUpdate)

    const merged = input.overrideStateBase64
      ? mergeYjsState(input.overrideStateBase64, [])
      : mergeYjsState(
          latestSnap?.stateBase64 ?? null,
          updates.map((u) => u.updateBase64)
        )

    const nextRevision = (latestSnap?.revision ?? input.whiteboard.snapshotRevision) + 1
    const snapshot: WhiteboardSnapshotRow = {
      id: uuidv7(),
      whiteboardId: input.whiteboard.id,
      revision: nextRevision,
      stateBase64: merged.stateBase64,
      elementCount: merged.elementCount,
      restoredFromRevision: input.restoredFromRevision ?? null,
      reason: input.reason,
      authorPrincipalId: input.authorPrincipalId,
      createdAt: now
    }

    raw
      .prepare(
        `INSERT INTO whiteboard_snapshots (
           id, whiteboard_id, revision, state_base64, element_count, restored_from_revision, reason, author_principal_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        snapshot.id,
        snapshot.whiteboardId,
        snapshot.revision,
        snapshot.stateBase64,
        snapshot.elementCount,
        snapshot.restoredFromRevision,
        snapshot.reason,
        snapshot.authorPrincipalId,
        snapshot.createdAt
      )

    raw.prepare('DELETE FROM whiteboard_updates WHERE whiteboard_id = ?').run(input.whiteboard.id)
    raw
      .prepare(
        'UPDATE whiteboards SET snapshot_revision = ?, pending_updates_count = 0, updated_at = ? WHERE id = ?'
      )
      .run(nextRevision, now, input.whiteboard.id)

    const eventType =
      input.reason === 'restore' ? 'whiteboard.snapshot.restored' : 'whiteboard.snapshot.created'
    const event = recordEventSqlite({
      workspaceId: input.whiteboard.workspaceId,
      type: eventType,
      principalId: input.authorPrincipalId,
      nodeId: input.whiteboard.nodeId,
      payload: {
        whiteboardId: input.whiteboard.id,
        revision: nextRevision,
        reason: input.reason,
        ...(input.restoredFromRevision != null ? { restoredFromRevision: input.restoredFromRevision } : {})
      },
      createdAt: now
    })

    const updatedWb = mapWhiteboard(
      raw.prepare('SELECT * FROM whiteboards WHERE id = ?').get(input.whiteboard.id) as Record<string, unknown>
    )

    return { snapshot, whiteboard: updatedWb, event }
  }

  return {
    async createWhiteboard(input) {
      const now = new Date().toISOString()
      const wbId = uuidv7()
      const nodeId = uuidv7()
      const sceneId = uuidv7()
      const key = input.key ?? `wb/${wbId}`
      const initialState = encodeEmptyYjsState()

      return raw.transaction(() => {
        const node = insertNodeSqlite({
          id: nodeId,
          type: 'whiteboard',
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          moduleId: input.moduleId ?? null,
          key,
          title: input.title,
          createdBy: input.createdBy,
          now,
          meta: { whiteboardId: wbId, sceneId }
        })

        const whiteboard: WhiteboardRow = {
          id: wbId,
          nodeId,
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          moduleId: input.moduleId ?? null,
          title: input.title,
          sceneId,
          snapshotRevision: 1,
          pendingUpdatesCount: 0,
          createdBy: input.createdBy,
          createdAt: now,
          updatedAt: now
        }

        raw
          .prepare(
            `INSERT INTO whiteboards (
               id, node_id, workspace_id, project_id, module_id, title, scene_id,
               snapshot_revision, pending_updates_count, created_by, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            whiteboard.id,
            whiteboard.nodeId,
            whiteboard.workspaceId,
            whiteboard.projectId,
            whiteboard.moduleId,
            whiteboard.title,
            whiteboard.sceneId,
            whiteboard.snapshotRevision,
            whiteboard.pendingUpdatesCount,
            whiteboard.createdBy,
            whiteboard.createdAt,
            whiteboard.updatedAt
          )

        const snapshot: WhiteboardSnapshotRow = {
          id: uuidv7(),
          whiteboardId: wbId,
          revision: 1,
          stateBase64: initialState,
          elementCount: 0,
          restoredFromRevision: null,
          reason: 'init',
          authorPrincipalId: input.createdBy,
          createdAt: now
        }

        raw
          .prepare(
            `INSERT INTO whiteboard_snapshots (
               id, whiteboard_id, revision, state_base64, element_count, restored_from_revision, reason, author_principal_id, created_at
             ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)`
          )
          .run(
            snapshot.id,
            snapshot.whiteboardId,
            snapshot.revision,
            snapshot.stateBase64,
            snapshot.elementCount,
            snapshot.reason,
            snapshot.authorPrincipalId,
            snapshot.createdAt
          )

        return { whiteboard, node, snapshot }
      })()
    },

    async getWhiteboard(id) {
      const row = raw.prepare('SELECT * FROM whiteboards WHERE id = ?').get(id)
      return row ? mapWhiteboard(row as Record<string, unknown>) : null
    },

    async getWhiteboardByNodeId(nodeId) {
      const row = raw.prepare('SELECT * FROM whiteboards WHERE node_id = ?').get(nodeId)
      return row ? mapWhiteboard(row as Record<string, unknown>) : null
    },

    async listWhiteboards(workspaceId, moduleId, allowedModuleIds) {
      if (allowedModuleIds !== undefined && allowedModuleIds.length === 0) return []
      const where = ['workspace_id = ?']
      const params: unknown[] = [workspaceId]
      if (moduleId) {
        where.push('module_id = ?')
        params.push(moduleId)
      } else if (allowedModuleIds) {
        where.push(`module_id IN (${allowedModuleIds.map(() => '?').join(',')})`)
        params.push(...allowedModuleIds)
      }
      const rows = raw
        .prepare(`SELECT * FROM whiteboards WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC`)
        .all(...params) as Record<string, unknown>[]
      return rows.map(mapWhiteboard)
    },

    async updateWhiteboard(id, patch) {
      return raw.transaction(() => {
        const existingRow = raw.prepare('SELECT * FROM whiteboards WHERE id = ?').get(id) as
          | Record<string, unknown>
          | undefined
        if (!existingRow) return null
        const existing = mapWhiteboard(existingRow)
        const now = new Date().toISOString()
        const nextTitle = patch.title ?? existing.title

        raw
          .prepare('UPDATE whiteboards SET title = ?, updated_at = ? WHERE id = ?')
          .run(nextTitle, now, id)

        if (patch.title !== undefined && patch.title !== existing.title) {
          raw
            .prepare('UPDATE nodes SET title = ?, updated_by = ?, updated_at = ? WHERE id = ?')
            .run(nextTitle, patch.updatedBy, now, existing.nodeId)
          raw
            .prepare('UPDATE node_search SET text = ? WHERE node_id = ?')
            .run(`${nextTitle} wb/${existing.id}`, existing.nodeId)
        }

        const updated = raw.prepare('SELECT * FROM whiteboards WHERE id = ?').get(id) as Record<string, unknown>
        return mapWhiteboard(updated)
      })()
    },

    async appendUpdate(input) {
      validateYjsUpdate(input.updateBase64)
      const threshold = input.compactThreshold ?? DEFAULT_SNAPSHOT_COMPACT_THRESHOLD

      return raw.transaction(() => {
        const wbRow = raw.prepare('SELECT * FROM whiteboards WHERE id = ?').get(input.whiteboardId) as
          | Record<string, unknown>
          | undefined
        if (!wbRow) throw new WhiteboardNotFoundError(input.whiteboardId)
        const wb = mapWhiteboard(wbRow)

        const now = new Date().toISOString()
        const maxRow = raw
          .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM whiteboard_updates WHERE whiteboard_id = ?')
          .get(wb.id) as { max_seq: number }
        const seq = Number(maxRow.max_seq) + 1
        const update: WhiteboardUpdateRow = {
          id: uuidv7(),
          whiteboardId: wb.id,
          seq,
          updateBase64: input.updateBase64,
          authorPrincipalId: input.authorPrincipalId,
          createdAt: now
        }

        raw
          .prepare(
            `INSERT INTO whiteboard_updates (id, whiteboard_id, seq, update_base64, author_principal_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(update.id, update.whiteboardId, update.seq, update.updateBase64, update.authorPrincipalId, update.createdAt)

        const nextPending = wb.pendingUpdatesCount + 1
        raw
          .prepare('UPDATE whiteboards SET pending_updates_count = ?, updated_at = ? WHERE id = ?')
          .run(nextPending, now, wb.id)

        let snapshotCreated: WhiteboardSnapshotRow | null = null
        let latestWb = mapWhiteboard(
          raw.prepare('SELECT * FROM whiteboards WHERE id = ?').get(wb.id) as Record<string, unknown>
        )

        if (nextPending >= threshold) {
          const compacted = compactSnapshotSqlite({
            whiteboard: latestWb,
            authorPrincipalId: input.authorPrincipalId,
            reason: 'auto'
          })
          snapshotCreated = compacted.snapshot
          latestWb = compacted.whiteboard
        }

        return { update, snapshotCreated, whiteboard: latestWb }
      })()
    },

    async getState(whiteboardId) {
      const wbRow = raw.prepare('SELECT * FROM whiteboards WHERE id = ?').get(whiteboardId) as
        | Record<string, unknown>
        | undefined
      if (!wbRow) return null
      const whiteboard = mapWhiteboard(wbRow)
      const snapRow = raw
        .prepare('SELECT * FROM whiteboard_snapshots WHERE whiteboard_id = ? ORDER BY revision DESC LIMIT 1')
        .get(whiteboardId) as Record<string, unknown> | undefined
      const latestSnapshot = snapRow ? mapSnapshot(snapRow) : null
      const updateRows = raw
        .prepare('SELECT * FROM whiteboard_updates WHERE whiteboard_id = ? ORDER BY seq ASC')
        .all(whiteboardId) as Record<string, unknown>[]
      const updates = updateRows.map(mapUpdate)
      const merged = mergeYjsState(
        latestSnapshot?.stateBase64 ?? null,
        updates.map((u) => u.updateBase64)
      )
      return {
        whiteboard,
        latestSnapshot,
        updates,
        stateBase64: merged.stateBase64
      }
    },

    async createSnapshot(input) {
      if (input.stateBase64 !== undefined) validateYjsUpdate(input.stateBase64)
      return raw.transaction(() => {
        const wbRow = raw.prepare('SELECT * FROM whiteboards WHERE id = ?').get(input.whiteboardId) as
          | Record<string, unknown>
          | undefined
        if (!wbRow) throw new WhiteboardNotFoundError(input.whiteboardId)
        const wb = mapWhiteboard(wbRow)
        return compactSnapshotSqlite({
          whiteboard: wb,
          authorPrincipalId: input.authorPrincipalId,
          reason: input.reason ?? 'manual',
          overrideStateBase64: input.stateBase64
        })
      })()
    },

    async listSnapshots(whiteboardId) {
      const rows = raw
        .prepare('SELECT * FROM whiteboard_snapshots WHERE whiteboard_id = ? ORDER BY revision DESC')
        .all(whiteboardId) as Record<string, unknown>[]
      return rows.map(mapSnapshot)
    },

    async getSnapshot(whiteboardId, revision) {
      const row = raw
        .prepare('SELECT * FROM whiteboard_snapshots WHERE whiteboard_id = ? AND revision = ?')
        .get(whiteboardId, revision)
      return row ? mapSnapshot(row as Record<string, unknown>) : null
    },

    async restoreSnapshot(input) {
      return raw.transaction(() => {
        const wbRow = raw.prepare('SELECT * FROM whiteboards WHERE id = ?').get(input.whiteboardId) as
          | Record<string, unknown>
          | undefined
        if (!wbRow) throw new WhiteboardNotFoundError(input.whiteboardId)
        const wb = mapWhiteboard(wbRow)

        const targetRow = raw
          .prepare('SELECT * FROM whiteboard_snapshots WHERE whiteboard_id = ? AND revision = ?')
          .get(wb.id, input.targetRevision) as Record<string, unknown> | undefined
        if (!targetRow) throw new WhiteboardSnapshotNotFoundError(wb.id, input.targetRevision)
        const target = mapSnapshot(targetRow)

        return compactSnapshotSqlite({
          whiteboard: wb,
          authorPrincipalId: input.authorPrincipalId,
          reason: 'restore',
          overrideStateBase64: target.stateBase64,
          restoredFromRevision: input.targetRevision
        })
      })()
    },

    async upsertCard(input) {
      return raw.transaction(() => {
        const wbRow = raw.prepare('SELECT * FROM whiteboards WHERE id = ?').get(input.whiteboardId) as
          | Record<string, unknown>
          | undefined
        if (!wbRow) throw new WhiteboardNotFoundError(input.whiteboardId)
        const wb = mapWhiteboard(wbRow)
        const now = new Date().toISOString()

        const existingRow = raw
          .prepare('SELECT * FROM whiteboard_cards WHERE whiteboard_id = ? AND element_id = ?')
          .get(input.whiteboardId, input.elementId) as Record<string, unknown> | undefined

        if (!existingRow) {
          const cardId = uuidv7()
          const cardNodeId = uuidv7()
          insertNodeSqlite({
            id: cardNodeId,
            type: 'card',
            workspaceId: wb.workspaceId,
            projectId: wb.projectId,
            moduleId: wb.moduleId,
            key: `card/${cardId}`,
            title: input.label,
            createdBy: input.authorPrincipalId,
            now,
            meta: {
              whiteboardId: wb.id,
              elementId: input.elementId,
              refNodeId: input.refNodeId,
              label: input.label
            }
          })

          raw
            .prepare(
              `INSERT INTO whiteboard_cards (
                 id, whiteboard_id, card_node_id, element_id, ref_node_id, label, x, y, w, h, created_by, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              cardId,
              wb.id,
              cardNodeId,
              input.elementId,
              input.refNodeId,
              input.label,
              input.x,
              input.y,
              input.w,
              input.h,
              input.authorPrincipalId,
              now,
              now
            )

          if (input.refNodeId) {
            raw
              .prepare(
                `INSERT INTO node_links (id, from_node_id, to_node_id, relation, created_by, created_at, meta_json)
                 VALUES (?, ?, ?, 'attached_to', ?, ?, ?)`
              )
              .run(
                uuidv7(),
                cardNodeId,
                input.refNodeId,
                input.authorPrincipalId,
                now,
                JSON.stringify({ whiteboardId: wb.id, elementId: input.elementId })
              )

            recordEventSqlite({
              workspaceId: wb.workspaceId,
              type: 'node.linked',
              principalId: input.authorPrincipalId,
              nodeId: cardNodeId,
              payload: { from: cardNodeId, to: input.refNodeId, relation: 'attached_to' },
              createdAt: now
            })
          }

          return mapCard(
            raw.prepare('SELECT * FROM whiteboard_cards WHERE id = ?').get(cardId) as Record<string, unknown>
          )
        }

        const existing = mapCard(existingRow)
        raw
          .prepare(
            `UPDATE whiteboard_cards SET ref_node_id = ?, label = ?, x = ?, y = ?, w = ?, h = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(input.refNodeId, input.label, input.x, input.y, input.w, input.h, now, existing.id)

        if (existing.refNodeId !== input.refNodeId) {
          raw
            .prepare("DELETE FROM node_links WHERE from_node_id = ? AND relation = 'attached_to'")
            .run(existing.cardNodeId)
          if (input.refNodeId) {
            raw
              .prepare(
                `INSERT INTO node_links (id, from_node_id, to_node_id, relation, created_by, created_at, meta_json)
                 VALUES (?, ?, ?, 'attached_to', ?, ?, ?)`
              )
              .run(
                uuidv7(),
                existing.cardNodeId,
                input.refNodeId,
                input.authorPrincipalId,
                now,
                JSON.stringify({ whiteboardId: wb.id, elementId: input.elementId })
              )
            recordEventSqlite({
              workspaceId: wb.workspaceId,
              type: 'node.linked',
              principalId: input.authorPrincipalId,
              nodeId: existing.cardNodeId,
              payload: { from: existing.cardNodeId, to: input.refNodeId, relation: 'attached_to' },
              createdAt: now
            })
          }
        }

        return mapCard(
          raw.prepare('SELECT * FROM whiteboard_cards WHERE id = ?').get(existing.id) as Record<string, unknown>
        )
      })()
    },

    async listCards(whiteboardId) {
      const rows = raw
        .prepare('SELECT * FROM whiteboard_cards WHERE whiteboard_id = ? ORDER BY created_at ASC, id ASC')
        .all(whiteboardId) as Record<string, unknown>[]
      return rows.map(mapCard)
    },

    async getCard(whiteboardId, cardId) {
      const row = raw
        .prepare('SELECT * FROM whiteboard_cards WHERE whiteboard_id = ? AND (id = ? OR element_id = ?)')
        .get(whiteboardId, cardId, cardId)
      return row ? mapCard(row as Record<string, unknown>) : null
    },

    async unlinkCard(whiteboardId, cardId, principalId) {
      return raw.transaction(() => {
        const cardRow = raw
          .prepare('SELECT * FROM whiteboard_cards WHERE whiteboard_id = ? AND (id = ? OR element_id = ?)')
          .get(whiteboardId, cardId, cardId) as Record<string, unknown> | undefined
        if (!cardRow) return null
        const card = mapCard(cardRow)
        const now = new Date().toISOString()

        raw
          .prepare("DELETE FROM node_links WHERE from_node_id = ? AND relation = 'attached_to'")
          .run(card.cardNodeId)
        raw
          .prepare('UPDATE whiteboard_cards SET ref_node_id = NULL, updated_at = ? WHERE id = ?')
          .run(now, card.id)

        const wbRow = raw.prepare('SELECT workspace_id FROM whiteboards WHERE id = ?').get(whiteboardId) as
          | { workspace_id: string }
          | undefined
        if (wbRow && card.refNodeId) {
          recordEventSqlite({
            workspaceId: wbRow.workspace_id,
            type: 'whiteboard.card.unlinked',
            principalId,
            nodeId: card.cardNodeId,
            payload: { whiteboardId, cardId: card.id, refNodeId: card.refNodeId },
            createdAt: now
          })
        }

        return mapCard(
          raw.prepare('SELECT * FROM whiteboard_cards WHERE id = ?').get(card.id) as Record<string, unknown>
        )
      })()
    },

    async deleteCard(whiteboardId, cardId, principalId) {
      return raw.transaction(() => {
        const cardRow = raw
          .prepare('SELECT * FROM whiteboard_cards WHERE whiteboard_id = ? AND (id = ? OR element_id = ?)')
          .get(whiteboardId, cardId, cardId) as Record<string, unknown> | undefined
        if (!cardRow) return false
        const card = mapCard(cardRow)
        const now = new Date().toISOString()

        raw
          .prepare("DELETE FROM node_links WHERE from_node_id = ? AND relation = 'attached_to'")
          .run(card.cardNodeId)
        raw.prepare('DELETE FROM whiteboard_cards WHERE id = ?').run(card.id)
        raw
          .prepare("UPDATE nodes SET status = 'deleted', deleted_at = ?, updated_by = ?, updated_at = ? WHERE id = ?")
          .run(now, principalId, now, card.cardNodeId)
        raw.prepare('DELETE FROM node_search WHERE node_id = ?').run(card.cardNodeId)

        return true
      })()
    }
  }
}

function createPgWhiteboardStore(handle: Extract<DbHandle, { dialect: 'postgres' }>): WhiteboardStore {
  const { pool } = handle

  async function withTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const res = await fn(client)
      await client.query('COMMIT')
      return res
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  async function recordEventPg(
    client: PoolClient,
    input: {
      workspaceId: string
      type: string
      principalId: string
      nodeId: string | null
      payload: Record<string, unknown>
      createdAt: string
    }
  ): Promise<AuditEvent> {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [input.workspaceId])
    const { rows } = await client.query<{ seq: number; hash: string }>(
      'SELECT seq, hash FROM events WHERE workspace_id = $1 ORDER BY seq DESC LIMIT 1',
      [input.workspaceId]
    )
    const last = rows[0]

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

    await client.query(
      `INSERT INTO events (id, workspace_id, seq, type, principal_id, node_id, payload_json, prev_hash, hash, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)`,
      [
        event.id,
        event.workspaceId,
        event.seq,
        event.type,
        event.principalId,
        event.nodeId,
        JSON.stringify(event.payload),
        event.prevHash,
        event.hash,
        event.createdAt
      ]
    )

    for (const consumer of event.consumers) {
      await client.query(
        `INSERT INTO outbox (id, event_id, consumer, payload_json, attempts, next_attempt_at, state, created_at)
         VALUES ($1, $2, $3, $4::jsonb, 0, $5, 'pending', $5)`,
        [uuidv7(), event.id, consumer, JSON.stringify({ eventId: event.id, seq: event.seq }), event.createdAt]
      )
    }

    return event
  }

  async function insertNodePg(
    client: PoolClient,
    input: {
      id: string
      type: 'whiteboard' | 'card'
      workspaceId: string
      projectId: string
      moduleId: string | null
      key: string
      title: string
      createdBy: string
      now: string
      meta: Record<string, unknown>
    }
  ): Promise<NodeEnvelope> {
    const rowLike = buildNodeRowLike(input)
    const envelope = toEnvelope(rowLike)

    await client.query(
      `INSERT INTO nodes (
         id, type, workspace_id, project_id, module_id, key, title, body, status, version,
         created_by, updated_by, created_at, updated_at, deleted_at, dkg_ref, lease_owner, lease_expires_at, meta_json
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NULL, NULL, NULL, NULL, $15::jsonb)`,
      [
        envelope.id,
        envelope.type,
        envelope.workspaceId,
        envelope.projectId,
        envelope.moduleId,
        envelope.key,
        envelope.title,
        envelope.body,
        envelope.status,
        envelope.version,
        envelope.createdBy,
        envelope.updatedBy,
        envelope.createdAt,
        envelope.updatedAt,
        JSON.stringify(envelope.meta)
      ]
    )

    await client.query(
      `INSERT INTO node_revisions (id, node_id, version, snapshot_json, diff_json, author_principal_id, cause_node_id, created_at)
       VALUES ($1, $2, 1, $3::jsonb, NULL, $4, NULL, $5)`,
      [uuidv7(), envelope.id, JSON.stringify(envelope), input.createdBy, input.now]
    )

    await recordEventPg(client, {
      workspaceId: envelope.workspaceId,
      type: 'node.created',
      principalId: input.createdBy,
      nodeId: envelope.id,
      payload: {
        nodeId: envelope.id,
        nodeType: envelope.type,
        key: envelope.key,
        version: 1
      },
      createdAt: input.now
    })

    const searchText = searchTextOf(envelope)
    await client.query(
      `INSERT INTO node_search (node_id, text, search_vector)
       VALUES ($1, $2, to_tsvector('simple', $2))
       ON CONFLICT (node_id) DO UPDATE SET text = EXCLUDED.text, search_vector = EXCLUDED.search_vector`,
      [envelope.id, searchText]
    )

    return envelope
  }

  async function compactSnapshotPg(
    client: PoolClient,
    input: {
      whiteboard: WhiteboardRow
      authorPrincipalId: string
      reason: string
      overrideStateBase64?: string
      restoredFromRevision?: number | null
    }
  ): Promise<{ snapshot: WhiteboardSnapshotRow; whiteboard: WhiteboardRow; event: AuditEvent }> {
    const now = new Date().toISOString()
    const snapRes = await client.query(
      'SELECT * FROM whiteboard_snapshots WHERE whiteboard_id = $1 ORDER BY revision DESC LIMIT 1',
      [input.whiteboard.id]
    )
    const latestSnap = snapRes.rows[0] ? mapSnapshot(snapRes.rows[0] as Record<string, unknown>) : null

    const updRes = await client.query(
      'SELECT * FROM whiteboard_updates WHERE whiteboard_id = $1 ORDER BY seq ASC',
      [input.whiteboard.id]
    )
    const updates = updRes.rows.map((r) => mapUpdate(r as Record<string, unknown>))

    const merged = input.overrideStateBase64
      ? mergeYjsState(input.overrideStateBase64, [])
      : mergeYjsState(
          latestSnap?.stateBase64 ?? null,
          updates.map((u) => u.updateBase64)
        )

    const nextRevision = (latestSnap?.revision ?? input.whiteboard.snapshotRevision) + 1
    const snapshot: WhiteboardSnapshotRow = {
      id: uuidv7(),
      whiteboardId: input.whiteboard.id,
      revision: nextRevision,
      stateBase64: merged.stateBase64,
      elementCount: merged.elementCount,
      restoredFromRevision: input.restoredFromRevision ?? null,
      reason: input.reason,
      authorPrincipalId: input.authorPrincipalId,
      createdAt: now
    }

    await client.query(
      `INSERT INTO whiteboard_snapshots (
         id, whiteboard_id, revision, state_base64, element_count, restored_from_revision, reason, author_principal_id, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        snapshot.id,
        snapshot.whiteboardId,
        snapshot.revision,
        snapshot.stateBase64,
        snapshot.elementCount,
        snapshot.restoredFromRevision,
        snapshot.reason,
        snapshot.authorPrincipalId,
        snapshot.createdAt
      ]
    )

    await client.query('DELETE FROM whiteboard_updates WHERE whiteboard_id = $1', [input.whiteboard.id])
    const wbRes = await client.query(
      'UPDATE whiteboards SET snapshot_revision = $1, pending_updates_count = 0, updated_at = $2 WHERE id = $3 RETURNING *',
      [nextRevision, now, input.whiteboard.id]
    )

    const eventType =
      input.reason === 'restore' ? 'whiteboard.snapshot.restored' : 'whiteboard.snapshot.created'
    const event = await recordEventPg(client, {
      workspaceId: input.whiteboard.workspaceId,
      type: eventType,
      principalId: input.authorPrincipalId,
      nodeId: input.whiteboard.nodeId,
      payload: {
        whiteboardId: input.whiteboard.id,
        revision: nextRevision,
        reason: input.reason,
        ...(input.restoredFromRevision != null ? { restoredFromRevision: input.restoredFromRevision } : {})
      },
      createdAt: now
    })

    return {
      snapshot,
      whiteboard: mapWhiteboard(wbRes.rows[0] as Record<string, unknown>),
      event
    }
  }

  return {
    async createWhiteboard(input) {
      const now = new Date().toISOString()
      const wbId = uuidv7()
      const nodeId = uuidv7()
      const sceneId = uuidv7()
      const key = input.key ?? `wb/${wbId}`
      const initialState = encodeEmptyYjsState()

      return withTx(async (client) => {
        const node = await insertNodePg(client, {
          id: nodeId,
          type: 'whiteboard',
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          moduleId: input.moduleId ?? null,
          key,
          title: input.title,
          createdBy: input.createdBy,
          now,
          meta: { whiteboardId: wbId, sceneId }
        })

        const whiteboard: WhiteboardRow = {
          id: wbId,
          nodeId,
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          moduleId: input.moduleId ?? null,
          title: input.title,
          sceneId,
          snapshotRevision: 1,
          pendingUpdatesCount: 0,
          createdBy: input.createdBy,
          createdAt: now,
          updatedAt: now
        }

        await client.query(
          `INSERT INTO whiteboards (
             id, node_id, workspace_id, project_id, module_id, title, scene_id,
             snapshot_revision, pending_updates_count, created_by, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            whiteboard.id,
            whiteboard.nodeId,
            whiteboard.workspaceId,
            whiteboard.projectId,
            whiteboard.moduleId,
            whiteboard.title,
            whiteboard.sceneId,
            whiteboard.snapshotRevision,
            whiteboard.pendingUpdatesCount,
            whiteboard.createdBy,
            whiteboard.createdAt,
            whiteboard.updatedAt
          ]
        )

        const snapshot: WhiteboardSnapshotRow = {
          id: uuidv7(),
          whiteboardId: wbId,
          revision: 1,
          stateBase64: initialState,
          elementCount: 0,
          restoredFromRevision: null,
          reason: 'init',
          authorPrincipalId: input.createdBy,
          createdAt: now
        }

        await client.query(
          `INSERT INTO whiteboard_snapshots (
             id, whiteboard_id, revision, state_base64, element_count, restored_from_revision, reason, author_principal_id, created_at
           ) VALUES ($1, $2, $3, $4, $5, NULL, $6, $7, $8)`,
          [
            snapshot.id,
            snapshot.whiteboardId,
            snapshot.revision,
            snapshot.stateBase64,
            snapshot.elementCount,
            snapshot.reason,
            snapshot.authorPrincipalId,
            snapshot.createdAt
          ]
        )

        return { whiteboard, node, snapshot }
      })
    },

    async getWhiteboard(id) {
      const { rows } = await pool.query('SELECT * FROM whiteboards WHERE id = $1', [id])
      return rows[0] ? mapWhiteboard(rows[0] as Record<string, unknown>) : null
    },

    async getWhiteboardByNodeId(nodeId) {
      const { rows } = await pool.query('SELECT * FROM whiteboards WHERE node_id = $1', [nodeId])
      return rows[0] ? mapWhiteboard(rows[0] as Record<string, unknown>) : null
    },

    async listWhiteboards(workspaceId, moduleId, allowedModuleIds) {
      if (allowedModuleIds !== undefined && allowedModuleIds.length === 0) return []
      const where = ['workspace_id = $1']
      const params: unknown[] = [workspaceId]
      if (moduleId) {
        params.push(moduleId)
        where.push(`module_id = $${params.length}`)
      } else if (allowedModuleIds) {
        params.push(allowedModuleIds)
        where.push(`module_id = ANY($${params.length}::text[])`)
      }
      const { rows } = await pool.query(
        `SELECT * FROM whiteboards WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC`,
        params
      )
      return rows.map((row) => mapWhiteboard(row as Record<string, unknown>))
    },

    async updateWhiteboard(id, patch) {
      return withTx(async (client) => {
        const existingRes = await client.query('SELECT * FROM whiteboards WHERE id = $1', [id])
        if (!existingRes.rows[0]) return null
        const existing = mapWhiteboard(existingRes.rows[0] as Record<string, unknown>)
        const now = new Date().toISOString()
        const nextTitle = patch.title ?? existing.title

        const updatedRes = await client.query(
          'UPDATE whiteboards SET title = $1, updated_at = $2 WHERE id = $3 RETURNING *',
          [nextTitle, now, id]
        )

        if (patch.title !== undefined && patch.title !== existing.title) {
          await client.query('UPDATE nodes SET title = $1, updated_by = $2, updated_at = $3 WHERE id = $4', [
            nextTitle,
            patch.updatedBy,
            now,
            existing.nodeId
          ])
          const searchText = `${nextTitle} wb/${existing.id}`
          await client.query(
            `UPDATE node_search SET text = $1, search_vector = to_tsvector('simple', $1) WHERE node_id = $2`,
            [searchText, existing.nodeId]
          )
        }

        return mapWhiteboard(updatedRes.rows[0] as Record<string, unknown>)
      })
    },

    async appendUpdate(input) {
      validateYjsUpdate(input.updateBase64)
      const threshold = input.compactThreshold ?? DEFAULT_SNAPSHOT_COMPACT_THRESHOLD

      return withTx(async (client) => {
        const wbRes = await client.query('SELECT * FROM whiteboards WHERE id = $1 FOR UPDATE', [
          input.whiteboardId
        ])
        if (!wbRes.rows[0]) throw new WhiteboardNotFoundError(input.whiteboardId)
        const wb = mapWhiteboard(wbRes.rows[0] as Record<string, unknown>)

        const now = new Date().toISOString()
        const maxRes = await client.query<{ max_seq: number }>(
          'SELECT COALESCE(MAX(seq), 0)::int AS max_seq FROM whiteboard_updates WHERE whiteboard_id = $1',
          [wb.id]
        )
        const seq = Number(maxRes.rows[0]?.max_seq ?? 0) + 1
        const update: WhiteboardUpdateRow = {
          id: uuidv7(),
          whiteboardId: wb.id,
          seq,
          updateBase64: input.updateBase64,
          authorPrincipalId: input.authorPrincipalId,
          createdAt: now
        }

        await client.query(
          `INSERT INTO whiteboard_updates (id, whiteboard_id, seq, update_base64, author_principal_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [update.id, update.whiteboardId, update.seq, update.updateBase64, update.authorPrincipalId, update.createdAt]
        )

        const nextPending = wb.pendingUpdatesCount + 1
        const updatedRes = await client.query(
          'UPDATE whiteboards SET pending_updates_count = $1, updated_at = $2 WHERE id = $3 RETURNING *',
          [nextPending, now, wb.id]
        )
        let latestWb = mapWhiteboard(updatedRes.rows[0] as Record<string, unknown>)
        let snapshotCreated: WhiteboardSnapshotRow | null = null

        if (nextPending >= threshold) {
          const compacted = await compactSnapshotPg(client, {
            whiteboard: latestWb,
            authorPrincipalId: input.authorPrincipalId,
            reason: 'auto'
          })
          snapshotCreated = compacted.snapshot
          latestWb = compacted.whiteboard
        }

        return { update, snapshotCreated, whiteboard: latestWb }
      })
    },

    async getState(whiteboardId) {
      const wbRes = await pool.query('SELECT * FROM whiteboards WHERE id = $1', [whiteboardId])
      if (!wbRes.rows[0]) return null
      const whiteboard = mapWhiteboard(wbRes.rows[0] as Record<string, unknown>)
      const snapRes = await pool.query(
        'SELECT * FROM whiteboard_snapshots WHERE whiteboard_id = $1 ORDER BY revision DESC LIMIT 1',
        [whiteboardId]
      )
      const latestSnapshot = snapRes.rows[0] ? mapSnapshot(snapRes.rows[0] as Record<string, unknown>) : null
      const updRes = await pool.query(
        'SELECT * FROM whiteboard_updates WHERE whiteboard_id = $1 ORDER BY seq ASC',
        [whiteboardId]
      )
      const updates = updRes.rows.map((r) => mapUpdate(r as Record<string, unknown>))
      const merged = mergeYjsState(
        latestSnapshot?.stateBase64 ?? null,
        updates.map((u) => u.updateBase64)
      )
      return {
        whiteboard,
        latestSnapshot,
        updates,
        stateBase64: merged.stateBase64
      }
    },

    async createSnapshot(input) {
      if (input.stateBase64 !== undefined) validateYjsUpdate(input.stateBase64)
      return withTx(async (client) => {
        const wbRes = await client.query('SELECT * FROM whiteboards WHERE id = $1 FOR UPDATE', [
          input.whiteboardId
        ])
        if (!wbRes.rows[0]) throw new WhiteboardNotFoundError(input.whiteboardId)
        const wb = mapWhiteboard(wbRes.rows[0] as Record<string, unknown>)
        return compactSnapshotPg(client, {
          whiteboard: wb,
          authorPrincipalId: input.authorPrincipalId,
          reason: input.reason ?? 'manual',
          overrideStateBase64: input.stateBase64
        })
      })
    },

    async listSnapshots(whiteboardId) {
      const { rows } = await pool.query(
        'SELECT * FROM whiteboard_snapshots WHERE whiteboard_id = $1 ORDER BY revision DESC',
        [whiteboardId]
      )
      return rows.map((r) => mapSnapshot(r as Record<string, unknown>))
    },

    async getSnapshot(whiteboardId, revision) {
      const { rows } = await pool.query(
        'SELECT * FROM whiteboard_snapshots WHERE whiteboard_id = $1 AND revision = $2',
        [whiteboardId, revision]
      )
      return rows[0] ? mapSnapshot(rows[0] as Record<string, unknown>) : null
    },

    async restoreSnapshot(input) {
      return withTx(async (client) => {
        const wbRes = await client.query('SELECT * FROM whiteboards WHERE id = $1 FOR UPDATE', [
          input.whiteboardId
        ])
        if (!wbRes.rows[0]) throw new WhiteboardNotFoundError(input.whiteboardId)
        const wb = mapWhiteboard(wbRes.rows[0] as Record<string, unknown>)

        const targetRes = await client.query(
          'SELECT * FROM whiteboard_snapshots WHERE whiteboard_id = $1 AND revision = $2',
          [wb.id, input.targetRevision]
        )
        if (!targetRes.rows[0]) throw new WhiteboardSnapshotNotFoundError(wb.id, input.targetRevision)
        const target = mapSnapshot(targetRes.rows[0] as Record<string, unknown>)

        return compactSnapshotPg(client, {
          whiteboard: wb,
          authorPrincipalId: input.authorPrincipalId,
          reason: 'restore',
          overrideStateBase64: target.stateBase64,
          restoredFromRevision: input.targetRevision
        })
      })
    },

    async upsertCard(input) {
      return withTx(async (client) => {
        const wbRes = await client.query('SELECT * FROM whiteboards WHERE id = $1', [input.whiteboardId])
        if (!wbRes.rows[0]) throw new WhiteboardNotFoundError(input.whiteboardId)
        const wb = mapWhiteboard(wbRes.rows[0] as Record<string, unknown>)
        const now = new Date().toISOString()

        const existingRes = await client.query(
          'SELECT * FROM whiteboard_cards WHERE whiteboard_id = $1 AND element_id = $2',
          [input.whiteboardId, input.elementId]
        )

        if (!existingRes.rows[0]) {
          const cardId = uuidv7()
          const cardNodeId = uuidv7()
          await insertNodePg(client, {
            id: cardNodeId,
            type: 'card',
            workspaceId: wb.workspaceId,
            projectId: wb.projectId,
            moduleId: wb.moduleId,
            key: `card/${cardId}`,
            title: input.label,
            createdBy: input.authorPrincipalId,
            now,
            meta: {
              whiteboardId: wb.id,
              elementId: input.elementId,
              refNodeId: input.refNodeId,
              label: input.label
            }
          })

          const insRes = await client.query(
            `INSERT INTO whiteboard_cards (
               id, whiteboard_id, card_node_id, element_id, ref_node_id, label, x, y, w, h, created_by, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
            [
              cardId,
              wb.id,
              cardNodeId,
              input.elementId,
              input.refNodeId,
              input.label,
              input.x,
              input.y,
              input.w,
              input.h,
              input.authorPrincipalId,
              now,
              now
            ]
          )

          if (input.refNodeId) {
            await client.query(
              `INSERT INTO node_links (id, from_node_id, to_node_id, relation, created_by, created_at, meta_json)
               VALUES ($1, $2, $3, 'attached_to', $4, $5, $6::jsonb)`,
              [
                uuidv7(),
                cardNodeId,
                input.refNodeId,
                input.authorPrincipalId,
                now,
                JSON.stringify({ whiteboardId: wb.id, elementId: input.elementId })
              ]
            )
            await recordEventPg(client, {
              workspaceId: wb.workspaceId,
              type: 'node.linked',
              principalId: input.authorPrincipalId,
              nodeId: cardNodeId,
              payload: { from: cardNodeId, to: input.refNodeId, relation: 'attached_to' },
              createdAt: now
            })
          }

          return mapCard(insRes.rows[0] as Record<string, unknown>)
        }

        const existing = mapCard(existingRes.rows[0] as Record<string, unknown>)
        const updRes = await client.query(
          `UPDATE whiteboard_cards SET ref_node_id = $1, label = $2, x = $3, y = $4, w = $5, h = $6, updated_at = $7
           WHERE id = $8 RETURNING *`,
          [input.refNodeId, input.label, input.x, input.y, input.w, input.h, now, existing.id]
        )

        if (existing.refNodeId !== input.refNodeId) {
          await client.query("DELETE FROM node_links WHERE from_node_id = $1 AND relation = 'attached_to'", [
            existing.cardNodeId
          ])
          if (input.refNodeId) {
            await client.query(
              `INSERT INTO node_links (id, from_node_id, to_node_id, relation, created_by, created_at, meta_json)
               VALUES ($1, $2, $3, 'attached_to', $4, $5, $6::jsonb)`,
              [
                uuidv7(),
                existing.cardNodeId,
                input.refNodeId,
                input.authorPrincipalId,
                now,
                JSON.stringify({ whiteboardId: wb.id, elementId: input.elementId })
              ]
            )
            await recordEventPg(client, {
              workspaceId: wb.workspaceId,
              type: 'node.linked',
              principalId: input.authorPrincipalId,
              nodeId: existing.cardNodeId,
              payload: { from: existing.cardNodeId, to: input.refNodeId, relation: 'attached_to' },
              createdAt: now
            })
          }
        }

        return mapCard(updRes.rows[0] as Record<string, unknown>)
      })
    },

    async listCards(whiteboardId) {
      const { rows } = await pool.query(
        'SELECT * FROM whiteboard_cards WHERE whiteboard_id = $1 ORDER BY created_at ASC, id ASC',
        [whiteboardId]
      )
      return rows.map((r) => mapCard(r as Record<string, unknown>))
    },

    async getCard(whiteboardId, cardId) {
      const { rows } = await pool.query(
        'SELECT * FROM whiteboard_cards WHERE whiteboard_id = $1 AND (id = $2 OR element_id = $2)',
        [whiteboardId, cardId]
      )
      return rows[0] ? mapCard(rows[0] as Record<string, unknown>) : null
    },

    async unlinkCard(whiteboardId, cardId, principalId) {
      return withTx(async (client) => {
        const cardRes = await client.query(
          'SELECT * FROM whiteboard_cards WHERE whiteboard_id = $1 AND (id = $2 OR element_id = $2)',
          [whiteboardId, cardId]
        )
        if (!cardRes.rows[0]) return null
        const card = mapCard(cardRes.rows[0] as Record<string, unknown>)
        const now = new Date().toISOString()

        await client.query("DELETE FROM node_links WHERE from_node_id = $1 AND relation = 'attached_to'", [
          card.cardNodeId
        ])
        const updRes = await client.query(
          'UPDATE whiteboard_cards SET ref_node_id = NULL, updated_at = $1 WHERE id = $2 RETURNING *',
          [now, card.id]
        )

        const wbRes = await client.query<{ workspace_id: string }>(
          'SELECT workspace_id FROM whiteboards WHERE id = $1',
          [whiteboardId]
        )
        if (wbRes.rows[0] && card.refNodeId) {
          await recordEventPg(client, {
            workspaceId: wbRes.rows[0].workspace_id,
            type: 'whiteboard.card.unlinked',
            principalId,
            nodeId: card.cardNodeId,
            payload: { whiteboardId, cardId: card.id, refNodeId: card.refNodeId },
            createdAt: now
          })
        }

        return mapCard(updRes.rows[0] as Record<string, unknown>)
      })
    },

    async deleteCard(whiteboardId, cardId, principalId) {
      return withTx(async (client) => {
        const cardRes = await client.query(
          'SELECT * FROM whiteboard_cards WHERE whiteboard_id = $1 AND (id = $2 OR element_id = $2)',
          [whiteboardId, cardId]
        )
        if (!cardRes.rows[0]) return false
        const card = mapCard(cardRes.rows[0] as Record<string, unknown>)
        const now = new Date().toISOString()

        await client.query("DELETE FROM node_links WHERE from_node_id = $1 AND relation = 'attached_to'", [
          card.cardNodeId
        ])
        await client.query('DELETE FROM whiteboard_cards WHERE id = $1', [card.id])
        await client.query(
          "UPDATE nodes SET status = 'deleted', deleted_at = $1, updated_by = $2, updated_at = $1 WHERE id = $3",
          [now, principalId, card.cardNodeId]
        )
        await client.query('DELETE FROM node_search WHERE node_id = $1', [card.cardNodeId])

        return true
      })
    }
  }
}

export function createWhiteboardStore(handle: DbHandle): WhiteboardStore {
  return handle.dialect === 'sqlite' ? createSqliteWhiteboardStore(handle) : createPgWhiteboardStore(handle)
}
