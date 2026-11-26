// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from 'node:crypto'
import { asRecord, readJsonBody, sendJson, sendProblem, type RouteContext } from '../http.js'
import {
  ValidationError,
  parseLimitQuery,
  parseOffsetQuery,
  validateNonEmptyString,
  validatePositiveInt
} from '../validation.js'

/**
 * Handles inline page annotation routes:
 * - `GET /api/v1/nodes/:id/annotations`
 * - `POST /api/v1/nodes/:id/annotations`
 * - `PATCH /api/v1/nodes/:id/annotations/:annotationId`
 */
export async function handleAnnotationRoutes(ctx: RouteContext): Promise<boolean> {
  const { request, response, url, segments, principal, options, denied, publishLatest } = ctx
  const isV1 = segments[0] === 'api' && segments[1] === 'v1'
  if (!isV1 || segments[2] !== 'nodes' || !segments[3] || segments[4] !== 'annotations') {
    return false
  }

  const nodeId = segments[3]
  const store = options.store

  if (segments.length === 5 && request.method === 'GET') {
    const node = await store.get(nodeId)
    if (!node) {
      sendProblem(response, 404, 'not_found', 'Node not found')
      return true
    }
    if (await denied('read', node.workspaceId, node.moduleId)) return true

    const items = await store.list({
      workspaceId: node.workspaceId,
      type: 'message',
      metaEquals: { threadNodeId: nodeId, kind: 'annotation' },
      orderBy: 'created_asc',
      limit: parseLimitQuery(url.searchParams.get('limit'), 100),
      offset: parseOffsetQuery(url.searchParams.get('offset'))
    })
    sendJson(response, 200, { items })
    return true
  }

  if (segments.length === 5 && request.method === 'POST') {
    const node = await store.get(nodeId)
    if (!node) {
      sendProblem(response, 404, 'not_found', 'Node not found')
      return true
    }
    if (await denied('write', node.workspaceId, node.moduleId)) return true
    if (node.deletedAt) {
      sendProblem(response, 409, 'node_deleted', 'Cannot annotate a deleted node')
      return true
    }

    const rawBody = asRecord(await readJsonBody(request))
    const body = validateNonEmptyString(rawBody.body, 'body', 16384)

    if (
      rawBody.anchorQuote !== undefined &&
      rawBody.anchorQuote !== null &&
      typeof rawBody.anchorQuote !== 'string'
    ) {
      throw new ValidationError('anchorQuote must be a string or null')
    }
    const anchorQuote =
      typeof rawBody.anchorQuote === 'string' && rawBody.anchorQuote.length > 0 ? rawBody.anchorQuote : null

    const lineStart =
      rawBody.lineStart !== undefined && rawBody.lineStart !== null
        ? validatePositiveInt(rawBody.lineStart, 'lineStart')
        : null
    const lineEnd =
      rawBody.lineEnd !== undefined && rawBody.lineEnd !== null
        ? validatePositiveInt(rawBody.lineEnd, 'lineEnd')
        : null

    if (lineStart !== null && lineEnd !== null && lineEnd < lineStart) {
      throw new ValidationError('lineEnd must be greater than or equal to lineStart')
    }

    const annotation = await store.create({
      type: 'message',
      workspaceId: node.workspaceId,
      projectId: node.projectId,
      moduleId: node.moduleId,
      key: `annotation/${nodeId}/${randomUUID()}`,
      title: '',
      body,
      status: 'open',
      createdBy: principal!.id,
      meta: {
        threadNodeId: nodeId,
        kind: 'annotation',
        anchorQuote,
        lineStart,
        lineEnd,
        resolved: false
      }
    })

    await store.link({
      fromNodeId: annotation.id,
      toNodeId: nodeId,
      relation: 'references',
      createdBy: principal!.id
    })

    await publishLatest(node.workspaceId)
    sendJson(response, 201, annotation)
    return true
  }

  if (segments.length === 6 && segments[5] && request.method === 'PATCH') {
    const annotationId = segments[5]
    const node = await store.get(nodeId)
    if (!node) {
      sendProblem(response, 404, 'not_found', 'Node not found')
      return true
    }
    if (await denied('write', node.workspaceId, node.moduleId)) return true

    const annotation = await store.get(annotationId)
    if (
      !annotation ||
      annotation.deletedAt !== null ||
      annotation.type !== 'message' ||
      annotation.meta.threadNodeId !== nodeId ||
      annotation.meta.kind !== 'annotation'
    ) {
      sendProblem(response, 404, 'not_found', 'Annotation not found')
      return true
    }

    const rawBody = asRecord(await readJsonBody(request))
    if (rawBody.resolved !== undefined && typeof rawBody.resolved !== 'boolean') {
      throw new ValidationError('resolved must be a boolean')
    }
    const nextBody =
      rawBody.body !== undefined ? validateNonEmptyString(rawBody.body, 'body', 16384) : undefined

    if (rawBody.resolved === undefined && nextBody === undefined) {
      throw new ValidationError('At least one of body or resolved must be provided')
    }

    const nextResolved =
      typeof rawBody.resolved === 'boolean' ? rawBody.resolved : annotation.meta.resolved === true

    const updated = await store.update({
      id: annotation.id,
      expectedVersion: annotation.version,
      authorPrincipalId: principal!.id,
      patch: {
        ...(nextBody !== undefined ? { body: nextBody } : {}),
        status: nextResolved ? 'resolved' : 'open',
        meta: {
          ...annotation.meta,
          resolved: nextResolved
        }
      }
    })

    await publishLatest(node.workspaceId)
    sendJson(response, 200, updated)
    return true
  }

  return false
}
