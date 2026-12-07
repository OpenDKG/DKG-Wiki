// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import * as Y from 'yjs'
import {
  InvalidYjsUpdateError,
  SMART_CARD_LABELS,
  WhiteboardNotFoundError,
  WhiteboardSnapshotNotFoundError,
  type IdentityStore,
  type NodeStore,
  type PrincipalRow,
  type SmartCardLabel,
  type WhiteboardCardRow,
  type WhiteboardStore
} from '@opendkg/db'
import { authorize, type Action } from '@opendkg/identity'
import type { WhiteboardHub } from '../whiteboard-hub.js'
import {
  renderWhiteboardExport,
  type ExportResolvedCard,
  type WhiteboardExportFormat
} from './whiteboard-export.js'

export interface WhiteboardRouteContext {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly segments: readonly string[]
  readonly principal: PrincipalRow | null
  readonly store: NodeStore
  readonly identity: IdentityStore
  readonly whiteboards?: WhiteboardStore
  readonly hub?: WhiteboardHub
  readonly bus?: { publish(event: unknown): void }
  readonly denied: (action: Action, workspaceId: string, moduleId?: string | null) => Promise<boolean>
  readonly verifyHierarchy: (
    workspaceId: string,
    projectId?: string,
    moduleId?: string | null
  ) => Promise<boolean>
  readonly resolveReadableScope: (
    workspaceId: string,
    requestedModuleId?: string | null
  ) => Promise<{ ok: true; moduleId?: string; allowedModuleIds?: string[] } | { ok: false }>
  readonly sendJson: (
    response: ServerResponse,
    status: number,
    body: unknown,
    headers?: Record<string, string>
  ) => void
  readonly sendProblem: (
    response: ServerResponse,
    status: number,
    code: string,
    title: string,
    detail?: string
  ) => void
  readonly readJsonBody: (request: IncomingMessage) => Promise<unknown>
  readonly publishLatest: (
    bus: { publish(event: unknown): void } | undefined,
    store: NodeStore,
    workspaceId: string
  ) => Promise<void>
}

export interface ResolvedWhiteboardCard {
  id: string
  whiteboardId: string
  cardNodeId: string
  elementId: string
  refNodeId: string | null
  x: number
  y: number
  w: number
  h: number
  createdBy: string
  createdAt: string
  updatedAt: string
  available: boolean
  label: string
  node: {
    id: string
    type: string
    key: string
    title: string
    status: string
    moduleId: string | null
    updatedAt: string
    dkgRef: string | null
    meta: Readonly<Record<string, unknown>>
  } | null
}

function asObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error('body_must_be_object')
  }
  return body as Record<string, unknown>
}

function reqString(body: Record<string, unknown>, key: string): string {
  const value = body[key]
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`missing_${key}`)
  return value
}

function optString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key]
  return typeof value === 'string' ? value : undefined
}

async function resolveCardForPrincipal(
  ctx: WhiteboardRouteContext,
  workspaceId: string,
  principalId: string,
  card: WhiteboardCardRow
): Promise<ResolvedWhiteboardCard> {
  if (!card.refNodeId) {
    return {
      ...card,
      available: true,
      label: card.label,
      node: null
    }
  }

  const target = await ctx.store.get(card.refNodeId)
  if (!target || target.deletedAt !== null || target.workspaceId !== workspaceId) {
    return {
      ...card,
      available: false,
      label: 'not available',
      node: null
    }
  }

  const readable = await authorize(ctx.identity, principalId, 'read', {
    workspaceId: target.workspaceId,
    moduleId: target.moduleId
  })
  if (!readable) {
    return {
      ...card,
      available: false,
      label: 'not available',
      node: null
    }
  }

  return {
    ...card,
    available: true,
    label: card.label,
    node: {
      id: target.id,
      type: target.type,
      key: target.key,
      title: target.title,
      status: target.status,
      moduleId: target.moduleId,
      updatedAt: target.updatedAt,
      dkgRef: target.dkgRef,
      meta: target.meta
    }
  }
}

export async function resolveCardsForPrincipal(
  ctx: WhiteboardRouteContext,
  workspaceId: string,
  principalId: string,
  cards: WhiteboardCardRow[]
): Promise<ResolvedWhiteboardCard[]> {
  return Promise.all(cards.map((card) => resolveCardForPrincipal(ctx, workspaceId, principalId, card)))
}

/** Handle `/api/v1/whiteboards...` routes. Returns `true` if a response was sent. */
export async function handleWhiteboardRoutes(ctx: WhiteboardRouteContext): Promise<boolean> {
  const { request, response, url, segments, principal, whiteboards, sendJson, sendProblem } = ctx
  if (segments[0] !== 'api' || segments[1] !== 'v1' || segments[2] !== 'whiteboards') return false

  if (!whiteboards) {
    sendProblem(response, 503, 'not_configured', 'Whiteboard store unavailable')
    return true
  }

  // GET /api/v1/whiteboards
  if (segments.length === 3 && request.method === 'GET') {
    const workspaceId = url.searchParams.get('workspaceId')
    if (!workspaceId) {
      sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
      return true
    }
    const scope = await ctx.resolveReadableScope(workspaceId, url.searchParams.get('moduleId'))
    if (!scope.ok) return true
    const items = await whiteboards.listWhiteboards(workspaceId, scope.moduleId, scope.allowedModuleIds)
    sendJson(response, 200, { items })
    return true
  }

  // POST /api/v1/whiteboards
  if (segments.length === 3 && request.method === 'POST') {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }
    const body = asObject(await ctx.readJsonBody(request))
    const workspaceId = reqString(body, 'workspaceId')
    const projectId = reqString(body, 'projectId')
    const moduleId = optString(body, 'moduleId') ?? null
    if (await ctx.denied('write', workspaceId, moduleId)) return true
    if (!(await ctx.verifyHierarchy(workspaceId, projectId, moduleId))) return true

    const created = await whiteboards.createWhiteboard({
      workspaceId,
      projectId,
      moduleId,
      title: reqString(body, 'title'),
      key: optString(body, 'key'),
      createdBy: principal.id
    })
    await ctx.publishLatest(ctx.bus, ctx.store, workspaceId)
    sendJson(response, 201, created)
    return true
  }

  if (segments.length < 4) return false

  const wb = await whiteboards.getWhiteboard(segments[3]!)
  if (!wb) {
    sendProblem(response, 404, 'not_found', 'Whiteboard not found')
    return true
  }

  // GET /api/v1/whiteboards/:id
  if (segments.length === 4 && request.method === 'GET') {
    if (await ctx.denied('read', wb.workspaceId, wb.moduleId)) return true
    const [state, rawCards, snapshots] = await Promise.all([
      whiteboards.getState(wb.id),
      whiteboards.listCards(wb.id),
      whiteboards.listSnapshots(wb.id)
    ])
    const cards = await resolveCardsForPrincipal(ctx, wb.workspaceId, principal!.id, rawCards)
    sendJson(response, 200, {
      whiteboard: state?.whiteboard ?? wb,
      stateBase64: state?.stateBase64 ?? '',
      snapshotRevision: state?.whiteboard.snapshotRevision ?? wb.snapshotRevision,
      pendingUpdatesCount: state?.whiteboard.pendingUpdatesCount ?? wb.pendingUpdatesCount,
      cards,
      snapshots
    })
    return true
  }

  // PATCH /api/v1/whiteboards/:id
  if (segments.length === 4 && request.method === 'PATCH') {
    if (await ctx.denied('write', wb.workspaceId, wb.moduleId)) return true
    const body = asObject(await ctx.readJsonBody(request))
    const title = reqString(body, 'title')
    const updated = await whiteboards.updateWhiteboard(wb.id, { title, updatedBy: principal!.id })
    sendJson(response, 200, updated)
    return true
  }

  // GET /api/v1/whiteboards/:id/elements (structured JSON read for agents & integrations)
  if (segments.length === 5 && segments[4] === 'elements' && request.method === 'GET') {
    if (await ctx.denied('read', wb.workspaceId, wb.moduleId)) return true
    const [state, rawCards] = await Promise.all([
      whiteboards.getState(wb.id),
      whiteboards.listCards(wb.id)
    ])
    const doc = new Y.Doc()
    try {
      if (state?.stateBase64) {
        const bytes = Uint8Array.from(Buffer.from(state.stateBase64, 'base64'))
        if (bytes.length > 0) Y.applyUpdate(doc, bytes)
      }
      const elementsMap = doc.getMap<Record<string, unknown>>('elements')
      const orderArray = doc.getArray<string>('order')
      const activityArray = doc.getArray<Record<string, unknown>>('activity')
      const seen = new Set<string>()
      const elements: Record<string, unknown>[] = []
      for (const id of orderArray.toArray()) {
        const raw = elementsMap.get(id)
        if (raw && !seen.has(id)) {
          seen.add(id)
          elements.push({ ...raw, id })
        }
      }
      for (const [id, raw] of elementsMap.entries()) {
        if (raw && !seen.has(id)) {
          seen.add(id)
          elements.push({ ...raw, id })
        }
      }
      const cards = await resolveCardsForPrincipal(ctx, wb.workspaceId, principal!.id, rawCards)
      sendJson(response, 200, {
        whiteboardId: wb.id,
        title: wb.title,
        elements,
        activity: activityArray.toArray().slice(-80).reverse(),
        cards
      })
    } finally {
      doc.destroy()
    }
    return true
  }

  // POST /api/v1/whiteboards/:id/elements (human or AI agent adds elements with full attribution)
  if (segments.length === 5 && segments[4] === 'elements' && request.method === 'POST') {
    if (await ctx.denied('write', wb.workspaceId, wb.moduleId)) return true
    const body = asObject(await ctx.readJsonBody(request))
    const rawItems = Array.isArray(body.elements) ? body.elements : [body]
    if (rawItems.length === 0 || rawItems.length > 100) {
      sendProblem(response, 400, 'invalid_elements', 'elements must contain between 1 and 100 items')
      return true
    }

    const state = await whiteboards.getState(wb.id)
    const doc = new Y.Doc()
    try {
      if (state?.stateBase64) {
        const bytes = Uint8Array.from(Buffer.from(state.stateBase64, 'base64'))
        if (bytes.length > 0) Y.applyUpdate(doc, bytes)
      }
      const prevSv = Y.encodeStateVector(doc)
      const elementsMap = doc.getMap<Record<string, unknown>>('elements')
      const orderArray = doc.getArray<string>('order')
      const activityArray = doc.getArray<Record<string, unknown>>('activity')
      const now = new Date().toISOString()
      const added: Record<string, unknown>[] = []

      doc.transact(() => {
        for (const item of rawItems) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue
          const rec = item as Record<string, unknown>
          const kind = typeof rec.kind === 'string' ? rec.kind : 'sticky'
          const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `el_${randomUUID().slice(0, 8)}`
          const x = typeof rec.x === 'number' && Number.isFinite(rec.x) ? Math.round(rec.x) : 120 + added.length * 40
          const y = typeof rec.y === 'number' && Number.isFinite(rec.y) ? Math.round(rec.y) : 120 + added.length * 30
          const w = typeof rec.w === 'number' && Number.isFinite(rec.w) ? Math.round(rec.w) : kind === 'frame' ? 380 : 190
          const h = typeof rec.h === 'number' && Number.isFinite(rec.h) ? Math.round(rec.h) : kind === 'frame' ? 260 : 120
          const text = typeof rec.text === 'string' ? rec.text : ''
          const fill =
            typeof rec.fill === 'string'
              ? rec.fill
              : kind === 'sticky'
                ? principal!.kind === 'agent'
                  ? '#e9d5ff'
                  : '#fef08a'
                : kind === 'frame'
                  ? '#f1f5f9'
                  : '#e0f2fe'
          const stroke =
            typeof rec.stroke === 'string'
              ? rec.stroke
              : kind === 'sticky'
                ? principal!.kind === 'agent'
                  ? '#9333ea'
                  : '#ca8a04'
                : '#0284c7'

          const el: Record<string, unknown> = {
            id,
            kind,
            x,
            y,
            w,
            h,
            text,
            fill,
            stroke,
            fontSize: rec.fontSize === 'sm' || rec.fontSize === 'lg' ? rec.fontSize : 'md',
            createdBy: principal!.id,
            createdByName: principal!.displayName,
            createdByKind: principal!.kind,
            createdAt: now,
            updatedBy: principal!.id,
            updatedByName: principal!.displayName,
            updatedByKind: principal!.kind,
            updatedAt: now
          }
          if (kind === 'connector') {
            el.endX = typeof rec.endX === 'number' ? Math.round(rec.endX) : x + 160
            el.endY = typeof rec.endY === 'number' ? Math.round(rec.endY) : y
            if (typeof rec.fromElementId === 'string') el.fromElementId = rec.fromElementId
            if (typeof rec.toElementId === 'string') el.toElementId = rec.toElementId
          }
          elementsMap.set(id, el)
          orderArray.push([id])
          added.push(el)
          activityArray.push([
            {
              id: `act_${randomUUID().slice(0, 8)}`,
              action: 'added',
              elementId: id,
              elementKind: kind,
              summary: `Added ${kind} "${(text || kind).slice(0, 48)}"`,
              principalId: principal!.id,
              principalName: principal!.displayName,
              principalKind: principal!.kind,
              timestamp: now
            }
          ])
        }
      })

      const delta = Y.encodeStateAsUpdate(doc, prevSv)
      const updateBase64 = Buffer.from(delta).toString('base64')
      const result = await whiteboards.appendUpdate({
        whiteboardId: wb.id,
        updateBase64,
        authorPrincipalId: principal!.id
      })
      ctx.hub?.broadcastUpdate(wb.id, {
        updateBase64,
        authorPrincipalId: principal!.id,
        seq: result.update.seq
      })
      await ctx.store.recordEvent({
        workspaceId: wb.workspaceId,
        type: 'whiteboard.elements_added',
        principalId: principal!.id,
        nodeId: wb.nodeId,
        payload: {
          whiteboardId: wb.id,
          count: added.length,
          principalKind: principal!.kind
        }
      })
      await ctx.publishLatest(ctx.bus, ctx.store, wb.workspaceId)
      sendJson(response, 201, { whiteboardId: wb.id, added })
    } finally {
      doc.destroy()
    }
    return true
  }

  // PATCH /api/v1/whiteboards/:id/elements/:elementId
  if (segments.length === 6 && segments[4] === 'elements' && request.method === 'PATCH') {
    if (await ctx.denied('write', wb.workspaceId, wb.moduleId)) return true
    const elementId = segments[5]!
    const patch = asObject(await ctx.readJsonBody(request))
    const state = await whiteboards.getState(wb.id)
    const doc = new Y.Doc()
    try {
      if (state?.stateBase64) {
        const bytes = Uint8Array.from(Buffer.from(state.stateBase64, 'base64'))
        if (bytes.length > 0) Y.applyUpdate(doc, bytes)
      }
      const elementsMap = doc.getMap<Record<string, unknown>>('elements')
      const existing = elementsMap.get(elementId)
      if (!existing) {
        sendProblem(response, 404, 'not_found', 'Whiteboard element not found')
        return true
      }
      const prevSv = Y.encodeStateVector(doc)
      const activityArray = doc.getArray<Record<string, unknown>>('activity')
      const now = new Date().toISOString()
      const updated: Record<string, unknown> = {
        ...existing,
        ...(typeof patch.text === 'string' ? { text: patch.text } : {}),
        ...(typeof patch.x === 'number' && Number.isFinite(patch.x) ? { x: Math.round(patch.x) } : {}),
        ...(typeof patch.y === 'number' && Number.isFinite(patch.y) ? { y: Math.round(patch.y) } : {}),
        ...(typeof patch.w === 'number' && Number.isFinite(patch.w) ? { w: Math.round(patch.w) } : {}),
        ...(typeof patch.h === 'number' && Number.isFinite(patch.h) ? { h: Math.round(patch.h) } : {}),
        ...(typeof patch.fill === 'string' ? { fill: patch.fill } : {}),
        ...(typeof patch.stroke === 'string' ? { stroke: patch.stroke } : {}),
        updatedBy: principal!.id,
        updatedByName: principal!.displayName,
        updatedByKind: principal!.kind,
        updatedAt: now
      }
      doc.transact(() => {
        elementsMap.set(elementId, updated)
        activityArray.push([
          {
            id: `act_${randomUUID().slice(0, 8)}`,
            action: 'edited',
            elementId,
            elementKind: String(updated.kind ?? 'sticky'),
            summary: `Updated ${String(updated.kind ?? 'element')} "${String(updated.text ?? '').slice(0, 48)}"`,
            principalId: principal!.id,
            principalName: principal!.displayName,
            principalKind: principal!.kind,
            timestamp: now
          }
        ])
      })
      const delta = Y.encodeStateAsUpdate(doc, prevSv)
      const updateBase64 = Buffer.from(delta).toString('base64')
      const result = await whiteboards.appendUpdate({
        whiteboardId: wb.id,
        updateBase64,
        authorPrincipalId: principal!.id
      })
      ctx.hub?.broadcastUpdate(wb.id, {
        updateBase64,
        authorPrincipalId: principal!.id,
        seq: result.update.seq
      })
      sendJson(response, 200, { whiteboardId: wb.id, element: updated })
    } finally {
      doc.destroy()
    }
    return true
  }

  // POST /api/v1/whiteboards/:id/updates
  if (segments.length === 5 && segments[4] === 'updates' && request.method === 'POST') {
    if (await ctx.denied('write', wb.workspaceId, wb.moduleId)) return true
    const body = asObject(await ctx.readJsonBody(request))
    const updateBase64 = reqString(body, 'updateBase64')
    const compactThreshold =
      typeof body.compactThreshold === 'number' && Number.isInteger(body.compactThreshold) && body.compactThreshold >= 1
        ? body.compactThreshold
        : undefined
    try {
      const result = await whiteboards.appendUpdate({
        whiteboardId: wb.id,
        updateBase64,
        authorPrincipalId: principal!.id,
        compactThreshold
      })
      ctx.hub?.broadcastUpdate(wb.id, {
        updateBase64,
        authorPrincipalId: principal!.id,
        seq: result.update.seq
      })
      if (result.snapshotCreated) {
        ctx.hub?.broadcastSnapshot(wb.id, result.snapshotCreated.revision)
        await ctx.publishLatest(ctx.bus, ctx.store, wb.workspaceId)
      }
      sendJson(response, 201, result)
      return true
    } catch (error) {
      if (error instanceof InvalidYjsUpdateError) {
        sendProblem(response, 400, 'invalid_yjs_update', error.message)
        return true
      }
      if (error instanceof WhiteboardNotFoundError) {
        sendProblem(response, 404, 'not_found', error.message)
        return true
      }
      throw error
    }
  }

  // GET /api/v1/whiteboards/:id/snapshots
  if (segments.length === 5 && segments[4] === 'snapshots' && request.method === 'GET') {
    if (await ctx.denied('read', wb.workspaceId, wb.moduleId)) return true
    const items = await whiteboards.listSnapshots(wb.id)
    sendJson(response, 200, { items })
    return true
  }

  // POST /api/v1/whiteboards/:id/snapshots
  if (segments.length === 5 && segments[4] === 'snapshots' && request.method === 'POST') {
    if (await ctx.denied('write', wb.workspaceId, wb.moduleId)) return true
    const body = asObject(await ctx.readJsonBody(request))
    const reason = optString(body, 'reason') ?? 'manual'
    const stateBase64 = optString(body, 'stateBase64')
    try {
      const created = await whiteboards.createSnapshot({
        whiteboardId: wb.id,
        authorPrincipalId: principal!.id,
        reason,
        stateBase64
      })
      ctx.hub?.broadcastSnapshot(wb.id, created.snapshot.revision)
      await ctx.publishLatest(ctx.bus, ctx.store, wb.workspaceId)
      sendJson(response, 201, created)
      return true
    } catch (error) {
      if (error instanceof InvalidYjsUpdateError) {
        sendProblem(response, 400, 'invalid_yjs_update', error.message)
        return true
      }
      throw error
    }
  }

  // POST /api/v1/whiteboards/:id/snapshots/:revision/restore
  if (
    segments.length === 7 &&
    segments[4] === 'snapshots' &&
    segments[6] === 'restore' &&
    request.method === 'POST'
  ) {
    if (await ctx.denied('maintain', wb.workspaceId, wb.moduleId)) return true
    const targetRevision = Number(segments[5])
    if (!Number.isInteger(targetRevision) || targetRevision < 1) {
      sendProblem(response, 400, 'invalid_revision', 'Snapshot revision must be a positive integer')
      return true
    }
    try {
      const restored = await whiteboards.restoreSnapshot({
        whiteboardId: wb.id,
        targetRevision,
        authorPrincipalId: principal!.id
      })
      ctx.hub?.broadcastSync(wb.id, {
        stateBase64: restored.snapshot.stateBase64,
        snapshotRevision: restored.snapshot.revision,
        restored: true
      })
      await ctx.publishLatest(ctx.bus, ctx.store, wb.workspaceId)
      sendJson(response, 201, restored)
      return true
    } catch (error) {
      if (error instanceof WhiteboardSnapshotNotFoundError) {
        sendProblem(response, 404, 'snapshot_not_found', error.message)
        return true
      }
      throw error
    }
  }

  // GET /api/v1/whiteboards/:id/cards
  if (segments.length === 5 && segments[4] === 'cards' && request.method === 'GET') {
    if (await ctx.denied('read', wb.workspaceId, wb.moduleId)) return true
    const rawCards = await whiteboards.listCards(wb.id)
    const items = await resolveCardsForPrincipal(ctx, wb.workspaceId, principal!.id, rawCards)
    sendJson(response, 200, { items })
    return true
  }

  // POST /api/v1/whiteboards/:id/cards
  if (segments.length === 5 && segments[4] === 'cards' && request.method === 'POST') {
    if (await ctx.denied('write', wb.workspaceId, wb.moduleId)) return true
    const body = asObject(await ctx.readJsonBody(request))
    const elementId = reqString(body, 'elementId')
    const label = reqString(body, 'label') as SmartCardLabel
    if (!SMART_CARD_LABELS.includes(label)) {
      sendProblem(response, 400, 'invalid_label', `label must be one of: ${SMART_CARD_LABELS.join(', ')}`)
      return true
    }

    const refNodeId = optString(body, 'refNodeId') ?? null
    if (refNodeId !== null) {
      const target = await ctx.store.get(refNodeId)
      if (!target || target.deletedAt !== null) {
        sendProblem(response, 404, 'not_found', 'Referenced node not found')
        return true
      }
      if (target.workspaceId !== wb.workspaceId) {
        sendProblem(response, 403, 'cross_workspace_card', 'Cannot attach smart card to node in another workspace')
        return true
      }
      if (await ctx.denied('read', target.workspaceId, target.moduleId)) return true
    }

    const card = await whiteboards.upsertCard({
      whiteboardId: wb.id,
      elementId,
      refNodeId,
      label,
      x: typeof body.x === 'number' && Number.isFinite(body.x) ? body.x : 0,
      y: typeof body.y === 'number' && Number.isFinite(body.y) ? body.y : 0,
      w: typeof body.w === 'number' && Number.isFinite(body.w) ? body.w : 240,
      h: typeof body.h === 'number' && Number.isFinite(body.h) ? body.h : 120,
      authorPrincipalId: principal!.id
    })
    await ctx.publishLatest(ctx.bus, ctx.store, wb.workspaceId)
    const resolved = await resolveCardForPrincipal(ctx, wb.workspaceId, principal!.id, card)
    sendJson(response, 201, resolved)
    return true
  }

  // POST /api/v1/whiteboards/:id/cards/:cardId/unlink
  if (
    segments.length === 7 &&
    segments[4] === 'cards' &&
    segments[6] === 'unlink' &&
    request.method === 'POST'
  ) {
    if (await ctx.denied('write', wb.workspaceId, wb.moduleId)) return true
    const card = await whiteboards.unlinkCard(wb.id, segments[5]!, principal!.id)
    if (!card) {
      sendProblem(response, 404, 'not_found', 'Smart card not found')
      return true
    }
    await ctx.publishLatest(ctx.bus, ctx.store, wb.workspaceId)
    const resolved = await resolveCardForPrincipal(ctx, wb.workspaceId, principal!.id, card)
    sendJson(response, 200, resolved)
    return true
  }

  // DELETE /api/v1/whiteboards/:id/cards/:cardId
  if (segments.length === 6 && segments[4] === 'cards' && request.method === 'DELETE') {
    if (await ctx.denied('write', wb.workspaceId, wb.moduleId)) return true
    const card = await whiteboards.getCard(wb.id, segments[5]!)
    if (!card) {
      sendProblem(response, 404, 'not_found', 'Smart card not found')
      return true
    }
    const isAdmin = await authorize(ctx.identity, principal!.id, 'admin', {
      workspaceId: wb.workspaceId,
      moduleId: wb.moduleId
    })
    if (card.createdBy !== principal!.id && !isAdmin) {
      sendProblem(response, 403, 'forbidden', 'Only the card author or a module admin may delete this card')
      return true
    }
    await whiteboards.deleteCard(wb.id, card.id, principal!.id)
    await ctx.publishLatest(ctx.bus, ctx.store, wb.workspaceId)
    sendJson(response, 200, { removed: true, cardId: card.id })
    return true
  }

  // POST /api/v1/whiteboards/:id/export
  if (segments.length === 5 && segments[4] === 'export' && request.method === 'POST') {
    if (await ctx.denied('read', wb.workspaceId, wb.moduleId)) return true
    const body = asObject(await ctx.readJsonBody(request))
    const persist = body.persist !== false
    if (persist && (await ctx.denied('write', wb.workspaceId, wb.moduleId))) return true

    const rawFormat = reqString(body, 'format').toLowerCase()
    if (rawFormat !== 'svg' && rawFormat !== 'png' && rawFormat !== 'pdf') {
      sendProblem(response, 400, 'invalid_format', 'format must be one of: svg, png, pdf')
      return true
    }
    const format = rawFormat as WhiteboardExportFormat
    const [state, rawCards] = await Promise.all([
      whiteboards.getState(wb.id),
      whiteboards.listCards(wb.id)
    ])
    const resolvedCards = await resolveCardsForPrincipal(ctx, wb.workspaceId, principal!.id, rawCards)
    const exportCards: ExportResolvedCard[] = resolvedCards.map((c) => ({
      elementId: c.elementId,
      cardId: c.id,
      refNodeId: c.refNodeId,
      available: c.available,
      label: c.label,
      title: c.available ? (c.node?.title ?? c.node?.key ?? null) : null,
      status: c.available ? (c.node?.status ?? null) : null,
      nodeType: c.available ? (c.node?.type ?? null) : null
    }))

    const exportTitle = optString(body, 'title') ?? wb.title
    const rendered = renderWhiteboardExport(format, {
      title: exportTitle,
      stateBase64: state?.stateBase64 ?? '',
      resolvedCards: exportCards
    })
    const contentBase64 = rendered.bytes.toString('base64')
    const fileName = `${wb.title.replace(/[^a-zA-Z0-9_-]+/g, '-').toLowerCase() || 'whiteboard'}.${format}`

    if (!persist) {
      sendJson(response, 200, {
        fileNode: null,
        link: null,
        persisted: false,
        format,
        mimeType: rendered.mimeType,
        byteLength: rendered.bytes.length,
        byteSize: rendered.bytes.length,
        fileName,
        dataBase64: contentBase64,
        contentBase64,
        ...(rendered.text !== undefined ? { contentText: rendered.text } : {})
      })
      return true
    }

    const fileNode = await ctx.store.create({
      type: 'file',
      workspaceId: wb.workspaceId,
      projectId: wb.projectId,
      moduleId: wb.moduleId,
      key: `file/wb-${wb.id}-${format}-${randomUUID().slice(0, 8)}`,
      title: `${exportTitle} (${format.toUpperCase()})`,
      body: format === 'svg' ? (rendered.text ?? '') : '',
      status: 'active',
      createdBy: principal!.id,
      meta: {
        whiteboardId: wb.id,
        fileName,
        format,
        mimeType: rendered.mimeType,
        byteLength: rendered.bytes.length,
        elementCount: rendered.elementCount,
        contentBase64
      }
    })

    const link = await ctx.store.link({
      fromNodeId: wb.nodeId,
      toNodeId: fileNode.id,
      relation: 'produced',
      createdBy: principal!.id,
      meta: { format, whiteboardId: wb.id }
    })

    await ctx.store.recordEvent({
      workspaceId: wb.workspaceId,
      type: 'whiteboard.exported',
      principalId: principal!.id,
      nodeId: wb.nodeId,
      payload: {
        whiteboardId: wb.id,
        fileNodeId: fileNode.id,
        format,
        mimeType: rendered.mimeType,
        byteLength: rendered.bytes.length
      }
    })

    await ctx.publishLatest(ctx.bus, ctx.store, wb.workspaceId)
    sendJson(response, 201, {
      fileNode,
      link,
      persisted: true,
      format,
      mimeType: rendered.mimeType,
      byteLength: rendered.bytes.length,
      fileName,
      contentBase64,
      ...(rendered.text !== undefined ? { contentText: rendered.text } : {})
    })
    return true
  }

  // GET /api/v1/whiteboards/:id/exports/:fileNodeId
  if (segments.length === 6 && segments[4] === 'exports' && request.method === 'GET') {
    if (await ctx.denied('read', wb.workspaceId, wb.moduleId)) return true
    const fileNode = await ctx.store.get(segments[5]!)
    if (!fileNode || fileNode.deletedAt !== null || fileNode.type !== 'file') {
      sendProblem(response, 404, 'not_found', 'Export file not found')
      return true
    }
    if (fileNode.workspaceId !== wb.workspaceId || fileNode.meta.whiteboardId !== wb.id) {
      sendProblem(response, 403, 'forbidden', 'Export does not belong to this whiteboard')
      return true
    }
    if (await ctx.denied('read', fileNode.workspaceId, fileNode.moduleId)) return true

    const contentBase64 = typeof fileNode.meta.contentBase64 === 'string' ? fileNode.meta.contentBase64 : ''
    const mimeType = typeof fileNode.meta.mimeType === 'string' ? fileNode.meta.mimeType : 'application/octet-stream'
    const fileName = typeof fileNode.meta.fileName === 'string' ? fileNode.meta.fileName : 'whiteboard-export'
    const bytes = contentBase64 ? Buffer.from(contentBase64, 'base64') : Buffer.from(fileNode.body, 'utf8')

    response.writeHead(200, {
      'content-type': mimeType,
      'content-length': bytes.length,
      'content-disposition': `attachment; filename="${fileName}"`
    })
    response.end(bytes)
    return true
  }

  return false
}
