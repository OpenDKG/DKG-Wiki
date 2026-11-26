// SPDX-License-Identifier: GPL-3.0-or-later
import { asRecord, optionalString, readJsonBody, sendJson, sendProblem, type RouteContext } from '../http.js'
import type { AgentPresence } from '../presence.js'

const VALID_PRESENCE_STATUSES = new Set<AgentPresence>(['online', 'idle', 'offline'])

/** Handles `POST /api/v1/agents/:id/heartbeat`. */
export async function handleAgentsExtra(ctx: RouteContext): Promise<boolean> {
  const { request, response, segments, principal, options, presence } = ctx
  const isV1 = segments[0] === 'api' && segments[1] === 'v1'
  if (
    !isV1 ||
    segments[2] !== 'agents' ||
    !segments[3] ||
    segments[4] !== 'heartbeat' ||
    segments.length !== 5 ||
    request.method !== 'POST'
  ) {
    return false
  }

  if (!principal) {
    sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
    return true
  }

  const agent = await options.identity.getPrincipal(segments[3])
  if (!agent || agent.kind !== 'agent') {
    sendProblem(response, 404, 'not_found', 'Agent not found')
    return true
  }

  const isSelf = principal.id === agent.id
  const isHumanOwner = principal.kind === 'human' && agent.ownerPrincipalId === principal.id
  if (!isSelf && !isHumanOwner) {
    sendProblem(response, 403, 'forbidden', 'Only the agent itself or its human owner may record a heartbeat')
    return true
  }

  if (agent.status !== 'active') {
    sendProblem(response, 403, 'forbidden', 'Agent is not active')
    return true
  }

  const body = asRecord(await readJsonBody(request))
  const statusRaw = optionalString(body, 'status')
  if (statusRaw !== undefined && !VALID_PRESENCE_STATUSES.has(statusRaw as AgentPresence)) {
    sendProblem(response, 400, 'invalid_status', 'status must be online, idle or offline')
    return true
  }

  const currentTaskId =
    body.currentTaskId === null ? null : (optionalString(body, 'currentTaskId') ?? undefined)
  if (body.currentTaskId !== undefined && body.currentTaskId !== null && typeof body.currentTaskId !== 'string') {
    sendProblem(response, 400, 'invalid_currentTaskId', 'currentTaskId must be a string or null')
    return true
  }

  const note = body.note === null ? null : (optionalString(body, 'note') ?? undefined)
  if (body.note !== undefined && body.note !== null && typeof body.note !== 'string') {
    sendProblem(response, 400, 'invalid_note', 'note must be a string or null')
    return true
  }

  const record = presence.heartbeat({
    principalId: agent.id,
    status: statusRaw as AgentPresence | undefined,
    currentTaskId,
    note
  })

  sendJson(response, 200, {
    agentId: agent.id,
    presence: presence.presenceOf(agent.id),
    lastHeartbeatAt: record.lastHeartbeatAt,
    currentTaskId: record.currentTaskId,
    note: record.note
  })
  return true
}
