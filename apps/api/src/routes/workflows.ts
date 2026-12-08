// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { NodeStore, PrincipalRow, TeamStore } from '@opendkg/db'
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

export interface ChiefMessageRecord {
  id: string
  role: 'user' | 'chief'
  text: string
  actions?: string[]
  timestamp: string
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
  chiefHistory: ChiefMessageRecord[]
  researchNodeId?: string | null
  linkedTaskIds?: string[]
  updatedAt: string
}

export interface WorkflowRouteContext {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly segments: readonly string[]
  readonly principal: PrincipalRow | null
  readonly store: NodeStore
  readonly teams?: TeamStore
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
    chiefHistory: Array.isArray(wf.chiefHistory) ? (wf.chiefHistory as ChiefMessageRecord[]) : [],
    researchNodeId: typeof wf.researchNodeId === 'string' ? wf.researchNodeId : null,
    linkedTaskIds: Array.isArray(wf.linkedTaskIds) ? (wf.linkedTaskIds as string[]) : [],
    updatedAt: node.updatedAt
  }
}

export function buildN8nExport(wf: WorkflowRecord, baseUrl = 'http://127.0.0.1:3929'): Record<string, unknown> {
  const n8nNodes = wf.nodes.map((node, idx) => {
    const pos: [number, number] = [Math.round(node.x || 120 + idx * 240), Math.round(node.y || 220)]
    const cfg = (node.config ?? {}) as Record<string, unknown>
    const channel = typeof cfg.channel === 'string' ? cfg.channel : ''
    const targetAccount = typeof cfg.targetAccount === 'string' ? cfg.targetAccount : ''
    const schedule = typeof cfg.schedule === 'string' ? cfg.schedule : ''

    if ((schedule === 'daily_09' || schedule === 'weekly_mon') && node.kind === 'trigger_webhook') {
      return {
        id: node.id,
        name: node.label || 'Schedule Trigger',
        type: 'n8n-nodes-base.scheduleTrigger',
        typeVersion: 1.2,
        position: pos,
        parameters: {
          rule: {
            interval: [
              schedule === 'daily_09'
                ? { field: 'days', triggerAtHour: 9 }
                : { field: 'weeks', triggerAtDay: [1], triggerAtHour: 9 }
            ]
          }
        }
      }
    }
    if (channel === 'email' && node.kind === 'n8n_webhook') {
      return {
        id: node.id,
        name: node.label || 'Send Team Email',
        type: 'n8n-nodes-base.emailSend',
        typeVersion: 2.1,
        position: pos,
        parameters: {
          toEmail: targetAccount || 'team@opendkg.org',
          subject: `OpenDKG Daily Plan: ${wf.title}`
        }
      }
    }
    if (channel === 'x.com' && node.kind === 'n8n_webhook') {
      return {
        id: node.id,
        name: node.label || 'Publish to X.com',
        type: 'n8n-nodes-base.twitter',
        typeVersion: 2,
        position: pos,
        parameters: {
          text: '={{ $json.draftText }}',
          additionalFields: { accountHandle: targetAccount || '@opendkg_org' }
        }
      }
    }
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

  // POST /api/v1/workflows/chief-dispatch (Open-source native Chief Auto-Dispatcher: goal -> Research + Workflow + Tasks + Agent Handoffs)
  if (segments.length === 4 && segments[3] === 'chief-dispatch' && request.method === 'POST') {
    const body = asObject(await ctx.readJsonBody(request))
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
    const projectId = typeof body.projectId === 'string' ? body.projectId : ''
    const moduleId = typeof body.moduleId === 'string' ? body.moduleId : null
    const goal = typeof body.goal === 'string' ? body.goal.trim() : ''
    if (!workspaceId || !projectId || !goal) {
      sendProblem(response, 400, 'invalid_body', 'workspaceId, projectId, and goal are required')
      return true
    }
    if (await ctx.denied('write', workspaceId, moduleId)) return true

    const slug =
      goal
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 32) || 'initiative'

    // 1. Find registered AI agents in workspace so Chief can employ them automatically
    const members = ctx.teams ? await ctx.teams.listMembers(workspaceId).catch(() => []) : []
    const agents = members.filter((m) => m.kind === 'agent')

    // 2. Stage structured Research & Ranked Options decision
    const researchOptions = [
      {
        title: `Incremental Modular Rollout for ${goal.slice(0, 40)}`,
        score: 9.2,
        pros: ['Low risk', 'Fast verification', 'Preserves existing workflows'],
        cons: ['Requires phased coordination'],
        recommended: true
      },
      {
        title: `Full Rewrite Approach for ${goal.slice(0, 40)}`,
        score: 6.4,
        pros: ['Clean slate'],
        cons: ['High regression risk', 'Longer time to value'],
        recommended: false
      }
    ]
    const researchNode = await store.create({
      type: 'decision',
      workspaceId,
      projectId,
      moduleId,
      key: `research/chief-${slug}-${randomUUID().slice(0, 4)}`,
      title: `Research & Plan: ${goal.slice(0, 88)}`,
      body: [
        `# Chief Research & Execution Plan: ${goal}`,
        '',
        `## Recommended Approach: **${researchOptions[0]!.title}** (9.2/10)`,
        '- **Pros:** Low risk, fast verification, preserves existing workflows.',
        '- **Execution Strategy:** Split into parallel research, implementation, and verification tasks with a Human Curator Gate before SWM/VM publication.'
      ].join('\n'),
      status: 'proposed',
      createdBy: principal.id,
      meta: {
        kind: 'research_ranking',
        chiefDispatched: true,
        recommendedOption: researchOptions[0]!.title,
        researchOptions
      }
    })

    // 3. Create tailored visual Workflow (Trigger -> AI Triage -> Stage WM -> Human Curator Gate -> SWM)
    const wfNodes: WorkflowGraphNode[] = [
      { id: 'c1', kind: 'trigger_manual', label: `Goal: ${goal.slice(0, 26)}`, x: 40, y: 120 },
      { id: 'c2', kind: 'agent_triage', label: 'Chief Plan & Research', x: 260, y: 120 },
      { id: 'c3', kind: 'stage_wm', label: 'Stage Finding (WM)', x: 480, y: 120 },
      { id: 'c4', kind: 'create_task', label: 'Dispatch Worker Tasks', x: 700, y: 120 },
      { id: 'c5', kind: 'human_gate', label: 'Human Curator Gate', x: 920, y: 120 },
      { id: 'c6', kind: 'promote_swm', label: 'Share to Team (SWM)', x: 1140, y: 120 }
    ]
    const wfEdges: WorkflowGraphEdge[] = [
      { id: 'ce1', source: 'c1', target: 'c2' },
      { id: 'ce2', source: 'c2', target: 'c3' },
      { id: 'ce3', source: 'c3', target: 'c4' },
      { id: 'ce4', source: 'c4', target: 'c5' },
      { id: 'ce5', source: 'c5', target: 'c6' }
    ]
    const wfCreated = await store.create({
      type: 'note',
      workspaceId,
      projectId,
      moduleId,
      key: `workflow/chief-${slug}-${randomUUID().slice(0, 4)}`,
      title: `Chief: ${goal.slice(0, 72)}`,
      body: `Auto-dispatched by Chief for goal: ${goal}`,
      status: 'active',
      createdBy: principal.id,
      meta: {
        kind: 'opendkg_workflow',
        workflow: {
          enabled: true,
          nodes: wfNodes,
          edges: wfEdges,
          runs: [],
          researchNodeId: researchNode.id,
          linkedTaskIds: [],
          chiefHistory: [
            {
              id: `ch_${randomUUID().slice(0, 8)}`,
              role: 'user',
              text: goal,
              timestamp: new Date().toISOString()
            }
          ]
        }
      }
    })

    // 4. Create 3 executable Kanban Tasks & employ available AI Agents via Handoffs
    const taskTemplates = [
      { title: `[Research] Validate options for: ${goal.slice(0, 70)}`, role: 'Researcher' },
      { title: `[Build] Implement core deliverable: ${goal.slice(0, 70)}`, role: 'Builder' },
      { title: `[Verify] Test & document: ${goal.slice(0, 70)}`, role: 'Verifier' }
    ]
    const createdTasks: Array<{ id: string; title: string; assignee: string | null; assigneeName: string | null }> = []
    for (let i = 0; i < taskTemplates.length; i += 1) {
      const tpl = taskTemplates[i]!
      const assignedAgent = agents.length > 0 ? agents[i % agents.length]! : null
      const task = await store.create({
        type: 'task',
        workspaceId,
        projectId,
        moduleId,
        key: `task/chief-${slug}-${i + 1}-${randomUUID().slice(0, 4)}`,
        title: tpl.title,
        body: `Dispatched by Chief (${tpl.role}) for goal: ${goal}\nLinked Research: ${researchNode.key}`,
        status: assignedAgent ? 'assigned' : 'backlog',
        createdBy: principal.id,
        meta: {
          chiefDispatched: true,
          workflowId: wfCreated.id,
          researchNodeId: researchNode.id,
          assignee: assignedAgent?.principalId ?? null,
          acceptanceCriteria: [`Deliver ${tpl.role} output`, 'Verify against Curator criteria']
        }
      })
      createdTasks.push({
        id: task.id,
        title: task.title,
        assignee: assignedAgent?.principalId ?? null,
        assigneeName: assignedAgent?.displayName ?? null
      })

      if (assignedAgent) {
        await store.create({
          type: 'handoff',
          workspaceId,
          projectId,
          moduleId,
          key: `handoff/chief-${randomUUID().slice(0, 6)}`,
          title: `Chief Assignment (${tpl.role}): ${goal.slice(0, 64)}`,
          body: `Claim task "${task.title}" (${task.id}) and execute using workspace MCP tools.`,
          status: 'sent',
          createdBy: principal.id,
          meta: {
            toPrincipalId: assignedAgent.principalId,
            taskId: task.id,
            workflowId: wfCreated.id,
            blockers: [],
            nextSteps: [`Claim task ${task.key}`, 'Stage findings in WM', 'Report back for Curator review']
          }
        })
      }
    }

    // Persist linked task IDs + Chief summary turn on the workflow so Mission Control displays everything immediately
    const chiefSummary: ChiefMessageRecord = {
      id: `ch_${randomUUID().slice(0, 8)}`,
      role: 'chief',
      text: `Initialized mission "${goal}". Created Research & ranked options (${researchNode.key}), built a 6-step visual workflow with Human Curator Gate, and opened ${createdTasks.length} Kanban tasks.${
        agents.length > 0 ? ` Dispatched handoffs to ${agents.map((a) => a.displayName).join(', ')}.` : ''
      } Tell me what to add, remove, or adjust on this project!`,
      actions: [
        `Research: ${researchNode.title}`,
        ...createdTasks.map((t) => `Task: ${t.title}`)
      ],
      timestamp: new Date().toISOString()
    }
    const latestWfNode = await store.get(wfCreated.id)
    const finalWfNode = latestWfNode
      ? await store.update({
          id: latestWfNode.id,
          expectedVersion: latestWfNode.version,
          authorPrincipalId: principal.id,
          patch: {
            meta: {
              ...latestWfNode.meta,
              kind: 'opendkg_workflow',
              workflow: {
                ...((latestWfNode.meta.workflow ?? {}) as Record<string, unknown>),
                researchNodeId: researchNode.id,
                linkedTaskIds: createdTasks.map((t) => t.id),
                chiefHistory: [
                  ...(((latestWfNode.meta.workflow as Record<string, unknown> | undefined)?.chiefHistory as ChiefMessageRecord[] | undefined) ?? []),
                  chiefSummary
                ]
              }
            }
          }
        })
      : wfCreated

    await store.recordEvent({
      workspaceId,
      type: 'chief.dispatched',
      principalId: principal.id,
      nodeId: wfCreated.id,
      payload: {
        goal,
        researchNodeId: researchNode.id,
        workflowId: wfCreated.id,
        taskCount: createdTasks.length,
        assignedAgentsCount: createdTasks.filter((t) => t.assignee).length
      }
    })

    sendJson(response, 201, {
      ok: true,
      goal,
      researchNode: { id: researchNode.id, key: researchNode.key, title: researchNode.title },
      workflow: nodeToWorkflow(finalWfNode),
      tasks: createdTasks
    })
    return true
  }

  if (segments.length < 4) return false
  const wfNode = await store.get(segments[3]!)
  if (!wfNode || wfNode.deletedAt !== null || wfNode.meta?.kind !== 'opendkg_workflow') {
    sendProblem(response, 404, 'not_found', 'Workflow not found')
    return true
  }

  // POST /api/v1/workflows/:id/chief-refine (Interactive Chief conversation: add/remove steps, add/remove tasks, update research live!)
  if (segments.length === 5 && segments[4] === 'chief-refine' && request.method === 'POST') {
    if (await ctx.denied('write', wfNode.workspaceId, wfNode.moduleId)) return true
    const body = asObject(await ctx.readJsonBody(request))
    const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : ''
    if (!instruction) {
      sendProblem(response, 400, 'invalid_body', 'instruction is required')
      return true
    }

    const wf = nodeToWorkflow(wfNode)
    const lower = instruction.toLowerCase()
    const actions: string[] = []
    let nextNodes = [...wf.nodes]
    let nextEdges = [...wf.edges]
    let nextTaskIds = [...(wf.linkedTaskIds ?? [])]

    const wantsRemove =
      /\b(remove|delete|drop|izbaci|obrisi|obriši|skloni|ukloni)\b/i.test(lower)
    const wantsStep =
      /\b(step|korak|node|gate|stage|workflow|whiteboard|n8n|webhook)\b/i.test(lower)

    if (wantsRemove && nextNodes.length > 1) {
      // Remove matching workflow step by keyword (or last non-trigger step if none matched)
      const words = lower.split(/\s+/).filter((w) => w.length > 3 && !['remove', 'delete', 'izbaci', 'obrisi', 'obriši', 'skloni', 'ukloni', 'korak', 'step', 'task', 'zadatak'].includes(w))
      const targetIdx = nextNodes.findIndex((n, idx) => idx > 0 && words.some((w) => n.label.toLowerCase().includes(w)))
      if (targetIdx >= 0) {
        const removed = nextNodes[targetIdx]!
        nextNodes = nextNodes.filter((n) => n.id !== removed.id)
        const incoming = nextEdges.filter((e) => e.target === removed.id)
        const outgoing = nextEdges.filter((e) => e.source === removed.id)
        nextEdges = nextEdges.filter((e) => e.source !== removed.id && e.target !== removed.id)
        if (incoming[0] && outgoing[0]) {
          nextEdges.push({ id: `e_${randomUUID().slice(0, 6)}`, source: incoming[0].source, target: outgoing[0].target })
        }
        actions.push(`Removed workflow step "${removed.label}"`)
      } else if (nextTaskIds.length > 0 && /\b(task|zadatak)\b/i.test(lower)) {
        const removedTaskId = nextTaskIds.pop()!
        const taskNode = await store.get(removedTaskId)
        if (taskNode && taskNode.deletedAt === null) {
          await store.update({
            id: taskNode.id,
            expectedVersion: taskNode.version,
            authorPrincipalId: principal.id,
            patch: { status: 'blocked', meta: { ...taskNode.meta, blockReason: `Removed by Chief: ${instruction}` } }
          })
          actions.push(`Cancelled task "${taskNode.title}"`)
        }
      }
    }

    if (!wantsRemove || actions.length === 0) {
      // Add a new task + optional workflow step tailored to the user's follow-up instruction
      const members = ctx.teams ? await ctx.teams.listMembers(wf.workspaceId).catch(() => []) : []
      const agents = members.filter((m) => m.kind === 'agent')
      const assignedAgent = agents[0] ?? null

      const newTask = await store.create({
        type: 'task',
        workspaceId: wf.workspaceId,
        projectId: wf.projectId,
        moduleId: wf.moduleId,
        key: `task/chief-add-${randomUUID().slice(0, 6)}`,
        title: `[Chief] ${instruction.slice(0, 100)}`,
        body: `Added to project "${wf.title}" via Chief conversation.\nInstruction: ${instruction}`,
        status: assignedAgent ? 'assigned' : 'backlog',
        createdBy: principal.id,
        meta: {
          chiefDispatched: true,
          workflowId: wf.id,
          assignee: assignedAgent?.principalId ?? null,
          acceptanceCriteria: [`Complete: ${instruction.slice(0, 80)}`]
        }
      })
      nextTaskIds.push(newTask.id)
      actions.push(`Added Task "${newTask.title}"${assignedAgent ? ` → ${assignedAgent.displayName}` : ''}`)

      if (wantsStep || nextNodes.length < 9) {
        const stepId = `c_${randomUUID().slice(0, 6)}`
        const kind: WorkflowNodeKind = lower.includes('whiteboard')
          ? 'pin_whiteboard'
          : lower.includes('n8n') || lower.includes('webhook')
            ? 'n8n_webhook'
            : lower.includes('gate') || lower.includes('odobrenje') || lower.includes('approval')
              ? 'human_gate'
              : 'agent_triage'
        const lastNode = nextNodes[nextNodes.length - 1]
        const newNode: WorkflowGraphNode = {
          id: stepId,
          kind,
          label: instruction.slice(0, 34),
          x: lastNode ? lastNode.x + 220 : 80,
          y: lastNode ? lastNode.y : 120
        }
        nextNodes.push(newNode)
        if (lastNode) {
          nextEdges.push({ id: `e_${randomUUID().slice(0, 6)}`, source: lastNode.id, target: stepId })
        }
        actions.push(`Added workflow step "${newNode.label}"`)
      }

      // Append the update to the linked Research & Plan document if present
      if (wf.researchNodeId) {
        const rNode = await store.get(wf.researchNodeId)
        if (rNode && rNode.deletedAt === null) {
          await store.update({
            id: rNode.id,
            expectedVersion: rNode.version,
            authorPrincipalId: principal.id,
            patch: {
              body: `${rNode.body}\n\n### Refinement (${new Date().toLocaleTimeString()})\n- ${instruction}`
            }
          })
          actions.push(`Updated Research & Plan (${rNode.key})`)
        }
      }
    }

    const now = new Date().toISOString()
    const nextHistory: ChiefMessageRecord[] = [
      ...wf.chiefHistory,
      { id: `ch_${randomUUID().slice(0, 8)}`, role: 'user' as const, text: instruction, timestamp: now },
      {
        id: `ch_${randomUUID().slice(0, 8)}`,
        role: 'chief' as const,
        text: actions.length > 0 ? `Updated project:\n• ${actions.join('\n• ')}` : 'No changes applied.',
        actions,
        timestamp: now
      }
    ].slice(-40)

    const prevWf = (wfNode.meta.workflow ?? {}) as Record<string, unknown>
    const updated = await store.update({
      id: wfNode.id,
      expectedVersion: wfNode.version,
      authorPrincipalId: principal.id,
      patch: {
        meta: {
          ...wfNode.meta,
          kind: 'opendkg_workflow',
          workflow: {
            ...prevWf,
            nodes: nextNodes,
            edges: nextEdges,
            linkedTaskIds: nextTaskIds,
            chiefHistory: nextHistory
          }
        }
      }
    })

    sendJson(response, 200, {
      ok: true,
      workflow: nodeToWorkflow(updated),
      actions
    })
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

      const cfg = (node.config ?? {}) as Record<string, unknown>
      const channel = typeof cfg.channel === 'string' ? cfg.channel : ''
      const targetAccount = typeof cfg.targetAccount === 'string' ? cfg.targetAccount : ''
      const schedule = typeof cfg.schedule === 'string' ? cfg.schedule : ''
      const targetTag = channel && channel !== 'internal' ? ` [${channel}${targetAccount ? `: ${targetAccount}` : ''}]` : ''

      steps.push({
        nodeId: node.id,
        kind: node.kind,
        label: node.label,
        status: 'completed',
        detail:
          node.kind === 'promote_swm'
            ? `Curator-approved promotion to Shared Working Memory recorded${targetTag}.`
            : node.kind === 'anchor_vm'
              ? `Curator-approved Verified Memory anchor queued${targetTag}.`
              : node.kind === 'n8n_webhook'
                ? `Prepared delivery payload${targetTag}${schedule ? ` (${schedule})` : ''}. Ready for connected agent/n8n runner.`
                : `Executed ${node.kind} step${targetTag}.`,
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
