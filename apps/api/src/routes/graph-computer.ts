// SPDX-License-Identifier: GPL-3.0-or-later
import {
  evaluatePublicationBoundary,
  getWasmKernelMetadata,
  GraphComputerClient,
  OPENDKG_HANDBOOK_PUBLICATION_POLICY,
  parseNQuadsToSimpleQuads,
  projectQuadsToMarkdown,
  type SimpleQuad
} from '@opendkg/dkg-memory'
import {
  asRecord,
  optionalString,
  readJsonBody,
  requiredString,
  sendJson,
  sendProblem,
  type ApiOptions,
  type RouteContext
} from '../http.js'

const PROTECTED_KNOWLEDGE_TYPES = new Set(['page', 'decision'])
const PUBLISHED_STATUSES = new Set(['published', 'approved', 'archived'])

const fallbackClients = new WeakMap<ApiOptions, GraphComputerClient>()

function resolveGraphComputer(ctx: RouteContext): GraphComputerClient {
  if (ctx.options.graphComputer) return ctx.options.graphComputer
  if (ctx.getGraphComputer) return ctx.getGraphComputer()
  let existing = fallbackClients.get(ctx.options)
  if (!existing) {
    existing = new GraphComputerClient({
      baseUrl: process.env.DKG_URL,
      authToken: process.env.DKG_API_KEY ?? process.env.DKG_TOKEN
    })
    fallbackClients.set(ctx.options, existing)
  }
  return existing
}

function parseQuadsInput(body: Record<string, unknown>): SimpleQuad[] {
  if (Array.isArray(body.quads)) {
    const out: SimpleQuad[] = []
    for (const item of body.quads) {
      const rec = asRecord(item)
      out.push({
        subject: requiredString(rec, 'subject'),
        predicate: requiredString(rec, 'predicate'),
        object: requiredString(rec, 'object')
      })
    }
    return out
  }
  const nquads = requiredString(body, 'nquads')
  const parsed = parseNQuadsToSimpleQuads(nquads)
  if (parsed.length === 0) {
    throw new Error('invalid_nquads')
  }
  return parsed
}

/**
 * Handles DKG v10.1.2 Graph Computer WASM verification, cross-repo
 * (`gs:SparkClip` / `sw:CitationAlert`) projections, and publication boundary checks.
 */
export async function handleGraphComputerRoutes(ctx: RouteContext): Promise<boolean> {
  const { request, response, url, segments, principal, options, denied, publishLatest } = ctx
  const isV1 = segments[0] === 'api' && segments[1] === 'v1'
  if (!isV1) return false

  if (segments[2] === 'programs' && segments.length === 3 && request.method === 'GET') {
    const workspaceId = url.searchParams.get('workspaceId')
    if (!workspaceId) {
      sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
      return true
    }
    if (await denied('read', workspaceId)) return true

    const gc = resolveGraphComputer(ctx)
    sendJson(response, 200, {
      workspaceId,
      programs: gc.listPrograms(),
      kernel: getWasmKernelMetadata(),
      executions: gc.listExecutions({ workspaceId, limit: 25 })
    })
    return true
  }

  if (segments[2] === 'programs' && segments[3] === 'verify-node' && segments.length === 4 && request.method === 'POST') {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }
    const body = asRecord(await readJsonBody(request))
    const nodeId = requiredString(body, 'nodeId')
    const node = await options.store.get(nodeId)
    if (!node) {
      sendProblem(response, 404, 'not_found', 'Node not found')
      return true
    }
    if (await denied('read', node.workspaceId, node.moduleId)) return true

    const [revisions, members] = await Promise.all([
      options.store.revisions(node.id),
      options.teams.listMembers(node.workspaceId)
    ])

    const gc = resolveGraphComputer(ctx)
    const { execution, report } = await gc.verifyNodeRevisions({
      node,
      revisions,
      activeMemberIds: members.map((m) => m.principalId)
    })

    await options.store.recordEvent({
      workspaceId: node.workspaceId,
      type: 'dkg.program_executed',
      principalId: principal.id,
      nodeId: node.id,
      payload: {
        invocationId: execution.invocationId,
        programIri: execution.programIri,
        executionMode: execution.executionMode,
        verdict: report.verdict,
        code: report.code,
        witnessHex: report.wasm.witnessHex
      }
    })
    await publishLatest(node.workspaceId)

    sendJson(response, 200, { execution, report })
    return true
  }

  if (
    segments[2] === 'programs' &&
    segments[3] === 'verify-workspace' &&
    segments.length === 4 &&
    request.method === 'POST'
  ) {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }
    const body = asRecord(await readJsonBody(request))
    const workspaceId = requiredString(body, 'workspaceId')
    if (await denied('read', workspaceId)) return true

    const [nodes, members, chain] = await Promise.all([
      options.store.list({ workspaceId, limit: 100 }),
      options.teams.listMembers(workspaceId),
      options.ledger.verifyChain(workspaceId)
    ])

    const items = await Promise.all(
      nodes.map(async (node) => ({
        node,
        revisions: await options.store.revisions(node.id)
      }))
    )

    const gc = resolveGraphComputer(ctx)
    const { execution, results } = await gc.verifyWorkspace({
      workspaceId,
      items,
      activeMemberIds: members.map((m) => m.principalId)
    })

    const passed = results.filter((r) => r.verdict === 'PASS').length
    const failed = results.length - passed
    const boundaryWarnings = results.filter((r) => !r.boundary.allowed).length

    await options.store.recordEvent({
      workspaceId,
      type: 'dkg.program_executed',
      principalId: principal.id,
      nodeId: null,
      payload: {
        invocationId: execution.invocationId,
        programIri: execution.programIri,
        executionMode: execution.executionMode,
        verdict: execution.verdict,
        totalChecked: results.length,
        passed,
        failed,
        witnessHex: execution.witnessHex
      }
    })
    await publishLatest(workspaceId)

    sendJson(response, 200, {
      workspaceId,
      chain,
      execution,
      summary: {
        totalChecked: results.length,
        passed,
        failed,
        boundaryWarnings
      },
      results
    })
    return true
  }

  if (segments[2] === 'privacy-policy' && segments.length === 3 && request.method === 'GET') {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }
    sendJson(response, 200, OPENDKG_HANDBOOK_PUBLICATION_POLICY)
    return true
  }

  if (segments[2] === 'privacy-policy' && segments[3] === 'check' && segments.length === 4 && request.method === 'POST') {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }
    const body = asRecord(await readJsonBody(request))
    const path = requiredString(body, 'path')
    const content = optionalString(body, 'content')
    const decision = evaluatePublicationBoundary({ path, content })
    sendJson(response, 200, decision)
    return true
  }

  if (segments[2] === 'projections' && segments[3] === 'ingest' && segments.length === 4 && request.method === 'POST') {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }
    const body = asRecord(await readJsonBody(request))
    const workspaceId = requiredString(body, 'workspaceId')
    const projectId = requiredString(body, 'projectId')
    const moduleId = optionalString(body, 'moduleId') ?? null
    if (await denied('write', workspaceId, moduleId)) return true

    const project = await options.teams.getProject(projectId)
    if (!project || project.workspaceId !== workspaceId) {
      sendProblem(response, 400, 'invalid_scope', 'Project does not belong to this workspace')
      return true
    }
    if (moduleId) {
      const mod = await options.teams.getModule(moduleId)
      if (!mod || mod.projectId !== project.id) {
        sendProblem(response, 400, 'invalid_scope', 'Module does not belong to this project')
        return true
      }
    }

    const graphSlug = requiredString(body, 'graphSlug')
    const kaName = requiredString(body, 'kaName')
    const rawLayer = optionalString(body, 'layer')
    const layer = rawLayer === 'wm' || rawLayer === 'archive' ? rawLayer : 'swm'
    const quads = parseQuadsInput(body)

    const projected = projectQuadsToMarkdown({
      graphSlug,
      kaName,
      quads,
      layer
    })

    if (body.enforcePublic === true && !projected.boundary.allowed) {
      sendProblem(response, 422, 'publication_boundary_denied', projected.boundary.reason)
      return true
    }

    if (body.dryRun === true) {
      sendJson(response, 200, { ...projected, node: null })
      return true
    }

    const targetType =
      projected.kind === 'spark_clip' || projected.kind === 'citation_alert' ? 'note' : 'page'
    const nodeKey = projected.mountPath.replace(/^\/+/, '')
    const existing = await options.store.getByKey(workspaceId, targetType, nodeKey)
    if (existing) {
      if (existing.moduleId !== moduleId && (await denied('write', workspaceId, existing.moduleId))) {
        return true
      }
      if (existing.deletedAt) {
        sendProblem(response, 409, 'node_deleted', 'Target node has been deleted')
        return true
      }
      if (
        principal.kind !== 'human' &&
        PROTECTED_KNOWLEDGE_TYPES.has(existing.type) &&
        PUBLISHED_STATUSES.has(existing.status)
      ) {
        sendProblem(
          response,
          403,
          'human_approval_required',
          'Agents must submit a proposal to modify published pages or decisions'
        )
        return true
      }
    }
    const nextMeta: Record<string, unknown> = {
      ...projected.metadata,
      mountPath: projected.mountPath,
      contentHash: projected.contentHash,
      publicationBoundary: projected.boundary.decision,
      boundaryRule: projected.boundary.matchedRule,
      sourceType: projected.metadata.sourceType ?? 'dkg_projection'
    }

    const node = existing
      ? await options.store.update({
          id: existing.id,
          expectedVersion: existing.version,
          authorPrincipalId: principal.id,
          patch: {
            title: projected.title,
            body: projected.markdown,
            meta: { ...existing.meta, ...nextMeta }
          }
        })
      : await options.store.create({
          type: targetType,
          workspaceId,
          projectId: project.id,
          moduleId,
          key: nodeKey,
          title: projected.title,
          body: projected.markdown,
          status: targetType === 'note' ? 'active' : 'draft',
          createdBy: principal.id,
          meta: nextMeta
        })

    if (targetType === 'note' && options.notes) {
      await options.notes.upsertProfile({
        nodeId: node.id,
        workspaceId: node.workspaceId,
        isPinned: false,
        pinOrder: null,
        colorToken: projected.kind === 'citation_alert' ? 'amber' : 'blue',
        verificationStatus: layer === 'archive' ? 'dkg_verified' : 'indexed',
        sourceType: String(nextMeta.sourceType ?? 'dkg_projection')
      })
    }

    await options.store.recordEvent({
      workspaceId,
      type: 'dkg.projection_ingested',
      principalId: principal.id,
      nodeId: node.id,
      payload: {
        kind: projected.kind,
        graphSlug: projected.graphSlug,
        mountPath: projected.mountPath,
        boundaryDecision: projected.boundary.decision
      }
    })
    await publishLatest(workspaceId)

    sendJson(response, 201, { ...projected, node })
    return true
  }

  return false
}
