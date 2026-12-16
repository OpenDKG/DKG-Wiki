// SPDX-License-Identifier: GPL-3.0-or-later
import type {
  LinkRelation,
  NodeEnvelope,
  NodeLink,
  NodeRevision,
  NodeType,
  SmartCardLabel
} from '@opendkg/shared'

export type { LinkRelation, NodeEnvelope, NodeLink, NodeRevision, NodeType, SmartCardLabel }

export type Role = 'viewer' | 'member' | 'maintainer' | 'admin' | 'owner'

export interface SessionInfo {
  principal: {
    id: string
    kind: 'human' | 'agent' | 'system'
    displayName: string
    ownerPrincipalId: string | null
  }
  memberships: {
    workspaceId: string
    workspaceName: string | null
    role: Role
    moduleId: string | null
  }[]
}

export interface WorkspaceRow {
  id: string
  slug: string
  name: string
  visibility?: 'private' | 'public'
  description?: string
  isMember?: boolean
  memberRole?: string | null
  onlineCount?: number
  createdAt: string
}

export interface ProjectRow {
  id: string
  workspaceId: string
  slug: string
  name: string
  createdAt: string
}

export interface ModuleRow {
  id: string
  projectId: string
  slug: string
  name: string
}

export interface ModuleSummaryRow {
  moduleId: string
  workspaceId: string
  summary: string
  completedInterfaces?: string[]
  activeBlockers?: string[]
  specChanges?: string[]
  updatedBy: string
  updatedAt: string
}

export interface ModuleSubscriptionRow {
  id: string
  workspaceId: string
  upstreamModuleId: string
  downstreamModuleId: string
  createdBy: string
  createdAt: string
}

export interface PublicInvitationRow {
  id: string
  workspaceId: string
  role: Role
  moduleId: string | null
  label: string
  createdBy: string
  createdAt: string
  expiresAt: string
  acceptedAt: string | null
  acceptedBy: string | null
  revokedAt: string | null
}

export type NoteSortMode = 'pinned' | 'relevance' | 'updated' | 'created' | 'cited'
export type VerificationStatus = 'local_draft' | 'indexed' | 'dkg_verified'

export interface StructuredNoteMeta {
  tldr?: string
  key_facts?: string[]
  action_items?: { text: string; done: boolean; assignee: string | null }[]
  auto_tags?: string[]
  related_note_ids?: string[]
  semantic_terms?: Record<string, number>
  enrichment_mode?: SynthesisMode
  enrichment_provider?: string | null
  enrichment_model?: string | null
}

export interface EnrichedNoteItem extends NodeEnvelope {
  pinKey?: string | null
  colorToken?: string | null
  verificationStatus?: VerificationStatus
  sourceType?: string
  lastCitedAt?: string | null
  structuredMeta?: StructuredNoteMeta
}

export interface RadarEntry {
  module: ModuleRow
  summary: ModuleSummaryRow | null
}

export interface MemberRow {
  membershipId: string
  principalId: string
  displayName: string
  kind: 'human' | 'agent' | 'system'
  role: Role
  moduleId: string | null
  online?: boolean
  lastSeenAt?: string | null
}

export interface AgentRow {
  id: string
  displayName: string
  ownerPrincipalId: string | null
  status: 'active' | 'suspended' | 'revoked'
  capabilities: string[]
  role: Role
  presence?: 'online' | 'idle' | 'offline'
  lastHeartbeatAt?: string | null
  currentTaskId?: string | null
  note?: string | null
}

export interface TreeNode {
  node: NodeEnvelope
  children: TreeNode[]
}

export interface ProposalRow {
  id: string
  nodeId: string
  workspaceId: string
  baseVersion: number
  body: string
  summary: string
  authorPrincipalId: string
  status: 'open' | 'accepted' | 'rejected' | 'superseded'
  decidedBy: string | null
  decidedAt: string | null
  decisionNote: string | null
  createdAt: string
}

export interface BacklinkItem {
  relation: LinkRelation
  node: NodeEnvelope
}

export interface ProvenanceAckInfo {
  id: string
  revisionId: string
  peerId: string
  contentHash: string
  signature: string
  receivedAt: string
  verified: boolean
}

export interface ArchiveManifestInfo {
  revisionId: string
  nodeId: string
  workspaceId: string
  contentHash: string
  state: 'PENDING' | 'CONFIRMED' | 'FAILED'
  dkgRef: string | null
  createdAt: string
  confirmedAt: string | null
}

export interface MemoryRehydrateResult {
  revisionId: string
  fidelity: 'restored' | 'partial' | 'missing'
  content?: string
  hashMatches: boolean
}

export interface ProvenanceInfo {
  nodeId: string
  version: number
  dkgRef: string | null
  deliveryState: 'LOCAL_ONLY' | 'QUEUED_FOR_PEER' | 'DELIVERED_ACKED' | 'FAILED_RETRY' | 'CONFIRMED'
  fidelity: 'local_only' | 'confirmed' | 'restored' | 'partial' | 'missing'
  tier?: string | null
  archiveState?: string | null
  lastError?: string | null
  manifestDigest?: string | null
  acks?: ProvenanceAckInfo[]
  latestRevision: {
    id?: string
    version: number
    authorPrincipalId: string
    createdAt: string
    hash: string | null
  } | null
  revisionCount: number
}

export interface GithubRepositoryRow {
  id: string
  workspaceId: string
  moduleId: string | null
  fullName: string
  defaultBranch: string
  createdAt: string
  lastSyncedAt: string | null
}

export interface GithubObjectRow {
  id: string
  repoId: string
  kind: 'issue' | 'pull_request'
  number: number
  state: string
  title: string
  authorLogin: string
  checks: string
  reviewState: string
  bodyDigest: string
  updatedAt: string
  createdAt: string
}

export interface GithubRateLimitBudgetSnapshot {
  limit: number
  remaining: number
  resetAt: string | null
  paused: boolean
  pausedUntil: string | null
  minRemaining: number
}

export interface GithubReconcilerStatus {
  workspaceId: string
  budget: GithubRateLimitBudgetSnapshot
  etagCount: number
  lastRunAt: string | null
}

export interface GithubObjectComment {
  id: number
  author: string
  body: string
  createdAt: string
}

export interface GithubObjectDetails {
  body: string
  comments: GithubObjectComment[]
}

export interface GithubObjectDetailsEnvelope {
  untrusted: true
  source: 'github'
  trustLevel: 'external_untrusted'
  sanitizeNotice: string
  content: GithubObjectDetails
}

export interface GithubReconcileResult {
  syncedRepos: number
  skippedRepos: number
  objectsUpserted: number
  budget: GithubRateLimitBudgetSnapshot
}

export interface GithubAssignAgentResult {
  task: NodeEnvelope
  object: GithubObjectRow
}

export interface GithubCaptureDecisionResult {
  decision: NodeEnvelope
  archive: {
    revisionId: string
    state: 'PENDING' | 'CONFIRMED' | 'FAILED'
    dkgRef: string | null
  } | null
}

export interface LedgerEventRow {
  id: string
  seq: number
  type: string
  principalId: string
  nodeId: string | null
  nodeTitle: string | null
  nodeKey: string | null
  nodeType: string | null
  moduleId: string | null
  payload: Record<string, unknown>
  hash: string
  createdAt: string
}

export interface HeatmapCell {
  day: string
  bucket: string
  count: number
}

export interface LedgerVerifyResult {
  workspaceId: string
  valid: boolean
  checkedCount: number
  brokenAtSeq: number | null
  reason: string | null
}

export interface RollbackGroupTarget {
  nodeId: string
  version: number
}

export interface RollbackGroupResponse {
  rollbackGroupId: string
  reason: string | null
  items: NodeEnvelope[]
}

export type SynthesisMode = 'llm_synthesized' | 'extractive_fallback'

export type StudioArtifactKind = 'briefing' | 'architecture' | 'timeline' | 'mindmap'

export interface NotebookCitation {
  marker: number
  sourceId: string
  chunkId: string
  headingPath: string
  sourceTitle: string
  quote: string
}

export interface NotebookRow {
  id: string
  workspaceId: string
  projectId: string
  moduleId: string | null
  title: string
  editorDraft: string
  createdBy: string
  createdAt: string
  updatedAt: string
}

export interface NotebookSourceRow {
  id: string
  notebookId: string
  workspaceId: string
  sourceNodeId: string | null
  sourceType: string
  title: string
  dkgUal: string | null
  contentHash: string
  isSelected: boolean
  syncStatus: 'pending' | 'indexed' | 'error'
  syncError: string | null
  createdBy: string
  createdAt: string
  updatedAt: string
}

export interface NotebookNoteRow {
  id: string
  notebookId: string
  workspaceId: string
  noteNodeId: string | null
  originType: string
  title: string
  body: string
  citations: NotebookCitation[]
  promotedSourceId: string | null
  mode?: SynthesisMode
  provider?: string | null
  model?: string | null
  createdBy: string
  createdAt: string
}

export interface NotebookMessageRow {
  id: string
  notebookId: string
  role: 'user' | 'assistant'
  body: string
  citations: NotebookCitation[]
  mode?: SynthesisMode
  provider?: string | null
  model?: string | null
  createdBy: string
  createdAt: string
}

export interface NotebookChunkRow {
  id: string
  sourceId: string
  notebookId: string
  chunkIndex: number
  headingPath: string
  content: string
  sourceTitle: string
  sourceType: string
  sourceNodeId: string | null
  createdAt: string
}

export type LlmEgressPolicy = 'local_only' | 'byok_approved' | 'disabled'
export type AiEndpointClass = 'local' | 'external_byok' | 'offline_fallback'
export type AiBlockedReason = 'policy_disabled' | 'policy_local_only' | 'consent_required'

export interface NotebookAiStatus {
  configured: boolean
  mode: SynthesisMode
  provider: string | null
  model: string | null
  /** Effective policy: the more restrictive of the workspace and module policy. */
  egressPolicy?: LlmEgressPolicy
  workspacePolicy?: LlmEgressPolicy
  modulePolicy?: LlmEgressPolicy | null
  endpointClass?: AiEndpointClass
  consentRecorded?: boolean
  blockedReason?: AiBlockedReason | null
  keySource?: 'none' | 'env' | 'injected' | 'workspace_byok' | 'user_byok'
  embedding?: { provider: string; model: string; endpointClass: Exclude<AiEndpointClass, 'offline_fallback'> } | null
  configError?: string | null
}

export interface AiSettingsResponse {
  workspaceId: string
  moduleId: string | null
  workspacePolicy: LlmEgressPolicy
  modulePolicy: LlmEgressPolicy | null
  egressPolicy: LlmEgressPolicy
  consentRecorded: boolean
  consentRecordedAt: string | null
  disclosure: NotebookAiStatus
  byok: {
    enabled: boolean
    workspace: { configured: true; provider: string; model: string | null; updatedAt: string } | null
    user: { configured: true; provider: string; model: string | null; updatedAt: string } | null
  }
}

export interface NotebookDetailResponse {
  notebook: NotebookRow
  sources: NotebookSourceRow[]
  messages: NotebookMessageRow[]
  notes: NotebookNoteRow[]
  aiStatus?: NotebookAiStatus
}

export type WhiteboardExportFormat = 'svg' | 'png' | 'pdf'

export interface WhiteboardRow {
  id: string
  nodeId: string
  workspaceId: string
  projectId: string
  moduleId: string | null
  title: string
  sceneId: string
  snapshotRevision: number
  pendingUpdatesCount: number
  createdBy: string
  createdAt: string
  updatedAt: string
}

export interface WhiteboardSnapshotRow {
  id: string
  whiteboardId: string
  revision: number
  stateBase64: string
  elementCount: number
  restoredFromRevision: number | null
  reason: string
  authorPrincipalId: string
  createdAt: string
}

export interface ResolvedWhiteboardCard {
  id: string
  whiteboardId: string
  cardNodeId: string
  elementId: string
  refNodeId: string | null
  x: number
  y: number
  w: number
  h: number
  createdBy: string
  createdAt: string
  updatedAt: string
  available: boolean
  label: string
  node: {
    id: string
    type: string
    key: string
    title: string
    status: string
    moduleId: string | null
    updatedAt: string
    dkgRef: string | null
    meta: Readonly<Record<string, unknown>>
  } | null
}

export interface WhiteboardDetailResponse {
  whiteboard: WhiteboardRow
  stateBase64: string
  snapshotRevision: number
  pendingUpdatesCount: number
  cards: ResolvedWhiteboardCard[]
  snapshots: WhiteboardSnapshotRow[]
}

export interface WhiteboardExportResponse {
  fileNode: NodeEnvelope
  link: NodeLink
  format: WhiteboardExportFormat
  mimeType: string
  byteLength: number
  fileName: string
  contentBase64: string
  contentText?: string
}

export interface DocumentRow {
  id: string
  workspaceId: string
  projectId: string
  moduleId: string | null
  fileNodeId: string | null
  folderPath: string
  filename: string
  title: string
  mimeType: string
  currentVersion: number
  currentSha256: string
  currentByteSize: number
  extractionStatus: 'pending' | 'indexed' | 'failed'
  extractionError: string | null
  metadata: Record<string, unknown>
  createdBy: string
  updatedBy: string
  createdAt: string
  updatedAt: string
  deletedAt: string | null
}

export interface DocumentVersionRow {
  id: string
  documentId: string
  workspaceId: string
  versionNumber: number
  objectKey: string
  sha256: string
  byteSize: number
  mimeType: string
  extractedText: string
  preview: Record<string, unknown>
  createdBy: string
  createdAt: string
}

export interface DocumentExtractionRow {
  id: string
  documentId: string
  versionNumber: number
  workspaceId: string
  moduleId: string | null
  proposalId: string | null
  targetNodeId: string | null
  targetType: string
  proposedTitle: string
  proposedBody: string
  framedContent: string
  trust: string
  status: 'pending' | 'approved' | 'rejected'
  promotedNodeId: string | null
  createdBy: string
  decidedBy: string | null
  decidedAt: string | null
  decisionNote: string | null
  createdAt: string
}

export interface DocumentSearchHit {
  chunkId: string
  documentId: string
  versionNumber: number
  workspaceId: string
  moduleId: string | null
  documentTitle: string
  filename: string
  folderPath: string
  mimeType: string
  chunkIndex: number
  headingPath: string
  content: string
  score: number
  ftsScore: number
  semanticScore: number
}

export interface DocumentDetailResponse {
  document: DocumentRow
  versions: DocumentVersionRow[]
  extractions: DocumentExtractionRow[]
}

export interface DocumentPreviewResponse {
  document: DocumentRow
  version: DocumentVersionRow
  preview: Record<string, unknown>
  framedText: string
  trust: string
}

export interface AnnotationMeta {
  threadNodeId: string
  kind: 'annotation'
  anchorQuote: string | null
  lineStart: number | null
  lineEnd: number | null
  resolved: boolean
}

export interface AnnotationItem extends NodeEnvelope {
  type: 'message'
  meta: Readonly<Record<string, unknown>> & Partial<AnnotationMeta>
}

export interface ProblemDetail {
  type?: string
  title: string
  status: number
  code?: string
  detail?: string
}

export interface AnalyticsDailyPoint {
  date: string
  total: number
  human: number
  agent: number
  system: number
  creates: number
  updates: number
  reverts: number
  links: number
  github: number
  dkg: number
}

export interface AnalyticsContributorAction {
  seq: number
  id: string
  type: string
  nodeId: string | null
  nodeTitle: string | null
  nodeType: string | null
  createdAt: string
}

export interface AnalyticsContributor {
  principalId: string
  displayName: string
  kind: 'human' | 'agent' | 'system'
  role: string
  totalEvents: number
  creates: number
  updates: number
  reverts: number
  githubEvents: number
  dkgEvents: number
  firstActiveAt: string
  lastActiveAt: string
  actions: AnalyticsContributorAction[]
}

export interface AnalyticsGraphNode {
  id: string
  rawId: string
  category: 'actor' | 'entity'
  kind: string
  actorKind?: 'human' | 'agent' | 'system'
  label: string
  subtitle: string
  status?: string
  version?: number
  moduleId?: string | null
  memoryTier?: 'local' | 'wm' | 'swm' | 'archive'
  dkgRef?: string | null
  activityCount: number
  firstSeenAt: string
  lastActiveAt: string
}

export interface AnalyticsGraphEdge {
  id: string
  source: string
  target: string
  relation: string
  kind: 'knowledge' | 'activity'
  principalId?: string
  seq?: number
  timestamp: string
}

export interface AnalyticsTimelineEntry {
  seq: number
  id: string
  type: string
  principalId: string
  principalName: string
  principalKind: 'human' | 'agent' | 'system'
  nodeId: string | null
  nodeTitle: string | null
  nodeType: string | null
  moduleId: string | null
  createdAt: string
  summary: string
}

export interface WorkspaceAnalytics {
  workspaceId: string
  windowDays: number
  generatedAt: string
  summary: {
    totalNodes: number
    totalLinks: number
    totalEvents: number
    totalContributors: number
    humanCount: number
    agentCount: number
    systemCount: number
    verifiedNodes: number
    openTasks: number
    doneTasks: number
    blockedTasks: number
    chainValid: boolean
    chainCheckedCount: number
  }
  dailyActivity: AnalyticsDailyPoint[]
  contributors: AnalyticsContributor[]
  byNodeType: { type: string; count: number; verified: number }[]
  byEventType: { type: string; count: number }[]
  memoryTiers: {
    localOnly: number
    wm: number
    swm: number
    archiveConfirmed: number
    failed: number
  }
  moduleBreakdown: {
    moduleId: string
    moduleName: string
    nodeCount: number
    eventCount: number
  }[]
  graph: {
    nodes: AnalyticsGraphNode[]
    edges: AnalyticsGraphEdge[]
    timeline: AnalyticsTimelineEntry[]
  }
}

export interface GraphComputerProgramInfo {
  operationIri: string
  programIri: string
  name: string
  version: string
  language: 'typescript-v1'
  description: string
  sourceHash: string
  bindingDigest: string
  requiredTools: string[]
  executionMode: 'dkg-daemon-wasm' | 'local-wasm-sandbox'
  wasmModuleSha256: string
}

export interface WasmKernelMetadata {
  wasmModuleSha256: string
  byteLength: number
  exports: string[]
  validated: boolean
}

export interface GraphComputerExecutionRecord {
  invocationId: string
  workspaceId?: string
  operationIri: string
  programIri: string
  executionMode: 'dkg-daemon-wasm' | 'local-wasm-sandbox'
  verdict: 'PASS' | 'FAIL'
  target: string
  checkedCount: number
  passedCount: number
  failedCount: number
  witnessHex: string
  wasmModuleSha256: string
  bindingDigest: string
  durationMs: number
  executedAt: string
}

export interface PublicationBoundaryPolicy {
  version: number
  sourceDoc: string
  private: { deny: string[] }
  excludePaths: string[]
  secretRules: { id: string; description: string; pattern: string }[]
}

export interface PublicationBoundaryDecision {
  allowed: boolean
  decision: 'allow' | 'deny_path' | 'deny_secret'
  matchedRule: string | null
  normalizedPath: string
  reason: string
}

export interface RevisionVerificationReport {
  nodeId: string
  nodeKey: string
  nodeType: string
  verdict: 'PASS' | 'FAIL'
  code: string
  detail: string
  checkedVersions: number[]
  checks: {
    version: number
    revisionId: string
    ok: boolean
    code: string
    detail: string
    canonicalDigest: string | null
    contentHash: string
    chunkCount: number
  }[]
  boundary: PublicationBoundaryDecision
  wasm: {
    executed: boolean
    wasmModuleSha256: string
    digestMatch: boolean
    dagValid: boolean
    chunksValid: boolean
    witnessHex: string
    durationMs: number
  }
  checkedAt: string
}

export interface WorkspaceProgramVerifyResponse {
  workspaceId: string
  chain: LedgerVerifyResult
  execution: GraphComputerExecutionRecord
  summary: {
    totalChecked: number
    passed: number
    failed: number
    boundaryWarnings: number
  }
  results: RevisionVerificationReport[]
}

export interface ProjectionIngestResponse {
  kind: string
  graphSlug: string
  mountPath: string
  title: string
  markdown: string
  contentHash: string
  boundary: PublicationBoundaryDecision
  metadata: Record<string, unknown>
  node: NodeEnvelope | null
}

export interface GithubWebhookStatus {
  workspaceId: string
  configured: boolean
  endpointPath: string
  supportedEvents: string[]
  recentDeliveries: { deliveryId: string; receivedAt: string }[]
  recentEvents: LedgerEventRow[]
}

export interface GithubWebhookSimulateResult {
  accepted: boolean
  signatureVerified: boolean
  signatureMode: 'configured_secret' | 'ephemeral_self_test'
  deliveryId: string
  event: string
  object: GithubObjectRow | null
}

export type GraphEntityType =
  | 'module'
  | 'page'
  | 'note'
  | 'notebook'
  | 'notebook_source'
  | 'task'
  | 'handoff'
  | 'decision'
  | 'github_issue'
  | 'github_pull_request'
  | 'document'
  | 'whiteboard'
  | 'actor'
  | 'knowledge_asset'
  | 'peer'

export type GraphMemoryTier = 'local' | 'wm' | 'swm' | 'archive'

export type GraphDeliveryState =
  | 'LOCAL_ONLY'
  | 'QUEUED_FOR_PEER'
  | 'DELIVERED_ACKED'
  | 'FAILED_RETRY'

export interface PeerAckSummary {
  peerId: string
  revisionId: string
  verified: boolean
  receivedAt: string
}

export interface NodeSyncTelemetry {
  memoryTier: GraphMemoryTier
  deliveryState: GraphDeliveryState
  dkgRef: string | null
  archiveState: 'PENDING' | 'CONFIRMED' | 'FAILED' | null
  swmExpiresAt: string | null
  swmTtlSecondsRemaining: number | null
  ttlWarning: boolean
  verifiedAckCount: number
  expectedPeerCount: number
  peerAcks: PeerAckSummary[]
  lastError: string | null
}

export interface WorkspaceGraphNode {
  id: string
  entityType: GraphEntityType
  workspaceId: string
  projectId: string | null
  moduleId: string | null
  key: string
  title: string
  status: string
  authorId: string | null
  updatedBy: string | null
  createdAt: string | null
  updatedAt: string | null
  dkgRef: string | null
  meta: Record<string, unknown>
  telemetry: NodeSyncTelemetry
}

export interface WorkspaceGraphEdge {
  id: string
  source: string
  target: string
  relation: string
  meta?: Record<string, unknown>
}

export interface WorkspaceGraphResponse {
  workspaceId: string
  rootNodeId: string | null
  depth: number | null
  nodes: WorkspaceGraphNode[]
  edges: WorkspaceGraphEdge[]
  totalNodes: number
  totalEdges: number
  limit: number
  cursor: string | null
  nextCursor: string | null
  hasMore: boolean
  counts: {
    byEntityType: Record<string, number>
    byMemoryTier: Record<GraphMemoryTier, number>
    byDeliveryState: Record<GraphDeliveryState, number>
    ttlWarnings: number
  }
}

export interface WorkspaceGraphQuery {
  moduleId?: string | null
  projectId?: string | null
  rootNodeId?: string | null
  depth?: 1 | 2 | 3
  entityTypes?: GraphEntityType[]
  memoryTier?: GraphMemoryTier[]
  deliveryState?: GraphDeliveryState[]
  authorId?: string | null
  from?: string
  to?: string
  q?: string
  limit?: number
  cursor?: string | null
}

export interface SyncTelemetryEvent {
  workspaceId: string
  nodeId?: string | null
  moduleId?: string | null
  kind: string
  revisionId?: string
  peerId?: string
  bundleId?: string
  tier?: GraphMemoryTier
  deliveryState?: string
  dkgRef?: string | null
  archiveState?: 'PENDING' | 'CONFIRMED' | 'FAILED' | null
  lastError?: string | null
  verifiedAckCount?: number
  expectedPeerCount?: number
  peerSet?: string[]
  nodeIds?: string[]
  timestamp: string
}
