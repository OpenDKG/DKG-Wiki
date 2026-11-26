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

  return server
}
