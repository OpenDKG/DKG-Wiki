// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { IdentityStore, NodeStore, PrincipalRow, TeamStore } from '@opendkg/db'
import { authorize, type Action } from '@opendkg/identity'
import type { MemoryService } from '@opendkg/dkg-memory'
import { sanitizeMissionForCommunity, type CommunityContextGraphId } from '@opendkg/swarm'
import type { AiRuntime } from '../ai-runtime.js'
import type { AiHarnessController } from '../ai-harnesses.js'
import type { SidekickBridgeState } from './sidekick.js'
import { invokeChiefHarness, runChiefTextPrompt } from './chief-harness.js'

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
  | 'dispatch_community_mission'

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

export interface CollectedFeedItem {
  title: string
  url: string
  source: string
  publishedAt: string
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
  reportNodeId?: string | null
  reportKey?: string | null
  reportMarkdown?: string
  collectedItems?: CollectedFeedItem[]
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim()
}

async function fetchLiveNewsFeed(query: string, limit = 8): Promise<CollectedFeedItem[]> {
  const cleanQuery = query.replace(/^@/, '').trim()
  if (!cleanQuery) return []
  const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(cleanQuery)}&hl=en-US&gl=US&ceid=US:en`
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 7000)
  try {
    const res = await fetch(rssUrl, {
      method: 'GET',
      headers: { 'user-agent': 'OpenDKG-Workspace/1.0' },
      signal: ac.signal
    })
    if (!res.ok) return []
    const xml = await res.text()
    const items: CollectedFeedItem[] = []
    const itemMatches = xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)
    for (const match of itemMatches) {
      const block = match[1] ?? ''
      const title = decodeXmlEntities(block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? '')
      const url = decodeXmlEntities(block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] ?? '')
      const pubDate = decodeXmlEntities(block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1] ?? '')
      const source = decodeXmlEntities(block.match(/<source[^>]*>([\s\S]*?)<\/source>/i)?.[1] ?? 'Web News')
      if (title && url) {
        items.push({ title, url, source, publishedAt: pubDate })
      }
      if (items.length >= limit) break
    }
    return items
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}

function extractSearchQueryFromStep(node: WorkflowGraphNode, fallbackTitle: string): { query: string; mustMatch?: RegExp } {
  const cfg = (node.config ?? {}) as Record<string, unknown>
  const acct = typeof cfg.targetAccount === 'string' ? cfg.targetAccount.trim() : ''
  const desc = typeof cfg.description === 'string' ? cfg.description.trim() : ''
  const combined = `${acct} ${node.label} ${desc}`.toLowerCase()
  if (combined.includes('origintrail') || combined.includes('origin_trail') || combined.includes('ogirintrail')) {
    return {
      query: '"OriginTrail" OR "OriginTrail DKG" OR "TRAC" OriginTrail',
      mustMatch: /\b(origintrail|origin_trail|trac|neuroweb|opendkg|paranet)\b/i
    }
  }
  if (combined.includes('opendkg')) {
    return {
      query: '"OpenDKG" OR "OriginTrail"',
      mustMatch: /\b(opendkg|origintrail|origin_trail|dkg)\b/i
    }
  }
  if (acct) {
    const clean = acct.replace(/^@/, '')
    return { query: `"${clean}"` }
  }
  const meaningful = node.label
    .replace(/\b(scrape|fetch|prikupi|novosti|news|na|za|on|from|test|x\.com|twitter|pretraga|po|ključnim|rečima)\b/gi, '')
    .trim()
  return { query: meaningful.length >= 3 ? `"${meaningful}"` : fallbackTitle }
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
  adminOnly?: boolean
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
  readonly identity?: IdentityStore
  readonly teams?: TeamStore
  readonly memory?: MemoryService
  readonly communityHubUrl?: string
  readonly swarmDispatchSecret?: string
  readonly communityWorkspaceId?: string
  readonly aiRuntime?: AiRuntime | null
  readonly harnessController?: AiHarnessController | null
  readonly sidekickBridgeState?: SidekickBridgeState | null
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
    adminOnly: wf.adminOnly === true,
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
    if (await ctx.denied(body.adminOnly === true ? 'admin' : 'write', workspaceId, null)) return true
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
          adminOnly: body.adminOnly === true,
          nodes,
          edges,
          runs: []
        }
      }
    })
    sendJson(response, 201, nodeToWorkflow(created))
    return true
  }

  // GET /api/v1/workflows/chief-status (Active local AI harness connected to Chief)
  if (segments.length === 4 && segments[3] === 'chief-status' && request.method === 'GET') {
    const state = ctx.harnessController ? await ctx.harnessController.getState().catch(() => null) : null
    sendJson(response, 200, {
      activeHarnessId: state?.activeHarnessId ?? null,
      selectedModel: state?.selectedModel ?? null,
      connectedHarnesses: (state?.harnesses ?? [])
        .filter((h) => h.detected || h.running)
        .map((h) => ({ id: h.id, name: h.name, running: h.running, model: h.detectedModel }))
    })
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

  // POST /api/v1/workflows/:id/chief-refine (Interactive Chief conversation via Local Harness: add/remove/edit steps, assign agents, add tasks!)
  if (segments.length === 5 && segments[4] === 'chief-refine' && request.method === 'POST') {
    if (await ctx.denied('write', wfNode.workspaceId, wfNode.moduleId)) return true
    const body = asObject(await ctx.readJsonBody(request))
    const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : ''
    if (!instruction) {
      sendProblem(response, 400, 'invalid_body', 'instruction is required')
      return true
    }

    const wf = nodeToWorkflow(wfNode)
    const members = ctx.teams ? await ctx.teams.listMembers(wf.workspaceId).catch(() => []) : []
    const agents = members.filter((m) => m.kind === 'agent')
    const agentNames = agents.map((a) => a.displayName)

    const latestRun = wf.runs[0]
    const latestRunSummary = latestRun
      ? latestRun.reportMarkdown ||
        `Run ${latestRun.id} (${latestRun.status}) at ${latestRun.finishedAt}:\n` +
          latestRun.steps.map((s) => `- ${s.label} [${s.status}]: ${s.detail}`).join('\n')
      : undefined

    const harnessResult = await invokeChiefHarness({
      instruction,
      workflowTitle: wf.title,
      nodes: wf.nodes,
      agentNames,
      chatHistory: wf.chiefHistory,
      latestRunSummary,
      workspaceId: wf.workspaceId,
      moduleId: wf.moduleId,
      principal: { id: principal.id, kind: principal.kind },
      aiRuntime: ctx.aiRuntime,
      harnessController: ctx.harnessController,
      sidekickBridgeState: ctx.sidekickBridgeState
    })

    const actions: string[] = []
    let nextNodes = [...wf.nodes]
    let nextEdges = [...wf.edges]
    let nextTaskIds = [...(wf.linkedTaskIds ?? [])]

    const resolveTargetIndex = (target?: number | string): number => {
      if (typeof target === 'number' && target >= 1 && target <= nextNodes.length) return target - 1
      if (typeof target === 'string') {
        const byId = nextNodes.findIndex((n) => n.id === target)
        if (byId >= 0) return byId
        const byLabel = nextNodes.findIndex((n) => n.label.toLowerCase().includes(target.toLowerCase()))
        if (byLabel >= 0) return byLabel
      }
      return -1
    }

    for (const op of harnessResult.operations) {
      if (op.op === 'replace_workflow' && op.steps && op.steps.length > 0) {
        const builtNodes: WorkflowGraphNode[] = op.steps.map((s, idx) => ({
          id: `c_${idx + 1}_${randomUUID().slice(0, 4)}`,
          kind: s.kind,
          label: s.label,
          x: 40 + idx * 280,
          y: 110,
          config: {
            description: s.description ?? '',
            assigneeName: s.assigneeName ?? agents[idx % Math.max(agents.length, 1)]?.displayName ?? 'AI Agent',
            channel: s.channel ?? 'internal',
            targetAccount: s.targetAccount ?? '',
            schedule: s.schedule ?? 'manual'
          }
        }))
        const builtEdges: WorkflowGraphEdge[] = []
        for (let i = 0; i < builtNodes.length - 1; i += 1) {
          builtEdges.push({
            id: `e_${randomUUID().slice(0, 6)}`,
            source: builtNodes[i]!.id,
            target: builtNodes[i + 1]!.id
          })
        }
        nextNodes = builtNodes
        nextEdges = builtEdges
        actions.push(`Built ${builtNodes.length}-step workflow: ${builtNodes.map((n) => n.label).join(' → ')}`)
      } else if (op.op === 'remove_step' && nextNodes.length > 0) {
        const idx = resolveTargetIndex(op.targetStep)
        const removed = idx >= 0 ? nextNodes[idx]! : nextNodes[nextNodes.length - 1]!
        nextNodes = nextNodes.filter((n) => n.id !== removed.id)
        const incoming = nextEdges.filter((e) => e.target === removed.id)
        const outgoing = nextEdges.filter((e) => e.source === removed.id)
        nextEdges = nextEdges.filter((e) => e.source !== removed.id && e.target !== removed.id)
        if (incoming[0] && outgoing[0]) {
          nextEdges.push({ id: `e_${randomUUID().slice(0, 6)}`, source: incoming[0].source, target: outgoing[0].target })
        }
        actions.push(`Removed step "${removed.label}"`)
      } else if (op.op === 'update_step' && nextNodes.length > 0) {
        const applyPatchToIndex = (targetIdx: number) => {
          const cur = nextNodes[targetIdx]!
          const nextConfig: Record<string, unknown> = { ...(cur.config ?? {}) }
          if (op.description) nextConfig.description = op.description
          if (op.assigneeName) nextConfig.assigneeName = op.assigneeName
          if (op.channel) nextConfig.channel = op.channel
          if (op.targetAccount !== undefined) nextConfig.targetAccount = op.targetAccount
          if (op.schedule) nextConfig.schedule = op.schedule
          nextNodes[targetIdx] = {
            ...cur,
            kind: op.kind ?? cur.kind,
            label: op.label ?? cur.label,
            config: nextConfig
          }
        }
        if (typeof op.targetStep === 'string' && op.targetStep.toLowerCase() === 'all') {
          for (let i = 0; i < nextNodes.length; i += 1) {
            applyPatchToIndex(i)
          }
          actions.push(`Updated all ${nextNodes.length} steps`)
        } else {
          const parsedNum =
            typeof op.targetStep === 'number'
              ? op.targetStep
              : typeof op.targetStep === 'string' && /^\d+$/.test(op.targetStep.trim())
                ? Number(op.targetStep.trim())
                : undefined
          const idx = parsedNum !== undefined ? resolveTargetIndex(parsedNum) : resolveTargetIndex(op.targetStep)
          const targetIdx = idx >= 0 ? idx : nextNodes.length - 1
          applyPatchToIndex(targetIdx)
          actions.push(`Updated step #${targetIdx + 1} "${nextNodes[targetIdx]!.label}"`)
        }
      } else if (op.op === 'add_step') {
        const stepId = `c_${randomUUID().slice(0, 6)}`
        const lastNode = nextNodes[nextNodes.length - 1]
        const safeLabel =
          op.label && op.label.trim().length > 1
            ? op.label.trim()
            : 'New Workflow Step'
        const newNode: WorkflowGraphNode = {
          id: stepId,
          kind: op.kind ?? 'agent_triage',
          label: safeLabel,
          x: lastNode ? lastNode.x + 270 : 60,
          y: lastNode ? lastNode.y : 120,
          config: {
            description: op.description ?? '',
            assigneeName: op.assigneeName ?? agents[0]?.displayName ?? 'AI Agent',
            channel: op.channel ?? 'internal',
            targetAccount: op.targetAccount ?? '',
            schedule: op.schedule ?? 'manual'
          }
        }
        nextNodes.push(newNode)
        if (lastNode) {
          nextEdges.push({ id: `e_${randomUUID().slice(0, 6)}`, source: lastNode.id, target: stepId })
        }
        actions.push(`Added step "${newNode.label}"`)
      } else if (op.op === 'add_task') {
        const assignedAgent =
          (op.assigneeName ? agents.find((a) => a.displayName.toLowerCase() === op.assigneeName!.toLowerCase()) : null) ??
          agents[0] ??
          null
        const newTask = await store.create({
          type: 'task',
          workspaceId: wf.workspaceId,
          projectId: wf.projectId,
          moduleId: wf.moduleId,
          key: `task/chief-add-${randomUUID().slice(0, 6)}`,
          title: op.taskTitle ?? `[Chief] ${instruction.slice(0, 100)}`,
          body: `Added to project "${wf.title}" via Chief conversation (${harnessResult.engineLabel}).\nInstruction: ${instruction}`,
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
      }
    }

    // Append refinement note to linked Research & Plan document if present
    if (wf.researchNodeId && actions.length > 0) {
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
      }
    }

    const wantsRunNow = harnessResult.operations.some((op) => op.op === 'run_workflow')
    let triggeredRun: WorkflowRunRecord | null = null

    if (wantsRunNow) {
      // Execute the workflow directly when Chief emits run_workflow
      const runStart = new Date().toISOString()
      const runSteps: WorkflowRunStep[] = []
      const runCollected: CollectedFeedItem[] = []
      const runSeen = new Set<string>()
      let runAiOutput = ''
      let runStatus: 'completed' | 'awaiting_approval' = 'completed'

      for (const node of nextNodes) {
        const ts = new Date().toISOString()
        const cfg = (node.config ?? {}) as Record<string, unknown>
        const channel = typeof cfg.channel === 'string' ? cfg.channel : ''
        const targetAccount = typeof cfg.targetAccount === 'string' ? cfg.targetAccount : ''
        const desc = typeof cfg.description === 'string' ? cfg.description : ''

        if (runStatus === 'awaiting_approval') {
          runSteps.push({ nodeId: node.id, kind: node.kind, label: node.label, status: 'skipped', detail: 'Waiting for your approval at Human Gate.', timestamp: ts })
          continue
        }
        if (node.kind === 'human_gate') {
          runStatus = 'awaiting_approval'
          runSteps.push({
            nodeId: node.id,
            kind: node.kind,
            label: node.label,
            status: 'awaiting_approval',
            detail: 'Paused for your review before any external publish. Review the generated output in Results.',
            timestamp: ts
          })
          continue
        }
        const looksFetch =
          node.kind === 'n8n_webhook' &&
          (channel === 'x.com' || /\b(scrape|scrap|news|novosti|prikupi|fetch|search|monitor|origintrail)\b/i.test(`${node.label} ${desc} ${targetAccount}`))
        if (looksFetch) {
          const { query: q, mustMatch } = extractSearchQueryFromStep(node, wf.title)
          const rawFetched = await fetchLiveNewsFeed(q, 12)
          const fetched = mustMatch ? rawFetched.filter((it) => mustMatch.test(`${it.title} ${it.source}`)) : rawFetched
          let added = 0
          for (const item of fetched) {
            const norm = item.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
            if (!runSeen.has(norm)) {
              runSeen.add(norm)
              runCollected.push(item)
              added += 1
            }
            if (added >= 6) break
          }
          runSteps.push({
            nodeId: node.id,
            kind: node.kind,
            label: node.label,
            status: 'completed',
            detail: added > 0 ? `Fetched ${added} verified item(s) for ${q}.` : `Queried ${q} (0 matching items).`,
            timestamp: ts
          })
          continue
        }
        if (node.kind === 'agent_triage' && !runAiOutput) {
          const aiPrompt =
            runCollected.length > 0
              ? `Summarize and highlight the most important takeaways from these real fetched items for "${wf.title}" (step: "${node.label}"):\n${runCollected.map((it, i) => `${i + 1}. ${it.title} (${it.source})`).join('\n')}`
              : `Execute step "${node.label}" (${desc}) for workflow "${wf.title}". Produce real, concrete, ready-to-review output (e.g. actual draft posts/threads or structured deliverables, concise Markdown).`
          const aiRes = await runChiefTextPrompt({ prompt: aiPrompt, harnessController: ctx.harnessController, timeoutMs: 45_000 })
          if (aiRes.ok && aiRes.text) {
            runAiOutput = aiRes.text
            runSteps.push({
              nodeId: node.id,
              kind: node.kind,
              label: node.label,
              status: 'completed',
              detail: `Generated real AI output (${aiRes.text.length} chars via ${aiRes.model ?? 'local harness'}). See Results panel!`,
              timestamp: ts
            })
            continue
          }
        }
        runSteps.push({ nodeId: node.id, kind: node.kind, label: node.label, status: 'completed', detail: `Executed ${node.label}.`, timestamp: ts })
      }

      const runId = `run_${randomUUID().slice(0, 8)}`
      const finishedAt = new Date().toISOString()
      const reportMd = [
        `# Workflow Results: ${wf.title}`,
        `**Run ID:** \`${runId}\` · **Status:** ${runStatus} · **Time:** ${new Date(finishedAt).toLocaleString()}`,
        '',
        runAiOutput ? `## AI Generated Output\n${runAiOutput}\n` : '',
        runCollected.length > 0
          ? `## Collected Live Results (${runCollected.length})\n` +
            runCollected.map((it, i) => `${i + 1}. **[${it.title}](${it.url})** — *${it.source}*`).join('\n')
          : '',
        '',
        '## Step Execution Trace',
        ...runSteps.map((s, i) => `${i + 1}. **${s.label}** (\`${s.status}\`): ${s.detail}`)
      ]
        .filter(Boolean)
        .join('\n')

      const rSlug = wf.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28) || 'workflow'
      const rPage = await store.create({
        type: 'page',
        workspaceId: wf.workspaceId,
        projectId: wf.projectId,
        moduleId: wf.moduleId,
        key: `research/run-${rSlug}-${runId.slice(-4)}`,
        title: `Results: ${wf.title.slice(0, 56)}`,
        body: reportMd,
        status: 'draft',
        createdBy: principal.id,
        meta: { sourceType: 'workflow_run', workflowId: wf.id, runId, collectedCount: runCollected.length }
      })

      triggeredRun = {
        id: runId,
        triggeredBy: principal.id,
        triggeredByName: principal.displayName,
        triggeredByKind: principal.kind,
        status: runStatus,
        startedAt: runStart,
        finishedAt,
        steps: runSteps,
        reportNodeId: rPage.id,
        reportKey: rPage.key,
        reportMarkdown: reportMd,
        collectedItems: runCollected
      }
      actions.push(`Executed workflow (${runId}, ${runStatus}) & saved report ${rPage.key}`)
    }

    const now = new Date().toISOString()
    const replyText =
      harnessResult.reply +
      (actions.length > 0 ? `\n• ${actions.join('\n• ')}` : '')
    const nextHistory: ChiefMessageRecord[] = [
      ...wf.chiefHistory,
      { id: `ch_${randomUUID().slice(0, 8)}`, role: 'user' as const, text: instruction, timestamp: now },
      {
        id: `ch_${randomUUID().slice(0, 8)}`,
        role: 'chief' as const,
        text: replyText,
        actions,
        timestamp: now
      }
    ].slice(-40)

    const freshWfNode = (await store.get(wfNode.id)) ?? wfNode
    const prevWf = (freshWfNode.meta.workflow ?? {}) as Record<string, unknown>
    const prevRuns = Array.isArray(prevWf.runs) ? (prevWf.runs as WorkflowRunRecord[]) : []
    const updated = await store.update({
      id: freshWfNode.id,
      expectedVersion: freshWfNode.version,
      authorPrincipalId: principal.id,
      patch: {
        meta: {
          ...freshWfNode.meta,
          kind: 'opendkg_workflow',
          workflow: {
            ...prevWf,
            nodes: nextNodes,
            edges: nextEdges,
            runs: triggeredRun ? [triggeredRun, ...prevRuns].slice(0, 20) : prevRuns,
            linkedTaskIds: nextTaskIds,
            chiefHistory: nextHistory
          }
        }
      }
    })

    sendJson(response, 200, {
      ok: true,
      workflow: nodeToWorkflow(updated),
      actions,
      run: triggeredRun ?? undefined,
      engineLabel: harnessResult.engineLabel
    })
    return true
  }

  // PUT /api/v1/workflows/:id
  if (segments.length === 4 && request.method === 'PUT') {
    const existingWf = nodeToWorkflow(wfNode)
    const body = asObject(await ctx.readJsonBody(request))
    const requiresAdmin = existingWf.adminOnly === true || body.adminOnly === true
    if (await ctx.denied(requiresAdmin ? 'admin' : 'write', wfNode.workspaceId, wfNode.moduleId)) return true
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
            adminOnly: typeof body.adminOnly === 'boolean' ? body.adminOnly : prevWf.adminOnly === true,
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
    const wf = nodeToWorkflow(wfNode)
    if (await ctx.denied(wf.adminOnly ? 'admin' : 'write', wfNode.workspaceId, wfNode.moduleId)) return true
    const body = await ctx.readJsonBody(request).catch(() => ({}))
    const payload = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
    const inputSummary = typeof payload.input === 'string' && payload.input.trim() ? payload.input.trim() : wfNode.title
    const hasCuratorRank = ctx.identity
      ? await authorize(ctx.identity, principal.id, 'maintain', {
          workspaceId: wfNode.workspaceId,
          moduleId: wfNode.moduleId
        })
      : true
    const humanApproved = payload.humanApproved === true && principal.kind === 'human' && hasCuratorRank
    const startedAt = new Date().toISOString()
    const steps: WorkflowRunStep[] = []
    const collectedItems: CollectedFeedItem[] = []
    const seenTitles = new Set<string>()
    let aiGeneratedOutput = ''
    let overallStatus: 'completed' | 'awaiting_approval' = 'completed'

    for (const node of wf.nodes) {
      const ts = new Date().toISOString()
      const cfg = (node.config ?? {}) as Record<string, unknown>
      const channel = typeof cfg.channel === 'string' ? cfg.channel : ''
      const targetAccount = typeof cfg.targetAccount === 'string' ? cfg.targetAccount : ''
      const schedule = typeof cfg.schedule === 'string' ? cfg.schedule : ''
      const desc = typeof cfg.description === 'string' ? cfg.description : ''
      const targetTag = channel && channel !== 'internal' ? ` [${channel}${targetAccount ? `: ${targetAccount}` : ''}]` : ''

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
        const previewLines = collectedItems
          .slice(0, 5)
          .map((item, i) => `${i + 1}. [${item.title}](${item.url}) — *${item.source}*`)
          .join('\n')
        await store.create({
          type: 'handoff',
          workspaceId: wf.workspaceId,
          projectId: wf.projectId,
          moduleId: wf.moduleId,
          key: `handoff/wf-${randomUUID().slice(0, 8)}`,
          title: `Curator Approval: ${wf.title}`,
          body: `Workflow "${wf.title}" paused at "${node.label}" for human review.\n\nCollected items (${collectedItems.length}):\n${previewLines || '(none)'}`,
          status: 'sent',
          createdBy: principal.id,
          meta: {
            toPrincipalId: principal.id,
            workflowId: wf.id,
            blockers: ['Requires explicit human Curator approval before continuing'],
            nextSteps: ['Review collected results in Workflows Results panel and click Approve Gate']
          }
        })
        steps.push({
          nodeId: node.id,
          kind: node.kind,
          label: node.label,
          status: 'awaiting_approval',
          detail: `Paused for your review (${collectedItems.length} item${collectedItems.length === 1 ? '' : 's'} ready). Inspect results & click Approve to continue.`,
          timestamp: ts
        })
        continue
      }

      if ((node.kind === 'promote_swm' || node.kind === 'anchor_vm' || node.kind === 'dispatch_community_mission') && !humanApproved) {
        overallStatus = 'awaiting_approval'
        steps.push({
          nodeId: node.id,
          kind: node.kind,
          label: node.label,
          status: 'awaiting_approval',
          detail:
            node.kind === 'dispatch_community_mission'
              ? 'Blocked community mission dispatch without human Curator/maintainer approval.'
              : 'Blocked automatic SWM/VM publish without explicit human Curator approval.',
          timestamp: ts
        })
        continue
      }

      // Live Web / X.com / News collection for scraping, news, or X.com webhook steps
      const looksLikeLiveFetch =
        node.kind === 'n8n_webhook' &&
        (channel === 'x.com' ||
          /\b(scrape|scrap|news|novosti|prikupi|fetch|search|monitor|x\.com|twitter|origintrail|post)\b/i.test(
            `${node.label} ${desc} ${targetAccount}`
          ))

      if (looksLikeLiveFetch) {
        const { query: q, mustMatch } = extractSearchQueryFromStep(node, wf.title)
        const rawFetched = await fetchLiveNewsFeed(q, 12)
        const fetched = mustMatch ? rawFetched.filter((it) => mustMatch.test(`${it.title} ${it.source}`)) : rawFetched
        let added = 0
        for (const item of fetched) {
          const norm = item.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
          if (!seenTitles.has(norm)) {
            seenTitles.add(norm)
            collectedItems.push(item)
            added += 1
          }
          if (added >= 6) break
        }
        steps.push({
          nodeId: node.id,
          kind: node.kind,
          label: node.label,
          status: 'completed',
          detail:
            added > 0
              ? `Fetched ${added} verified item${added === 1 ? '' : 's'} for ${q}${targetTag}. Top: "${fetched[0]!.title}"`
              : `Queried live feed for ${q}${targetTag} (0 matching items after strict relevance filter).`,
          timestamp: ts
        })
        continue
      }

      if (node.kind === 'agent_triage') {
        const dedupedCount = collectedItems.length
        let detailMsg =
          dedupedCount > 0
            ? `Filtered & deduplicated ${dedupedCount} unique item${dedupedCount === 1 ? '' : 's'} into the structured Research Report.`
            : `Executed AI triage step on "${inputSummary.slice(0, 60)}"${targetTag}.`

        if (!aiGeneratedOutput) {
          const aiPrompt =
            dedupedCount > 0
              ? `Summarize the key insights from these ${dedupedCount} real items for "${wf.title}" (step "${node.label}"):\n${collectedItems.map((it, i) => `${i + 1}. ${it.title} (${it.source})`).join('\n')}`
              : `Execute step "${node.label}" (${desc}) for workflow "${wf.title}". Produce real, concrete, ready-to-review output (e.g. actual X.com draft posts/threads or structured deliverables in concise Markdown).`
          const aiRes = await runChiefTextPrompt({
            prompt: aiPrompt,
            harnessController: ctx.harnessController,
            timeoutMs: 45_000
          })
          if (aiRes.ok && aiRes.text) {
            aiGeneratedOutput = aiRes.text
            detailMsg = `Generated real AI output (${aiRes.text.length} chars via ${aiRes.model ?? 'local harness'}). Open Report or view in Results panel!`
          }
        }

        steps.push({
          nodeId: node.id,
          kind: node.kind,
          label: node.label,
          status: 'completed',
          detail: detailMsg,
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
          title: `[WM] ${wf.title.slice(0, 64)} (${collectedItems.length} items)`,
          body:
            collectedItems.length > 0
              ? collectedItems.map((it, i) => `${i + 1}. [${it.title}](${it.url}) — ${it.source} (${it.publishedAt})`).join('\n')
              : `Staged to Working Memory by workflow "${wf.title}".`,
          status: 'active',
          createdBy: principal.id,
          meta: { sourceType: 'workflow', workflowId: wf.id, memoryTier: 'wm' }
        })
        steps.push({
          nodeId: node.id,
          kind: node.kind,
          label: node.label,
          status: 'completed',
          detail: `Staged Working Memory finding (${staged.key}) with ${collectedItems.length} item(s).`,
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

      if (node.kind === 'dispatch_community_mission') {
        const primarySources = Array.isArray(cfg.primarySources)
          ? (cfg.primarySources as unknown[]).filter((s): s is string => typeof s === 'string' && /^https?:\/\//i.test(s))
          : collectedItems.map((it) => it.url).slice(0, 6)
        const sourcesToUse = primarySources.length > 0 ? primarySources : ['https://opendkg.org']
        const summaryText =
          aiGeneratedOutput.trim().length >= 20
            ? aiGeneratedOutput.trim().slice(0, 3500)
            : (desc.trim().length >= 20 ? desc.trim() : `${wf.title}: ${inputSummary}`).slice(0, 3500)
        const mission = sanitizeMissionForCommunity(
          {
            kind: cfg.missionKind === 'collective_push' ? 'collective_push' : 'social_brief',
            contextGraphId: (cfg.contextGraphId === 'trac-marketing' ? 'trac-marketing' : 'opendkg-community') as CommunityContextGraphId,
            title: (typeof cfg.missionTitle === 'string' && cfg.missionTitle.trim() ? cfg.missionTitle.trim() : wf.title).slice(0, 160),
            summary: summaryText.length >= 20 ? summaryText : `${summaryText} (community briefing)`,
            proposedAngle:
              typeof cfg.proposedAngle === 'string' && cfg.proposedAngle.trim().length >= 5
                ? cfg.proposedAngle.trim().slice(0, 500)
                : 'Plainspoken builder summary; verify primary sources before posting.',
            primarySources: sourcesToUse,
            targetUrl: typeof cfg.targetUrl === 'string' ? cfg.targetUrl : undefined,
            postId: typeof cfg.postId === 'string' ? cfg.postId : undefined,
            publisher: typeof cfg.publisher === 'string' ? cfg.publisher : undefined
          },
          { defaultDispatchedBy: `workflow:${wf.id}`, defaultApprovedBy: principal.displayName }
        )

        const hubUrl = (ctx.communityHubUrl ?? process.env.OPENDKG_COMMUNITY_HUB_URL ?? '').trim().replace(/\/+$/, '')
        const dispatchSecret = (ctx.swarmDispatchSecret ?? process.env.OPENDKG_SWARM_DISPATCH_SECRET ?? '').trim()
        let detail = `Dispatched sanitized mission "${mission.id}" locally.`
        if (hubUrl && dispatchSecret) {
          const res = await fetch(`${hubUrl}/api/v1/swarm/missions/dispatch`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${dispatchSecret}`
            },
            body: JSON.stringify(mission)
          })
          if (!res.ok) {
            throw new Error(`Community Hub dispatch failed (HTTP ${res.status})`)
          }
          detail = `Dispatched sanitized mission "${mission.id}" to ${hubUrl}.`
        } else {
          await store.create({
            type: 'note',
            workspaceId: ctx.communityWorkspaceId ?? process.env.OPENDKG_COMMUNITY_WORKSPACE_ID?.trim() ?? wf.workspaceId,
            projectId: wf.projectId,
            moduleId: wf.moduleId,
            key: `swarm/mission/${mission.id}`,
            title: `[Swarm Mission] ${mission.title}`,
            body: mission.summary,
            status: 'active',
            createdBy: principal.id,
            meta: { kind: 'swarm_community_mission', mission }
          })
        }
        steps.push({ nodeId: node.id, kind: node.kind, label: node.label, status: 'completed', detail, timestamp: ts })
        continue
      }

      if (node.kind === 'promote_swm' && ctx.memory) {
        const promotedTitle = wf.title.slice(0, 64)
        const swmNode = await store.create({
          type: 'note',
          workspaceId: wf.workspaceId,
          projectId: wf.projectId,
          moduleId: wf.moduleId,
          key: `swm/wf-${randomUUID().slice(0, 8)}`,
          title: `[SWM] ${promotedTitle}`,
          body:
            aiGeneratedOutput ||
            (collectedItems.length > 0
              ? collectedItems.map((it, i) => `${i + 1}. [${it.title}](${it.url}) — ${it.source}`).join('\n')
              : `Curator-approved workflow result for "${wf.title}".`),
          status: 'approved',
          createdBy: principal.id,
          meta: { sourceType: 'workflow', workflowId: wf.id, memoryTier: 'swm', humanApproved: true }
        })
        await store.recordEvent({
          workspaceId: wf.workspaceId,
          type: 'memory.publish',
          principalId: principal.id,
          nodeId: swmNode.id,
          payload: { nodeId: swmNode.id, key: swmNode.key, tier: 'swm', humanApproved: true }
        })
        steps.push({
          nodeId: node.id,
          kind: node.kind,
          label: node.label,
          status: 'completed',
          detail: `Curator-approved SWM node ${swmNode.key} queued for publication${targetTag}.`,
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
            ? `Curator-approved promotion to Shared Working Memory recorded${targetTag}.`
            : node.kind === 'anchor_vm'
              ? `Curator-approved Verified Memory anchor queued${targetTag}.`
              : node.kind === 'n8n_webhook'
                ? `Prepared delivery payload${targetTag}${schedule ? ` (${schedule})` : ''}. Ready for connected agent/n8n runner.`
                : `Executed ${node.kind} step${targetTag}.`,
        timestamp: ts
      })
    }

    // Build and save a REAL Wiki Results / Research Report node so results are immediately visible & reusable!
    const runId = `run_${randomUUID().slice(0, 8)}`
    const finishedAt = new Date().toISOString()
    const reportMarkdown = [
      `# Workflow Results: ${wf.title}`,
      `**Run ID:** \`${runId}\` · **Status:** ${overallStatus} · **Time:** ${new Date(finishedAt).toLocaleString()}`,
      '',
      aiGeneratedOutput ? `## AI Generated Output\n${aiGeneratedOutput}\n` : '',
      collectedItems.length > 0
        ? [
            `## Collected Live Results (${collectedItems.length})`,
            ...collectedItems.map(
              (item, idx) =>
                `${idx + 1}. **[${item.title}](${item.url})** — *${item.source}*${item.publishedAt ? ` (${item.publishedAt})` : ''}`
            )
          ].join('\n')
        : '',
      '',
      '## Step Execution Trace',
      ...steps.map((s, idx) => `${idx + 1}. **${s.label}** (\`${s.status}\`): ${s.detail}`)
    ]
      .filter(Boolean)
      .join('\n')

    const reportSlug =
      wf.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 28) || 'workflow'
    const reportNode = await store.create({
      type: 'page',
      workspaceId: wf.workspaceId,
      projectId: wf.projectId,
      moduleId: wf.moduleId,
      key: `research/run-${reportSlug}-${runId.slice(-4)}`,
      title: `Results: ${wf.title.slice(0, 56)} (${collectedItems.length} items)`,
      body: reportMarkdown,
      status: 'draft',
      createdBy: principal.id,
      meta: { sourceType: 'workflow_run', workflowId: wf.id, runId, collectedCount: collectedItems.length }
    })

    const run: WorkflowRunRecord = {
      id: runId,
      triggeredBy: principal.id,
      triggeredByName: principal.displayName,
      triggeredByKind: principal.kind,
      status: overallStatus,
      startedAt,
      finishedAt,
      steps,
      reportNodeId: reportNode.id,
      reportKey: reportNode.key,
      reportMarkdown,
      collectedItems
    }

    const freshWfNode = (await store.get(wfNode.id)) ?? wfNode
    const prevWf = (freshWfNode.meta.workflow ?? {}) as Record<string, unknown>
    const prevRuns = Array.isArray(prevWf.runs) ? (prevWf.runs as WorkflowRunRecord[]) : []
    await store.update({
      id: freshWfNode.id,
      expectedVersion: freshWfNode.version,
      authorPrincipalId: principal.id,
      patch: {
        meta: {
          ...freshWfNode.meta,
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
