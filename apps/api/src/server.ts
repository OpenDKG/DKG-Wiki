// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { NodeEnvelope } from '@opendkg/shared'
import { canonicalJson, fractionalMidpoint, numberToPinKey, sha256Hex } from '@opendkg/core'
import {
  DuplicateLinkError,
  DuplicateMembershipError,
  DuplicateNodeKeyError,
  NodeDeletedError,
  NodeNotFoundError,
  ProposalClosedError,
  ProposalNotFoundError,
  StaleProposalError,
  VersionConflictError,
  type IdentityStore,
  type NodeStore,
  type NoteSortMode,
  type PrincipalRow,
  type VerificationStatus
} from '@opendkg/db'
import { GraphComputerClient } from '@opendkg/dkg-memory'
import { createAiProvidersFromEnv } from './ai-provider.js'
import { createByokVault, loadMasterSecret } from './ai-byok.js'
import { createAiRuntime } from './ai-runtime.js'
import { handleAiSettingsRoutes } from './routes/ai-settings.js'
import { createNoteEnrichmentWorker } from './enrichment.js'
import {
  asRecord,
  optionalString,
  optionalStringArray,
  parseOffset,
  parsePositiveLimit,
  readJsonBody,
  readRawBody,
  requiredString,
  sendJson,
  sendProblem,
  type ApiOptions,
  type RouteContext
} from './http.js'
import { reconcileMentions, rewriteReferencesOnKeyRename } from './mentions.js'
import { PresenceTracker } from './presence.js'
import { ExtractionSecurityError } from './extractors.js'
import { FileTooLargeError, StorageBackendError, StoragePathError } from './storage.js'
import { handleAgentsExtra } from './routes/agents-extra.js'
import { handleAnalyticsRoutes } from './routes/analytics.js'
import { handleAnnotationRoutes } from './routes/annotations.js'
import { handleDocumentRoutes } from './routes/documents.js'
import { handleGithubFileRoutes, type GithubAgentPolicyState } from './routes/github-files.js'
import { handleGroupRoutes } from './routes/groups.js'
import { DEFAULT_SIDEKICK_URL, handleSidekickRoutes, type SidekickBridgeState } from './routes/sidekick.js'
import { handleWorkflowRoutes } from './routes/workflows.js'
import { handleFinanceRoutes } from './routes/finance.js'
import { handleSwarmCommunityRoutes } from './routes/swarm-community.js'
import { handleAuthRoutes } from './routes/auth.js'
import { handleFederationRoutes } from './routes/federation.js'
import { attachSyncTelemetry, handleWorkspaceGraphRoutes } from './routes/graph.js'
import { handleGithubExtra } from './routes/github-extra.js'
import { handleGraphComputerRoutes } from './routes/graph-computer.js'
import { handleLedgerRollbackGroup } from './routes/ledger-rollback-group.js'
import { handleLedgerVerify } from './routes/ledger-verify.js'
import { handleMemoryRoutes, resolveNodeProvenance } from './routes/memory.js'
import { createAiHarnessController } from './ai-harnesses.js'
import { handleAiHarnessRoutes } from './routes/ai-harnesses.js'
import {
  createMcpOAuthController,
  handleMcpHttpRoutes,
  isAllowedPublicMcpPath,
  isPublicForwardedRequest
} from './routes/mcp-http.js'
import { createRelayController, handleRelayRoutes } from './routes/relay.js'
import { handleNotebookRoutes } from './routes/notebooks.js'
import { handleTaskDelegationRoutes } from './routes/tasks-delegation.js'
import { handleWhiteboardRoutes } from './routes/whiteboards.js'
import { getOrCreateWhiteboardHub } from './whiteboard-hub.js'
import { authorize, generateToken, hashToken, principalForToken, type Action } from '@opendkg/identity'
import { capabilitiesFor, GithubReconciler, mapEvent, verifySignature } from '@opendkg/github'
import {
  canAcknowledge,
  canClose,
  guardTransition,
  validateHandoff,
  type TaskStatus
} from '@opendkg/agents'
import {
  ValidationError,
  parseLimitQuery,
  parseOffsetQuery,
  validateCreateLinkBody,
  validateCreateNodeBody,
  validatePatchNodeBody,
  validatePositiveInt,
  validateRole,
  validateTaskTransitionBody
} from './validation.js'

export type { ApiOptions } from './http.js'

const PROTECTED_KNOWLEDGE_TYPES = new Set(['page', 'decision'])
const PUBLISHED_STATUSES = new Set(['published', 'archived', 'approved'])

function isHiddenFinanceNodeForCaller(
  node: Pick<NodeEnvelope, 'meta'>,
  isHumanAdmin: boolean
): boolean {
  if (node.meta?.kind !== 'opendkg_finance_entry') return false
  const finance = node.meta.finance as Record<string, unknown> | undefined
  if (finance?.visibility === 'public') return false
  return !isHumanAdmin
}

async function authenticate(
  request: IncomingMessage,
  identity: IdentityStore
): Promise<PrincipalRow | null> {
  const header = request.headers.authorization
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null
  const token = header.slice('Bearer '.length).trim()
  if (token.length === 0) return null
  return principalForToken(identity, hashToken(token))
}

async function publishLatest(
  bus: ApiOptions['bus'],
  store: NodeStore,
  workspaceId: string
): Promise<void> {
  if (!bus) return
  const [event] = await store.events(workspaceId, 1)
  if (event) bus.publish(event)
}

interface TreeNode<T> {
  node: T
  children: TreeNode<T>[]
}

/** Page keys are slash paths; a missing intermediate page simply becomes a root. */
export function buildTree<T extends { key: string }>(items: T[]): TreeNode<T>[] {
  const entries = new Map<string, TreeNode<T>>(
    items.map((item) => [item.key, { node: item, children: [] as TreeNode<T>[] }])
  )
  const roots: TreeNode<T>[] = []
  for (const entry of entries.values()) {
    const slash = entry.node.key.lastIndexOf('/')
    const parent = slash > 0 ? entries.get(entry.node.key.slice(0, slash)) : undefined
    if (parent) parent.children.push(entry)
    else roots.push(entry)
  }
  return roots
}

function pinKeyFromMeta(meta: Record<string, unknown>): string | null {
  if (typeof meta.pinKey === 'string' && meta.pinKey.length > 0) return meta.pinKey
  if (typeof meta.pinOrder === 'string' && meta.pinOrder.length > 0) return meta.pinOrder
  if (typeof meta.pinOrder === 'number' && Number.isFinite(meta.pinOrder)) return numberToPinKey(meta.pinOrder)
  return null
}

const VALID_VERIFICATIONS = new Set<VerificationStatus>(['local_draft', 'indexed', 'dkg_verified'])
const VALID_NOTE_SORTS = new Set<NoteSortMode>(['pinned', 'relevance', 'updated', 'created', 'cited'])

export function createApiServer(options: ApiOptions): Server {
  const { store, identity, teams, proposals, tasks, github, ledger, notes } = options
  const presence = options.presence ?? new PresenceTracker()
  const envAiProviders =
    options.llmProvider === undefined || options.embeddingProvider === undefined
      ? createAiProvidersFromEnv()
      : null
  const llmProvider = options.llmProvider !== undefined ? options.llmProvider : envAiProviders?.llm ?? null
  const embeddingProvider =
    options.embeddingProvider !== undefined ? options.embeddingProvider : envAiProviders?.embedding ?? null
  const masterSecret = loadMasterSecret()
  const aiRuntime =
    options.aiRuntime ??
    createAiRuntime({
      settings: options.aiSettings ?? null,
      llm: llmProvider,
      embedding: embeddingProvider,
      defaultSource: options.llmProvider !== undefined || options.embeddingProvider !== undefined ? 'injected' : 'env',
      vault: masterSecret ? createByokVault(masterSecret) : null
    })
  const enrichment = notes
    ? createNoteEnrichmentWorker({ store, notes, enricher: options.noteEnricher, aiRuntime })
    : null
  let defaultGithubReconciler: GithubReconciler | undefined = options.githubReconciler
  const getGithubReconciler = (): GithubReconciler => {
    if (!defaultGithubReconciler) {
      defaultGithubReconciler = new GithubReconciler()
    }
    return defaultGithubReconciler
  }
  let defaultGraphComputer: GraphComputerClient | undefined = options.graphComputer
  const getGraphComputer = (): GraphComputerClient => {
    if (!defaultGraphComputer) {
      defaultGraphComputer = new GraphComputerClient({
        baseUrl: process.env.DKG_URL,
        authToken: process.env.DKG_API_KEY ?? process.env.DKG_TOKEN
      })
    }
    return defaultGraphComputer
  }
  let webhookSystemPrincipalId: string | null = null
  const ensureWebhookSystemPrincipalId = async (): Promise<string> => {
    if (!webhookSystemPrincipalId) {
      const created = await identity.createPrincipal({
        kind: 'system',
        displayName: 'GitHub Webhook',
        capabilities: []
      })
      webhookSystemPrincipalId = created.id
    }
    return webhookSystemPrincipalId
  }

  let effectiveFederationEngine = options.federationEngine
  let bootstrapInFlight = false
  const sidekickBridgeState: SidekickBridgeState = {
    url: process.env.OPENDKG_SIDEKICK_URL?.trim() || DEFAULT_SIDEKICK_URL,
    token: null
  }
  const githubAgentPolicy: GithubAgentPolicyState = {
    mode: 'read_stage'
  }
  const relayController = createRelayController({
    dataDir: options.relayDataDir,
    initialMode: options.initialDkgTransportMode,
    initialRelayUrl: options.initialRelayUrl,
    fetchImpl: options.relayFetch
  })
  const harnessController = createAiHarnessController({
    dataDir: options.relayDataDir,
    detectOptions: options.aiHarnessDetectOptions
  })
  const publicMcpOnly = options.publicMcpOnly ?? process.env.OPENDKG_PUBLIC_MCP_ONLY === 'true'
  const mcpOAuthController = createMcpOAuthController({
    identity,
    dataDir: options.relayDataDir,
    publicUrl: options.publicUrl ?? process.env.OPENDKG_PUBLIC_URL,
    publicAllowedHosts:
      options.publicAllowedHosts ??
      (process.env.OPENDKG_PUBLIC_HOSTS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
  })

  const server = createServer((request, response) => {
    response.setHeader('x-content-type-options', 'nosniff')
    response.setHeader('x-frame-options', 'DENY')
    response.setHeader('referrer-policy', 'no-referrer')
    response.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=()')

    const parsedPath = (request.url ?? '/').split('?')[0] ?? '/'
    if (publicMcpOnly && isPublicForwardedRequest(request) && !isAllowedPublicMcpPath(parsedPath)) {
      sendJson(response, 404, { error: 'not_found', message: 'Not found' })
      return
    }
    const isMcpEndpoint =
      parsedPath === '/mcp' || parsedPath.startsWith('/.well-known/oauth-') || parsedPath.startsWith('/oauth/')

    if (options.corsOrigin && !isMcpEndpoint) {
      response.setHeader('access-control-allow-origin', options.corsOrigin)
      response.setHeader('access-control-allow-methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS')
      response.setHeader('access-control-allow-headers', 'authorization,content-type,if-match')
      response.setHeader('access-control-expose-headers', 'etag,location')
      if (request.method === 'OPTIONS') {
        response.writeHead(204)
        response.end()
        return
      }
    }

    const getLocalApiBaseUrl = (): string => {
      const addr = server.address()
      if (addr && typeof addr !== 'string') {
        const h = addr.address === '0.0.0.0' || addr.address === '::' ? '127.0.0.1' : addr.address
        const formattedHost = h.includes(':') ? `[${h}]` : h
        return `http://${formattedHost}:${addr.port}`
      }
      return 'http://127.0.0.1:3929'
    }

    void (async () => {
      const url = new URL(request.url ?? '/', 'http://localhost')
      const segments = url.pathname.split('/').filter(Boolean)

      if (
        await handleMcpHttpRoutes({
          request,
          response,
          url,
          identity,
          controller: mcpOAuthController,
          getLocalApiBaseUrl,
          version: options.version
        })
      ) {
        return
      }

      const principal = await authenticate(request, identity)

      const denied = async (action: Action, workspaceId: string, moduleId?: string | null) => {
        if (!principal) {
          sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
          return true
        }
        const allowed = await authorize(identity, principal.id, action, { workspaceId, moduleId })
        if (!allowed) {
          sendProblem(response, 403, 'forbidden', `Requires ${action} in this workspace`)
          return true
        }
        return false
      }

      const verifyHierarchy = async (
        workspaceId: string,
        projectId?: string,
        moduleId?: string | null
      ): Promise<boolean> => {
        if (projectId !== undefined) {
          const project = await teams.getProject(projectId)
          if (!project || project.workspaceId !== workspaceId) {
            sendProblem(response, 400, 'invalid_scope', 'Project does not belong to this workspace')
            return false
          }
        }
        if (moduleId !== undefined && moduleId !== null) {
          const mod = await teams.getModule(moduleId)
          if (!mod) {
            sendProblem(response, 400, 'invalid_scope', 'Module not found')
            return false
          }
          if (projectId !== undefined && mod.projectId !== projectId) {
            sendProblem(response, 400, 'invalid_scope', 'Module does not belong to this project')
            return false
          }
          if (projectId === undefined) {
            const modProject = await teams.getProject(mod.projectId)
            if (!modProject || modProject.workspaceId !== workspaceId) {
              sendProblem(response, 400, 'invalid_scope', 'Module does not belong to this workspace')
              return false
            }
          }
        }
        return true
      }

      type ReadScope = { ok: true; moduleId?: string; allowedModuleIds?: string[] } | { ok: false }
      const resolveReadableScope = async (
        workspaceId: string,
        requestedModuleId?: string | null
      ): Promise<ReadScope> => {
        if (requestedModuleId) {
          if (await denied('read', workspaceId, requestedModuleId)) return { ok: false }
          if (!(await verifyHierarchy(workspaceId, undefined, requestedModuleId))) return { ok: false }
          return { ok: true, moduleId: requestedModuleId }
        }
        if (!principal) {
          sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
          return { ok: false }
        }
        if (await authorize(identity, principal.id, 'read', { workspaceId, moduleId: null })) {
          return { ok: true }
        }
        const mods = await teams.listModulesForWorkspace(workspaceId)
        const allowed: string[] = []
        for (const mod of mods) {
          if (await authorize(identity, principal.id, 'read', { workspaceId, moduleId: mod.id })) {
            allowed.push(mod.id)
          }
        }
        if (allowed.length === 0) {
          sendProblem(response, 403, 'forbidden', 'Requires read in this workspace')
          return { ok: false }
        }
        return { ok: true, allowedModuleIds: allowed }
      }

      const routeCtx: RouteContext = {
        request,
        response,
        url,
        segments,
        principal,
        options: effectiveFederationEngine !== options.federationEngine
          ? { ...options, federationEngine: effectiveFederationEngine }
          : options,
        presence,
        denied,
        resolveReadableScope,
        publishLatest: (workspaceId) => publishLatest(options.bus, store, workspaceId),
        getGithubReconciler,
        getGraphComputer
      }

      if (request.method === 'GET' && (url.pathname === '/healthz' || url.pathname === '/api/health')) {
        sendJson(response, 200, { status: 'ok', version: options.version })
        return
      }

      if (request.method === 'GET' && url.pathname === '/readyz') {
        const ready = (await options.isReady?.()) ?? true
        if (ready) sendJson(response, 200, { status: 'ready' })
        else sendProblem(response, 503, 'not_ready', 'Service is not ready')
        return
      }

      const isLoopbackRequest = (req: IncomingMessage): boolean => {
        if (req.headers['x-forwarded-for'] !== undefined || req.headers.forwarded !== undefined) {
          return false
        }
        const addr = req.socket?.remoteAddress ?? ''
        return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
      }

      const checkBootstrapAccess = (req: IncomingMessage, suppliedToken?: string): boolean => {
        const configured = options.bootstrapToken?.trim() ?? ''
        if (configured.length > 0) {
          const headerTok = typeof req.headers['x-bootstrap-token'] === 'string' ? req.headers['x-bootstrap-token'].trim() : ''
          const candidate = suppliedToken?.trim() || headerTok
          const a = Buffer.from(candidate, 'utf8')
          const b = Buffer.from(configured, 'utf8')
          return a.length === b.length && timingSafeEqual(a, b)
        }
        return isLoopbackRequest(req)
      }

      if (segments[0] === 'api' && segments[1] === 'v1' && segments[2] === 'auth') {
        const authPrincipal = await authenticate(request, identity)
        if (
          await handleAuthRoutes({
            request,
            response,
            segments,
            principal: authPrincipal,
            identity,
            store,
            registrationMode: options.registrationMode,
            communityWorkspaceId: options.communityWorkspaceId,
            sendJson,
            sendProblem,
            readJsonBody
          })
        ) {
          return
        }
      }

      if (request.method === 'GET' && url.pathname === '/api/v1/bootstrap/status') {
        if (!checkBootstrapAccess(request)) {
          sendProblem(
            response,
            403,
            'bootstrap_forbidden',
            'First-run bootstrap is restricted to loopback (127.0.0.1) unless a bootstrap token is configured'
          )
          return
        }
        const initialized = await identity.hasAnyWorkspace()
        sendJson(response, 200, { initialized })
        return
      }

      if (request.method === 'POST' && url.pathname === '/api/v1/bootstrap/init') {
        if (bootstrapInFlight || (await identity.hasAnyWorkspace())) {
          sendProblem(response, 409, 'already_initialized', 'Workspace is already initialized; sign in with an existing token')
          return
        }
        bootstrapInFlight = true
        try {
          const body = asRecord(await readJsonBody(request))
          const bodyBootstrapToken = optionalString(body, 'bootstrapToken')
          if (!checkBootstrapAccess(request, bodyBootstrapToken)) {
            sendProblem(
              response,
              403,
              'bootstrap_forbidden',
              'First-run bootstrap is restricted to loopback (127.0.0.1) unless a valid bootstrap token is supplied'
            )
            return
          }
          if (await identity.hasAnyWorkspace()) {
            sendProblem(response, 409, 'already_initialized', 'Workspace is already initialized; sign in with an existing token')
            return
          }
          const workspaceName = optionalString(body, 'workspaceName')?.trim() || 'OpenDKG Local'
          const adminName = optionalString(body, 'adminName')?.trim() || 'Admin'
          const projectName = optionalString(body, 'projectName')?.trim() || 'Core'
          const moduleName = optionalString(body, 'moduleName')?.trim() || 'Workspace'
          const slugify = (v: string, fb: string) => {
            const s = v.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
            return s.length > 0 ? s : fb
          }
          const workspaceSlug = optionalString(body, 'workspaceSlug')?.trim() || slugify(workspaceName, 'default')
          const projectSlug = slugify(projectName, 'core')
          const moduleSlug = slugify(moduleName, 'workspace')

          const workspace = await identity.createWorkspace({ slug: workspaceSlug, name: workspaceName })
          const admin = await identity.createPrincipal({ kind: 'human', displayName: adminName })
          await identity.createMembership({ workspaceId: workspace.id, principalId: admin.id, role: 'admin' })
          const project = await identity.createProject({ workspaceId: workspace.id, slug: projectSlug, name: projectName })
          const mod = await identity.createModule({ projectId: project.id, slug: moduleSlug, name: moduleName })

          const token = generateToken()
          await identity.createToken({
            principalId: admin.id,
            tokenHash: hashToken(token),
            label: 'initial'
          })

          sendJson(response, 201, {
            workspace: { id: workspace.id, slug: workspace.slug, name: workspace.name },
            principal: { id: admin.id, displayName: admin.displayName },
            project: { id: project.id, slug: projectSlug, name: projectName },
            module: { id: mod.id, slug: mod.slug, name: mod.name },
            token
          })
          return
        } finally {
          bootstrapInFlight = false
        }
      }

      if (request.method === 'GET' && url.pathname === '/api/v1/session') {
        if (!principal) {
          sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
          return
        }
        const memberships = await identity.listMembershipsForPrincipal(principal.id)
        const enriched = []
        for (const membership of memberships) {
          const workspace = await identity.getWorkspace(membership.workspaceId)
          enriched.push({
            workspaceId: membership.workspaceId,
            workspaceName: workspace?.name ?? null,
            role: membership.role,
            moduleId: membership.moduleId
          })
        }
        sendJson(response, 200, {
          principal: {
            id: principal.id,
            kind: principal.kind,
            displayName: principal.displayName,
            ownerPrincipalId: principal.ownerPrincipalId
          },
          memberships: enriched
        })
        return
      }

      if (
        await handleRelayRoutes({
          request,
          response,
          url,
          principal,
          relayController
        })
      ) {
        return
      }

      if (
        await handleAiHarnessRoutes({
          request,
          response,
          url,
          principal,
          harnessController
        })
      ) {
        return
      }

      const isV1 = segments[0] === 'api' && segments[1] === 'v1'

      if (
        await handleMemoryRoutes({
          request,
          response,
          url,
          segments,
          principal,
          store,
          memory: options.memory,
          memoryStore: options.memoryStore,
          denied,
          sendJson: (status, body, headers) => sendJson(response, status, body, headers),
          sendProblem: (status, code, title, detail) => sendProblem(response, status, code, title, detail),
          readJsonBody: () => readJsonBody(request),
          publishLatest: (workspaceId) => publishLatest(options.bus, store, workspaceId)
        })
      ) {
        return
      }

      if (
        await handleWorkflowRoutes({
          request,
          response,
          url,
          segments,
          principal,
          store,
          identity,
          teams,
          memory: options.memory,
          communityHubUrl: options.communityHubUrl,
          swarmDispatchSecret: options.swarmDispatchSecret,
          communityWorkspaceId: options.communityWorkspaceId,
          aiRuntime,
          harnessController,
          sidekickBridgeState,
          denied,
          sendJson: (res, status, body) => sendJson(res, status, body),
          sendProblem: (res, status, code, title, detail) => sendProblem(res, status, code, title, detail),
          readJsonBody
        })
      ) {
        return
      }

      if (
        await handleSwarmCommunityRoutes({
          request,
          response,
          url,
          segments,
          principal,
          store,
          identity,
          teams,
          dispatchSecret: options.swarmDispatchSecret,
          communityWorkspaceId: options.communityWorkspaceId,
          sendJson: (res, status, body) => sendJson(res, status, body),
          sendProblem: (res, status, code, title, detail) => sendProblem(res, status, code, title, detail),
          readJsonBody
        })
      ) {
        return
      }

      if (
        await handleFinanceRoutes({
          request,
          response,
          url,
          segments,
          principal,
          store,
          teams,
          denied,
          sendJson: (res, status, body) => sendJson(res, status, body),
          sendProblem: (res, status, code, title, detail) => sendProblem(res, status, code, title, detail),
          readJsonBody
        })
      ) {
        return
      }

      if (
        await handleSidekickRoutes({
          request,
          response,
          url,
          segments,
          principal,
          store,
          whiteboards: options.whiteboards,
          bridgeState: sidekickBridgeState,
          denied,
          sendJson: (res, status, body) => sendJson(res, status, body),
          sendProblem: (res, status, code, title, detail) => sendProblem(res, status, code, title, detail),
          readJsonBody
        })
      ) {
        return
      }

      if (
        await handleGroupRoutes({
          request,
          response,
          url,
          segments,
          principal,
          store,
          bridgeState: sidekickBridgeState,
          denied,
          sendJson: (res, status, body) => sendJson(res, status, body),
          sendProblem: (res, status, code, title, detail) => sendProblem(res, status, code, title, detail),
          readJsonBody
        })
      ) {
        return
      }

      if (
        await handleGithubFileRoutes({
          request,
          response,
          url,
          segments,
          principal,
          store,
          agentPolicy: githubAgentPolicy,
          denied,
          sendJson: (res, status, body) => sendJson(res, status, body),
          sendProblem: (res, status, code, title, detail) => sendProblem(res, status, code, title, detail),
          readJsonBody
        })
      ) {
        return
      }

      if (request.method === 'GET' && url.pathname === '/api/v1/workspaces') {
        if (!principal) {
          return sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
        }
        sendJson(response, 200, { items: await teams.listWorkspacesForPrincipal(principal.id) })
        return
      }

      if (request.method === 'POST' && url.pathname === '/api/v1/workspaces') {
        if (!principal) {
          return sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
        }
        if (principal.kind !== 'human') {
          return sendProblem(response, 403, 'human_approval_required', 'Only human admins can create workspaces')
        }
        const memberships = await identity.listMembershipsForPrincipal(principal.id)
        const isAnyAdmin = memberships.some((m) => m.role === 'admin')
        if (!isAnyAdmin) {
          return sendProblem(response, 403, 'admin_only', 'Only an admin of an existing workspace can create a new workspace')
        }
        const body = asRecord(await readJsonBody(request))
        const name = requiredString(body, 'name').trim()
        const rawSlug = optionalString(body, 'slug')?.trim()
        const slug = (rawSlug || name)
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
        if (!slug) {
          return sendProblem(response, 400, 'invalid_slug', 'A valid workspace slug or name is required')
        }
        const existingWorkspaces = await identity.listWorkspaces()
        if (existingWorkspaces.some((w) => w.slug === slug)) {
          return sendProblem(response, 409, 'slug_taken', `Workspace slug "${slug}" already exists`)
        }
        const ws = await identity.createWorkspace({ slug, name })
        const project = await identity.createProject({ workspaceId: ws.id, slug: 'core', name: 'Core' })
        const mod = await identity.createModule({ projectId: project.id, slug: 'workspace', name: 'Workspace' })
        await identity.createMembership({ workspaceId: ws.id, principalId: principal.id, role: 'admin', moduleId: null })
        sendJson(response, 201, { workspace: ws, project, module: mod })
        return
      }

      if (isV1 && segments[2] === 'workspaces' && segments[3] && segments[4] === 'projects') {
        const workspaceId = segments[3]
        if (request.method === 'GET') {
          if (await denied('read', workspaceId)) return
          sendJson(response, 200, { items: await teams.listProjects(workspaceId) })
          return
        }
        if (request.method === 'POST') {
          if (await denied('admin', workspaceId)) return
          const body = asRecord(await readJsonBody(request))
          const project = await identity.createProject({
            workspaceId,
            slug: requiredString(body, 'slug'),
            name: requiredString(body, 'name')
          })
          sendJson(response, 201, project)
          return
        }
      }

      if (isV1 && segments[2] === 'projects' && segments[3] && segments[4] === 'modules') {
        const project = await teams.getProject(segments[3]!)
        if (!project) return sendProblem(response, 404, 'not_found', 'Project not found')

        if (request.method === 'GET') {
          if (await denied('read', project.workspaceId)) return
          sendJson(response, 200, { items: await teams.listModules(project.id) })
          return
        }
        if (request.method === 'POST') {
          if (await denied('admin', project.workspaceId)) return
          const body = asRecord(await readJsonBody(request))
          const module = await identity.createModule({
            projectId: project.id,
            slug: requiredString(body, 'slug'),
            name: requiredString(body, 'name')
          })
          sendJson(response, 201, module)
          return
        }
      }

      if (isV1 && segments[2] === 'workspaces' && segments[3] && segments[4] === 'members') {
        const workspaceId = segments[3]
        if (request.method === 'GET') {
          if (await denied('read', workspaceId)) return
          sendJson(response, 200, { items: await teams.listMembers(workspaceId) })
          return
        }
        if (request.method === 'POST') {
          if (await denied('admin', workspaceId)) return
          if (principal!.kind !== 'human') {
            return sendProblem(response, 403, 'human_approval_required', 'Membership changes require a human admin')
          }
          const body = asRecord(await readJsonBody(request))
          const role = validateRole(body.role)
          const principalId = requiredString(body, 'principalId')
          const targetPrincipal = await identity.getPrincipal(principalId)
          if (!targetPrincipal) {
            return sendProblem(response, 404, 'not_found', 'Principal not found')
          }
          const moduleId = optionalString(body, 'moduleId') ?? null
          if (!(await verifyHierarchy(workspaceId, undefined, moduleId))) return
          const membership = await identity.createMembership({
            workspaceId,
            principalId,
            role,
            moduleId
          })
          sendJson(response, 201, membership)
          return
        }
      }

      if (isV1 && segments[2] === 'workspaces' && segments[3] && segments[4] === 'members' && segments[5]) {
        const workspaceId = segments[3]!
        if (request.method === 'DELETE') {
          if (await denied('admin', workspaceId)) return
          if (principal!.kind !== 'human') {
            return sendProblem(response, 403, 'human_approval_required', 'Membership changes require a human admin')
          }
          const removed = await teams.removeMembership(workspaceId, segments[5]!)
          if (!removed) return sendProblem(response, 404, 'not_found', 'Membership not found')
          sendJson(response, 200, { removed: true })
          return
        }
      }

      if (isV1 && segments[2] === 'workspaces' && segments[3] && segments[4] === 'invitations' && segments.length === 5) {
        const workspaceId = segments[3]!
        if (request.method === 'GET') {
          if (await denied('admin', workspaceId)) return
          if (principal!.kind !== 'human') {
            return sendProblem(response, 403, 'human_approval_required', 'Invitations require a human admin')
          }
          sendJson(response, 200, { items: await teams.listInvitations(workspaceId) })
          return
        }
        if (request.method === 'POST') {
          if (await denied('admin', workspaceId)) return
          if (principal!.kind !== 'human') {
            return sendProblem(response, 403, 'human_approval_required', 'Invitations require a human admin')
          }
          const body = asRecord(await readJsonBody(request))
          const role = validateRole(body.role)
          const rawHours = body.expiresInHours ?? 168
          const expiresInHours = typeof rawHours === 'number' ? rawHours : Number(rawHours)
          if (!Number.isFinite(expiresInHours) || expiresInHours <= 0 || expiresInHours > 8760) {
            return sendProblem(response, 400, 'invalid_expiry', 'expiresInHours must be between 0 and 8760')
          }
          const moduleId = optionalString(body, 'moduleId') ?? null
          if (!(await verifyHierarchy(workspaceId, undefined, moduleId))) return
          const token = generateToken()
          const expiresAt = new Date(Date.now() + expiresInHours * 3_600_000).toISOString()
          const invitation = await teams.createInvitation({
            workspaceId,
            role,
            moduleId,
            tokenHash: hashToken(token),
            label: optionalString(body, 'label') ?? '',
            createdBy: principal!.id,
            expiresAt
          })
          sendJson(response, 201, {
            id: invitation.id,
            token,
            role: invitation.role,
            moduleId: invitation.moduleId,
            expiresAt: invitation.expiresAt
          })
          return
        }
      }

      if (isV1 && segments[2] === 'workspaces' && segments[3] && segments[4] === 'invitations' && segments[5]) {
        const workspaceId = segments[3]!
        if (request.method === 'DELETE') {
          if (await denied('admin', workspaceId)) return
          if (principal!.kind !== 'human') {
            return sendProblem(response, 403, 'human_approval_required', 'Invitations require a human admin')
          }
          const revoked = await teams.revokeInvitation(workspaceId, segments[5]!)
          if (!revoked) return sendProblem(response, 404, 'not_found', 'Pending invitation not found')
          sendJson(response, 200, { revoked: true })
          return
        }
      }

      if (request.method === 'POST' && url.pathname === '/api/v1/invitations/accept') {
        if (!principal) {
          return sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
        }
        if (principal.kind !== 'human') {
          return sendProblem(response, 403, 'human_approval_required', 'Only a human may accept an invitation')
        }
        const body = asRecord(await readJsonBody(request))
        const invitation = await teams.findInvitation(hashToken(requiredString(body, 'token')))
        if (!invitation || invitation.revokedAt || invitation.acceptedAt) {
          return sendProblem(response, 404, 'invalid_invitation', 'Invitation is not usable')
        }
        if (new Date(invitation.expiresAt).getTime() <= Date.now()) {
          return sendProblem(response, 410, 'invitation_expired', 'Invitation has expired')
        }
        const accepted = await teams.acceptInvitation(invitation.id, principal.id)
        if (!accepted) {
          return sendProblem(response, 409, 'invitation_already_used', 'Invitation is no longer usable')
        }
        const workspace = await identity.getWorkspace(accepted.workspaceId)
        sendJson(response, 200, { workspace, role: accepted.role, moduleId: accepted.moduleId })
        return
      }

      if (isV1 && segments[2] === 'workspaces' && segments[3] && segments[4] === 'radar') {
        const workspaceId = segments[3]!
        if (request.method === 'GET') {
          const scope = await resolveReadableScope(workspaceId, url.searchParams.get('moduleId'))
          if (!scope.ok) return
          const allModules = await teams.listModulesForWorkspace(workspaceId)
          const visibleModules = scope.moduleId
            ? allModules.filter((mod) => mod.id === scope.moduleId)
            : scope.allowedModuleIds
              ? allModules.filter((mod) => scope.allowedModuleIds!.includes(mod.id))
              : allModules
          const summaries = await teams.listSummaries(workspaceId)
          const byModule = new Map(summaries.map((summary) => [summary.moduleId, summary]))
          const subscriptions = await teams.listModuleSubscriptions(workspaceId)
          sendJson(response, 200, {
            items: visibleModules.map((module) => ({
              module,
              summary: byModule.get(module.id) ?? null
            })),
            subscriptions
          })
          return
        }
      }

      if (isV1 && segments[2] === 'workspaces' && segments[3] && segments[4] === 'subscriptions') {
        const workspaceId = segments[3]!
        if (request.method === 'GET') {
          const scope = await resolveReadableScope(workspaceId)
          if (!scope.ok) return
          sendJson(response, 200, { items: await teams.listModuleSubscriptions(workspaceId) })
          return
        }
      }

      if (isV1 && segments[2] === 'modules' && segments[3] && segments[4] === 'subscriptions') {
        const module = await teams.getModule(segments[3]!)
        if (!module) return sendProblem(response, 404, 'not_found', 'Module not found')
        const project = await teams.getProject(module.projectId)
        if (!project) return sendProblem(response, 404, 'not_found', 'Project not found')

        if (request.method === 'POST' && segments.length === 5) {
          if (await denied('maintain', project.workspaceId, module.id)) return
          const body = asRecord(await readJsonBody(request))
          const downstreamModuleId = requiredString(body, 'downstreamModuleId')
          if (downstreamModuleId === module.id) {
            return sendProblem(response, 400, 'invalid_scope', 'Module cannot subscribe to itself')
          }
          if (!(await verifyHierarchy(project.workspaceId, undefined, downstreamModuleId))) return
          const subscription = await teams.subscribeModule({
            workspaceId: project.workspaceId,
            upstreamModuleId: module.id,
            downstreamModuleId,
            createdBy: principal!.id
          })
          sendJson(response, 201, subscription)
          return
        }

        if (request.method === 'DELETE' && segments[5]) {
          if (await denied('maintain', project.workspaceId, module.id)) return
          const removed = await teams.unsubscribeModule(project.workspaceId, module.id, segments[5]!)
          if (!removed) return sendProblem(response, 404, 'not_found', 'Subscription not found')
          sendJson(response, 200, { removed: true })
          return
        }
      }

      if (isV1 && segments[2] === 'modules' && segments[3] && segments[4] === 'summary') {
        const module = await teams.getModule(segments[3]!)
        if (!module) return sendProblem(response, 404, 'not_found', 'Module not found')
        const project = await teams.getProject(module.projectId)
        if (!project) return sendProblem(response, 404, 'not_found', 'Project not found')

        if (request.method === 'PUT') {
          if (await denied('maintain', project.workspaceId, module.id)) return
          const body = asRecord(await readJsonBody(request))
          const completedInterfaces = optionalStringArray(body, 'completedInterfaces') ?? []
          const activeBlockers = optionalStringArray(body, 'activeBlockers') ?? []
          const specChanges = optionalStringArray(body, 'specChanges') ?? []
          const previous = await teams.getSummary(module.id)
          const summary = await teams.upsertSummary({
            moduleId: module.id,
            workspaceId: project.workspaceId,
            summary: requiredString(body, 'summary'),
            completedInterfaces,
            activeBlockers,
            specChanges,
            updatedBy: principal!.id
          })

          let notificationsSent = 0
          const specsChanged =
            specChanges.length > 0 &&
            JSON.stringify(specChanges) !== JSON.stringify(previous?.specChanges ?? [])
          if (specsChanged) {
            const downstreamIds = await teams.listDownstreamModules(module.id)
            if (downstreamIds.length > 0) {
              const members = await teams.listMembers(project.workspaceId)
              const workspaceAdmins = members
                .filter((m) => m.moduleId === null && m.role === 'admin')
                .map((m) => m.principalId)
              for (const downstreamId of downstreamIds) {
                const downstreamMod = await teams.getModule(downstreamId)
                if (!downstreamMod) continue
                const scopedRecipients = members
                  .filter((m) => m.moduleId === downstreamId && m.role !== 'viewer')
                  .map((m) => m.principalId)
                const recipients = [...new Set(scopedRecipients.length > 0 ? scopedRecipients : workspaceAdmins)]
                for (const toPrincipalId of recipients) {
                  await store.create({
                    type: 'handoff',
                    workspaceId: project.workspaceId,
                    projectId: downstreamMod.projectId,
                    moduleId: downstreamMod.id,
                    key: `handoff/radar/${randomUUID()}`,
                    title: `Upstream spec change in ${module.name}: ${specChanges[0]}`,
                    status: 'sent',
                    createdBy: principal!.id,
                    meta: {
                      kind: 'radar_reminder',
                      upstreamModuleId: module.id,
                      upstreamModuleName: module.name,
                      downstreamModuleId: downstreamMod.id,
                      specChanges,
                      toPrincipalId,
                      fromPrincipalId: principal!.id,
                      summary: `Module ${module.name} published spec updates: ${specChanges.join('; ')}`,
                      blockers: activeBlockers,
                      nextSteps: specChanges.map((change) => `Review spec change: ${change}`)
                    }
                  })
                  notificationsSent += 1
                }
              }
              await publishLatest(options.bus, store, project.workspaceId)
            }
          }

          sendJson(response, 200, { ...summary, notificationsSent })
          return
        }
      }

      if (request.method === 'GET' && url.pathname === '/api/v1/search') {
        const workspaceId = url.searchParams.get('workspaceId')
        const q = url.searchParams.get('q')
        if (!workspaceId || !q) {
          return sendProblem(response, 400, 'missing_query', 'workspaceId and q are required')
        }
        const scope = await resolveReadableScope(workspaceId, url.searchParams.get('moduleId'))
        if (!scope.ok) return
        const isHumanAdmin =
          Boolean(principal) &&
          principal!.kind === 'human' &&
          (await authorize(identity, principal!.id, 'admin', { workspaceId, moduleId: null }))
        const searchItems = await store.search({
          workspaceId,
          moduleId: scope.moduleId,
          allowedModuleIds: scope.allowedModuleIds,
          q,
          limit: parseLimitQuery(url.searchParams.get('limit'), 20)
        })
        sendJson(response, 200, {
          items: searchItems.filter((item) => !isHiddenFinanceNodeForCaller(item, isHumanAdmin))
        })
        return
      }

      const isNodes = segments[0] === 'api' && segments[1] === 'v1' && segments[2] === 'nodes'

      if (isNodes && segments.length === 3 && request.method === 'GET') {
        const workspaceId = url.searchParams.get('workspaceId')
        if (!workspaceId) return sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
        const scope = await resolveReadableScope(workspaceId, url.searchParams.get('moduleId'))
        if (!scope.ok) return
        const isHumanAdmin =
          Boolean(principal) &&
          principal!.kind === 'human' &&
          (await authorize(identity, principal!.id, 'admin', { workspaceId, moduleId: null }))
        const listedNodes = await store.list({
          workspaceId,
          type: (url.searchParams.get('type') as never) ?? undefined,
          moduleId: scope.moduleId,
          allowedModuleIds: scope.allowedModuleIds,
          includeDeleted: url.searchParams.get('includeDeleted') === 'true',
          limit: parseLimitQuery(url.searchParams.get('limit'), 50),
          offset: parseOffsetQuery(url.searchParams.get('offset'))
        })
        sendJson(response, 200, {
          items: listedNodes.filter((item) => !isHiddenFinanceNodeForCaller(item, isHumanAdmin)),
          nextCursor: null
        })
        return
      }

      if (isNodes && segments.length === 3 && request.method === 'POST') {
        if (!principal) {
          sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
          return
        }
        const body = asRecord(await readJsonBody(request))
        const input = validateCreateNodeBody(body)
        if (await denied('write', input.workspaceId, input.moduleId)) return
        if (!(await verifyHierarchy(input.workspaceId, input.projectId, input.moduleId))) return

        if (
          principal.kind !== 'human' &&
          PROTECTED_KNOWLEDGE_TYPES.has(input.type) &&
          PUBLISHED_STATUSES.has(input.status)
        ) {
          return sendProblem(
            response,
            403,
            'human_approval_required',
            'Agents cannot publish or archive pages/decisions directly; submit a proposal'
          )
        }

        let node: NodeEnvelope
        let statusCode = 201
        if (input.meta.sourceType === 'dkg-mini') {
          const existing = await store.getByKey(input.workspaceId, input.type, input.key)
          if (existing && !existing.deletedAt) {
            node = await store.update({
              id: existing.id,
              expectedVersion: existing.version,
              authorPrincipalId: principal.id,
              patch: {
                title: input.title,
                body: input.body,
                status: input.status,
                meta: { ...existing.meta, ...input.meta }
              }
            })
            statusCode = 200
          } else {
            node = await store.create({
              type: input.type,
              workspaceId: input.workspaceId,
              projectId: input.projectId,
              moduleId: input.moduleId,
              key: input.key,
              title: input.title,
              body: input.body,
              status: input.status,
              createdBy: principal.id,
              meta: input.meta,
              causeNodeId: input.causeNodeId
            })
          }
        } else {
          node = await store.create({
            type: input.type,
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            moduleId: input.moduleId,
            key: input.key,
            title: input.title,
            body: input.body,
            status: input.status,
            createdBy: principal.id,
            meta: input.meta,
            causeNodeId: input.causeNodeId
          })
        }
        if (node.type === 'note' && notes) {
          const rawVerification = typeof node.meta.verificationStatus === 'string' ? node.meta.verificationStatus : undefined
          await notes.upsertProfile({
            nodeId: node.id,
            workspaceId: node.workspaceId,
            isPinned: node.meta.pinned === true,
            pinOrder: pinKeyFromMeta(node.meta),
            colorToken: typeof node.meta.colorToken === 'string' ? node.meta.colorToken : null,
            verificationStatus:
              rawVerification && VALID_VERIFICATIONS.has(rawVerification as VerificationStatus)
                ? (rawVerification as VerificationStatus)
                : 'local_draft',
            sourceType: typeof node.meta.sourceType === 'string' ? node.meta.sourceType : 'manual'
          })
          enrichment?.enqueue(node.id)
        }
        await reconcileMentions({ store, identity, principalId: principal.id, node })
        await publishLatest(options.bus, store, node.workspaceId)
        sendJson(response, statusCode, node, { etag: `"${node.version}"`, location: `/api/v1/nodes/${node.id}` })
        return
      }

      if (await handleAnnotationRoutes(routeCtx)) return

      if (isNodes && segments.length >= 4) {
        const id = segments[3]!
        const child = segments[4]
        const node = await store.get(id)
        if (!node) return sendProblem(response, 404, 'not_found', 'Node not found')

        if (!child && request.method === 'GET') {
          if (await denied('read', node.workspaceId, node.moduleId)) return
          const isHumanAdmin =
            Boolean(principal) &&
            principal!.kind === 'human' &&
            (await authorize(identity, principal!.id, 'admin', { workspaceId: node.workspaceId, moduleId: null }))
          if (isHiddenFinanceNodeForCaller(node, isHumanAdmin)) {
            return sendProblem(response, 403, 'admin_only', 'Private financial entries require a human admin')
          }
          sendJson(response, 200, node, { etag: `"${node.version}"` })
          return
        }

        if (!child && (request.method === 'PATCH' || request.method === 'DELETE')) {
          if (await denied('write', node.workspaceId, node.moduleId)) return
          if (
            request.method === 'DELETE' &&
            principal!.kind !== 'human' &&
            PROTECTED_KNOWLEDGE_TYPES.has(node.type) &&
            PUBLISHED_STATUSES.has(node.status)
          ) {
            return sendProblem(
              response,
              403,
              'human_approval_required',
              'Only a human may delete a published page or decision'
            )
          }

          const ifMatch = request.headers['if-match']
          const expectedVersion = Number(String(ifMatch ?? '').replaceAll('"', ''))
          if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
            return sendProblem(response, 428, 'precondition_required', 'If-Match with the node version is required')
          }

          if (request.method === 'DELETE') {
            const removed = await store.remove({
              id,
              expectedVersion,
              authorPrincipalId: principal!.id
            })
            await publishLatest(options.bus, store, removed.workspaceId)
            sendJson(response, 200, removed)
            return
          }

          const body = asRecord(await readJsonBody(request))
          const patchInput = validatePatchNodeBody(body)
          if (patchInput.hasModuleId) {
            if (!(await verifyHierarchy(node.workspaceId, node.projectId, patchInput.moduleId ?? null))) return
            if (patchInput.moduleId !== node.moduleId && (await denied('write', node.workspaceId, patchInput.moduleId ?? null))) {
              return
            }
          }
          if (
            principal!.kind !== 'human' &&
            PROTECTED_KNOWLEDGE_TYPES.has(node.type) &&
            (PUBLISHED_STATUSES.has(node.status) ||
              (patchInput.status !== undefined && PUBLISHED_STATUSES.has(patchInput.status)))
          ) {
            return sendProblem(
              response,
              403,
              'human_approval_required',
              'Agents must submit a proposal to modify or publish pages or decisions'
            )
          }
          const updated = await store.update({
            id,
            expectedVersion,
            authorPrincipalId: principal!.id,
            causeNodeId: patchInput.causeNodeId ?? null,
            patch: {
              key: patchInput.key,
              title: patchInput.title,
              body: patchInput.body,
              status: patchInput.status,
              moduleId: patchInput.moduleId,
              meta: patchInput.meta
            }
          })
          if (updated.type === 'note' && notes) {
            await notes.upsertProfile({
              nodeId: updated.id,
              workspaceId: updated.workspaceId,
              isPinned: body.meta ? updated.meta.pinned === true : undefined,
              pinOrder: body.meta ? pinKeyFromMeta(updated.meta) : undefined,
              colorToken:
                body.meta && typeof updated.meta.colorToken === 'string'
                  ? updated.meta.colorToken
                  : body.meta && updated.meta.colorToken === null
                    ? null
                    : undefined
            })
            enrichment?.enqueue(updated.id)
          }
          await reconcileMentions({ store, identity, principalId: principal!.id, node: updated })
          if (updated.key !== node.key) {
            await rewriteReferencesOnKeyRename({
              store,
              identity,
              principal: principal!,
              oldKey: node.key,
              newNode: updated
            })
          }
          await publishLatest(options.bus, store, updated.workspaceId)
          sendJson(response, 200, updated, { etag: `"${updated.version}"` })
          return
        }

        if (child === 'links' && request.method === 'GET') {
          if (await denied('read', node.workspaceId, node.moduleId)) return
          sendJson(response, 200, await store.links(id))
          return
        }

        if (child === 'links' && request.method === 'POST') {
          if (await denied('write', node.workspaceId, node.moduleId)) return
          const body = asRecord(await readJsonBody(request))
          const input = validateCreateLinkBody(body)
          const target = await store.get(input.toNodeId)
          if (!target || target.deletedAt) {
            return sendProblem(response, 404, 'not_found', 'Target node not found')
          }
          if (target.workspaceId !== node.workspaceId) {
            return sendProblem(response, 403, 'cross_workspace_link', 'Cannot link nodes across workspaces')
          }
          if (await denied('read', target.workspaceId, target.moduleId)) return
          const link = await store.link({
            fromNodeId: id,
            toNodeId: input.toNodeId,
            relation: input.relation,
            createdBy: principal!.id,
            meta: input.meta
          })
          await publishLatest(options.bus, store, node.workspaceId)
          sendJson(response, 201, link)
          return
        }

        if (child === 'revisions' && request.method === 'GET') {
          if (await denied('read', node.workspaceId, node.moduleId)) return
          sendJson(response, 200, { items: await store.revisions(id) })
          return
        }

        if (child === 'provenance' && request.method === 'GET') {
          if (await denied('read', node.workspaceId, node.moduleId)) return
          const revisions = await store.revisions(id)
          const latest = revisions[0] ?? null
          const hash = latest ? `sha256:${sha256Hex(canonicalJson(latest.snapshot))}` : null
          const prov = await resolveNodeProvenance({
            node,
            revisions,
            memory: options.memory,
            memoryStore: options.memoryStore
          })
          sendJson(response, 200, {
            nodeId: node.id,
            version: node.version,
            dkgRef: prov.dkgRef,
            deliveryState: prov.deliveryState,
            fidelity: prov.fidelity,
            tier: prov.tier,
            archiveState: prov.archiveState,
            lastError: prov.lastError,
            manifestDigest: prov.manifestDigest,
            acks: prov.acks,
            latestRevision: latest
              ? {
                  id: latest.id,
                  version: latest.version,
                  authorPrincipalId: latest.authorPrincipalId,
                  createdAt: latest.createdAt,
                  hash
                }
              : null,
            revisionCount: revisions.length
          })
          return
        }

        if (child === 'backlinks' && request.method === 'GET') {
          if (await denied('read', node.workspaceId, node.moduleId)) return
          const incoming = (await store.links(id)).incoming
          const items = []
          for (const link of incoming) {
            const source = await store.get(link.fromNodeId)
            if (!source || source.deletedAt !== null || source.workspaceId !== node.workspaceId) continue
            const canRead = await authorize(identity, principal!.id, 'read', {
              workspaceId: source.workspaceId,
              moduleId: source.moduleId
            })
            if (canRead) items.push({ relation: link.relation, node: source })
          }
          sendJson(response, 200, { items })
          return
        }

        if (child === 'proposals' && request.method === 'GET') {
          if (await denied('read', node.workspaceId, node.moduleId)) return
          const status = url.searchParams.get('status') as never
          sendJson(response, 200, { items: await proposals.list(id, status ?? undefined) })
          return
        }

        if (child === 'proposals' && request.method === 'POST') {
          if (await denied('write', node.workspaceId, node.moduleId)) return
          if (node.deletedAt) {
            return sendProblem(response, 409, 'node_deleted', 'Cannot submit a proposal for a deleted node')
          }
          const body = asRecord(await readJsonBody(request))
          const proposal = await proposals.create({
            nodeId: id,
            workspaceId: node.workspaceId,
            baseVersion: node.version,
            body: requiredString(body, 'body'),
            summary: optionalString(body, 'summary'),
            authorPrincipalId: principal!.id
          })
          sendJson(response, 201, proposal)
          return
        }

        if (child === 'chat' && request.method === 'GET') {
          if (await denied('read', node.workspaceId, node.moduleId)) return
          const messages = await store.list({
            workspaceId: node.workspaceId,
            type: 'message',
            metaEquals: { threadNodeId: id },
            orderBy: 'created_asc',
            limit: parseLimitQuery(url.searchParams.get('limit'), 100),
            offset: parseOffsetQuery(url.searchParams.get('offset'))
          })
          sendJson(response, 200, { items: messages })
          return
        }

        if (child === 'chat' && request.method === 'POST') {
          if (await denied('write', node.workspaceId, node.moduleId)) return
          const body = asRecord(await readJsonBody(request))
          const message = await store.create({
            type: 'message',
            workspaceId: node.workspaceId,
            projectId: node.projectId,
            moduleId: node.moduleId,
            key: `chat/${id}/${randomUUID()}`,
            title: '',
            body: requiredString(body, 'body'),
            status: 'sent',
            createdBy: principal!.id,
            meta: { threadNodeId: id }
          })
          await publishLatest(options.bus, store, node.workspaceId)
          sendJson(response, 201, message)
          return
        }
      }

      if (isV1 && segments[2] === 'proposals' && segments[3] && segments[4]) {
        const proposal = await proposals.get(segments[3]!)
        if (!proposal) return sendProblem(response, 404, 'not_found', 'Proposal not found')
        const node = await store.get(proposal.nodeId)
        if (!node) return sendProblem(response, 404, 'not_found', 'Node not found')
        if (await denied('write', node.workspaceId, node.moduleId)) return
        if (!principal || principal.kind !== 'human') {
          return sendProblem(response, 403, 'human_approval_required', 'Only a human may decide a proposal')
        }
        if (proposal.status !== 'open') {
          return sendProblem(response, 409, 'proposal_closed', 'Proposal is no longer open')
        }

        const body = asRecord(await readJsonBody(request))

        if (segments[4] === 'reject') {
          const decided = await proposals.decide(
            proposal.id,
            'rejected',
            principal.id,
            optionalString(body, 'note') ?? null
          )
          sendJson(response, 200, decided)
          return
        }

        if (segments[4] === 'accept') {
          const result = await store.acceptProposal({
            proposalId: proposal.id,
            decidedBy: principal.id,
            note: optionalString(body, 'note') ?? null
          })
          await reconcileMentions({ store, identity, principalId: principal.id, node: result.node })
          if (result.node.type === 'note') enrichment?.enqueue(result.node.id)
          await publishLatest(options.bus, store, result.node.workspaceId)
          sendJson(response, 200, result)
          return
        }
      }

      if (isV1 && segments[2] === 'workspaces' && segments[3] && segments[4] === 'tree') {
        const workspaceId = segments[3]!
        if (request.method === 'GET') {
          const scope = await resolveReadableScope(workspaceId, url.searchParams.get('moduleId'))
          if (!scope.ok) return
          const items = await store.list({
            workspaceId,
            type: 'page',
            moduleId: scope.moduleId,
            allowedModuleIds: scope.allowedModuleIds,
            limit: 500
          })
          sendJson(response, 200, { items: buildTree(items) })
          return
        }
      }

      if (request.method === 'GET' && url.pathname === '/api/v1/notes') {
        const workspaceId = url.searchParams.get('workspaceId')
        if (!workspaceId) return sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
        const scope = await resolveReadableScope(workspaceId, url.searchParams.get('moduleId'))
        if (!scope.ok) return

        const rawSort = url.searchParams.get('sort')
        if (rawSort && !VALID_NOTE_SORTS.has(rawSort as NoteSortMode)) {
          return sendProblem(response, 400, 'invalid_sort', 'Unsupported notes sort mode')
        }
        const rawVerif = url.searchParams.get('verificationStatus')
        if (rawVerif && !VALID_VERIFICATIONS.has(rawVerif as VerificationStatus)) {
          return sendProblem(response, 400, 'invalid_verification_status', 'Unsupported verificationStatus filter')
        }

        const tag = url.searchParams.get('tag') ?? undefined
        const pinnedParam = url.searchParams.get('pinned')
        const pinned = pinnedParam === 'true' ? true : pinnedParam === 'false' ? false : undefined
        const limit = parseLimitQuery(url.searchParams.get('limit'), 100)
        const offset = parseOffsetQuery(url.searchParams.get('offset'))

        const isHumanAdmin =
          Boolean(principal) &&
          principal!.kind === 'human' &&
          (await authorize(identity, principal!.id, 'admin', { workspaceId, moduleId: null }))

        if (notes) {
          const items = await notes.queryNotes({
            workspaceId,
            moduleId: scope.moduleId,
            allowedModuleIds: scope.allowedModuleIds,
            sort: (rawSort as NoteSortMode | null) ?? 'pinned',
            q: url.searchParams.get('q') ?? undefined,
            contextNodeId: url.searchParams.get('contextNodeId') ?? undefined,
            pinned,
            tag,
            colorToken: url.searchParams.get('colorToken') ?? undefined,
            verificationStatus: (rawVerif as VerificationStatus | null) ?? undefined,
            sourceType: url.searchParams.get('sourceType') ?? undefined,
            limit,
            offset
          })
          sendJson(response, 200, {
            items: items.filter((item) => !isHiddenFinanceNodeForCaller(item, isHumanAdmin))
          })
          return
        }

        const list = await store.list({
          workspaceId,
          type: 'note',
          moduleId: scope.moduleId,
          allowedModuleIds: scope.allowedModuleIds,
          metaEquals: pinned === true ? { pinned: true } : undefined,
          limit,
          offset
        })
        sendJson(response, 200, {
          items: list.filter((item) => !isHiddenFinanceNodeForCaller(item, isHumanAdmin))
        })
        return
      }

      if (isV1 && segments[2] === 'notes' && segments[3] && segments[4] === 'pin') {
        const note = await store.get(segments[3]!)
        if (!note) return sendProblem(response, 404, 'not_found', 'Note not found')
        if (note.type !== 'note') return sendProblem(response, 400, 'not_a_note', 'Node is not a note')
        if (request.method === 'POST') {
          if (await denied('write', note.workspaceId, note.moduleId)) return
          const body = asRecord(await readJsonBody(request))
          const pinned = body.pinned === true
          if (body.order !== undefined && (typeof body.order !== 'number' || !Number.isFinite(body.order))) {
            return sendProblem(response, 400, 'invalid_order', 'order must be a finite number')
          }

          let nextPinKey: string | null = pinKeyFromMeta(note.meta)
          if (pinned) {
            if (typeof body.order === 'number') {
              nextPinKey = numberToPinKey(body.order)
            } else if (body.beforeOrder !== undefined || body.afterOrder !== undefined) {
              const beforeOrder = optionalString(body, 'beforeOrder') ?? null
              const afterOrder = optionalString(body, 'afterOrder') ?? null
              nextPinKey = fractionalMidpoint(beforeOrder, afterOrder)
            } else if (!nextPinKey) {
              const existingPinned = notes ? await notes.listPinnedKeys(note.workspaceId) : []
              const firstOther = existingPinned.find((p) => p.nodeId !== note.id && p.pinOrder)
              nextPinKey = fractionalMidpoint(null, firstOther?.pinOrder ?? null)
            }
          }

          const hasColor = Object.prototype.hasOwnProperty.call(body, 'colorToken')
          const nextColor = hasColor
            ? typeof body.colorToken === 'string'
              ? body.colorToken
              : null
            : typeof note.meta.colorToken === 'string'
              ? note.meta.colorToken
              : null
          const nextVerifRaw = optionalString(body, 'verificationStatus')
          if (nextVerifRaw && !VALID_VERIFICATIONS.has(nextVerifRaw as VerificationStatus)) {
            return sendProblem(response, 400, 'invalid_verification_status', 'Invalid verificationStatus')
          }

          const updated = await store.update({
            id: note.id,
            expectedVersion: note.version,
            authorPrincipalId: principal!.id,
            patch: {
              meta: {
                ...note.meta,
                pinned,
                pinOrder: typeof body.order === 'number' ? body.order : nextPinKey ?? note.meta.pinOrder,
                pinKey: nextPinKey,
                colorToken: nextColor
              }
            }
          })
          if (notes) {
            const profile = await notes.upsertProfile({
              nodeId: updated.id,
              workspaceId: updated.workspaceId,
              isPinned: pinned,
              pinOrder: nextPinKey,
              colorToken: nextColor,
              verificationStatus: nextVerifRaw as VerificationStatus | undefined
            })
            await publishLatest(options.bus, store, updated.workspaceId)
            sendJson(response, 200, {
              ...updated,
              pinKey: profile.pinOrder,
              colorToken: profile.colorToken,
              verificationStatus: profile.verificationStatus,
              sourceType: profile.sourceType,
              lastCitedAt: profile.lastCitedAt,
              structuredMeta: profile.structuredMeta
            })
            return
          }
          await publishLatest(options.bus, store, updated.workspaceId)
          sendJson(response, 200, updated)
          return
        }
      }

      if (isV1 && segments[2] === 'notes' && segments[3] && segments[4] === 'enrich' && request.method === 'POST') {
        const note = await store.get(segments[3]!)
        if (!note || note.deletedAt !== null) return sendProblem(response, 404, 'not_found', 'Note not found')
        if (note.type !== 'note') return sendProblem(response, 400, 'not_a_note', 'Node is not a note')
        if (await denied('write', note.workspaceId, note.moduleId)) return
        if (!enrichment) return sendProblem(response, 503, 'not_configured', 'Note enrichment worker unavailable')
        const structuredMeta = await enrichment.enrichNow(note.id)
        sendJson(response, 200, { nodeId: note.id, structuredMeta })
        return
      }

      if (isV1 && segments[2] === 'notebooks') {
        const handled = await handleNotebookRoutes({
          request,
          response,
          url,
          segments,
          principal,
          store,
          notes,
          notebooks: options.notebooks,
          memory: options.memory,
          enrichment,
          bus: options.bus,
          denied,
          verifyHierarchy,
          resolveReadableScope,
          sendJson,
          sendProblem,
          readJsonBody,
          publishLatest,
          aiRuntime
        })
        if (handled) return
      }

      if (isV1 && segments[2] === 'ai') {
        const handled = await handleAiSettingsRoutes({
          request,
          response,
          url,
          segments,
          principal,
          aiRuntime,
          aiSettings: options.aiSettings ?? null,
          denied,
          verifyHierarchy,
          sendJson,
          sendProblem,
          readJsonBody
        })
        if (handled) return
      }

      if (isV1 && segments[2] === 'whiteboards') {
        const handled = await handleWhiteboardRoutes({
          request,
          response,
          url,
          segments,
          principal,
          store,
          identity,
          whiteboards: options.whiteboards,
          hub: options.whiteboardHub ?? getOrCreateWhiteboardHub(server),
          bus: options.bus,
          denied,
          verifyHierarchy,
          resolveReadableScope,
          sendJson,
          sendProblem,
          readJsonBody,
          publishLatest
        })
        if (handled) return
      }

      if (isV1 && segments[2] === 'documents') {
        const handled = await handleDocumentRoutes({
          request,
          response,
          url,
          segments,
          principal,
          store,
          proposals,
          documents: options.documents,
          storage: options.storage,
          memory: options.memory,
          memoryStore: options.memoryStore,
          bus: options.bus,
          denied,
          verifyHierarchy,
          resolveReadableScope,
          sendJson,
          sendProblem,
          readJsonBody,
          publishLatest
        })
        if (handled) return
      }

      if (isV1 && segments[2] === 'agents') {
        if (await handleAgentsExtra(routeCtx)) return

        if (segments.length === 3 && request.method === 'GET') {
          const workspaceId = url.searchParams.get('workspaceId')
          if (!workspaceId) return sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
          if (await denied('read', workspaceId)) return
          const agents = await teams.listAgents(workspaceId)
          const now = Date.now()
          sendJson(response, 200, {
            items: agents.map((agent) => {
              const heartbeat = presence.get(agent.id)
              return {
                ...agent,
                presence: presence.presenceOf(agent.id, now),
                lastHeartbeatAt: heartbeat?.lastHeartbeatAt ?? null,
                currentTaskId: heartbeat?.currentTaskId ?? null,
                note: heartbeat?.note ?? null
              }
            })
          })
          return
        }

        if (segments.length === 3 && request.method === 'POST') {
          if (!principal) {
            return sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
          }
          if (principal.kind !== 'human' && !principal.capabilities.includes('agent.register')) {
            return sendProblem(response, 403, 'forbidden', 'Only humans may register agents')
          }
          const body = asRecord(await readJsonBody(request))
          const workspaceId = requiredString(body, 'workspaceId')
          const moduleId = optionalString(body, 'moduleId') ?? null
          if (await denied('write', workspaceId, moduleId)) return
          if (!(await verifyHierarchy(workspaceId, undefined, moduleId))) return

          const agent = await identity.createPrincipal({
            kind: 'agent',
            displayName: requiredString(body, 'displayName'),
            ownerPrincipalId: principal.id,
            capabilities: Array.isArray(body.capabilities) ? (body.capabilities as string[]) : []
          })
          await identity.createMembership({
            workspaceId,
            principalId: agent.id,
            role: 'member',
            moduleId
          })
          sendJson(response, 201, agent)
          return
        }

        if (segments[3] && segments[4] === 'token' && request.method === 'POST') {
          if (!principal) {
            return sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
          }
          const agent = await identity.getPrincipal(segments[3]!)
          if (!agent || agent.kind !== 'agent') {
            return sendProblem(response, 404, 'not_found', 'Agent not found')
          }
          if (agent.ownerPrincipalId !== principal.id) {
            return sendProblem(response, 403, 'forbidden', 'Only the owner may issue an agent token')
          }
          const token = generateToken()
          const record = await identity.createToken({
            principalId: agent.id,
            tokenHash: hashToken(token),
            label: 'agent'
          })
          sendJson(response, 201, { tokenId: record.id, token, expiresAt: record.expiresAt })
          return
        }

        if (segments[3] && !segments[4] && request.method === 'DELETE') {
          if (!principal) {
            return sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
          }
          const agent = await identity.getPrincipal(segments[3]!)
          if (!agent || agent.kind !== 'agent') {
            return sendProblem(response, 404, 'not_found', 'Agent not found')
          }
          if (agent.ownerPrincipalId !== principal.id) {
            let isWorkspaceAdmin = false
            if (principal.kind === 'human') {
              const agentMemberships = await identity.listMembershipsForPrincipal(agent.id)
              for (const membership of agentMemberships) {
                if (await authorize(identity, principal.id, 'admin', { workspaceId: membership.workspaceId })) {
                  isWorkspaceAdmin = true
                  break
                }
              }
            }
            if (!isWorkspaceAdmin) {
              return sendProblem(response, 403, 'forbidden', 'Only the owner or a workspace admin may revoke an agent')
            }
          }
          await identity.revokePrincipal(agent.id)
          sendJson(response, 200, { revoked: true })
          return
        }
      }

      if (await handleTaskDelegationRoutes(routeCtx)) return

      if (isV1 && segments[2] === 'tasks' && segments.length === 3 && request.method === 'POST') {
        if (!principal) {
          return sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
        }
        const body = asRecord(await readJsonBody(request))
        const workspaceId = requiredString(body, 'workspaceId')
        const projectId = requiredString(body, 'projectId')
        const moduleId = optionalString(body, 'moduleId') ?? null
        if (await denied('write', workspaceId, moduleId)) return
        if (!(await verifyHierarchy(workspaceId, projectId, moduleId))) return

        const task = await store.create({
          type: 'task',
          workspaceId,
          projectId,
          moduleId,
          key: `task/${randomUUID()}`,
          title: requiredString(body, 'title'),
          status: 'backlog',
          createdBy: principal.id,
          meta: {
            acceptanceCriteria: Array.isArray(body.acceptanceCriteria) ? body.acceptanceCriteria : [],
            assignee: optionalString(body, 'assignee') ?? null,
            artifacts: []
          }
        })
        await publishLatest(options.bus, store, workspaceId)
        sendJson(response, 201, task)
        return
      }

      if (isV1 && segments[2] === 'tasks' && segments.length === 3 && request.method === 'GET') {
        const workspaceId = url.searchParams.get('workspaceId')
        if (!workspaceId) return sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
        const scope = await resolveReadableScope(workspaceId, url.searchParams.get('moduleId'))
        if (!scope.ok) return
        const status = url.searchParams.get('status') ?? undefined
        const assignee = url.searchParams.get('assignee')
        const items = await store.list({
          workspaceId,
          type: 'task',
          moduleId: scope.moduleId,
          allowedModuleIds: scope.allowedModuleIds,
          status,
          metaEquals: assignee ? { assignee } : undefined,
          limit: parseLimitQuery(url.searchParams.get('limit'), 100),
          offset: parseOffsetQuery(url.searchParams.get('offset'))
        })
        sendJson(response, 200, { items })
        return
      }

      if (isV1 && segments[2] === 'tasks' && segments[3] && segments[4] === 'claim' && request.method === 'POST') {
        if (!principal) {
          return sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
        }
        const task = await store.get(segments[3]!)
        if (!task || task.type !== 'task') return sendProblem(response, 404, 'not_found', 'Task not found')
        if (await denied('write', task.workspaceId, task.moduleId)) return

        const claimed = await tasks.claimLease({ taskId: task.id, principalId: principal.id })
        if (!claimed) return sendProblem(response, 409, 'lease_held', 'Another principal holds the lease')

        const updated =
          task.status === 'backlog' || task.status === 'assigned'
            ? await store.update({
                id: task.id,
                expectedVersion: task.version,
                authorPrincipalId: principal.id,
                patch: { status: 'in_progress', meta: { ...task.meta, assignee: principal.id } }
              })
            : task
        await publishLatest(options.bus, store, task.workspaceId)
        sendJson(response, 200, updated)
        return
      }

      if (isV1 && segments[2] === 'tasks' && segments[3] && segments[4] === 'release' && request.method === 'POST') {
        if (!principal) {
          return sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
        }
        const released = await tasks.releaseLease({ taskId: segments[3]!, principalId: principal.id })
        sendJson(response, 200, { released })
        return
      }

      if (isV1 && segments[2] === 'tasks' && segments[3] && segments[4] === 'transition' && request.method === 'POST') {
        if (!principal) {
          return sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
        }
        const task = await store.get(segments[3]!)
        if (!task || task.type !== 'task') return sendProblem(response, 404, 'not_found', 'Task not found')
        if (await denied('write', task.workspaceId, task.moduleId)) return

        const body = asRecord(await readJsonBody(request))
        const { to, reason } = validateTaskTransitionBody(body)

        const hasArtifacts = (await store.links(task.id)).outgoing.length > 0
        const refusal = guardTransition({
          from: task.status as TaskStatus,
          to,
          actorId: principal.id,
          leaseOwner: task.leaseOwner,
          meta: task.meta,
          hasArtifacts,
          reason
        })
        if (refusal) return sendProblem(response, 409, refusal, 'Transition refused')

        const meta = reason ? { ...task.meta, blockedReason: reason } : { ...task.meta }
        const updated = await store.update({
          id: task.id,
          expectedVersion: task.version,
          authorPrincipalId: principal.id,
          patch: { status: to, meta }
        })
        if (to === 'done' || to === 'blocked') {
          await tasks.releaseLease({ taskId: task.id, principalId: principal.id })
        }
        await publishLatest(options.bus, store, task.workspaceId)
        sendJson(response, 200, updated)
        return
      }

      if (isV1 && segments[2] === 'handoffs' && segments.length === 3 && request.method === 'POST') {
        if (!principal) {
          return sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
        }
        const body = asRecord(await readJsonBody(request))
        const workspaceId = requiredString(body, 'workspaceId')
        const projectId = requiredString(body, 'projectId')
        const moduleId = optionalString(body, 'moduleId') ?? null
        if (await denied('write', workspaceId, moduleId)) return
        if (!(await verifyHierarchy(workspaceId, projectId, moduleId))) return

        const blockers = Array.isArray(body.blockers) ? (body.blockers as string[]) : []
        const nextSteps = Array.isArray(body.nextSteps) ? (body.nextSteps as string[]) : []
        const toPrincipalId = requiredString(body, 'toPrincipalId')
        const summary = requiredString(body, 'summary')

        const problem = validateHandoff({ toPrincipalId, summary, blockers, nextSteps })
        if (problem) return sendProblem(response, 400, problem, 'Handoff is incomplete')

        const handoff = await store.create({
          type: 'handoff',
          workspaceId,
          projectId,
          moduleId,
          key: `handoff/${randomUUID()}`,
          title: summary,
          status: 'sent',
          createdBy: principal.id,
          meta: {
            toPrincipalId,
            fromPrincipalId: principal.id,
            summary,
            blockers,
            nextSteps,
            taskId: optionalString(body, 'taskId') ?? null,
            artifacts: Array.isArray(body.artifacts) ? body.artifacts : []
          }
        })
        await publishLatest(options.bus, store, workspaceId)
        sendJson(response, 201, handoff)
        return
      }

      if (isV1 && segments[2] === 'inbox' && request.method === 'GET') {
        if (!principal) {
          return sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
        }
        const workspaceId = url.searchParams.get('workspaceId')
        if (!workspaceId) return sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
        const scope = await resolveReadableScope(workspaceId, url.searchParams.get('moduleId'))
        if (!scope.ok) return
        const items = await store.list({
          workspaceId,
          type: 'handoff',
          moduleId: scope.moduleId,
          allowedModuleIds: scope.allowedModuleIds,
          excludeStatus: 'closed',
          metaEquals: { toPrincipalId: principal.id },
          limit: parseLimitQuery(url.searchParams.get('limit'), 100),
          offset: parseOffsetQuery(url.searchParams.get('offset'))
        })
        sendJson(response, 200, { items })
        return
      }

      if (isV1 && segments[2] === 'handoffs' && segments[3] && (segments[4] === 'ack' || segments[4] === 'close')) {
        if (!principal) {
          return sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
        }
        const handoff = await store.get(segments[3]!)
        if (!handoff || handoff.type !== 'handoff') {
          return sendProblem(response, 404, 'not_found', 'Handoff not found')
        }
        if (handoff.meta.toPrincipalId !== principal.id) {
          return sendProblem(response, 403, 'forbidden', 'Only the receiver may change a handoff')
        }

        const closing = segments[4] === 'close'
        const allowed = closing ? canClose(handoff.status) : canAcknowledge(handoff.status)
        if (!allowed) return sendProblem(response, 409, 'handoff_state', 'Handoff is not in a usable state')

        const updated = await store.update({
          id: handoff.id,
          expectedVersion: handoff.version,
          authorPrincipalId: principal.id,
          patch: { status: closing ? 'closed' : 'acknowledged' }
        })
        await publishLatest(options.bus, store, handoff.workspaceId)
        sendJson(response, 200, updated)
        return
      }

      if (request.method === 'POST' && url.pathname === '/api/v1/webhooks/github') {
        if (!options.githubSecret) {
          return sendProblem(response, 503, 'not_configured', 'GitHub webhooks are not configured')
        }
        const raw = await readRawBody(request)
        const signature = request.headers['x-hub-signature-256']
        if (!verifySignature(options.githubSecret, raw, typeof signature === 'string' ? signature : undefined)) {
          return sendProblem(response, 401, 'bad_signature', 'Webhook signature did not verify')
        }

        const deliveryId =
          typeof request.headers['x-github-delivery'] === 'string' ? request.headers['x-github-delivery'] : ''
        if (deliveryId && !(await github.recordDelivery(deliveryId))) {
          sendJson(response, 200, { duplicate: true })
          return
        }

        const event = typeof request.headers['x-github-event'] === 'string' ? request.headers['x-github-event'] : ''
        const payload = asRecord(JSON.parse(raw))
        const mapped = mapEvent(event, payload)
        if (!mapped) {
          sendJson(response, 202, { ignored: true })
          return
        }

        if (mapped.eventKind === 'ping') {
          sendJson(response, 200, {
            accepted: true,
            pong: true,
            zen: mapped.summary ?? 'pong',
            deliveryId: deliveryId || null
          })
          return
        }

        const repo = await github.getRepositoryByFullName(mapped.repoFullName)
        if (!repo) {
          sendJson(response, 202, { ignored: true, reason: 'repository_not_linked' })
          return
        }

        const object = mapped.object ? await github.upsertObject(repo.id, mapped.object) : null
        const webhookActorId = await ensureWebhookSystemPrincipalId()
        await store.recordEvent({
          workspaceId: repo.workspaceId,
          type: 'github.webhook_received',
          principalId: webhookActorId,
          nodeId: null,
          payload: {
            event,
            deliveryId: deliveryId || null,
            repoFullName: repo.fullName,
            objectKind: object?.kind ?? null,
            number: object?.number ?? null,
            state: object?.state ?? null,
            checks: object?.checks ?? null,
            reviewState: object?.reviewState ?? null
          }
        })
        await publishLatest(options.bus, store, repo.workspaceId)
        sendJson(response, 202, { accepted: true, object })
        return
      }

      if (await handleGithubExtra(routeCtx)) return

      if (isV1 && segments[2] === 'github' && segments[3] === 'repositories' && segments.length === 4) {
        if (request.method === 'GET') {
          const workspaceId = url.searchParams.get('workspaceId')
          if (!workspaceId) return sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
          if (await denied('read', workspaceId)) return
          sendJson(response, 200, { items: await github.listRepositories(workspaceId) })
          return
        }
        if (request.method === 'POST') {
          const body = asRecord(await readJsonBody(request))
          const workspaceId = requiredString(body, 'workspaceId')
          const moduleId = optionalString(body, 'moduleId') ?? null
          if (await denied('admin', workspaceId, moduleId)) return
          if (!(await verifyHierarchy(workspaceId, undefined, moduleId))) return
          const repository = await github.createRepository({
            workspaceId,
            moduleId,
            fullName: requiredString(body, 'fullName'),
            defaultBranch: optionalString(body, 'defaultBranch') ?? 'main'
          })
          sendJson(response, 201, repository)
          return
        }
      }

      if (isV1 && segments[2] === 'github' && segments[3] === 'objects' && segments.length === 4 && request.method === 'GET') {
        const workspaceId = url.searchParams.get('workspaceId')
        if (!workspaceId) return sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
        if (await denied('read', workspaceId)) return
        sendJson(response, 200, {
          items: await github.listObjects(workspaceId, url.searchParams.get('repoId') ?? undefined)
        })
        return
      }

      if (isV1 && segments[2] === 'github' && segments[3] === 'objects' && segments[4] && segments[5] === 'link' && request.method === 'POST') {
        if (!principal) {
          return sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
        }
        const object = await github.getObject(segments[4]!)
        if (!object) return sendProblem(response, 404, 'not_found', 'GitHub object not found')

        const body = asRecord(await readJsonBody(request))
        const target = await store.get(requiredString(body, 'nodeId'))
        if (!target) return sendProblem(response, 404, 'not_found', 'Node not found')
        if (await denied('write', target.workspaceId, target.moduleId)) return

        const repo = (await github.listRepositories(target.workspaceId)).find((item) => item.id === object.repoId)
        if (!repo) return sendProblem(response, 409, 'repo_not_in_workspace', 'Repository is not linked here')

        const key = `github/${repo.fullName}#${object.number}`
        let node = await store.getByKey(target.workspaceId, object.kind === 'issue' ? 'github_issue' : 'github_pull_request', key)
        if (!node) {
          node = await store.create({
            type: object.kind === 'issue' ? 'github_issue' : 'github_pull_request',
            workspaceId: target.workspaceId,
            projectId: target.projectId,
            moduleId: repo.moduleId,
            key,
            title: object.title || `${repo.fullName}#${object.number}`,
            status: object.state,
            createdBy: principal.id,
            meta: {
              repoId: repo.id,
              fullName: repo.fullName,
              number: object.number,
              checks: object.checks,
              reviewState: object.reviewState
            }
          })
        }

        const link = await store.link({
          fromNodeId: target.id,
          toNodeId: node.id,
          relation: 'references',
          createdBy: principal.id
        })
        await publishLatest(options.bus, store, target.workspaceId)
        sendJson(response, 201, { node, link })
        return
      }

      if (isV1 && segments[2] === 'github' && segments[3] === 'capabilities' && request.method === 'GET') {
        if (!principal) {
          return sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
        }
        sendJson(response, 200, {
          items: capabilitiesFor({ kind: principal.kind, capabilities: principal.capabilities })
        })
        return
      }

      if (await handleLedgerVerify(routeCtx)) return
      if (await handleLedgerRollbackGroup(routeCtx)) return
      if (await handleFederationRoutes(routeCtx)) return
      if (await handleGraphComputerRoutes(routeCtx)) return
      if (await handleAnalyticsRoutes(routeCtx)) return
      if (await handleWorkspaceGraphRoutes(routeCtx)) return

      if (isV1 && segments[2] === 'ledger' && segments[3] === 'heatmap' && request.method === 'GET') {
        const workspaceId = url.searchParams.get('workspaceId')
        if (!workspaceId) return sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
        if (await denied('read', workspaceId)) return

        const to = url.searchParams.get('to') ?? new Date().toISOString()
        const from =
          url.searchParams.get('from') ??
          new Date(Date.now() - 30 * 24 * 3_600_000).toISOString()
        const groupBy = url.searchParams.get('groupBy') === 'module' ? 'module' : 'principal'

        sendJson(response, 200, {
          from,
          to,
          groupBy,
          items: await ledger.heatmap({ workspaceId, from, to, groupBy })
        })
        return
      }

      if (isV1 && segments[2] === 'ledger' && segments.length === 3 && request.method === 'GET') {
        const workspaceId = url.searchParams.get('workspaceId')
        if (!workspaceId) return sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
        if (await denied('read', workspaceId)) return

        sendJson(response, 200, {
          items: await ledger.events({
            workspaceId,
            principalId: url.searchParams.get('principalId') ?? undefined,
            moduleId: url.searchParams.get('moduleId') ?? undefined,
            type: url.searchParams.get('type') ?? undefined,
            from: url.searchParams.get('from') ?? undefined,
            to: url.searchParams.get('to') ?? undefined,
            limit: parseLimitQuery(url.searchParams.get('limit'), 100)
          })
        })
        return
      }

      if (isV1 && segments[2] === 'nodes' && segments[3] && segments[4] === 'rollback' && request.method === 'POST') {
        if (!principal) {
          return sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
        }
        const node = await store.get(segments[3]!)
        if (!node) return sendProblem(response, 404, 'not_found', 'Node not found')
        if (await denied('write', node.workspaceId, node.moduleId)) return
        if (
          principal.kind !== 'human' &&
          PROTECTED_KNOWLEDGE_TYPES.has(node.type) &&
          PUBLISHED_STATUSES.has(node.status)
        ) {
          return sendProblem(
            response,
            403,
            'human_approval_required',
            'Only a human may rollback a published page or decision'
          )
        }
        if (node.deletedAt) return sendProblem(response, 409, 'node_deleted', 'Restore the node first')

        const body = asRecord(await readJsonBody(request))
        const version = validatePositiveInt(body.version, 'version')
        if (version === node.version) {
          return sendProblem(response, 409, 'nothing_to_rollback', 'That is the current version')
        }

        const revisions = await store.revisions(node.id)
        const target = revisions.find((revision) => revision.version === version)
        if (!target) return sendProblem(response, 404, 'revision_not_found', 'No such revision')

        const snapshot = target.snapshot as {
          title?: string
          body?: string
          status?: string
          meta?: Record<string, unknown>
        }
        const updated = await store.update({
          id: node.id,
          expectedVersion: node.version,
          authorPrincipalId: principal.id,
          eventType: 'node.reverted',
          patch: {
            title: snapshot.title,
            body: snapshot.body,
            status: snapshot.status,
            meta: snapshot.meta ?? {}
          }
        })
        await publishLatest(options.bus, store, node.workspaceId)
        sendJson(response, 200, updated, { etag: `"${updated.version}"` })
        return
      }

      sendProblem(response, 404, 'not_found', 'Not found')
    })().catch((error: unknown) => {
      if (response.headersSent) {
        response.end()
        return
      }
      if (error instanceof VersionConflictError) {
        sendProblem(response, 409, 'version_conflict', 'Node changed', error.message)
        return
      }
      if (error instanceof DuplicateNodeKeyError) {
        sendProblem(response, 409, 'duplicate_key', 'Key already exists', error.message)
        return
      }
      if (error instanceof DuplicateMembershipError) {
        sendProblem(response, 409, 'duplicate_membership', 'Membership already exists', error.message)
        return
      }
      if (error instanceof NodeDeletedError) {
        sendProblem(response, 409, 'node_deleted', 'Node has been deleted', error.message)
        return
      }
      if (error instanceof DuplicateLinkError) {
        sendProblem(response, 409, 'duplicate_link', 'Link already exists', error.message)
        return
      }
      if (error instanceof ProposalClosedError) {
        sendProblem(response, 409, 'proposal_closed', 'Proposal is no longer open', error.message)
        return
      }
      if (error instanceof StaleProposalError) {
        sendProblem(response, 409, 'stale_proposal', 'The page changed after this proposal was written', error.message)
        return
      }
      if (error instanceof ProposalNotFoundError) {
        sendProblem(response, 404, 'not_found', 'Proposal not found', error.message)
        return
      }
      if (error instanceof NodeNotFoundError) {
        sendProblem(response, 404, 'not_found', 'Node not found', error.message)
        return
      }
      if (error instanceof FileTooLargeError) {
        sendProblem(response, 413, 'file_too_large', 'Uploaded file exceeds maximum allowed size', error.message)
        return
      }
      if (error instanceof StoragePathError) {
        sendProblem(response, 400, 'invalid_storage_key', 'Invalid storage key', error.message)
        return
      }
      if (error instanceof StorageBackendError) {
        sendProblem(response, 502, 'storage_error', 'Object storage backend error', error.message)
        return
      }
      if (error instanceof ExtractionSecurityError) {
        sendProblem(response, 422, error.code, 'Unsafe or invalid document payload', error.message)
        return
      }
      if (error instanceof ValidationError) {
        sendProblem(response, 400, 'invalid_request', 'Invalid request', error.message)
        return
      }
      if (error instanceof SyntaxError) {
        sendProblem(response, 400, 'invalid_json', 'Malformed JSON request body')
        return
      }
      if (error instanceof RangeError) {
        sendProblem(response, 400, 'invalid_order', error.message)
        return
      }
      if (error instanceof Error) {
        const invalid =
          error.message.startsWith('missing_') ||
          error.message.startsWith('invalid_') ||
          error.message === 'body_too_large' ||
          error.message === 'body_must_be_object'
        if (invalid) {
          sendProblem(response, 400, error.message, 'Invalid request')
          return
        }
      }
      sendProblem(response, 500, 'internal_error', 'Internal error')
    })
  })
  const telemetry = attachSyncTelemetry({
    server,
    store,
    memory: options.memory,
    federationEngine: options.federationEngine,
    bus: options.bus,
    documents: options.documents,
    notebooks: options.notebooks,
    whiteboards: options.whiteboards
  })
  effectiveFederationEngine = telemetry.federationEngine
  return server
}
