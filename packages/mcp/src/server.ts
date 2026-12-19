// SPDX-License-Identifier: GPL-3.0-or-later
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { OpenDkgClient, OpenDkgError } from './client.js'

const asText = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }]
})

const asError = (error: unknown) => ({
  isError: true,
  content: [
    {
      type: 'text' as const,
      text:
        error instanceof OpenDkgError
          ? `${error.status} ${error.code}: ${error.message}`
          : error instanceof Error
            ? error.message
            : String(error)
    }
  ]
})

async function guard<T>(work: () => Promise<T>) {
  try {
    return asText(await work())
  } catch (error) {
    return asError(error)
  }
}

/**
 * MCP is the integration surface, not the state machine: every tool is a thin
 * call into the same HTTP API the browser uses, so authorization, audit and
 * optimistic concurrency behave identically for an external agent.
 */
export function createMcpServer(client: OpenDkgClient, version = '0.0.0'): McpServer {
  const server = new McpServer({ name: 'opendkg-workspace', version })

  server.registerTool(
    'workspace_context',
    {
      description: 'Current principal, its memberships and effective roles. Call this first.',
      inputSchema: {}
    },
    () => guard(() => client.session())
  )

  server.registerTool(
    'node_search',
    {
      description: 'Keyword search across pages, tasks and notes inside one workspace.',
      inputSchema: {
        workspaceId: z.string(),
        q: z.string(),
        limit: z.number().int().min(1).max(50).optional()
      }
    },
    (args) => guard(() => client.search(args.workspaceId, args.q, args.limit))
  )

  server.registerTool(
    'node_get',
    {
      description: 'Read one node, including its body and current version.',
      inputSchema: { id: z.string() }
    },
    (args) => guard(() => client.getNode(args.id))
  )

  server.registerTool(
    'notes_list',
    {
      description:
        'List notes in a workspace, including incoming DKG Sidekick captures (pass sourceType: "dkg-mini") for triage and organization.',
      inputSchema: {
        workspaceId: z.string(),
        sourceType: z.string().optional(),
        moduleId: z.string().optional(),
        q: z.string().optional(),
        tag: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional()
      }
    },
    ({ workspaceId, ...opts }) => guard(() => client.listNotes(workspaceId, opts))
  )

  server.registerTool(
    'node_create',
    {
      description:
        'Create a structured note, draft wiki page, decision, or task to organize workspace knowledge (agents cannot directly publish protected pages/decisions).',
      inputSchema: {
        workspaceId: z.string(),
        projectId: z.string(),
        moduleId: z.string().nullable().optional(),
        type: z.enum(['note', 'page', 'task', 'decision']),
        key: z.string(),
        title: z.string(),
        body: z.string().optional(),
        status: z.string().optional(),
        meta: z.record(z.string(), z.unknown()).optional()
      }
    },
    (args) => guard(() => client.createNode(args))
  )

  server.registerTool(
    'node_update',
    {
      description:
        'Update a node title, body, tags/meta, status, or moduleId to sort and organize incoming notes and workspace pages.',
      inputSchema: {
        id: z.string(),
        expectedVersion: z.number().int().min(1),
        title: z.string().optional(),
        body: z.string().optional(),
        status: z.string().optional(),
        moduleId: z.string().nullable().optional(),
        meta: z.record(z.string(), z.unknown()).optional()
      }
    },
    ({ id, expectedVersion, ...patch }) => guard(() => client.updateNode(id, expectedVersion, patch))
  )

  server.registerTool(
    'link_create',
    {
      description:
        'Create a directed knowledge graph edge between two nodes (e.g. references, cites, implements, produced, parent).',
      inputSchema: {
        fromNodeId: z.string(),
        toNodeId: z.string(),
        relation: z.enum([
          'references',
          'cites',
          'implements',
          'blocks',
          'attached_to',
          'produced',
          'mentions',
          'parent'
        ])
      }
    },
    (args) => guard(() => client.link(args.fromNodeId, args.toNodeId, args.relation))
  )

  server.registerTool(
    'task_list',
    {
      description: 'Open tasks in a workspace, optionally filtered by status.',
      inputSchema: { workspaceId: z.string(), status: z.string().optional() }
    },
    (args) => guard(() => client.listTasks(args.workspaceId, args.status))
  )

  server.registerTool(
    'task_claim',
    {
      description: 'Claim a task under a lease and move it to in_progress.',
      inputSchema: { id: z.string() }
    },
    (args) => guard(() => client.claimTask(args.id))
  )

  server.registerTool(
    'task_transition',
    {
      description: 'Move a task through its guarded state machine.',
      inputSchema: {
        id: z.string(),
        to: z.enum([
          'backlog',
          'assigned',
          'in_progress',
          'needs_assistance',
          'awaiting_review',
          'done',
          'blocked'
        ]),
        reason: z.string().optional()
      }
    },
    (args) => guard(() => client.transitionTask(args.id, args.to, args.reason))
  )

  server.registerTool(
    'handoff_send',
    {
      description: 'Send a structured handoff: summary plus blockers or next steps.',
      inputSchema: {
        workspaceId: z.string(),
        projectId: z.string(),
        moduleId: z.string().optional(),
        toPrincipalId: z.string(),
        summary: z.string(),
        blockers: z.array(z.string()).optional(),
        nextSteps: z.array(z.string()).optional(),
        taskId: z.string().optional(),
        artifacts: z.array(z.string()).optional()
      }
    },
    (args) => guard(() => client.sendHandoff(args))
  )

  server.registerTool(
    'handoff_ack',
    {
      description: 'Acknowledge a handoff addressed to the calling principal.',
      inputSchema: { id: z.string() }
    },
    (args) => guard(() => client.ackHandoff(args.id))
  )

  server.registerTool(
    'chat_post',
    {
      description: 'Post a message in the contextual chat of one node.',
      inputSchema: { nodeId: z.string(), body: z.string() }
    },
    (args) => guard(() => client.postChat(args.nodeId, args.body))
  )

  server.registerTool(
    'task_delegate',
    {
      description: 'Delegate a sub-task under an existing parent task with zero privilege escalation.',
      inputSchema: {
        taskId: z.string(),
        title: z.string(),
        acceptanceCriteria: z.array(z.string()).optional(),
        assignee: z.string().nullable().optional(),
        delegatedCapabilities: z.array(z.string()).optional()
      }
    },
    ({ taskId, ...input }) => guard(() => client.delegateTask(taskId, input))
  )

  server.registerTool(
    'agent_heartbeat',
    {
      description: 'Record an agent liveness heartbeat with optional presence status, current task, and note.',
      inputSchema: {
        agentId: z.string(),
        status: z.enum(['online', 'idle', 'offline']).optional(),
        currentTaskId: z.string().nullable().optional(),
        note: z.string().nullable().optional()
      }
    },
    ({ agentId, ...input }) => guard(() => client.heartbeatAgent(agentId, input))
  )

  server.registerTool(
    'whiteboard_list',
    {
      description: 'List collaborative whiteboards in a workspace so the agent can read or contribute to a board.',
      inputSchema: {
        workspaceId: z.string(),
        moduleId: z.string().optional()
      }
    },
    (args) => guard(() => client.listWhiteboards(args.workspaceId, args.moduleId))
  )

  server.registerTool(
    'whiteboard_read',
    {
      description: 'Read all elements, smart cards, and human/agent attribution history on a whiteboard.',
      inputSchema: {
        whiteboardId: z.string()
      }
    },
    (args) => guard(() => client.readWhiteboardElements(args.whiteboardId))
  )

  server.registerTool(
    'whiteboard_add_elements',
    {
      description:
        'Add stickies, shapes, frames, or connectors to a whiteboard. Automatically records the calling agent as author and broadcasts live to humans.',
      inputSchema: {
        whiteboardId: z.string(),
        elements: z
          .array(
            z.object({
              kind: z.enum(['sticky', 'text', 'rect', 'ellipse', 'diamond', 'connector', 'frame']),
              x: z.number().optional(),
              y: z.number().optional(),
              w: z.number().optional(),
              h: z.number().optional(),
              text: z.string().optional(),
              fill: z.string().optional(),
              stroke: z.string().optional(),
              fromElementId: z.string().optional(),
              toElementId: z.string().optional()
            })
          )
          .min(1)
          .max(50)
      }
    },
    (args) => guard(() => client.addWhiteboardElements(args.whiteboardId, args.elements))
  )

  server.registerTool(
    'whiteboard_update_element',
    {
      description: 'Update text, position, size, or colors on an existing whiteboard element with author attribution.',
      inputSchema: {
        whiteboardId: z.string(),
        elementId: z.string(),
        text: z.string().optional(),
        x: z.number().optional(),
        y: z.number().optional(),
        w: z.number().optional(),
        h: z.number().optional(),
        fill: z.string().optional(),
        stroke: z.string().optional()
      }
    },
    ({ whiteboardId, elementId, ...patch }) =>
      guard(() => client.updateWhiteboardElement(whiteboardId, elementId, patch))
  )

  server.registerTool(
    'sidekick_push',
    {
      description:
        'Send a concise note, sticky, plan, scheduled reminder (with dueAt), or handoff from OpenDKG Workspace directly to the user’s floating DKG Sidekick desktop companion (auto-compacted for speed).',
      inputSchema: {
        workspaceId: z.string().optional(),
        nodeId: z.string().optional(),
        mode: z.enum(['note', 'sticky', 'plan', 'reminder', 'handoff']).optional(),
        title: z.string().optional(),
        body: z.string().optional(),
        dueAt: z.string().optional(),
        tags: z.array(z.string()).optional()
      }
    },
    (args) => guard(() => client.pushToSidekick(args))
  )

  server.registerTool(
    'workflow_list',
    {
      description: 'List visual agent workflows (WM -> Curator Gate -> SWM / Verified Memory) in a workspace.',
      inputSchema: { workspaceId: z.string() }
    },
    (args) => guard(() => client.listWorkflows(args.workspaceId))
  )

  server.registerTool(
    'workflow_create',
    {
      description:
        'Create a visual project workflow (triggers, AI triage, WM staging, Human Curator Gate, SWM/VM, tasks) for humans and agents.',
      inputSchema: {
        workspaceId: z.string(),
        projectId: z.string(),
        moduleId: z.string().nullable().optional(),
        title: z.string(),
        description: z.string().optional(),
        nodes: z.array(
          z.object({
            id: z.string(),
            kind: z.enum([
              'trigger_sidekick',
              'trigger_webhook',
              'trigger_manual',
              'agent_triage',
              'stage_wm',
              'human_gate',
              'promote_swm',
              'anchor_vm',
              'create_task',
              'pin_whiteboard',
              'n8n_webhook',
              'dispatch_community_mission'
            ]),
            label: z.string(),
            x: z.number(),
            y: z.number()
          })
        ),
        edges: z.array(z.object({ id: z.string(), source: z.string(), target: z.string() }))
      }
    },
    (args) => guard(() => client.createWorkflow(args))
  )

  server.registerTool(
    'workflow_run',
    {
      description:
        'Execute a workspace workflow. Automatically pauses at Human Curator Gate before SWM/VM promotion and creates an Inbox approval item.',
      inputSchema: {
        workflowId: z.string(),
        input: z.string().optional()
      }
    },
    ({ workflowId, input }) => guard(() => client.runWorkflow(workflowId, { input }))
  )

  server.registerTool(
    'group_list',
    {
      description: 'List Workspace channels and live bridged DKG Sidekick E2EE groups for team & agent collaboration.',
      inputSchema: { workspaceId: z.string() }
    },
    (args) => guard(() => client.listGroups(args.workspaceId))
  )

  server.registerTool(
    'group_post',
    {
      description: 'Post a message, research update, or plan summary into a Workspace or Sidekick Group.',
      inputSchema: {
        groupId: z.string(),
        source: z.enum(['workspace', 'sidekick']).default('workspace'),
        body: z.string()
      }
    },
    (args) => guard(() => client.postGroupMessage(args.groupId, args.source, args.body))
  )

  server.registerTool(
    'research_stage',
    {
      description:
        'Stage structured research findings with scored candidate options (pros, cons, score, recommended) as a proposed decision/plan so humans and agents can pick the smartest option to include.',
      inputSchema: {
        workspaceId: z.string(),
        projectId: z.string(),
        moduleId: z.string().nullable().optional(),
        topic: z.string(),
        summary: z.string(),
        sources: z.array(z.string()).optional(),
        options: z
          .array(
            z.object({
              title: z.string(),
              score: z.number().min(0).max(10),
              pros: z.array(z.string()).optional(),
              cons: z.array(z.string()).optional(),
              recommended: z.boolean().optional()
            })
          )
          .min(1)
      }
    },
    (args) =>
      guard(() => {
        const sorted = [...args.options].sort((a, b) => b.score - a.score)
        const best = sorted.find((o) => o.recommended) ?? sorted[0]!
        const slug =
          args.topic
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '')
            .slice(0, 36) || 'research'
        const md = [
          `# Research: ${args.topic}`,
          '',
          args.summary,
          '',
          `## Recommended Option: **${best.title}** (Score: ${best.score}/10)`,
          '',
          '## Candidate Comparison',
          ...sorted.map((opt, i) =>
            [
              `### ${i + 1}. ${opt.title} — ${opt.score}/10${opt.recommended ? ' ⭐ Recommended' : ''}`,
              opt.pros?.length ? `- **Pros:** ${opt.pros.join('; ')}` : '',
              opt.cons?.length ? `- **Cons:** ${opt.cons.join('; ')}` : ''
            ]
              .filter(Boolean)
              .join('\n')
          ),
          args.sources?.length ? `\n## Sources\n${args.sources.map((s) => `- ${s}`).join('\n')}` : ''
        ]
          .filter(Boolean)
          .join('\n')

        return client.createNode({
          workspaceId: args.workspaceId,
          projectId: args.projectId,
          moduleId: args.moduleId ?? null,
          type: 'decision',
          key: `research/${slug}-${Date.now().toString(36).slice(-4)}`,
          title: `Research: ${args.topic}`,
          body: md,
          status: 'proposed',
          meta: {
            kind: 'research_ranking',
            recommendedOption: best.title,
            researchOptions: sorted,
            sources: args.sources ?? []
          }
        })
      })
  )

  server.registerTool(
    'github_list_files',
    {
      description: 'List files and directories in a GitHub repository path so the agent can discover documents to read or analyze.',
      inputSchema: {
        repo: z.string(),
        path: z.string().optional(),
        ref: z.string().optional()
      }
    },
    (args) => guard(() => client.getGithubRepoPath(args.repo, args.path ?? '', args.ref ?? ''))
  )

  server.registerTool(
    'github_read_file',
    {
      description: 'Read a document or source file directly from a GitHub repository for analysis, summarization, or drafting Wiki edits.',
      inputSchema: {
        repo: z.string(),
        path: z.string(),
        ref: z.string().optional()
      }
    },
    (args) => guard(() => client.getGithubRepoPath(args.repo, args.path, args.ref ?? ''))
  )

  server.registerTool(
    'github_push_file',
    {
      description:
        'Push a file commit or open a Pull Request to GitHub under the user’s authenticated account (respects Agent GitHub Mode: read_stage blocks, branch_pr opens a PR, direct_push commits directly).',
      inputSchema: {
        workspaceId: z.string().optional(),
        repo: z.string(),
        path: z.string(),
        branch: z.string().optional(),
        sha: z.string().optional(),
        message: z.string(),
        content: z.string()
      }
    },
    (args) => guard(() => client.pushGithubFile(args))
  )

  server.registerTool(
    'chief_dispatch',
    {
      description:
        'Hand a high-level project goal to Chief Auto-Dispatcher: automatically creates ranked Research, a visual WM -> Curator Gate -> SWM Workflow, Kanban Tasks, and dispatches Handoffs to available AI agents.',
      inputSchema: {
        workspaceId: z.string(),
        projectId: z.string(),
        moduleId: z.string().nullable().optional(),
        goal: z.string()
      }
    },
    (args) => guard(() => client.chiefDispatch(args))
  )

  return server
}
