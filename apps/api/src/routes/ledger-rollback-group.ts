// SPDX-License-Identifier: GPL-3.0-or-later
import { uuidv7 } from '@opendkg/core'
import type { NodeEnvelope, NodeRevision } from '@opendkg/shared'
import {
  asRecord,
  readJsonBody,
  requiredString,
  sendJson,
  sendProblem,
  type RouteContext
} from '../http.js'
import { validateOptionalString } from '../validation.js'

const PROTECTED_KNOWLEDGE_TYPES = new Set(['page', 'decision'])
const PUBLISHED_STATUSES = new Set(['published', 'approved', 'archived'])
const MAX_TARGETS = 50

interface ValidatedTarget {
  node: NodeEnvelope
  version: number
  snapshot: {
    title?: string
    body?: string
    status?: string
    meta?: Record<string, unknown>
  }
}

/** Handles `POST /api/v1/ledger/rollback-group`. */
export async function handleLedgerRollbackGroup(ctx: RouteContext): Promise<boolean> {
  const { request, response, segments, principal, options, denied, publishLatest } = ctx
  const isV1 = segments[0] === 'api' && segments[1] === 'v1'
  if (
    !isV1 ||
    segments[2] !== 'ledger' ||
    segments[3] !== 'rollback-group' ||
    segments.length !== 4 ||
    request.method !== 'POST'
  ) {
    return false
  }

  if (!principal) {
    sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
    return true
  }

  const body = asRecord(await readJsonBody(request))
  const workspaceId = requiredString(body, 'workspaceId')
  const reason =
    body.reason === undefined || body.reason === null
      ? null
      : (validateOptionalString(body.reason, 'reason') ?? null)

  if (!Array.isArray(body.targets) || body.targets.length < 1 || body.targets.length > MAX_TARGETS) {
    sendProblem(response, 400, 'invalid_targets', `targets must be an array of 1 to ${MAX_TARGETS} items`)
    return true
  }

  // Pass 1: parse targets, reject duplicate nodeIds and invalid version numbers before any I/O.
  const seenNodeIds = new Set<string>()
  const parsedTargets: { nodeId: string; version: number }[] = []
  for (const rawTarget of body.targets) {
    const rec = asRecord(rawTarget)
    const nodeId = requiredString(rec, 'nodeId')
    if (seenNodeIds.has(nodeId)) {
      sendProblem(response, 400, 'duplicate_node_id', `Duplicate nodeId in rollback targets: ${nodeId}`)
      return true
    }
    seenNodeIds.add(nodeId)
    if (typeof rec.version !== 'number' || !Number.isSafeInteger(rec.version) || rec.version < 1) {
      sendProblem(response, 400, 'invalid_version', 'version must be a positive integer')
      return true
    }
    parsedTargets.push({ nodeId, version: rec.version })
  }

  // Pass 2: atomic pre-validation of all nodes, RBAC, human approval gate, and target revisions.
  const validatedTargets: ValidatedTarget[] = []
  for (const { nodeId, version } of parsedTargets) {
    const node = await options.store.get(nodeId)
    if (!node || node.workspaceId !== workspaceId) {
      sendProblem(response, 404, 'not_found', `Node not found: ${nodeId}`)
      return true
    }
    if (await denied('write', node.workspaceId, node.moduleId)) {
      return true
    }
    if (
      principal.kind !== 'human' &&
      PROTECTED_KNOWLEDGE_TYPES.has(node.type) &&
      PUBLISHED_STATUSES.has(node.status)
    ) {
      sendProblem(
        response,
        403,
        'human_approval_required',
        'Only a human may rollback a published page or decision'
      )
      return true
    }
    if (node.deletedAt) {
      sendProblem(response, 409, 'node_deleted', `Restore deleted node ${node.id} first`)
      return true
    }
    if (version === node.version) {
      sendProblem(response, 409, 'nothing_to_rollback', `Node ${node.id} is already at version ${version}`)
      return true
    }

    const revisions: NodeRevision[] = await options.store.revisions(node.id)
    const targetRevision = revisions.find((revision) => revision.version === version)
    if (!targetRevision) {
      sendProblem(response, 404, 'revision_not_found', `Revision ${version} not found for node ${node.id}`)
      return true
    }

    const snapshot = targetRevision.snapshot as ValidatedTarget['snapshot']
    validatedTargets.push({ node, version, snapshot })
  }

  // Pass 3: apply all mutations only after every target passed pre-validation.
  const rollbackGroupId = uuidv7()
  const updatedItems: NodeEnvelope[] = []
  for (const target of validatedTargets) {
    const updated = await options.store.update({
      id: target.node.id,
      expectedVersion: target.node.version,
      authorPrincipalId: principal.id,
      eventType: 'node.reverted',
      patch: {
        title: target.snapshot.title,
        body: target.snapshot.body,
        status: target.snapshot.status,
        meta: { ...(target.snapshot.meta ?? {}), lastRollbackGroupId: rollbackGroupId }
      }
    })
    updatedItems.push(updated)
  }

  await options.store.recordEvent({
    workspaceId,
    type: 'ledger.rollback_group',
    principalId: principal.id,
    nodeId: null,
    payload: {
      rollbackGroupId,
      reason,
      targets: updatedItems.map((item, idx) => ({
        nodeId: item.id,
        key: item.key,
        title: item.title,
        fromVersion: validatedTargets[idx]!.node.version,
        restoredToVersion: validatedTargets[idx]!.version,
        newVersion: item.version
      }))
    }
  })

  await publishLatest(workspaceId)
  sendJson(response, 200, {
    rollbackGroupId,
    reason,
    items: updatedItems
  })
  return true
}
