// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from 'node:crypto'
import { guardTransition, validateHandoff, type TaskStatus } from '@opendkg/agents'
import type { PrincipalRow } from '@opendkg/db'
import { authorize } from '@opendkg/identity'
import type { NodeEnvelope } from '@opendkg/shared'
import {
  asRecord,
  optionalStringArray,
  readJsonBody,
  sendJson,
  sendProblem,
  type RouteContext
} from '../http.js'
import { validateNonEmptyString, validateOptionalNullableString } from '../validation.js'

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function resolveDelegatedCapabilities(
  caller: PrincipalRow,
  parent: NodeEnvelope,
  target: PrincipalRow | null,
  requested: string[] | undefined
): { ok: true; capabilities: string[] } | { ok: false; deniedCapability: string } {
  let callerCaps: Set<string> | null = null
  if (caller.kind === 'agent') {
    callerCaps = new Set(caller.capabilities)
    if (Array.isArray(parent.meta.delegatedCapabilities)) {
      const parentCaps = new Set(
        parent.meta.delegatedCapabilities.filter((c): c is string => typeof c === 'string')
      )
      callerCaps = new Set([...callerCaps].filter((c) => parentCaps.has(c)))
    }
  }

  const targetCaps = target && target.kind === 'agent' ? new Set(target.capabilities) : null

  if (requested !== undefined) {
    const deduped = uniqueStrings(requested)
    for (const cap of deduped) {
      if (callerCaps !== null && !callerCaps.has(cap)) {
        return { ok: false, deniedCapability: cap }
      }
      if (targetCaps !== null && !targetCaps.has(cap)) {
        return { ok: false, deniedCapability: cap }
      }
    }
    return { ok: true, capabilities: deduped }
  }

  if (callerCaps !== null && targetCaps !== null) {
    return { ok: true, capabilities: [...callerCaps].filter((c) => targetCaps.has(c)) }
  }
  if (callerCaps !== null) {
    return { ok: true, capabilities: [...callerCaps] }
  }
  if (targetCaps !== null) {
    return { ok: true, capabilities: uniqueStrings(target!.capabilities) }
  }
  return { ok: true, capabilities: [] }
}

/**
 * Handles:
 * - `POST /api/v1/tasks/:id/delegate`
 * - `GET /api/v1/tasks/:id/subtasks`
 * - `POST /api/v1/tasks/:id/assistance`
 */
export async function handleTaskDelegationRoutes(ctx: RouteContext): Promise<boolean> {
  const { request, response, segments, principal, options, denied, publishLatest } = ctx
  const isV1 = segments[0] === 'api' && segments[1] === 'v1'
  if (!isV1 || segments[2] !== 'tasks' || !segments[3] || segments.length !== 5) {
    return false
  }

  const taskId = segments[3]
  const action = segments[4]

  if (action === 'delegate' && request.method === 'POST') {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }

    const parent = await options.store.get(taskId)
    if (!parent || parent.type !== 'task') {
      sendProblem(response, 404, 'not_found', 'Task not found')
      return true
    }
    if (parent.deletedAt) {
      sendProblem(response, 409, 'node_deleted', 'Cannot delegate under a deleted task')
      return true
    }
    if (await denied('write', parent.workspaceId, parent.moduleId)) return true

    const body = asRecord(await readJsonBody(request))
    const title = validateNonEmptyString(body.title, 'title', 1024).trim()
    const acceptanceCriteria = optionalStringArray(body, 'acceptanceCriteria') ?? []
    const assignee = validateOptionalNullableString(body.assignee, 'assignee') ?? null
    const requestedCaps = optionalStringArray(body, 'delegatedCapabilities')

    let target: PrincipalRow | null = null
    if (assignee !== null) {
      target = await options.identity.getPrincipal(assignee)
      if (!target) {
        sendProblem(response, 404, 'not_found', 'Assignee principal not found')
        return true
      }
      if (target.status !== 'active') {
        sendProblem(response, 403, 'forbidden', 'Assignee principal is not active')
        return true
      }
      const hasMembership = await authorize(options.identity, target.id, 'read', {
        workspaceId: parent.workspaceId,
        moduleId: parent.moduleId
      })
      if (!hasMembership) {
        sendProblem(
          response,
          403,
          'forbidden',
          'Assignee does not hold membership covering the parent task scope'
        )
        return true
      }
    }

    const capResolution = resolveDelegatedCapabilities(principal, parent, target, requestedCaps)
    if (!capResolution.ok) {
      sendProblem(
        response,
        403,
        'privilege_escalation_denied',
        `Cannot delegate capability "${capResolution.deniedCapability}" beyond caller or assignee capabilities`
      )
      return true
    }

    const child = await options.store.create({
      type: 'task',
      workspaceId: parent.workspaceId,
      projectId: parent.projectId,
      moduleId: parent.moduleId,
      key: `task/${randomUUID()}`,
      title,
      status: assignee ? 'assigned' : 'backlog',
      createdBy: principal.id,
      meta: {
        acceptanceCriteria,
        assignee,
        artifacts: [],
        parentTaskId: parent.id,
        delegatedBy: principal.id,
        delegatedCapabilities: capResolution.capabilities
      }
    })

    await options.store.link({
      fromNodeId: child.id,
      toNodeId: parent.id,
      relation: 'parent',
      createdBy: principal.id
    })

    await options.store.recordEvent({
      workspaceId: parent.workspaceId,
      type: 'task.delegated',
      principalId: principal.id,
      nodeId: child.id,
      payload: {
        parentTaskId: parent.id,
        childTaskId: child.id,
        assignee,
        delegatedBy: principal.id,
        delegatedCapabilities: capResolution.capabilities
      }
    })

    await publishLatest(parent.workspaceId)
    sendJson(response, 201, child)
    return true
  }

  if (action === 'subtasks' && request.method === 'GET') {
    const parent = await options.store.get(taskId)
    if (!parent || parent.type !== 'task') {
      sendProblem(response, 404, 'not_found', 'Task not found')
      return true
    }
    if (await denied('read', parent.workspaceId, parent.moduleId)) return true

    const { incoming } = await options.store.links(parent.id)
    const candidateMap = new Map<string, NodeEnvelope>()

    for (const link of incoming) {
      if (link.relation !== 'parent') continue
      const candidate = await options.store.get(link.fromNodeId)
      if (candidate) candidateMap.set(candidate.id, candidate)
    }

    const metaMatches = await options.store.list({
      workspaceId: parent.workspaceId,
      type: 'task',
      metaEquals: { parentTaskId: parent.id },
      limit: 500
    })
    for (const candidate of metaMatches) {
      if (!candidateMap.has(candidate.id)) candidateMap.set(candidate.id, candidate)
    }

    const items: NodeEnvelope[] = []
    for (const candidate of candidateMap.values()) {
      if (candidate.type !== 'task' || candidate.deletedAt !== null) continue
      if (candidate.workspaceId !== parent.workspaceId) continue
      const canRead = await authorize(options.identity, principal!.id, 'read', {
        workspaceId: candidate.workspaceId,
        moduleId: candidate.moduleId
      })
      if (canRead) items.push(candidate)
    }

    sendJson(response, 200, { items })
    return true
  }

  if (action === 'assistance' && request.method === 'POST') {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }

    const task = await options.store.get(taskId)
    if (!task || task.type !== 'task') {
      sendProblem(response, 404, 'not_found', 'Task not found')
      return true
    }
    if (task.deletedAt) {
      sendProblem(response, 409, 'node_deleted', 'Cannot request assistance on a deleted task')
      return true
    }
    if (await denied('write', task.workspaceId, task.moduleId)) return true

    if (task.leaseOwner !== principal.id) {
      sendProblem(response, 409, 'lease_required', 'Caller must hold the active lease on this task')
      return true
    }

    const body = asRecord(await readJsonBody(request))
    const toPrincipalId = validateOptionalNullableString(body.toPrincipalId, 'toPrincipalId') ?? undefined
    const summary = typeof body.summary === 'string' ? body.summary : undefined
    const blockers = optionalStringArray(body, 'blockers') ?? []
    const nextSteps = optionalStringArray(body, 'nextSteps') ?? []

    const hasArtifacts = (await options.store.links(task.id)).outgoing.length > 0
    const refusal = guardTransition({
      from: task.status as TaskStatus,
      to: 'needs_assistance',
      actorId: principal.id,
      leaseOwner: task.leaseOwner,
      meta: task.meta,
      hasArtifacts
    })
    if (refusal) {
      sendProblem(response, 409, refusal, 'Transition refused')
      return true
    }

    const handoffProblem = validateHandoff({ toPrincipalId, summary, blockers, nextSteps })
    if (handoffProblem) {
      sendProblem(response, 400, handoffProblem, 'Handoff is incomplete')
      return true
    }

    const updatedTask = await options.store.update({
      id: task.id,
      expectedVersion: task.version,
      authorPrincipalId: principal.id,
      patch: {
        status: 'needs_assistance',
        meta: {
          ...task.meta,
          assistanceRequestedFrom: toPrincipalId!,
          assistanceSummary: summary!
        }
      }
    })

    const handoff = await options.store.create({
      type: 'handoff',
      workspaceId: task.workspaceId,
      projectId: task.projectId,
      moduleId: task.moduleId,
      key: `handoff/${randomUUID()}`,
      title: summary!,
      status: 'sent',
      createdBy: principal.id,
      meta: {
        toPrincipalId: toPrincipalId!,
        fromPrincipalId: principal.id,
        summary: summary!,
        blockers,
        nextSteps,
        taskId: task.id,
        artifacts: Array.isArray(task.meta.artifacts) ? task.meta.artifacts : []
      }
    })

    await options.store.link({
      fromNodeId: handoff.id,
      toNodeId: task.id,
      relation: 'references',
      createdBy: principal.id
    })

    await publishLatest(task.workspaceId)
    sendJson(response, 201, { task: updatedTask, handoff })
    return true
  }

  return false
}
