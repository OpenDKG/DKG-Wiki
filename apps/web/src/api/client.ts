// SPDX-License-Identifier: GPL-3.0-or-later
import type {
  AgentRow,
  AnnotationItem,
  ArchiveManifestInfo,
  BacklinkItem,
  DocumentDetailResponse,
  DocumentExtractionRow,
  DocumentPreviewResponse,
  DocumentRow,
  DocumentSearchHit,
  DocumentVersionRow,
  EnrichedNoteItem,
  GithubAssignAgentResult,
  GithubCaptureDecisionResult,
  GithubObjectDetailsEnvelope,
  GithubObjectRow,
  GithubReconcileResult,
  GithubReconcilerStatus,
  GithubRepositoryRow,
  GithubWebhookSimulateResult,
  GithubWebhookStatus,
  GraphComputerExecutionRecord,
  GraphComputerProgramInfo,
  HeatmapCell,
  LedgerEventRow,
  LedgerVerifyResult,
  LinkRelation,
  MemberRow,
  MemoryRehydrateResult,
  ModuleRow,
  ModuleSubscriptionRow,
  ModuleSummaryRow,
  NodeEnvelope,
  NodeLink,
  NodeRevision,
  NodeType,
  NotebookChunkRow,
  NotebookCitation,
  NotebookDetailResponse,
  NotebookMessageRow,
  NotebookNoteRow,
  NotebookRow,
  NotebookSourceRow,
  NoteSortMode,
  ProblemDetail,
  ProjectRow,
  ProjectionIngestResponse,
  ProposalRow,
  ProvenanceInfo,
  PublicationBoundaryDecision,
  PublicationBoundaryPolicy,
  PublicInvitationRow,
  RadarEntry,
  ResolvedWhiteboardCard,
  RevisionVerificationReport,
  Role,
  RollbackGroupResponse,
  RollbackGroupTarget,
  SessionInfo,
  SmartCardLabel,
  StructuredNoteMeta,
  StudioArtifactKind,
  SynthesisMode,
  AiEndpointClass,
  AiSettingsResponse,
  LlmEgressPolicy,
  TreeNode,
  VerificationStatus,
  WasmKernelMetadata,
  WhiteboardDetailResponse,
  WhiteboardExportFormat,
  WhiteboardExportResponse,
  WhiteboardRow,
  WhiteboardSnapshotRow,
  WorkspaceAnalytics,
  WorkspaceGraphQuery,
  WorkspaceGraphResponse,
  WorkspaceProgramVerifyResponse,
  WorkspaceRow
} from './types'

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly title: string
  readonly detail?: string

  constructor(problem: ProblemDetail) {
    super(problem.detail ?? problem.title)
    this.name = 'ApiError'
    this.status = problem.status
    this.code = problem.code ?? 'api_error'
    this.title = problem.title
    this.detail = problem.detail
  }

  /** Errors are sentences: what failed, what is unchanged, and next step (08 §6). */
  toSentence(): string {
    if (this.status === 401) {
      return 'Your session token was not accepted. Nothing changed. Sign in with a valid token.'
    }
    if (this.status === 403 && this.code === 'human_approval_required') {
      return `${this.title}. The published item was left unchanged. Submit a proposal or ask a human teammate to approve.`
    }
    if (this.status === 403) {
      return `Permission denied (${this.title}). Nothing changed. Switch scope or ask a workspace admin for access.`
    }
    if (this.status === 409) {
      return `${this.title}. Your local view may be out of date; reload the item and retry.`
    }
    return `${this.title}${this.detail ? `: ${this.detail}` : ''}. No changes were saved; check your inputs and try again.`
  }
}

export function formatErrorSentence(error: unknown): string {
  if (error instanceof ApiError) return error.toSentence()
  if (error instanceof Error) return `${error.message}. Nothing was saved; check your connection and try again.`
  return 'Request failed. Nothing was saved; please try again.'
}

export class ApiClient {
  private readonly token: string
  private readonly baseUrl: string

  constructor(token: string, baseUrl = '') {
    this.token = token
    this.baseUrl = baseUrl
  }

  getToken(): string {
    return this.token
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers)
    headers.set('authorization', `Bearer ${this.token}`)
    const isFormData = typeof FormData !== 'undefined' && init.body instanceof FormData
    if (init.body !== undefined && !isFormData && !headers.has('content-type')) {
      headers.set('content-type', 'application/json')
    }
    const response = await fetch(`${this.baseUrl}${path}`, { ...init, headers })
    if (!response.ok) {
      let problem: ProblemDetail = { title: response.statusText || 'Request failed', status: response.status }
      try {
        const parsed = (await response.json()) as Partial<ProblemDetail>
        problem = {
          title: parsed.title ?? problem.title,
          status: parsed.status ?? response.status,
          code: parsed.code,
          detail: parsed.detail
        }
      } catch {
        // non-JSON error body
      }
      throw new ApiError(problem)
    }
    return (await response.json()) as T
  }

  session(): Promise<SessionInfo> {
    return this.request('/api/v1/session')
  }

  listWorkspaces(): Promise<{ items: WorkspaceRow[] }> {
    return this.request('/api/v1/workspaces')
  }

  createWorkspace(input: {
    name: string
    visibility: 'private' | 'public'
    description?: string
  }): Promise<WorkspaceRow> {
    return this.request('/api/v1/workspaces', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  updateWorkspace(
    workspaceId: string,
    input: { name?: string; visibility?: 'private' | 'public'; description?: string }
  ): Promise<WorkspaceRow> {
    return this.request(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}`, {
      method: 'PATCH',
      body: JSON.stringify(input)
    })
  }

  joinWorkspace(workspaceId: string): Promise<{ ok: boolean; workspaceId: string; role: string }> {
    return this.request(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/join`, {
      method: 'POST',
      body: JSON.stringify({})
    })
  }

  pingPresence(workspaceId: string): Promise<{ workspaceId: string; onlineCount: number; items: MemberRow[] }> {
    return this.request('/api/v1/presence/ping', {
      method: 'POST',
      body: JSON.stringify({ workspaceId })
    })
  }

  listProjects(workspaceId: string): Promise<{ items: ProjectRow[] }> {
    return this.request(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/projects`)
  }

  createProject(workspaceId: string, input: { slug: string; name: string }): Promise<ProjectRow> {
    return this.request(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/projects`, {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  listModules(projectId: string): Promise<{ items: ModuleRow[] }> {
    return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/modules`)
  }

  createModule(projectId: string, input: { slug: string; name: string }): Promise<ModuleRow> {
    return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/modules`, {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  getRadar(workspaceId: string): Promise<{ items: RadarEntry[]; subscriptions?: ModuleSubscriptionRow[] }> {
    return this.request(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/radar`)
  }

  updateModuleSummary(
    moduleId: string,
    input:
      | string
      | {
          summary: string
          completedInterfaces?: string[]
          activeBlockers?: string[]
          specChanges?: string[]
        }
  ): Promise<ModuleSummaryRow & { notificationsSent?: number }> {
    const payload = typeof input === 'string' ? { summary: input } : input
    return this.request(`/api/v1/modules/${encodeURIComponent(moduleId)}/summary`, {
      method: 'PUT',
      body: JSON.stringify(payload)
    })
  }

  listSubscriptions(workspaceId: string): Promise<{ items: ModuleSubscriptionRow[] }> {
    return this.request(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/subscriptions`)
  }

  subscribeModule(upstreamModuleId: string, downstreamModuleId: string): Promise<ModuleSubscriptionRow> {
    return this.request(`/api/v1/modules/${encodeURIComponent(upstreamModuleId)}/subscriptions`, {
      method: 'POST',
      body: JSON.stringify({ downstreamModuleId })
    })
  }

  unsubscribeModule(upstreamModuleId: string, downstreamModuleId: string): Promise<{ removed: boolean }> {
    return this.request(
      `/api/v1/modules/${encodeURIComponent(upstreamModuleId)}/subscriptions/${encodeURIComponent(downstreamModuleId)}`,
      { method: 'DELETE' }
    )
  }

  listInvitations(workspaceId: string): Promise<{ items: PublicInvitationRow[] }> {
    return this.request(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/invitations`)
  }

  revokeInvitation(workspaceId: string, invitationId: string): Promise<{ revoked: boolean }> {
    return this.request(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/invitations/${encodeURIComponent(invitationId)}`,
      { method: 'DELETE' }
    )
  }

  listMembers(workspaceId: string): Promise<{ items: MemberRow[] }> {
    return this.request(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/members`)
  }

  addMember(
    workspaceId: string,
    input: { principalId: string; role: Role; moduleId?: string | null }
  ): Promise<MemberRow> {
    return this.request(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/members`, {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  updateProfile(displayName: string): Promise<{ ok: boolean; id: string; displayName: string }> {
    return this.request('/api/v1/profile', {
      method: 'PATCH',
      body: JSON.stringify({ displayName })
    })
  }

  updateMemberRole(workspaceId: string, membershipId: string, role: Role): Promise<{ ok: boolean; membershipId: string; role: Role }> {
    return this.request(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(membershipId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ role })
      }
    )
  }

  removeMember(workspaceId: string, membershipId: string): Promise<{ removed: boolean }> {
    return this.request(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(membershipId)}`,
      { method: 'DELETE' }
    )
  }

  createInvitation(
    workspaceId: string,
    input: { role: Role; moduleId?: string | null; label?: string; expiresInHours?: number }
  ): Promise<{ id: string; token: string; role: Role; moduleId: string | null; expiresAt: string }> {
    return this.request(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/invitations`, {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  acceptInvitation(token: string): Promise<{ workspace: WorkspaceRow | null; role: Role; moduleId: string | null }> {
    return this.request('/api/v1/invitations/accept', {
      method: 'POST',
      body: JSON.stringify({ token })
    })
  }

  search(workspaceId: string, q: string, moduleId?: string | null, limit = 20): Promise<{ items: NodeEnvelope[] }> {
    const params = new URLSearchParams({ workspaceId, q, limit: String(limit) })
    if (moduleId) params.set('moduleId', moduleId)
    return this.request(`/api/v1/search?${params.toString()}`)
  }

  listNodes(
    workspaceId: string,
    opts: { type?: NodeType; moduleId?: string | null; limit?: number } = {}
  ): Promise<{ items: NodeEnvelope[] }> {
    const params = new URLSearchParams({ workspaceId, limit: String(opts.limit ?? 100) })
    if (opts.type) params.set('type', opts.type)
    if (opts.moduleId) params.set('moduleId', opts.moduleId)
    return this.request(`/api/v1/nodes?${params.toString()}`)
  }

  getNode(id: string): Promise<NodeEnvelope> {
    return this.request(`/api/v1/nodes/${encodeURIComponent(id)}`)
  }

  createNode(input: {
    type: NodeType
    workspaceId: string
    projectId: string
    moduleId?: string | null
    key: string
    title?: string
    body?: string
    status: string
    meta?: Record<string, unknown>
  }): Promise<NodeEnvelope> {
    return this.request('/api/v1/nodes', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  updateNode(
    id: string,
    version: number,
    patch: { key?: string; title?: string; body?: string; status?: string; meta?: Record<string, unknown> }
  ): Promise<NodeEnvelope> {
    return this.request(`/api/v1/nodes/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'if-match': `"${version}"` },
      body: JSON.stringify(patch)
    })
  }

  deleteNode(id: string, version: number): Promise<NodeEnvelope> {
    return this.request(`/api/v1/nodes/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { 'if-match': `"${version}"` }
    })
  }

  getLinks(nodeId: string): Promise<{ outgoing: NodeLink[]; incoming: NodeLink[] }> {
    return this.request(`/api/v1/nodes/${encodeURIComponent(nodeId)}/links`)
  }

  createLink(fromNodeId: string, toNodeId: string, relation: LinkRelation): Promise<NodeLink> {
    return this.request(`/api/v1/nodes/${encodeURIComponent(fromNodeId)}/links`, {
      method: 'POST',
      body: JSON.stringify({ toNodeId, relation })
    })
  }

  getRevisions(nodeId: string): Promise<{ items: NodeRevision[] }> {
    return this.request(`/api/v1/nodes/${encodeURIComponent(nodeId)}/revisions`)
  }

  getProvenance(nodeId: string): Promise<ProvenanceInfo> {
    return this.request(`/api/v1/nodes/${encodeURIComponent(nodeId)}/provenance`)
  }

  publishNodeToArchive(nodeId: string): Promise<{ manifest: ArchiveManifestInfo; node: NodeEnvelope }> {
    return this.request(`/api/v1/nodes/${encodeURIComponent(nodeId)}/publish`, {
      method: 'POST',
      body: JSON.stringify({})
    })
  }

  rehydrateMemory(revisionId: string): Promise<MemoryRehydrateResult> {
    return this.request('/api/v1/memory/rehydrate', {
      method: 'POST',
      body: JSON.stringify({ revisionId })
    })
  }

  getBacklinks(nodeId: string): Promise<{ items: BacklinkItem[] }> {
    return this.request(`/api/v1/nodes/${encodeURIComponent(nodeId)}/backlinks`)
  }

  listProposals(nodeId: string, status?: ProposalRow['status']): Promise<{ items: ProposalRow[] }> {
    const query = status ? `?status=${encodeURIComponent(status)}` : ''
    return this.request(`/api/v1/nodes/${encodeURIComponent(nodeId)}/proposals${query}`)
  }

  createProposal(nodeId: string, body: string, summary?: string): Promise<ProposalRow> {
    return this.request(`/api/v1/nodes/${encodeURIComponent(nodeId)}/proposals`, {
      method: 'POST',
      body: JSON.stringify({ body, summary })
    })
  }

  acceptProposal(proposalId: string, note?: string): Promise<{ node: NodeEnvelope; proposal: ProposalRow }> {
    return this.request(`/api/v1/proposals/${encodeURIComponent(proposalId)}/accept`, {
      method: 'POST',
      body: JSON.stringify({ note })
    })
  }

  rejectProposal(proposalId: string, note?: string): Promise<ProposalRow> {
    return this.request(`/api/v1/proposals/${encodeURIComponent(proposalId)}/reject`, {
      method: 'POST',
      body: JSON.stringify({ note })
    })
  }

  listChat(nodeId: string): Promise<{ items: NodeEnvelope[] }> {
    return this.request(`/api/v1/nodes/${encodeURIComponent(nodeId)}/chat`)
  }

  sendChat(nodeId: string, body: string): Promise<NodeEnvelope> {
    return this.request(`/api/v1/nodes/${encodeURIComponent(nodeId)}/chat`, {
      method: 'POST',
      body: JSON.stringify({ body })
    })
  }

  listAnnotations(nodeId: string): Promise<{ items: AnnotationItem[] }> {
    return this.request(`/api/v1/nodes/${encodeURIComponent(nodeId)}/annotations`)
  }

  createAnnotation(
    nodeId: string,
    input: { body: string; anchorQuote?: string; lineStart?: number; lineEnd?: number }
  ): Promise<AnnotationItem> {
    return this.request(`/api/v1/nodes/${encodeURIComponent(nodeId)}/annotations`, {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  updateAnnotation(
    nodeId: string,
    annotationId: string,
    patch: { body?: string; resolved?: boolean }
  ): Promise<AnnotationItem> {
    return this.request(
      `/api/v1/nodes/${encodeURIComponent(nodeId)}/annotations/${encodeURIComponent(annotationId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch)
      }
    )
  }

  getTree(workspaceId: string): Promise<{ items: TreeNode[] }> {
    return this.request(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/tree`)
  }

  listNotes(
    workspaceId: string,
    opts: {
      sort?: NoteSortMode
      q?: string
      contextNodeId?: string
      tag?: string
      pinned?: boolean
      colorToken?: string
      verificationStatus?: VerificationStatus
      sourceType?: string
      moduleId?: string | null
    } = {}
  ): Promise<{ items: EnrichedNoteItem[] }> {
    const params = new URLSearchParams({ workspaceId })
    if (opts.sort) params.set('sort', opts.sort)
    if (opts.q) params.set('q', opts.q)
    if (opts.contextNodeId) params.set('contextNodeId', opts.contextNodeId)
    if (opts.tag) params.set('tag', opts.tag)
    if (opts.pinned) params.set('pinned', 'true')
    if (opts.colorToken) params.set('colorToken', opts.colorToken)
    if (opts.verificationStatus) params.set('verificationStatus', opts.verificationStatus)
    if (opts.sourceType) params.set('sourceType', opts.sourceType)
    if (opts.moduleId) params.set('moduleId', opts.moduleId)
    return this.request(`/api/v1/notes?${params.toString()}`)
  }

  pinNote(
    noteId: string,
    pinned: boolean,
    opts:
      | number
      | {
          order?: number
          beforeOrder?: string | null
          afterOrder?: string | null
          colorToken?: string | null
          verificationStatus?: VerificationStatus
        } = {}
  ): Promise<EnrichedNoteItem> {
    const payload = typeof opts === 'number' ? { pinned, order: opts } : { pinned, ...opts }
    return this.request(`/api/v1/notes/${encodeURIComponent(noteId)}/pin`, {
      method: 'POST',
      body: JSON.stringify(payload)
    })
  }

  enrichNote(noteId: string): Promise<{ nodeId: string; structuredMeta: StructuredNoteMeta }> {
    return this.request(`/api/v1/notes/${encodeURIComponent(noteId)}/enrich`, { method: 'POST', body: '{}' })
  }

  listAgents(workspaceId: string): Promise<{ items: AgentRow[] }> {
    return this.request(`/api/v1/agents?workspaceId=${encodeURIComponent(workspaceId)}`)
  }

  registerAgent(input: {
    workspaceId: string
    moduleId?: string | null
    displayName: string
    capabilities?: string[]
  }): Promise<{ id: string; displayName: string }> {
    return this.request('/api/v1/agents', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  issueAgentToken(agentId: string): Promise<{ tokenId: string; token: string; expiresAt: string | null }> {
    return this.request(`/api/v1/agents/${encodeURIComponent(agentId)}/token`, {
      method: 'POST',
      body: JSON.stringify({})
    })
  }

  renameAgent(agentId: string, displayName: string): Promise<{ ok: boolean; id: string; displayName: string }> {
    return this.request(`/api/v1/agents/${encodeURIComponent(agentId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ displayName })
    })
  }

  revokeAgent(agentId: string): Promise<{ revoked: boolean }> {
    return this.request(`/api/v1/agents/${encodeURIComponent(agentId)}`, { method: 'DELETE' })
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
    return this.request(`/api/v1/agents/${encodeURIComponent(agentId)}/heartbeat`, {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  listTasks(workspaceId: string, opts: { status?: string; assignee?: string } = {}): Promise<{ items: NodeEnvelope[] }> {
    const params = new URLSearchParams({ workspaceId })
    if (opts.status) params.set('status', opts.status)
    if (opts.assignee) params.set('assignee', opts.assignee)
    return this.request(`/api/v1/tasks?${params.toString()}`)
  }

  createTask(input: {
    workspaceId: string
    projectId: string
    moduleId?: string | null
    title: string
    acceptanceCriteria?: string[]
    assignee?: string | null
  }): Promise<NodeEnvelope> {
    return this.request('/api/v1/tasks', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  claimTask(taskId: string): Promise<NodeEnvelope> {
    return this.request(`/api/v1/tasks/${encodeURIComponent(taskId)}/claim`, {
      method: 'POST',
      body: JSON.stringify({})
    })
  }

  releaseTask(taskId: string): Promise<{ released: boolean }> {
    return this.request(`/api/v1/tasks/${encodeURIComponent(taskId)}/release`, {
      method: 'POST',
      body: JSON.stringify({})
    })
  }

  transitionTask(taskId: string, to: string, reason?: string): Promise<NodeEnvelope> {
    return this.request(`/api/v1/tasks/${encodeURIComponent(taskId)}/transition`, {
      method: 'POST',
      body: JSON.stringify({ to, reason })
    })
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
    return this.request(`/api/v1/tasks/${encodeURIComponent(taskId)}/delegate`, {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  listSubtasks(taskId: string): Promise<{ items: NodeEnvelope[] }> {
    return this.request(`/api/v1/tasks/${encodeURIComponent(taskId)}/subtasks`)
  }

  requestAssistance(
    taskId: string,
    input: {
      toPrincipalId: string
      summary: string
      blockers?: string[]
      nextSteps?: string[]
    }
  ): Promise<{ task: NodeEnvelope; handoff: NodeEnvelope }> {
    return this.request(`/api/v1/tasks/${encodeURIComponent(taskId)}/assistance`, {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  listInbox(workspaceId: string): Promise<{ items: NodeEnvelope[] }> {
    return this.request(`/api/v1/inbox?workspaceId=${encodeURIComponent(workspaceId)}`)
  }

  createHandoff(input: {
    workspaceId: string
    projectId: string
    moduleId?: string | null
    toPrincipalId: string
    summary: string
    blockers?: string[]
    nextSteps?: string[]
  }): Promise<NodeEnvelope> {
    return this.request('/api/v1/handoffs', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  ackHandoff(id: string): Promise<NodeEnvelope> {
    return this.request(`/api/v1/handoffs/${encodeURIComponent(id)}/ack`, {
      method: 'POST',
      body: JSON.stringify({})
    })
  }

  closeHandoff(id: string): Promise<NodeEnvelope> {
    return this.request(`/api/v1/handoffs/${encodeURIComponent(id)}/close`, {
      method: 'POST',
      body: JSON.stringify({})
    })
  }

  listGithubRepos(workspaceId: string): Promise<{ items: GithubRepositoryRow[] }> {
    return this.request(`/api/v1/github/repositories?workspaceId=${encodeURIComponent(workspaceId)}`)
  }

  linkGithubRepo(input: {
    workspaceId: string
    moduleId?: string | null
    fullName: string
    defaultBranch?: string
  }): Promise<GithubRepositoryRow> {
    return this.request('/api/v1/github/repositories', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  listGithubObjects(workspaceId: string, repoId?: string): Promise<{ items: GithubObjectRow[] }> {
    const params = new URLSearchParams({ workspaceId })
    if (repoId) params.set('repoId', repoId)
    return this.request(`/api/v1/github/objects?${params.toString()}`)
  }

  linkGithubObject(objectId: string, nodeId: string): Promise<{ node: NodeEnvelope; link: NodeLink }> {
    return this.request(`/api/v1/github/objects/${encodeURIComponent(objectId)}/link`, {
      method: 'POST',
      body: JSON.stringify({ nodeId })
    })
  }

  getGithubCapabilities(): Promise<{ items: string[] }> {
    return this.request('/api/v1/github/capabilities')
  }

  syncGithubRepo(
    repoId: string
  ): Promise<{ repository: GithubRepositoryRow; syncedCount: number; items: GithubObjectRow[] }> {
    return this.request(`/api/v1/github/repositories/${encodeURIComponent(repoId)}/sync`, {
      method: 'POST',
      body: JSON.stringify({})
    })
  }

  reconcileGithub(workspaceId: string): Promise<GithubReconcileResult> {
    return this.request('/api/v1/github/reconcile', {
      method: 'POST',
      body: JSON.stringify({ workspaceId })
    })
  }

  getGithubReconcilerStatus(workspaceId: string): Promise<GithubReconcilerStatus> {
    return this.request(`/api/v1/github/reconciler/status?workspaceId=${encodeURIComponent(workspaceId)}`)
  }

  getGithubObjectDetails(objectId: string): Promise<GithubObjectDetailsEnvelope> {
    return this.request(`/api/v1/github/objects/${encodeURIComponent(objectId)}/details`)
  }

  assignAgentToGithubObject(
    objectId: string,
    input: { agentPrincipalId: string; projectId: string; title?: string; acceptanceCriteria?: string[] }
  ): Promise<GithubAssignAgentResult> {
    return this.request(`/api/v1/github/objects/${encodeURIComponent(objectId)}/assign-agent`, {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  captureGithubDecision(
    objectId: string,
    input: { projectId: string; title: string; body?: string; approve?: boolean; publishToArchive?: boolean }
  ): Promise<GithubCaptureDecisionResult> {
    return this.request(`/api/v1/github/objects/${encodeURIComponent(objectId)}/capture-decision`, {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  executeGithubAction(input: {
    workspaceId: string
    action: 'comment' | 'modify_labels_state' | 'open_pr' | 'merge_pr'
    repoFullName: string
    targetNumber?: number | null
    payload?: Record<string, unknown>
  }): Promise<{ executed: boolean; action: string; repoFullName: string; targetNumber: number | null; result: unknown }> {
    return this.request('/api/v1/github/actions', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  listLedger(
    workspaceId: string,
    opts: { principalId?: string; moduleId?: string; type?: string; limit?: number } = {}
  ): Promise<{ items: LedgerEventRow[] }> {
    const params = new URLSearchParams({ workspaceId, limit: String(opts.limit ?? 100) })
    if (opts.principalId) params.set('principalId', opts.principalId)
    if (opts.moduleId) params.set('moduleId', opts.moduleId)
    if (opts.type) params.set('type', opts.type)
    return this.request(`/api/v1/ledger?${params.toString()}`)
  }

  getHeatmap(
    workspaceId: string,
    groupBy: 'principal' | 'module' = 'principal'
  ): Promise<{ from: string; to: string; groupBy: string; items: HeatmapCell[] }> {
    return this.request(
      `/api/v1/ledger/heatmap?workspaceId=${encodeURIComponent(workspaceId)}&groupBy=${groupBy}`
    )
  }

  rollbackNode(nodeId: string, version: number): Promise<NodeEnvelope> {
    return this.request(`/api/v1/nodes/${encodeURIComponent(nodeId)}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ version })
    })
  }

  verifyLedger(workspaceId: string): Promise<LedgerVerifyResult> {
    return this.request(`/api/v1/ledger/verify?workspaceId=${encodeURIComponent(workspaceId)}`)
  }

  rollbackGroup(input: {
    workspaceId: string
    reason?: string
    targets: RollbackGroupTarget[]
  }): Promise<RollbackGroupResponse> {
    return this.request('/api/v1/ledger/rollback-group', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  listNotebooks(workspaceId: string, moduleId?: string | null): Promise<{ items: NotebookRow[] }> {
    const params = new URLSearchParams({ workspaceId })
    if (moduleId) params.set('moduleId', moduleId)
    return this.request(`/api/v1/notebooks?${params.toString()}`)
  }

  createNotebook(input: {
    workspaceId: string
    projectId: string
    moduleId?: string | null
    title: string
    editorDraft?: string
  }): Promise<NotebookRow> {
    return this.request('/api/v1/notebooks', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  getNotebook(notebookId: string): Promise<NotebookDetailResponse> {
    return this.request(`/api/v1/notebooks/${encodeURIComponent(notebookId)}`)
  }

  updateNotebook(notebookId: string, patch: { title?: string; editorDraft?: string }): Promise<NotebookRow> {
    return this.request(`/api/v1/notebooks/${encodeURIComponent(notebookId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch)
    })
  }

  addNotebookSource(
    notebookId: string,
    input: { sourceNodeId?: string; title?: string; rawContent?: string; sourceType?: string; isSelected?: boolean }
  ): Promise<{ source: NotebookSourceRow; chunkCount: number }> {
    return this.request(`/api/v1/notebooks/${encodeURIComponent(notebookId)}/sources`, {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  toggleNotebookSource(notebookId: string, sourceId: string, isSelected: boolean): Promise<NotebookSourceRow> {
    return this.request(
      `/api/v1/notebooks/${encodeURIComponent(notebookId)}/sources/${encodeURIComponent(sourceId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ isSelected })
      }
    )
  }

  deleteNotebookSource(notebookId: string, sourceId: string): Promise<{ removed: boolean }> {
    return this.request(
      `/api/v1/notebooks/${encodeURIComponent(notebookId)}/sources/${encodeURIComponent(sourceId)}`,
      { method: 'DELETE' }
    )
  }

  getNotebookChunk(notebookId: string, chunkId: string): Promise<NotebookChunkRow> {
    return this.request(
      `/api/v1/notebooks/${encodeURIComponent(notebookId)}/chunks/${encodeURIComponent(chunkId)}`
    )
  }

  askNotebook(
    notebookId: string,
    question: string
  ): Promise<{
    userMessage: NotebookMessageRow
    assistantMessage: NotebookMessageRow
    citations: NotebookCitation[]
    mode?: SynthesisMode
    provider?: string | null
    model?: string | null
    egressPolicy?: LlmEgressPolicy
    endpointClass?: AiEndpointClass
  }> {
    return this.request(`/api/v1/notebooks/${encodeURIComponent(notebookId)}/chat`, {
      method: 'POST',
      body: JSON.stringify({ question })
    })
  }

  getAiSettings(workspaceId: string, moduleId?: string | null): Promise<AiSettingsResponse> {
    const params = new URLSearchParams({ workspaceId })
    if (moduleId) params.set('moduleId', moduleId)
    return this.request(`/api/v1/ai/settings?${params.toString()}`)
  }

  /** Workspace-level when `moduleId` is absent; a module override can only narrow the workspace policy. */
  setAiEgressPolicy(input: {
    workspaceId: string
    moduleId?: string | null
    llmEgressPolicy: LlmEgressPolicy | null
    consent?: boolean
  }): Promise<AiSettingsResponse> {
    return this.request('/api/v1/ai/settings', { method: 'PUT', body: JSON.stringify(input) })
  }

  pinNotebookNote(
    notebookId: string,
    input: { title: string; body: string; originType?: string; citations?: NotebookCitation[] }
  ): Promise<{ notebookNote: NotebookNoteRow; node: NodeEnvelope }> {
    return this.request(`/api/v1/notebooks/${encodeURIComponent(notebookId)}/notes`, {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  generateNotebookStudio(
    notebookId: string,
    kind: StudioArtifactKind
  ): Promise<{
    kind: StudioArtifactKind
    title: string
    body: string
    citations: NotebookCitation[]
    mode?: SynthesisMode
    provider?: string | null
    model?: string | null
    egressPolicy?: LlmEgressPolicy
    endpointClass?: AiEndpointClass
    notebookNote?: NotebookNoteRow
    node?: NodeEnvelope
  }> {
    return this.request(`/api/v1/notebooks/${encodeURIComponent(notebookId)}/studio`, {
      method: 'POST',
      body: JSON.stringify({ kind })
    })
  }

  promoteNotebookNote(
    notebookId: string,
    noteId: string,
    publishToArchive = false
  ): Promise<{
    source: NotebookSourceRow
    chunkCount: number
    notebookNote: NotebookNoteRow | null
    publishedToArchive: boolean
  }> {
    return this.request(
      `/api/v1/notebooks/${encodeURIComponent(notebookId)}/notes/${encodeURIComponent(noteId)}/promote`,
      {
        method: 'POST',
        body: JSON.stringify({ publishToArchive })
      }
    )
  }

  listWhiteboards(workspaceId: string, moduleId?: string | null): Promise<{ items: WhiteboardRow[] }> {
    const params = new URLSearchParams({ workspaceId })
    if (moduleId) params.set('moduleId', moduleId)
    return this.request(`/api/v1/whiteboards?${params.toString()}`)
  }

  createWhiteboard(input: {
    workspaceId: string
    projectId: string
    moduleId?: string | null
    title: string
  }): Promise<{ whiteboard: WhiteboardRow; node: NodeEnvelope; snapshot: WhiteboardSnapshotRow }> {
    return this.request('/api/v1/whiteboards', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  getWhiteboard(whiteboardId: string): Promise<WhiteboardDetailResponse> {
    return this.request(`/api/v1/whiteboards/${encodeURIComponent(whiteboardId)}`)
  }

  updateWhiteboard(whiteboardId: string, patch: { title: string }): Promise<WhiteboardRow> {
    return this.request(`/api/v1/whiteboards/${encodeURIComponent(whiteboardId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch)
    })
  }

  appendWhiteboardUpdate(
    whiteboardId: string,
    updateBase64: string,
    compactThreshold?: number
  ): Promise<{ update: { seq: number }; snapshotCreated: WhiteboardSnapshotRow | null; whiteboard: WhiteboardRow }> {
    return this.request(`/api/v1/whiteboards/${encodeURIComponent(whiteboardId)}/updates`, {
      method: 'POST',
      body: JSON.stringify({ updateBase64, compactThreshold })
    })
  }

  listWhiteboardSnapshots(whiteboardId: string): Promise<{ items: WhiteboardSnapshotRow[] }> {
    return this.request(`/api/v1/whiteboards/${encodeURIComponent(whiteboardId)}/snapshots`)
  }

  createWhiteboardSnapshot(
    whiteboardId: string,
    reason = 'manual'
  ): Promise<{ snapshot: WhiteboardSnapshotRow; whiteboard: WhiteboardRow }> {
    return this.request(`/api/v1/whiteboards/${encodeURIComponent(whiteboardId)}/snapshots`, {
      method: 'POST',
      body: JSON.stringify({ reason })
    })
  }

  restoreWhiteboardSnapshot(
    whiteboardId: string,
    revision: number
  ): Promise<{ snapshot: WhiteboardSnapshotRow; whiteboard: WhiteboardRow }> {
    return this.request(
      `/api/v1/whiteboards/${encodeURIComponent(whiteboardId)}/snapshots/${revision}/restore`,
      {
        method: 'POST',
        body: JSON.stringify({})
      }
    )
  }

  listWhiteboardCards(whiteboardId: string): Promise<{ items: ResolvedWhiteboardCard[] }> {
    return this.request(`/api/v1/whiteboards/${encodeURIComponent(whiteboardId)}/cards`)
  }

  upsertWhiteboardCard(
    whiteboardId: string,
    input: {
      elementId: string
      refNodeId: string | null
      label: SmartCardLabel
      x: number
      y: number
      w: number
      h: number
    }
  ): Promise<ResolvedWhiteboardCard> {
    return this.request(`/api/v1/whiteboards/${encodeURIComponent(whiteboardId)}/cards`, {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  unlinkWhiteboardCard(whiteboardId: string, cardId: string): Promise<ResolvedWhiteboardCard> {
    return this.request(
      `/api/v1/whiteboards/${encodeURIComponent(whiteboardId)}/cards/${encodeURIComponent(cardId)}/unlink`,
      {
        method: 'POST',
        body: JSON.stringify({})
      }
    )
  }

  deleteWhiteboardCard(whiteboardId: string, cardId: string): Promise<{ removed: boolean; cardId: string }> {
    return this.request(
      `/api/v1/whiteboards/${encodeURIComponent(whiteboardId)}/cards/${encodeURIComponent(cardId)}`,
      { method: 'DELETE' }
    )
  }

  exportWhiteboard(
    whiteboardId: string,
    format: WhiteboardExportFormat,
    title?: string
  ): Promise<WhiteboardExportResponse> {
    return this.request(`/api/v1/whiteboards/${encodeURIComponent(whiteboardId)}/export`, {
      method: 'POST',
      body: JSON.stringify({ format, title })
    })
  }

  listDocuments(
    workspaceId: string,
    opts: { moduleId?: string | null; folderPath?: string; q?: string } = {}
  ): Promise<{ items: DocumentRow[]; folders: string[] }> {
    const params = new URLSearchParams({ workspaceId })
    if (opts.moduleId) params.set('moduleId', opts.moduleId)
    if (opts.folderPath) params.set('folderPath', opts.folderPath)
    if (opts.q) params.set('q', opts.q)
    return this.request(`/api/v1/documents?${params.toString()}`)
  }

  uploadDocument(input: {
    workspaceId: string
    projectId: string
    moduleId?: string | null
    folderPath?: string
    filename?: string
    title?: string
    mimeType?: string
    file?: File
    contentText?: string
    contentBase64?: string
  }): Promise<{ document: DocumentRow; version: DocumentVersionRow; chunkCount: number }> {
    if (input.file) {
      const form = new FormData()
      form.append('workspaceId', input.workspaceId)
      form.append('projectId', input.projectId)
      if (input.moduleId) form.append('moduleId', input.moduleId)
      if (input.folderPath) form.append('folderPath', input.folderPath)
      if (input.title) form.append('title', input.title)
      if (input.filename) form.append('filename', input.filename)
      if (input.mimeType) form.append('mimeType', input.mimeType)
      form.append('file', input.file)
      return this.request('/api/v1/documents', { method: 'POST', body: form })
    }
    return this.request('/api/v1/documents', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  getDocument(documentId: string): Promise<DocumentDetailResponse> {
    return this.request(`/api/v1/documents/${encodeURIComponent(documentId)}`)
  }

  uploadDocumentVersion(
    documentId: string,
    input: { file?: File; filename?: string; mimeType?: string; contentText?: string; contentBase64?: string }
  ): Promise<{ document: DocumentRow; version: DocumentVersionRow; chunkCount: number }> {
    if (input.file) {
      const form = new FormData()
      if (input.filename) form.append('filename', input.filename)
      if (input.mimeType) form.append('mimeType', input.mimeType)
      form.append('file', input.file)
      return this.request(`/api/v1/documents/${encodeURIComponent(documentId)}/versions`, {
        method: 'POST',
        body: form
      })
    }
    return this.request(`/api/v1/documents/${encodeURIComponent(documentId)}/versions`, {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  getDocumentPreview(documentId: string, version?: number): Promise<DocumentPreviewResponse> {
    const query = version ? `?version=${version}` : ''
    return this.request(`/api/v1/documents/${encodeURIComponent(documentId)}/preview${query}`)
  }

  async fetchDocumentContentBlob(documentId: string, version?: number): Promise<Blob> {
    const query = version ? `?version=${version}` : ''
    const response = await fetch(
      `${this.baseUrl}/api/v1/documents/${encodeURIComponent(documentId)}/content${query}`,
      { headers: { authorization: `Bearer ${this.token}` } }
    )
    if (!response.ok) {
      throw new ApiError({ title: response.statusText || 'Failed to load document content', status: response.status })
    }
    return response.blob()
  }

  searchDocuments(
    workspaceId: string,
    q: string,
    opts: { moduleId?: string | null; mode?: 'hybrid' | 'fts' | 'semantic'; limit?: number } = {}
  ): Promise<{ items: DocumentSearchHit[] }> {
    const params = new URLSearchParams({ workspaceId, q })
    if (opts.moduleId) params.set('moduleId', opts.moduleId)
    if (opts.mode) params.set('mode', opts.mode)
    if (opts.limit) params.set('limit', String(opts.limit))
    return this.request(`/api/v1/documents/search?${params.toString()}`)
  }

  extractDocument(
    documentId: string,
    input: { versionNumber?: number; targetType?: 'page' | 'note'; title?: string; summary?: string } = {}
  ): Promise<{ extraction: DocumentExtractionRow; proposal: ProposalRow | null }> {
    return this.request(`/api/v1/documents/${encodeURIComponent(documentId)}/extract`, {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  approveDocumentExtraction(
    extractionId: string,
    input: { title?: string; body?: string; targetType?: 'page' | 'note'; publishToArchive?: boolean; note?: string } = {}
  ): Promise<{
    extraction: DocumentExtractionRow
    node: NodeEnvelope
    proposal: ProposalRow | null
    swmPromoted: boolean
    archivePromoted: boolean
  }> {
    return this.request(`/api/v1/documents/extractions/${encodeURIComponent(extractionId)}/approve`, {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  rejectDocumentExtraction(
    extractionId: string,
    note?: string
  ): Promise<{ extraction: DocumentExtractionRow; proposal: ProposalRow | null }> {
    return this.request(`/api/v1/documents/extractions/${encodeURIComponent(extractionId)}/reject`, {
      method: 'POST',
      body: JSON.stringify({ note })
    })
  }

  deleteDocument(documentId: string): Promise<{ removed: boolean }> {
    return this.request(`/api/v1/documents/${encodeURIComponent(documentId)}`, { method: 'DELETE' })
  }

  getWorkspaceAnalytics(workspaceId: string, days = 30, moduleId?: string | null): Promise<WorkspaceAnalytics> {
    const params = new URLSearchParams({ workspaceId, days: String(days) })
    if (moduleId) params.set('moduleId', moduleId)
    return this.request(`/api/v1/analytics/workspace?${params.toString()}`)
  }

  listPrograms(workspaceId: string): Promise<{
    workspaceId: string
    programs: GraphComputerProgramInfo[]
    kernel: WasmKernelMetadata
    executions: GraphComputerExecutionRecord[]
  }> {
    return this.request(`/api/v1/programs?workspaceId=${encodeURIComponent(workspaceId)}`)
  }

  verifyNodeProgram(nodeId: string): Promise<{
    execution: GraphComputerExecutionRecord
    report: RevisionVerificationReport
  }> {
    return this.request('/api/v1/programs/verify-node', {
      method: 'POST',
      body: JSON.stringify({ nodeId })
    })
  }

  verifyWorkspacePrograms(workspaceId: string): Promise<WorkspaceProgramVerifyResponse> {
    return this.request('/api/v1/programs/verify-workspace', {
      method: 'POST',
      body: JSON.stringify({ workspaceId })
    })
  }

  getPrivacyPolicy(): Promise<PublicationBoundaryPolicy> {
    return this.request('/api/v1/privacy-policy')
  }

  checkPrivacyPolicy(path: string, content?: string): Promise<PublicationBoundaryDecision> {
    return this.request('/api/v1/privacy-policy/check', {
      method: 'POST',
      body: JSON.stringify({ path, content })
    })
  }

  ingestProjection(input: {
    workspaceId: string
    projectId: string
    moduleId?: string | null
    graphSlug: string
    kaName: string
    nquads: string
    layer?: 'wm' | 'swm' | 'archive'
    dryRun?: boolean
    enforcePublic?: boolean
  }): Promise<ProjectionIngestResponse> {
    return this.request('/api/v1/projections/ingest', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  getGithubWebhookStatus(workspaceId: string): Promise<GithubWebhookStatus> {
    return this.request(`/api/v1/github/webhooks/status?workspaceId=${encodeURIComponent(workspaceId)}`)
  }

  simulateGithubWebhook(input: {
    workspaceId: string
    repoFullName: string
    event: 'ping' | 'issues' | 'pull_request' | 'pull_request_review' | 'check_run' | 'check_suite'
    number?: number
    title?: string
    state?: 'open' | 'closed' | 'merged'
    reviewState?: 'approved' | 'changes_requested' | 'commented'
    conclusion?: 'success' | 'failure' | 'pending'
  }): Promise<GithubWebhookSimulateResult> {
    return this.request('/api/v1/github/webhooks/simulate', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  getWorkspaceGraph(workspaceId: string, query: WorkspaceGraphQuery = {}): Promise<WorkspaceGraphResponse> {
    const params = new URLSearchParams()
    if (query.moduleId) params.set('moduleId', query.moduleId)
    if (query.projectId) params.set('projectId', query.projectId)
    if (query.rootNodeId) params.set('rootNodeId', query.rootNodeId)
    if (query.depth) params.set('depth', String(query.depth))
    if (query.entityTypes && query.entityTypes.length > 0) params.set('entityTypes', query.entityTypes.join(','))
    if (query.memoryTier && query.memoryTier.length > 0) params.set('memoryTier', query.memoryTier.join(','))
    if (query.deliveryState && query.deliveryState.length > 0) params.set('deliveryState', query.deliveryState.join(','))
    if (query.authorId) params.set('authorId', query.authorId)
    if (query.from) params.set('from', query.from)
    if (query.to) params.set('to', query.to)
    if (query.q && query.q.trim()) params.set('q', query.q.trim())
    if (query.limit) params.set('limit', String(query.limit))
    if (query.cursor) params.set('cursor', query.cursor)
    const qs = params.toString()
    return this.request(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/graph${qs ? `?${qs}` : ''}`)
  }

  getFederationStatus(workspaceId: string): Promise<{
    peers: Array<{ peerId: string; displayName?: string; relayUrl?: string | null; status?: string }>
  }> {
    return this.request(`/api/v1/federation/status?workspaceId=${encodeURIComponent(workspaceId)}`)
  }

  pushFederationSync(input: {
    workspaceId: string
    peerId: string
    nodeIds?: string[]
    archiveResync?: boolean
    deliver?: boolean
  }): Promise<Record<string, unknown>> {
    return this.request('/api/v1/federation/sync/push', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  getRelayStatus(): Promise<RelayStatusResponse> {
    return this.request('/api/v1/relay/status')
  }

  updateRelaySettings(input: {
    dkgTransportMode?: DkgTransportMode
    dkgRelayUrl?: string
    remoteDkgUrl?: string
  }): Promise<RelayStatusResponse> {
    return this.request('/api/v1/relay/settings', {
      method: 'PATCH',
      body: JSON.stringify(input)
    })
  }

  syncRelayRuleset(): Promise<RelayRulesetSyncResponse> {
    return this.request('/api/v1/relay/sync-ruleset', {
      method: 'POST',
      body: JSON.stringify({})
    })
  }

  getAiHarnesses(): Promise<AiHarnessesResponse> {
    return this.request('/api/v1/ai/harnesses')
  }

  updateAiHarnessSelection(input: {
    activeHarnessId?: string | null
    selectedModel?: string | null
  }): Promise<AiHarnessesResponse> {
    return this.request('/api/v1/ai/harnesses/selection', {
      method: 'PATCH',
      body: JSON.stringify(input)
    })
  }

  connectAiHarnessMcp(harnessId: string): Promise<{
    ok: boolean
    harnessId: string
    configPath: string
    message: string
  }> {
    return this.request('/api/v1/ai/harnesses/connect', {
      method: 'POST',
      body: JSON.stringify({ harnessId })
    })
  }

  listWorkflows(workspaceId: string): Promise<{ items: WorkflowRecordDto[] }> {
    return this.request(`/api/v1/workflows?workspaceId=${encodeURIComponent(workspaceId)}`)
  }

  createWorkflow(input: {
    workspaceId: string
    projectId: string
    moduleId?: string | null
    title: string
    description?: string
    nodes: WorkflowGraphNodeDto[]
    edges: WorkflowGraphEdgeDto[]
  }): Promise<WorkflowRecordDto> {
    return this.request('/api/v1/workflows', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  updateWorkflow(
    workflowId: string,
    input: {
      title?: string
      description?: string
      enabled?: boolean
      nodes?: WorkflowGraphNodeDto[]
      edges?: WorkflowGraphEdgeDto[]
    }
  ): Promise<WorkflowRecordDto> {
    return this.request(`/api/v1/workflows/${encodeURIComponent(workflowId)}`, {
      method: 'PUT',
      body: JSON.stringify(input)
    })
  }

  runWorkflow(
    workflowId: string,
    input?: { input?: string; humanApproved?: boolean }
  ): Promise<{ workflowId: string; run: WorkflowRunDto }> {
    return this.request(`/api/v1/workflows/${encodeURIComponent(workflowId)}/run`, {
      method: 'POST',
      body: JSON.stringify(input ?? {})
    })
  }

  exportWorkflowN8n(workflowId: string): Promise<Record<string, unknown>> {
    return this.request(`/api/v1/workflows/${encodeURIComponent(workflowId)}/export-n8n`)
  }

  getSidekickStatus(): Promise<SidekickStatusDto> {
    return this.request('/api/v1/sidekick/status')
  }

  updateSidekickSettings(input: { url?: string; token?: string; clearToken?: boolean }): Promise<SidekickStatusDto> {
    return this.request('/api/v1/sidekick/settings', {
      method: 'PATCH',
      body: JSON.stringify(input)
    })
  }

  pushToSidekick(input: {
    workspaceId?: string
    nodeId?: string
    mode?: 'note' | 'sticky' | 'plan' | 'reminder' | 'handoff'
    title?: string
    body?: string
    tags?: string[]
  }): Promise<{ ok: boolean; sidekickUrl?: string; sidekickItemId?: string; error?: string }> {
    return this.request('/api/v1/sidekick/push', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  pullFromSidekick(input: {
    workspaceId: string
    projectId: string
    moduleId?: string | null
  }): Promise<{ ok: boolean; pulled: number; updated: number; pushedBack: number; error?: string }> {
    return this.request('/api/v1/sidekick/pull', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  syncWithSidekick(input: {
    workspaceId: string
    projectId: string
    moduleId?: string | null
  }): Promise<{ ok: boolean; mode?: string; pulled: number; updated: number; pushedBack: number; error?: string }> {
    return this.request('/api/v1/sidekick/sync', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  sidekickChat(input: {
    workspaceId: string
    projectId: string
    moduleId?: string | null
    prompt: string
    tools?: string[]
  }): Promise<SidekickChatResponseDto> {
    return this.request('/api/v1/sidekick/chat', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  listGroups(workspaceId: string): Promise<{ sidekickReachable: boolean; items: GroupSummaryDto[] }> {
    return this.request(`/api/v1/groups?workspaceId=${encodeURIComponent(workspaceId)}`)
  }

  createGroup(input: {
    workspaceId: string
    projectId: string
    moduleId?: string | null
    source: 'workspace' | 'sidekick'
    name: string
    description?: string
    topic?: string
  }): Promise<GroupSummaryDto> {
    return this.request('/api/v1/groups', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  getGroupMessages(
    groupId: string,
    source: 'workspace' | 'sidekick'
  ): Promise<{
    groupId: string
    source: 'workspace' | 'sidekick'
    inviteCode?: string
    members: GroupMemberDto[]
    messages: GroupMessageDto[]
  }> {
    return this.request(
      `/api/v1/groups/${encodeURIComponent(groupId)}/messages?source=${encodeURIComponent(source)}`
    )
  }

  postGroupMessage(
    groupId: string,
    source: 'workspace' | 'sidekick',
    body: string
  ): Promise<{ message: GroupMessageDto }> {
    return this.request(
      `/api/v1/groups/${encodeURIComponent(groupId)}/messages?source=${encodeURIComponent(source)}`,
      {
        method: 'POST',
        body: JSON.stringify({ source, body })
      }
    )
  }

  reactGroupMessage(
    groupId: string,
    msgId: string,
    source: 'workspace' | 'sidekick',
    emoji: string
  ): Promise<{ ok: boolean }> {
    return this.request(
      `/api/v1/groups/${encodeURIComponent(groupId)}/messages/${encodeURIComponent(msgId)}/react?source=${encodeURIComponent(source)}`,
      {
        method: 'POST',
        body: JSON.stringify({ source, emoji })
      }
    )
  }

  pinGroupMessage(
    groupId: string,
    msgId: string,
    source: 'workspace' | 'sidekick'
  ): Promise<{ ok: boolean }> {
    return this.request(
      `/api/v1/groups/${encodeURIComponent(groupId)}/messages/${encodeURIComponent(msgId)}/pin?source=${encodeURIComponent(source)}`,
      {
        method: 'POST',
        body: JSON.stringify({ source })
      }
    )
  }

  getGithubConnection(): Promise<GithubConnectionDto> {
    return this.request('/api/v1/github/connection')
  }

  setAgentGithubMode(
    agentGithubMode: 'read_stage' | 'branch_pr' | 'direct_push'
  ): Promise<GithubConnectionDto> {
    return this.request('/api/v1/github/connection', {
      method: 'PATCH',
      body: JSON.stringify({ agentGithubMode })
    })
  }

  connectGithubToken(token: string): Promise<GithubConnectionDto> {
    return this.request('/api/v1/github/connection', {
      method: 'POST',
      body: JSON.stringify({ token })
    })
  }

  disconnectGithub(): Promise<GithubConnectionDto> {
    return this.request('/api/v1/github/connection', {
      method: 'DELETE'
    })
  }

  chiefDispatch(input: {
    workspaceId: string
    projectId: string
    moduleId?: string | null
    goal: string
  }): Promise<{
    ok: boolean
    goal: string
    researchNode: { id: string; key: string; title: string }
    workflow: WorkflowRecordDto
    tasks: Array<{ id: string; title: string; assignee: string | null; assigneeName: string | null }>
  }> {
    return this.request('/api/v1/workflows/chief-dispatch', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  getFinanceSummary(workspaceId: string): Promise<FinanceSummaryResponseDto> {
    return this.request(`/api/v1/finance/summary?workspaceId=${encodeURIComponent(workspaceId)}`)
  }

  createFinanceEntry(input: {
    workspaceId: string
    projectId: string
    kind: FinanceEntryKindDto
    title: string
    description?: string
    amount: number
    currency?: string
    category?: string
    visibility?: 'admin_only' | 'public'
    status?: string
    recipient?: string
    dueDate?: string | null
  }): Promise<FinanceEntryDto> {
    return this.request('/api/v1/finance/entries', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  updateFinanceEntry(
    id: string,
    patch: Partial<{ title: string; description: string; amount: number; status: string; visibility: 'admin_only' | 'public'; recipient: string }>
  ): Promise<FinanceEntryDto> {
    return this.request(`/api/v1/finance/entries/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch)
    })
  }

  deleteFinanceEntry(id: string): Promise<{ ok: boolean; id: string }> {
    return this.request(`/api/v1/finance/entries/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    })
  }

  claimFinanceEntry(id: string): Promise<FinanceEntryDto> {
    return this.request(`/api/v1/finance/entries/${encodeURIComponent(id)}/claim`, {
      method: 'POST',
      body: JSON.stringify({})
    })
  }

  getChiefStatus(): Promise<{
    activeHarnessId: string | null
    selectedModel: string | null
    connectedHarnesses: Array<{ id: string; name: string; running: boolean; model: string | null }>
  }> {
    return this.request('/api/v1/workflows/chief-status')
  }

  chiefRefineWorkflow(
    workflowId: string,
    instruction: string
  ): Promise<{ ok: boolean; workflow: WorkflowRecordDto; actions: string[]; run?: WorkflowRunDto; engineLabel?: string }> {
    return this.request(`/api/v1/workflows/${encodeURIComponent(workflowId)}/chief-refine`, {
      method: 'POST',
      body: JSON.stringify({ instruction })
    })
  }

  getGithubRepoPath(repo: string, path = '', ref = ''): Promise<GithubFilesResponseDto> {
    const q = new URLSearchParams({ repo })
    if (path) q.set('path', path)
    if (ref) q.set('ref', ref)
    return this.request(`/api/v1/github/files?${q.toString()}`)
  }

  importGithubFileToWiki(input: {
    workspaceId: string
    projectId: string
    moduleId?: string | null
    repo: string
    path: string
    branch?: string
    sha?: string
    content: string
  }): Promise<{ node: NodeEnvelope; updated: boolean }> {
    return this.request('/api/v1/github/files/import', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }

  pushGithubFile(input: {
    workspaceId?: string
    repo: string
    path: string
    branch?: string
    sha?: string
    message: string
    content: string
  }): Promise<{ ok: boolean; newFileSha: string | null; commitSha: string | null; commitUrl: string | null }> {
    return this.request('/api/v1/github/files/push', {
      method: 'POST',
      body: JSON.stringify(input)
    })
  }
}

export interface GithubConnectionDto {
  authenticated: boolean
  mode: 'env-token' | 'gh-cli' | 'user-token' | 'public-only'
  agentGithubMode?: 'read_stage' | 'branch_pr' | 'direct_push'
  canPush: boolean
  login: string | null
}

export type GithubFilesResponseDto =
  | {
      kind: 'dir'
      repo: string
      path: string
      ref: string | null
      entries: Array<{ name: string; path: string; type: 'dir' | 'file'; size: number; sha: string; htmlUrl?: string }>
    }
  | {
      kind: 'file'
      repo: string
      name: string
      path: string
      sha: string
      size: number
      htmlUrl?: string
      content: string
    }

export interface GroupSummaryDto {
  id: string
  source: 'workspace' | 'sidekick'
  name: string
  description: string
  topic?: string
  inviteCode?: string
  memberCount: number
  messageCount: number
  updatedAt: string
}

export interface GroupMemberDto {
  id: string
  displayName: string
  kind: 'human' | 'agent' | 'system'
  role?: string
}

export interface GroupMessageDto {
  id: string
  authorId: string
  authorName: string
  authorKind: 'human' | 'agent' | 'system'
  body: string
  createdAt: string
  pinned?: boolean
  reactions?: Record<string, string[]>
}

export interface SidekickStatusDto {
  url: string
  reachable: boolean
  hasToken: boolean
  version?: string
  lastError?: string
  checkedAt: string
}

export interface SidekickChatResponseDto {
  reply: string
  provider: string
  usedSidekickAi: boolean
  citations: Array<{ id: string; type: string; key: string; title: string; status: string }>
  executedActions: Array<{
    tool: string
    label: string
    ok: boolean
    nodeId?: string
    sidekickItemId?: string
    detail?: string
  }>
}

export interface WorkflowGraphNodeDto {
  id: string
  kind:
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
  label: string
  x: number
  y: number
  config?: Record<string, unknown>
}

export interface WorkflowGraphEdgeDto {
  id: string
  source: string
  target: string
}

export interface WorkflowRunStepDto {
  nodeId: string
  kind: WorkflowGraphNodeDto['kind']
  label: string
  status: 'completed' | 'awaiting_approval' | 'skipped'
  detail: string
  timestamp: string
}

export interface WorkflowRunDto {
  id: string
  triggeredBy: string
  triggeredByName: string
  triggeredByKind: 'human' | 'agent' | 'system'
  status: 'completed' | 'awaiting_approval'
  startedAt: string
  finishedAt: string
  steps: WorkflowRunStepDto[]
  reportNodeId?: string | null
  reportKey?: string | null
  reportMarkdown?: string
  collectedItems?: Array<{
    title: string
    url: string
    source: string
    publishedAt: string
  }>
}

export interface ChiefMessageDto {
  id: string
  role: 'user' | 'chief'
  text: string
  actions?: string[]
  timestamp: string
}

export interface WorkflowRecordDto {
  id: string
  workspaceId: string
  projectId: string
  moduleId: string | null
  title: string
  description: string
  enabled: boolean
  nodes: WorkflowGraphNodeDto[]
  edges: WorkflowGraphEdgeDto[]
  runs: WorkflowRunDto[]
  chiefHistory?: ChiefMessageDto[]
  researchNodeId?: string | null
  linkedTaskIds?: string[]
  updatedAt: string
}

export interface AiHarnessItem {
  id: string
  name: string
  detected: boolean
  running: boolean
  connected: boolean
  canAutoConnect: boolean
  tosPolicy: 'official-mcp-auto' | 'manual-snippet' | 'local-api-only'
  tosNote: string
  detectionSource: string[]
  configPath: string
  detectedModel: string | null
  availableModels: string[]
  mcpSupported: boolean
  mcpSnippet: string
}

export interface AiHarnessesResponse {
  checkedAt: string
  autoDetectedHarnessId: string | null
  autoDetectedModel: string | null
  activeHarnessId: string | null
  selectedModel: string | null
  harnesses: AiHarnessItem[]
  apiKeyProviders: Array<{
    id: string
    name: string
    envVar: string
    configured: boolean
    requiresApiKey: boolean
  }>
}

export type DkgTransportMode = 'cloud-relay' | 'byo-remote' | 'local-node'

export interface RelayStatusResponse {
  dkgTransportMode: DkgTransportMode
  dkgRelayUrl: string
  remoteDkgUrl: string
  relay: {
    ok: boolean
    relayUrl: string
    service?: string
    version?: string
    findingsCount?: number
    verifiedRules?: number
    downloadedTriples?: number
    graphAssets?: number
    contextGraphId?: string
    checkedAt: string
    error?: string
  }
  blackboxRuleset: {
    version: string
    updatedAt: string
    fetchedAt: string
    source: string
    verifiedRulesCount: number
    downloadedTriples?: number
    graphAssets?: number
  } | null
}

export interface RelayRulesetSyncResponse {
  ok: boolean
  updated: boolean
  rulesCount: number
  snapshot: RelayStatusResponse['blackboxRuleset']
  error?: string
}

export type FinanceEntryKindDto = 'income' | 'expense' | 'budget' | 'grant' | 'bounty'

export interface FinanceEntryDto {
  id: string
  workspaceId: string
  projectId: string
  kind: FinanceEntryKindDto
  title: string
  description: string
  amount: number
  currency: string
  category: string
  visibility: 'admin_only' | 'public'
  status: 'open' | 'planned' | 'in_review' | 'approved' | 'paid' | 'closed'
  recipient: string
  claimedBy: string | null
  claimedByName: string | null
  dueDate: string | null
  createdBy: string
  createdAt: string
  updatedAt: string
}

export interface FinanceSummaryResponseDto {
  role: string
  isAdminOrOwner: boolean
  publicItems: FinanceEntryDto[]
  privateItems: FinanceEntryDto[]
  totals: {
    totalIncome: number
    totalExpense: number
    netBalance: number
    totalBudget: number
    grantsCommitted: number
    bountiesOpen: number
    categories: Array<{ name: string; income: number; expense: number; budget: number }>
  } | null
}
