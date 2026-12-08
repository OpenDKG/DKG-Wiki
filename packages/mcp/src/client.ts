// SPDX-License-Identifier: GPL-3.0-or-later
import type { NodeEnvelope, NodeLink, NodeRevision } from '@opendkg/shared'

export class OpenDkgError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'OpenDkgError'
  }
}

export interface ClientOptions {
  baseUrl: string
  token: string
  fetchImpl?: typeof fetch
}

export interface SessionInfo {
  principal: { id: string; kind: string; displayName: string; ownerPrincipalId: string | null }
  memberships: { workspaceId: string; workspaceName: string | null; role: string; moduleId: string | null }[]
}

/**
 * Thin HTTP client for the workspace API. The MCP tools are wrappers around it,
 * so an external agent and a browser exercise exactly the same contract.
 */
export class OpenDkgClient {
  private readonly baseUrl: string
  private readonly token: string
  private readonly fetchImpl: typeof fetch

  constructor(options: ClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '')
    this.token = options.token
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}/api/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        'content-type': 'application/json'
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    })

    if (!response.ok) {
      const problem = (await response.json().catch(() => ({}))) as { code?: string; title?: string }
      throw new OpenDkgError(response.status, problem.code ?? 'http_error', problem.title ?? response.statusText)
    }

    return (await response.json()) as T
  }

  session(): Promise<SessionInfo> {
    return this.request<SessionInfo>('GET', '/session')
  }

  search(workspaceId: string, q: string, limit = 20): Promise<{ items: NodeEnvelope[] }> {
    return this.request('GET', `/search?workspaceId=${encodeURIComponent(workspaceId)}&q=${encodeURIComponent(q)}&limit=${limit}`)
  }

  getNode(id: string): Promise<NodeEnvelope> {
    return this.request('GET', `/nodes/${encodeURIComponent(id)}`)
  }

  listNotes(
    workspaceId: string,
    opts: { sourceType?: string; moduleId?: string; q?: string; tag?: string; limit?: number } = {}
  ): Promise<{ items: NodeEnvelope[] }> {
    const params = new URLSearchParams({ workspaceId })
    if (opts.sourceType) params.set('sourceType', opts.sourceType)
    if (opts.moduleId) params.set('moduleId', opts.moduleId)
    if (opts.q) params.set('q', opts.q)
    if (opts.tag) params.set('tag', opts.tag)
    if (opts.limit) params.set('limit', String(opts.limit))
    return this.request('GET', `/notes?${params.toString()}`)
  }

  createNode(input: {
    workspaceId: string
    projectId: string
    moduleId?: string | null
    type: string
    key: string
    title: string
    body?: string
    status?: string
    meta?: Record<string, unknown>
  }): Promise<NodeEnvelope> {
    return this.request('POST', '/nodes', {
      moduleId: input.moduleId ?? null,
      body: input.body ?? '',
      status: input.status ?? 'draft',
      meta: input.meta ?? {},
      ...input
    })
  }

  async updateNode(
    id: string,
    expectedVersion: number,
    patch: {
      title?: string
      body?: string
      status?: string
      moduleId?: string | null
      meta?: Record<string, unknown>
    }
  ): Promise<NodeEnvelope> {
    const response = await this.fetchImpl(`${this.baseUrl}/api/v1/nodes/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${this.token}`,
        'content-type': 'application/json',
        'if-match': `"${expectedVersion}"`
      },
      body: JSON.stringify(patch)
    })
    if (!response.ok) {
      const problem = (await response.json().catch(() => ({}))) as { code?: string; title?: string }
      throw new OpenDkgError(response.status, problem.code ?? 'http_error', problem.title ?? response.statusText)
    }
    return (await response.json()) as NodeEnvelope
  }

  listTasks(workspaceId: string, status?: string): Promise<{ items: NodeEnvelope[] }> {
    const query = status ? `&status=${encodeURIComponent(status)}` : ''
    return this.request('GET', `/tasks?workspaceId=${encodeURIComponent(workspaceId)}${query}`)
  }

  claimTask(id: string): Promise<NodeEnvelope> {
    return this.request('POST', `/tasks/${encodeURIComponent(id)}/claim`, {})
  }

  transitionTask(id: string, to: string, reason?: string): Promise<NodeEnvelope> {
    return this.request('POST', `/tasks/${encodeURIComponent(id)}/transition`, { to, reason })
  }

  delegateTask(
    taskId: string,
    input: {
      title: string
      acceptanceCriteria?: string[]
      assignee?: string | null
      delegatedCapabilities?: string[]
    }
  ): Promise<NodeEnvelope> {
    return this.request('POST', `/tasks/${encodeURIComponent(taskId)}/delegate`, input)
  }

  heartbeatAgent(
    agentId: string,
    input: {
      status?: 'online' | 'idle' | 'offline'
      currentTaskId?: string | null
      note?: string | null
    } = {}
  ): Promise<{
    agentId: string
    presence: 'online' | 'idle' | 'offline'
    lastHeartbeatAt: string
    currentTaskId: string | null
    note: string | null
  }> {
    return this.request('POST', `/agents/${encodeURIComponent(agentId)}/heartbeat`, input)
  }

  sendHandoff(input: {
    workspaceId: string
    projectId: string
    moduleId?: string
    toPrincipalId: string
    summary: string
    blockers?: string[]
    nextSteps?: string[]
    taskId?: string
    artifacts?: string[]
  }): Promise<NodeEnvelope> {
    return this.request('POST', '/handoffs', input)
  }

  ackHandoff(id: string): Promise<NodeEnvelope> {
    return this.request('POST', `/handoffs/${encodeURIComponent(id)}/ack`, {})
  }

  postChat(nodeId: string, body: string): Promise<NodeEnvelope> {
    return this.request('POST', `/nodes/${encodeURIComponent(nodeId)}/chat`, { body })
  }

  link(fromNodeId: string, toNodeId: string, relation: string): Promise<NodeLink> {
    return this.request('POST', `/nodes/${encodeURIComponent(fromNodeId)}/links`, { toNodeId, relation })
  }

  revisions(nodeId: string): Promise<{ items: NodeRevision[] }> {
    return this.request('GET', `/nodes/${encodeURIComponent(nodeId)}/revisions`)
  }

  listWhiteboards(workspaceId: string, moduleId?: string) {
    const q = new URLSearchParams({ workspaceId })
    if (moduleId) q.set('moduleId', moduleId)
    return this.request('GET', `/whiteboards?${q.toString()}`)
  }

  readWhiteboardElements(whiteboardId: string) {
    return this.request('GET', `/whiteboards/${encodeURIComponent(whiteboardId)}/elements`)
  }

  addWhiteboardElements(
    whiteboardId: string,
    elements: Array<{
      kind: string
      x?: number
      y?: number
      w?: number
      h?: number
      text?: string
      fill?: string
      stroke?: string
      fromElementId?: string
      toElementId?: string
    }>
  ) {
    return this.request('POST', `/whiteboards/${encodeURIComponent(whiteboardId)}/elements`, { elements })
  }

  updateWhiteboardElement(
    whiteboardId: string,
    elementId: string,
    patch: { text?: string; x?: number; y?: number; w?: number; h?: number; fill?: string; stroke?: string }
  ) {
    return this.request(
      'PATCH',
      `/whiteboards/${encodeURIComponent(whiteboardId)}/elements/${encodeURIComponent(elementId)}`,
      patch
    )
  }

  pushToSidekick(input: {
    workspaceId?: string
    nodeId?: string
    mode?: 'note' | 'sticky' | 'plan' | 'reminder' | 'handoff'
    title?: string
    body?: string
    dueAt?: string
    tags?: string[]
  }) {
    return this.request('POST', '/sidekick/push', input)
  }

  listWorkflows(workspaceId: string) {
    return this.request('GET', `/workflows?workspaceId=${encodeURIComponent(workspaceId)}`)
  }

  createWorkflow(input: {
    workspaceId: string
    projectId: string
    moduleId?: string | null
    title: string
    description?: string
    nodes: Array<{ id: string; kind: string; label: string; x: number; y: number }>
    edges: Array<{ id: string; source: string; target: string }>
  }) {
    return this.request('POST', '/workflows', input)
  }

  runWorkflow(workflowId: string, input?: { input?: string }) {
    return this.request('POST', `/workflows/${encodeURIComponent(workflowId)}/run`, input ?? {})
  }

  listGroups(workspaceId: string) {
    return this.request('GET', `/groups?workspaceId=${encodeURIComponent(workspaceId)}`)
  }

  postGroupMessage(groupId: string, source: 'workspace' | 'sidekick', body: string) {
    return this.request(
      'POST',
      `/groups/${encodeURIComponent(groupId)}/messages?source=${encodeURIComponent(source)}`,
      { source, body }
    )
  }

  getGithubRepoPath(repo: string, path = '', ref = '') {
    const q = new URLSearchParams({ repo })
    if (path) q.set('path', path)
    if (ref) q.set('ref', ref)
    return this.request('GET', `/github/files?${q.toString()}`)
  }

  pushGithubFile(input: {
    workspaceId?: string
    repo: string
    path: string
    branch?: string
    sha?: string
    message: string
    content: string
  }) {
    return this.request('POST', '/github/files/push', input)
  }

  chiefDispatch(input: {
    workspaceId: string
    projectId: string
    moduleId?: string | null
    goal: string
  }) {
    return this.request('POST', '/workflows/chief-dispatch', input)
  }
}
