// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { NodeStore, PrincipalRow } from '@opendkg/db'
import type { Action } from '@opendkg/identity'

export type WorkflowNodeKind =
  | 'trigger_sidekick'
  | 'trigger_webhook'
  | 'trigger_manual'
  | 'agent_triage'
  | 'stage_wm'
  | 'human_gate'
  | 'promote_swm'
  | 'anchor_vm'
  | 'create_task'
  | 'pin_whiteboard'
  | 'n8n_webhook'

export interface WorkflowGraphNode {
  id: string
  kind: WorkflowNodeKind
  label: string
  x: number
  y: number
  config?: Record<string, unknown>
}

export interface WorkflowGraphEdge {
  id: string
  source: string
  target: string
}

export interface WorkflowRunStep {
  nodeId: string
  kind: WorkflowNodeKind
  label: string
  status: 'completed' | 'awaiting_approval' | 'skipped'
  detail: string
  timestamp: string
}

export interface WorkflowRunRecord {
  id: string
  triggeredBy: string
  triggeredByName: string
  triggeredByKind: 'human' | 'agent' | 'system'
  status: 'completed' | 'awaiting_approval'
  startedAt: string
  finishedAt: string
  steps: WorkflowRunStep[]
}

export interface WorkflowRecord {
  id: string
  workspaceId: string
  projectId: string
  moduleId: string | null
  title: string
  description: string
  enabled: boolean
  nodes: WorkflowGraphNode[]
  edges: WorkflowGraphEdge[]
  runs: WorkflowRunRecord[]
  updatedAt: string
}

export interface WorkflowRouteContext {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly segments: readonly string[]
  readonly principal: PrincipalRow | null
  readonly store: NodeStore
  readonly denied: (action: Action, workspaceId: string, moduleId?: string | null) => Promise<boolean>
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

function asObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error('body_must_be_object')
  }
  return body as Record<string, unknown>
}

function nodeToWorkflow(node: {
  id: string
  workspaceId: string
  projectId: string
  moduleId: string | null
  title: string
  body: string
  updatedAt: string
  meta: Readonly<Record<string, unknown>>
}): WorkflowRecord {
  const wf = (node.meta.workflow ?? {}) as Record<string, unknown>
  return {
    id: node.id,
    workspaceId: node.workspaceId,
    projectId: node.projectId,
    moduleId: node.moduleId,
    title: node.title,
    description: node.body,
    enabled: wf.enabled !== false,
    nodes: Array.isArray(wf.nodes) ? (wf.nodes as WorkflowGraphNode[]) : [],
    edges: Array.isArray(wf.edges) ? (wf.edges as WorkflowGraphEdge[]) : [],
    runs: Array.isArray(wf.runs) ? (wf.runs as WorkflowRunRecord[]) : [],
    updatedAt: node.updatedAt
  }
}

export function buildN8nExport(wf: WorkflowRecord, baseUrl = 'http://127.0.0.1:3929'): Record<string, unknown> {
  const n8nNodes = wf.nodes.map((node, idx) => {
    const pos: [number, number] = [Math.round(node.x || 120 + idx * 240), Math.round(node.y || 220)]
    if (node.kind === 'stage_wm') {
      return {
        id: node.id,
        name: node.label || 'Stage Finding (WM)',
        type: 'n8n-nodes-origintrail-dkg.origintrailDkg',
        typeVersion: 1,
        position: pos,
        parameters: {
          resource: 'agentMemory',
          operation: 'stageFinding',
          sealAfterWrite: true
        }
      }
    }
    if (node.kind === 'promote_swm') {
      return {
        id: node.id,
        name: node.label || 'Share to Team (SWM)',
        type: 'n8n-nodes-origintrail-dkg.origintrailDkg',
        typeVersion: 1,
        position: pos,
        parameters: {
          resource: 'agentMemory',
          operation: 'shareToTeam',
          confirmCuratorShare: true
        }
      }
    }
    if (node.kind === 'human_gate') {
      return {
        id: node.id,
        name: node.label || 'Curator Approval Gate',
        type: 'n8n-nodes-base.wait',
        typeVersion: 1,
        position: pos,
        parameters: {
          resume: 'webhook',
          options: { note: 'Human Curator must approve before SWM promotion' }
        }
      }
    }
    if (node.kind === 'trigger_sidekick' || node.kind === 'trigger_webhook') {
      return {
        id: node.id,
        name: node.label || 'OpenDKG Trigger',
        type: 'n8n-nodes-base.webhook',
        typeVersion: 2,
        position: pos,
        parameters: {
          httpMethod: 'POST',
          path: `opendkg-${wf.id.slice(0, 8)}`
        }
      }
    }
    return {
      id: node.id,
      name: node.label || node.kind,
      type: 'n8n-nodes-base.httpRequest',
      typeVersion: 4,
      position: pos,
      parameters: {
        method: 'POST',
        url: `${baseUrl}/api/v1/workflows/${wf.id}/run`
      }
    }
  })

  const nameById = new Map(n8nNodes.map((n) => [n.id, n.name]))
  const connections: Record<string, { main: Array<Array<{ node: string; type: string; index: number }>> }> = {}
  for (const edge of wf.edges) {
    const srcName = nameById.get(edge.source)
    const dstName = nameById.get(edge.target)
    if (!srcName || !dstName) continue
    if (!connections[srcName]) connections[srcName] = { main: [[]] }
    connections[srcName]!.main[0]!.push({ node: dstName, type: 'main', index: 0 })
  }

  return {
    name: `OpenDKG: ${wf.title}`,
    nodes: n8nNodes,
    connections,
    meta: {
      exportedFrom: 'OpenDKG Workspace',
      compatiblePackage: 'n8n-nodes-origintrail-dkg@0.1.2',
      workspaceId: wf.workspaceId
    }
  }
}

export async function handleWorkflowRoutes(ctx: WorkflowRouteContext): Promise<boolean> {
  const { request, response, url, segments, principal, store, sendJson, sendProblem } = ctx
  if (segments[0] !== 'api' || segments[1] !== 'v1' || segments[2] !== 'workflows') return false

  if (!principal) {
    sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
    return true
  }

  // GET /api/v1/workflows?workspaceId=...
  if (segments.length === 3 && request.method === 'GET') {
    const workspaceId = url.searchParams.get('workspaceId')
    if (!workspaceId) {
      sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
      return true
    }
    if (await ctx.denied('read', workspaceId, null)) return true
    const listed = await store.list({ workspaceId, type: 'note', limit: 200 })
    const items = listed
      .filter((n) => n.meta?.kind === 'opendkg_workflow')
      .map(nodeToWorkflow)
    sendJson(response, 200, { items })
    return true
  }

  // POST /api/v1/workflows
  if (segments.length === 3 && request.method === 'POST') {
    const body = asObject(await ctx.readJsonBody(request))
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
    const projectId = typeof body.projectId === 'string' ? body.projectId : ''
    if (!workspaceId || !projectId) {
      sendProblem(response, 400, 'invalid_body', 'workspaceId and projectId are required')
      return true
    }
    if (await ctx.denied('write', workspaceId, null)) return true
    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : 'Untitled Workflow'
    const description = typeof body.description === 'string' ? body.description : ''
    const nodes = Array.isArray(body.nodes) ? (body.nodes as WorkflowGraphNode[]) : []
    const edges = Array.isArray(body.edges) ? (body.edges as WorkflowGraphEdge[]) : []

    const created = await store.create({
      type: 'note',
      workspaceId,
      projectId,
      moduleId: typeof body.moduleId === 'string' ? body.moduleId : null,
      key: `workflow/${randomUUID().slice(0, 8)}`,
      title,
      body: description,
      status: 'active',
      createdBy: principal.id,
      meta: {
        kind: 'opendkg_workflow',
        workflow: {
          enabled: body.enabled !== false,
          nodes,
          edges,
          runs: []
        }
      }
    })
    sendJson(response, 201, nodeToWorkflow(created))
    return true
  }

  if (segments.length < 4) return false
  const wfNode = await store.get(segments[3]!)
  if (!wfNode || wfNode.deletedAt !== null || wfNode.meta?.kind !== 'opendkg_workflow') {
    sendProblem(response, 404, 'not_found', 'Workflow not found')
    return true
  }

  // PUT /api/v1/workflows/:id
  if (segments.length === 4 && request.method === 'PUT') {
    if (await ctx.denied('write', wfNode.workspaceId, wfNode.moduleId)) return true
    const body = asObject(await ctx.readJsonBody(request))
    const prevWf = (wfNode.meta.workflow ?? {}) as Record<string, unknown>
    const updated = await store.update({
      id: wfNode.id,
      expectedVersion: wfNode.version,
      authorPrincipalId: principal.id,
      patch: {
        title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : wfNode.title,
        body: typeof body.description === 'string' ? body.description : wfNode.body,
        meta: {
          ...wfNode.meta,
          kind: 'opendkg_workflow',
          workflow: {
            ...prevWf,
            enabled: typeof body.enabled === 'boolean' ? body.enabled : prevWf.enabled !== false,
            nodes: Array.isArray(body.nodes) ? body.nodes : prevWf.nodes ?? [],
            edges: Array.isArray(body.edges) ? body.edges : prevWf.edges ?? []
          }
        }
      }
    })
    sendJson(response, 200, nodeToWorkflow(updated))
    return true
  }

  // GET /api/v1/workflows/:id/export-n8n
  if (segments.length === 5 && segments[4] === 'export-n8n' && request.method === 'GET') {
    if (await ctx.denied('read', wfNode.workspaceId, wfNode.moduleId)) return true
    const wf = nodeToWorkflow(wfNode)
    const origin = `http://${request.headers.host || '127.0.0.1:3929'}`
    sendJson(response, 200, buildN8nExport(wf, origin))
    return true
  }

  // POST /api/v1/workflows/:id/run
  if (segments.length === 5 && segments[4] === 'run' && request.method === 'POST') {
    if (await ctx.denied('write', wfNode.workspaceId, wfNode.moduleId)) return true
    const body = await ctx.readJsonBody(request).catch(() => ({}))
    const payload = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
    const inputSummary = typeof payload.input === 'string' && payload.input.trim() ? payload.input.trim() : wfNode.title
    const humanApproved = payload.humanApproved === true && principal.kind === 'human'

    const wf = nodeToWorkflow(wfNode)
    const startedAt = new Date().toISOString()
    const steps: WorkflowRunStep[] = []
    let overallStatus: 'completed' | 'awaiting_approval' = 'completed'

    for (const node of wf.nodes) {
      const ts = new Date().toISOString()
      if (overallStatus === 'awaiting_approval') {
        steps.push({
          nodeId: node.id,
          kind: node.kind,
          label: node.label,
          status: 'skipped',
          detail: 'Waiting for Curator approval at previous gate.',
          timestamp: ts
        })
        continue
      }

      if (node.kind === 'human_gate' && !humanApproved) {
        overallStatus = 'awaiting_approval'
        await store.create({
          type: 'handoff',
          workspaceId: wf.workspaceId,
          projectId: wf.projectId,
          moduleId: wf.moduleId,
          key: `handoff/wf-${randomUUID().slice(0, 8)}`,
          title: `Curator Approval: ${wf.title}`,
          body: `Workflow "${wf.title}" paused at "${node.label}" before SWM/Verified Memory promotion.\n\nInput: ${inputSummary}`,
          status: 'sent',
          createdBy: principal.id,
          meta: {
            toPrincipalId: principal.id,
            workflowId: wf.id,
            blockers: ['Requires explicit human Curator approval before Shared Working Memory promotion'],
            nextSteps: ['Review staged Working Memory finding and approve in Inbox or re-run with Curator Approval']
          }
        })
        steps.push({
          nodeId: node.id,
          kind: node.kind,
          label: node.label,
          status: 'awaiting_approval',
          detail: 'Paused & created Curator Approval handoff in Inbox (GHSA human-gated policy).',
          timestamp: ts
        })
        continue
      }

      if ((node.kind === 'promote_swm' || node.kind === 'anchor_vm') && !humanApproved) {
        overallStatus = 'awaiting_approval'
        steps.push({
          nodeId: node.id,
          kind: node.kind,
          label: node.label,
          status: 'awaiting_approval',
          detail: 'Blocked automatic SWM/VM publish without explicit human Curator approval.',
          timestamp: ts
        })
        continue
      }

      if (node.kind === 'stage_wm') {
        const staged = await store.create({
          type: 'note',
          workspaceId: wf.workspaceId,
          projectId: wf.projectId,
          moduleId: wf.moduleId,
          key: `wm/wf-${randomUUID().slice(0, 8)}`,
          title: `[WM] ${inputSummary.slice(0, 80)}`,
          body: `Staged to Working Memory by workflow "${wf.title}".`,
          status: 'active',
          createdBy: principal.id,
          meta: { sourceType: 'workflow', workflowId: wf.id, memoryTier: 'wm' }
        })
        steps.push({
          nodeId: node.id,
          kind: node.kind,
          label: node.label,
          status: 'completed',
          detail: `Staged Working Memory finding (${staged.key}).`,
          timestamp: ts
        })
        continue
      }

      if (node.kind === 'create_task') {
        const task = await store.create({
          type: 'task',
          workspaceId: wf.workspaceId,
          projectId: wf.projectId,
          moduleId: wf.moduleId,
          key: `task/wf-${randomUUID().slice(0, 8)}`,
          title: `[Workflow] ${inputSummary.slice(0, 80)}`,
          body: `Generated by workflow "${wf.title}".`,
          status: 'backlog',
          createdBy: principal.id,
          meta: { acceptanceCriteria: ['Review workflow output'], workflowId: wf.id }
        })
        steps.push({
          nodeId: node.id,
          kind: node.kind,
          label: node.label,
          status: 'completed',
          detail: `Created task "${task.title}" on Task Board.`,
          timestamp: ts
        })
        continue
      }

      steps.push({
        nodeId: node.id,
        kind: node.kind,
        label: node.label,
        status: 'completed',
        detail:
          node.kind === 'promote_swm'
            ? 'Curator-approved promotion to Shared Working Memory recorded.'
            : node.kind === 'anchor_vm'
              ? 'Curator-approved Verified Memory anchor queued.'
              : `Executed ${node.kind} step.`,
        timestamp: ts
      })
    }

    const run: WorkflowRunRecord = {
      id: `run_${randomUUID().slice(0, 8)}`,
      triggeredBy: principal.id,
      triggeredByName: principal.displayName,
      triggeredByKind: principal.kind,
      status: overallStatus,
      startedAt,
      finishedAt: new Date().toISOString(),
      steps
    }

    const prevWf = (wfNode.meta.workflow ?? {}) as Record<string, unknown>
    const prevRuns = Array.isArray(prevWf.runs) ? (prevWf.runs as WorkflowRunRecord[]) : []
    await store.update({
      id: wfNode.id,
      expectedVersion: wfNode.version,
      authorPrincipalId: principal.id,
      patch: {
        meta: {
          ...wfNode.meta,
          kind: 'opendkg_workflow',
          workflow: {
            ...prevWf,
            runs: [run, ...prevRuns].slice(0, 20)
          }
        }
      }
    })

    await store.recordEvent({
      workspaceId: wf.workspaceId,
      type: 'workflow.executed',
      principalId: principal.id,
      nodeId: wf.id,
      payload: {
        workflowId: wf.id,
        runId: run.id,
        status: run.status,
        stepCount: run.steps.length
      }
    })

    sendJson(response, 200, { workflowId: wf.id, run })
    return true
  }

  return false
}
