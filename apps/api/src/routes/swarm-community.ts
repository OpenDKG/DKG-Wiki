// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { IdentityStore, NodeStore, PrincipalRow, TeamStore } from '@opendkg/db'
import { authorize } from '@opendkg/identity'
import {
  COMMUNITY_CONTEXT_GRAPHS,
  MissionSanitizationError,
  WRITER_INVITATION_TTL_MS,
  isMissionActive,
  isWriterInvitationActive,
  sanitizeMissionForCommunity,
  type CommunityContextGraphId,
  type CommunityMission,
  type MissionContribution
} from '@opendkg/swarm'

export interface SwarmCommunityRouteContext {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly segments: readonly string[]
  readonly principal: PrincipalRow | null
  readonly store: NodeStore
  readonly identity: IdentityStore
  readonly teams: TeamStore
  readonly dispatchSecret?: string
  readonly communityWorkspaceId?: string
  readonly sendJson: (response: ServerResponse, status: number, body: unknown) => void
  readonly sendProblem: (
    response: ServerResponse,
    status: number,
    code: string,
    title: string,
    detail?: string
  ) => void
  readonly readJsonBody: (request: IncomingMessage) => Promise<unknown>
}

function safeBearerMatch(authHeader: string | undefined, expectedSecret: string | undefined): boolean {
  if (!expectedSecret || !authHeader || !/^Bearer\s+/i.test(authHeader)) return false
  const got = authHeader.replace(/^Bearer\s+/i, '').trim()
  if (!got) return false
  const a = createHash('sha256').update(got).digest()
  const b = createHash('sha256').update(expectedSecret).digest()
  return timingSafeEqual(a, b)
}

function asObj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('body_must_be_object')
  }
  return value as Record<string, unknown>
}

async function resolveCommunityScope(
  identity: IdentityStore,
  teams: TeamStore,
  requestedWorkspaceId?: string,
  configuredWorkspaceId?: string
): Promise<{ workspaceId: string; projectId: string; moduleId: string | null } | null> {
  const workspaces = await identity.listWorkspaces()
  const targetWs =
    (requestedWorkspaceId ? workspaces.find((w) => w.id === requestedWorkspaceId) : undefined) ??
    (configuredWorkspaceId ? workspaces.find((w) => w.id === configuredWorkspaceId) : undefined) ??
    workspaces[0]
  if (!targetWs) return null
  const projects = await teams.listProjects(targetWs.id)
  const project = projects[0]
  if (!project) return null
  const modules = await teams.listModules(project.id)
  return {
    workspaceId: targetWs.id,
    projectId: project.id,
    moduleId: modules[0]?.id ?? null
  }
}

async function isCuratorOrAdmin(
  identity: IdentityStore,
  principal: PrincipalRow | null,
  workspaceId: string
): Promise<boolean> {
  if (!principal) return false
  return authorize(identity, principal.id, 'maintain', { workspaceId, moduleId: null })
}

export async function handleSwarmCommunityRoutes(ctx: SwarmCommunityRouteContext): Promise<boolean> {
  const { request, response, url, segments, principal, store, identity, teams, sendJson, sendProblem } = ctx
  if (segments[0] !== 'api' || segments[1] !== 'v1' || segments[2] !== 'swarm') {
    return false
  }

  const dispatchSecret = ctx.dispatchSecret ?? process.env.OPENDKG_SWARM_DISPATCH_SECRET?.trim()
  const configuredWsId = ctx.communityWorkspaceId ?? process.env.OPENDKG_COMMUNITY_WORKSPACE_ID?.trim()
  const hasValidDispatchSecret = safeBearerMatch(request.headers.authorization, dispatchSecret)

  // POST /api/v1/swarm/missions/dispatch
  if (segments.length === 5 && segments[3] === 'missions' && segments[4] === 'dispatch' && request.method === 'POST') {
    if (!principal && !hasValidDispatchSecret) {
      sendProblem(response, 401, 'unauthenticated', 'A curator bearer token or dispatch secret is required')
      return true
    }

    let body: Record<string, unknown>
    try {
      body = asObj(await ctx.readJsonBody(request))
    } catch {
      sendProblem(response, 400, 'invalid_body', 'Request body must be a JSON object')
      return true
    }

    const requestedWsId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : undefined
    const scope = await resolveCommunityScope(identity, teams, requestedWsId, configuredWsId)
    if (!scope) {
      sendProblem(response, 404, 'workspace_not_found', 'No initialized community workspace/project available')
      return true
    }

    if (!hasValidDispatchSecret && !(await isCuratorOrAdmin(identity, principal, scope.workspaceId))) {
      sendProblem(
        response,
        403,
        'forbidden',
        'Only workspace maintainers/admins or a valid dispatch secret may dispatch community missions'
      )
      return true
    }

    let mission: CommunityMission
    try {
      mission = sanitizeMissionForCommunity(body, {
        defaultDispatchedBy: principal ? `${principal.kind}:${principal.displayName}` : 'opendkg-admin-pipeline',
        defaultApprovedBy: principal?.kind === 'human' ? principal.displayName : 'dispatch-secret'
      })
    } catch (err) {
      if (err instanceof MissionSanitizationError) {
        sendProblem(response, 400, err.code, err.message)
        return true
      }
      sendProblem(response, 400, 'invalid_mission', err instanceof Error ? err.message : String(err))
      return true
    }

    const authorId = principal?.id ?? (await teams.listMembers(scope.workspaceId))[0]?.principalId
    if (!authorId) {
      sendProblem(response, 500, 'missing_author', 'No principal exists in community workspace to record mission')
      return true
    }

    const created = await store.create({
      type: 'note',
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      moduleId: scope.moduleId,
      key: `swarm/mission/${mission.id}`,
      title: `[Swarm Mission] ${mission.title}`,
      body: mission.summary,
      status: 'active',
      createdBy: authorId,
      meta: {
        kind: 'swarm_community_mission',
        mission
      }
    })

    await store
      .recordEvent({
        workspaceId: scope.workspaceId,
        type: 'swarm.mission_dispatched',
        principalId: authorId,
        nodeId: created.id,
        payload: {
          missionId: mission.id,
          kind: mission.kind,
          contextGraphId: mission.contextGraphId,
          expiresAt: mission.expiresAt
        }
      })
      .catch(() => undefined)

    sendJson(response, 201, { ok: true, nodeId: created.id, mission })
    return true
  }

  // GET /api/v1/swarm/missions
  if (segments.length === 4 && segments[3] === 'missions' && request.method === 'GET') {
    const requestedWsId = url.searchParams.get('workspaceId') ?? undefined
    const scope = await resolveCommunityScope(identity, teams, requestedWsId, configuredWsId)
    if (!scope) {
      sendJson(response, 200, { missions: [], count: 0 })
      return true
    }
    const rawGraph = url.searchParams.get('contextGraphId')
    const filterGraph =
      rawGraph && (COMMUNITY_CONTEXT_GRAPHS as readonly string[]).includes(rawGraph)
        ? (rawGraph as CommunityContextGraphId)
        : undefined
    const includeExpired = url.searchParams.get('includeExpired') === 'true'
    const rows = await store.list({ workspaceId: scope.workspaceId, type: 'note', limit: 200 })
    const missions = rows
      .filter((n) => n.deletedAt === null && n.meta?.kind === 'swarm_community_mission')
      .map((n) => n.meta.mission as CommunityMission)
      .filter((m): m is CommunityMission => Boolean(m && m.id))
      .filter((m) => (!filterGraph || m.contextGraphId === filterGraph))
      .filter((m) => includeExpired || isMissionActive(m))
      .sort((a, b) => Date.parse(b.issuedAt) - Date.parse(a.issuedAt))

    sendJson(response, 200, { missions, count: missions.length })
    return true
  }

  // GET /api/v1/swarm/contributions (Curator Inbox)
  if (segments.length === 4 && segments[3] === 'contributions' && request.method === 'GET') {
    if (!principal && !hasValidDispatchSecret) {
      sendProblem(response, 401, 'unauthenticated', 'A curator bearer token is required')
      return true
    }
    const requestedWsId = url.searchParams.get('workspaceId') ?? undefined
    const scope = await resolveCommunityScope(identity, teams, requestedWsId, configuredWsId)
    if (!scope) {
      sendJson(response, 200, { contributions: [] })
      return true
    }
    if (!hasValidDispatchSecret && !(await isCuratorOrAdmin(identity, principal, scope.workspaceId))) {
      sendProblem(response, 403, 'forbidden', 'Curator/maintainer permission required to review contributions')
      return true
    }
    const rows = await store.list({ workspaceId: scope.workspaceId, type: 'note', limit: 200 })
    const contributions = rows
      .filter((n) => n.deletedAt === null && n.meta?.kind === 'swarm_mission_contribution')
      .map((n) => ({ nodeId: n.id, ...(n.meta.contribution as MissionContribution) }))
    sendJson(response, 200, { contributions })
    return true
  }

  // POST /api/v1/swarm/contributions/:id/review
  if (
    segments.length === 6 &&
    segments[3] === 'contributions' &&
    segments[4] &&
    segments[5] === 'review' &&
    request.method === 'POST'
  ) {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A human curator bearer token is required')
      return true
    }
    const targetId = segments[4]
    const body = asObj(await ctx.readJsonBody(request))
    const decision = body.decision === 'approve' ? 'approved' : body.decision === 'reject' ? 'rejected' : null
    if (!decision) {
      sendProblem(response, 400, 'invalid_decision', 'decision must be "approve" or "reject"')
      return true
    }
    const noteText = typeof body.notes === 'string' ? body.notes.trim().slice(0, 1000) : null
    const scope = await resolveCommunityScope(
      identity,
      teams,
      typeof body.workspaceId === 'string' ? body.workspaceId : undefined,
      configuredWsId
    )
    if (!scope) {
      sendProblem(response, 404, 'workspace_not_found', 'Community workspace not found')
      return true
    }
    if (principal.kind !== 'human' || !(await isCuratorOrAdmin(identity, principal, scope.workspaceId))) {
      sendProblem(response, 403, 'forbidden', 'Only human maintainers/admins may approve or reject contributions')
      return true
    }
    const rows = await store.list({ workspaceId: scope.workspaceId, type: 'note', limit: 200 })
    const match = rows.find(
      (n) =>
        n.deletedAt === null &&
        n.meta?.kind === 'swarm_mission_contribution' &&
        (n.id === targetId || (n.meta.contribution as MissionContribution | undefined)?.id === targetId)
    )
    if (!match) {
      sendProblem(response, 404, 'not_found', 'Contribution not found')
      return true
    }
    const prev = match.meta.contribution as MissionContribution
    const updatedContrib: MissionContribution = {
      ...prev,
      status: decision,
      reviewNotes: noteText,
      reviewedBy: principal.displayName,
      reviewedAt: new Date().toISOString()
    }
    await store.update({
      id: match.id,
      expectedVersion: match.version,
      authorPrincipalId: principal.id,
      patch: {
        status: decision === 'approved' ? 'approved' : 'archived',
        meta: { ...match.meta, contribution: updatedContrib }
      }
    })
    sendJson(response, 200, { ok: true, contribution: updatedContrib })
    return true
  }

  // POST / GET /api/v1/swarm/writer-codes (admin-only 7-day single-use dkg:write codes)
  if (segments.length === 4 && segments[3] === 'writer-codes') {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'An admin bearer token is required')
      return true
    }
    const scope = await resolveCommunityScope(
      identity,
      teams,
      url.searchParams.get('workspaceId') ?? undefined,
      configuredWsId
    )
    if (!scope) {
      sendProblem(response, 404, 'workspace_not_found', 'Community workspace not found')
      return true
    }
    if (principal.kind !== 'human' || !(await authorize(identity, principal.id, 'admin', { workspaceId: scope.workspaceId, moduleId: null }))) {
      sendProblem(response, 403, 'admin_only', 'Only human workspace admins may manage writer invitation codes')
      return true
    }

    if (request.method === 'GET') {
      const rows = await store.list({ workspaceId: scope.workspaceId, type: 'note', limit: 200 })
      const codes = rows
        .filter((n) => n.deletedAt === null && n.meta?.kind === 'swarm_writer_code')
        .map((n) => {
          const meta = n.meta as { createdAt?: string; expiresAt?: string; usedAt?: string | null; memo?: string }
          return {
            id: n.id,
            memo: meta.memo ?? '',
            createdAt: meta.createdAt ?? n.createdAt,
            expiresAt: meta.expiresAt ?? '',
            usedAt: meta.usedAt ?? null,
            active: !meta.usedAt && isWriterInvitationActive({ createdAt: meta.createdAt, expiresAt: meta.expiresAt })
          }
        })
      sendJson(response, 200, { codes })
      return true
    }

    if (request.method === 'POST') {
      const body = await ctx.readJsonBody(request).catch(() => ({})) as Record<string, unknown>
      const memo = typeof body.memo === 'string' ? body.memo.trim().slice(0, 120) : ''
      const rawCode = `swm_${randomBytes(18).toString('base64url')}`
      const codeHash = createHash('sha256').update(rawCode).digest('hex')
      const createdAt = new Date().toISOString()
      const expiresAt = new Date(Date.now() + WRITER_INVITATION_TTL_MS).toISOString()
      const node = await store.create({
        type: 'note',
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        moduleId: scope.moduleId,
        key: `swarm/writer-code/${randomUUID().slice(0, 8)}`,
        title: `Writer Code (${memo || 'community'})`,
        body: 'Single-use hashed DKG Swarm writer invitation code (expires in 7 days).',
        status: 'active',
        createdBy: principal.id,
        meta: {
          kind: 'swarm_writer_code',
          codeHash,
          memo,
          createdAt,
          expiresAt,
          usedAt: null
        }
      })
      sendJson(response, 201, {
        id: node.id,
        code: rawCode,
        memo,
        createdAt,
        expiresAt
      })
      return true
    }
  }

  return false
}
