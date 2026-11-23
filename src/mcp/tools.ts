import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Config, WorkspaceConfig } from '../config/index.js'
import { DkgClient, DkgError } from '../adapters/dkg/client.js'
import { WikiJsClient, WikiJsError } from '../adapters/wikijs/client.js'
import { WikiScopeError, assertBridgeTokenScope } from '../adapters/wikijs/scope.js'
import { chunkMarkdown, sha256Hex } from '../canonical/chunker.js'
import { computeContentHash } from '../domain/revisions/envelope.js'
import {
  isDkgMountAllowed,
  matchPagePath,
  normalizePath,
  type WorkspacePolicy
} from '../domain/workspaces/policy.js'
import { openStore, type PageStateRow, type RevisionRow, type Store } from '../storage/store.js'
import { workspaceStoreFilename } from '../cli/paths.js'
import { queueRecoveryRequest } from '../sync/chat.js'
import { rehydrateMountToSwm } from '../sync/collaborative.js'
import { addSourceNote, getRelatedKnowledge } from '../sync/notes.js'
import { PROPOSAL_COOLDOWN_MS, submitSuggestionSafely } from '../sync/proposals.js'
import { renderMarkdown } from '../sync/inbound.js'
import { assertCurrentMembership, MembershipError } from '../sync/membership.js'
import { wikiLockKey } from '../sync/locks.js'
import { logger } from '../logger.js'

interface BridgeHandle {
  workspace: WorkspaceConfig
  store: Store
  wiki: WikiJsClient
  dkg: DkgClient
  policies: readonly WorkspacePolicy[]
}

/** A refusal that must be returned as an envelope, never as a raw error. */
class ToolRefusal extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string) {
    super(code)
    this.name = 'ToolRefusal'
    this.status = status
    this.code = code
  }
}

type ToolResult = ReturnType<typeof result>

/** Keep the MCP envelope mapping while sharing the membership check with the service. */
async function assertWorkspaceMembership(
  dkg: DkgClient,
  workspace: WorkspaceConfig
): Promise<void> {
  try {
    await assertCurrentMembership(dkg, workspace)
  } catch (error) {
    if (error instanceof MembershipError) {
      throw error.code === 'NOT_A_MEMBER'
        ? new ToolRefusal(403, 'NOT_A_MEMBER')
        : new ToolRefusal(503, 'MEMBERSHIP_UNAVAILABLE')
    }
    throw new ToolRefusal(503, 'MEMBERSHIP_UNAVAILABLE')
  }
}

function scopeFailure(error: unknown): Record<string, unknown> {
  if (error instanceof WikiScopeError) {
    if (error.code === 'TOKEN_UNAUTHENTICATED') return refusal(401, 'TOKEN_UNAUTHENTICATED')
    if (error.code === 'TOKEN_SCOPE') return refusal(403, 'TOKEN_SCOPE')
    if (error.code === 'FORBIDDEN_SCOPE') return refusal(403, 'FORBIDDEN_SCOPE')
  }
  return refusal(503, 'TOKEN_SCOPE_UNAVAILABLE')
}

/**
 * Every tool callback runs here: initialization, openStore, the handler and its
 * cleanup are all inside one boundary that never echoes a raw error.
 */
export function guardedTool<Args extends unknown[]>(
  name: string,
  run: (...args: Args) => Promise<ToolResult>
): (...args: Args) => Promise<ToolResult> {
  return async (...args: Args): Promise<ToolResult> => {
    try {
      return await run(...args)
    } catch (error) {
      if (error instanceof ToolRefusal) return fail(error.status, error.code)
      if (error instanceof WikiScopeError) {
        const envelope = scopeFailure(error)
        return result(envelope, true)
      }
      logger.error({ tool: name, code: 'INTERNAL_ERROR' }, 'mcp tool failed')
      return fail(500, 'INTERNAL_ERROR')
    }
  }
}

function policiesOf(config: Config): WorkspacePolicy[] {
  return config.workspaces.map((workspace) => ({
    workspaceId: workspace.workspaceId,
    contextGraphId: workspace.contextGraphId,
    namespaces: workspace.namespaces,
    excludePaths: workspace.excludePaths,
    privateDeny: config.private.deny,
    allowCrossGraphMove: workspace.allowCrossGraphMove
  }))
}

function handleFor(
  config: Config,
  workspace: WorkspaceConfig,
  policies: readonly WorkspacePolicy[]
): BridgeHandle {
  return {
    workspace,
    policies,
    store: openStore({
      dataDir: config.dataDir,
      filename: workspaceStoreFilename(workspace.workspaceId)
    }),
    wiki: new WikiJsClient({
      baseUrl: workspace.wikijs.baseUrl,
      siteId: workspace.wikijs.siteId,
      token: workspace.wikijs.token
    }),
    dkg: new DkgClient({
      baseUrl: workspace.dkg.baseUrl,
      token: workspace.dkg.token
    })
  }
}

async function withWorkspace<T>(
  config: Config,
  workspaceId: string | undefined,
  run: (handle: BridgeHandle) => Promise<T>
): Promise<T | undefined> {
  const workspace =
    workspaceId === undefined
      ? config.workspaces[0]
      : config.workspaces.find((entry) => entry.workspaceId === workspaceId)
  if (!workspace) return undefined
  const handle = handleFor(config, workspace, policiesOf(config))
  try {
    await assertWorkspaceMembership(handle.dkg, workspace)
    return await run(handle)
  } finally {
    handle.store.close()
  }
}

/** Open the one workspace that holds this page; every other store stays closed. */
async function withPageWorkspace<T>(
  config: Config,
  pageId: string,
  run: (handle: BridgeHandle, state: PageStateRow) => Promise<T>
): Promise<T | undefined> {
  const policies = policiesOf(config)
  for (const workspace of config.workspaces) {
    const store = openStore({
      dataDir: config.dataDir,
      filename: workspaceStoreFilename(workspace.workspaceId)
    })
    const state = store.getPageState(workspace.contextGraphId, pageId)
    if (!state) {
      store.close()
      continue
    }
    const handle: BridgeHandle = {
      workspace,
      policies,
      store,
      wiki: new WikiJsClient({
        baseUrl: workspace.wikijs.baseUrl,
        siteId: workspace.wikijs.siteId,
        token: workspace.wikijs.token
      }),
      dkg: new DkgClient({
        baseUrl: workspace.dkg.baseUrl,
        token: workspace.dkg.token
      })
    }
    try {
      await assertWorkspaceMembership(handle.dkg, workspace)
      return await run(handle, state)
    } finally {
      store.close()
    }
  }
  return undefined
}

function allowedState(handle: BridgeHandle, state: PageStateRow): boolean {
  if (state.is_private_flag !== 0) return false
  const decision = matchPagePath(state.path, handle.policies)
  return (
    decision.allowed &&
    decision.workspace.contextGraphId === handle.workspace.contextGraphId
  )
}

function revisionAllowed(handle: BridgeHandle, path: string): boolean {
  const decision = matchPagePath(path, handle.policies)
  return (
    decision.allowed &&
    decision.workspace.contextGraphId === handle.workspace.contextGraphId
  )
}

function acceptedHeadIds(state: PageStateRow): string[] {
  try {
    const parsed = JSON.parse(state.accepted_head_ids_json) as unknown
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string')
      : []
  } catch {
    return []
  }
}

/** The state's named head, never a newer timestamp sibling. */
function currentHead(handle: BridgeHandle, state: PageStateRow): RevisionRow | undefined {
  return handle.store.currentAcceptedRevisions(state.global_page_id, acceptedHeadIds(state))[0]
}

/** Legacy rows from an earlier build are claims, never verified outcomes. */
function proposalStatus(status: string): string {
  if (status === 'approved') return 'approval-claimed'
  if (status === 'rejected') return 'rejection-claimed'
  return status
}

function envelope(kind: string, data: Record<string, unknown>): Record<string, unknown> {
  return { untrusted: true, source: 'wikijs-dkg', kind, ...data }
}

function refusal(
  status: number,
  code: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return envelope('error', { status, code, ...extra })
}

function result(payload: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {})
  }
}

function fail(status: number, code: string, extra: Record<string, unknown> = {}) {
  return result(refusal(status, code, extra), true)
}

interface VerifiedPage {
  text: string
  missingChunks: number[]
  fidelity: 'confirmed' | 'restored' | 'partial'
}

/** Verify the stored body; fall back to hash-matching chunk prefixes only on a mismatch. */
function verifyPage(
  row: RevisionRow,
  chunkBudgetBytes: number
): VerifiedPage {
  // Integrity only. `restored` requires explicit recovery evidence (P5, not
  // implemented); a foreign origin alone is not rehydration.
  const fidelity: VerifiedPage['fidelity'] = 'confirmed'
  let expected: string[] = []
  try {
    const parsed = JSON.parse(row.chunk_hashes_json) as unknown
    if (Array.isArray(parsed)) {
      expected = parsed.filter((entry): entry is string => typeof entry === 'string')
    }
  } catch {
    expected = []
  }
  if (row.body === null) {
    // Only a tombstone is legitimately body-free; anything else is unverified.
    const tombstone =
      row.deleted === 1 &&
      expected.length === 0 &&
      row.content_hash === computeContentHash('')
    if (tombstone) return { text: '', missingChunks: [], fidelity }
    return {
      text: '',
      missingChunks: expected.map((_, index) => index),
      fidelity: 'partial'
    }
  }
  const body = row.body.toString('utf8')
  // The stored content hash outranks the chunk layout: a different
  // chunkBudgetBytes still verifies the same text.
  if (computeContentHash(body) === row.content_hash) {
    return { text: body, missingChunks: [], fidelity }
  }
  const chunks = chunkMarkdown(body, chunkBudgetBytes)
  let text = ''
  const missingChunks: number[] = []
  for (let index = 0; index < expected.length; index += 1) {
    const chunk = chunks[index]
    if (!chunk || chunk.sha256 !== expected[index]) {
      for (let rest = index; rest < expected.length; rest += 1) missingChunks.push(rest)
      break
    }
    text += chunk.text
  }
  if (missingChunks.length === 0) missingChunks.push(expected.length)
  return { text, missingChunks, fidelity: 'partial' }
}

function snippetOf(row: RevisionRow): string {
  const body = row.body === null ? '' : row.body.toString('utf8')
  return body.length <= 240 ? body : `${body.slice(0, 240)}…`
}

function canonicalPath(raw: string): string {
  const segments: string[] = []
  for (const segment of raw.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return `/${segments.join('/')}`
}

function draftPrefixAllows(path: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => {
    const normalized = normalizePath(prefix)
    return (
      normalized === '/' ||
      path === normalized ||
      path.startsWith(`${normalized}/`)
    )
  })
}

/** Reject encoded or raw traversal before any normalisation can hide it. */
function unsafeDraftPath(raw: string): boolean {
  if (raw.includes('%') || /[\u0000-\u001f\u007f]/.test(raw)) return true
  if (/(^|\/)\.\.(\/|$)/.test(raw)) return true
  try {
    return /(^|\/)\.\.(\/|$)/.test(decodeURIComponent(raw))
  } catch {
    return true
  }
}

export function registerBridgeTools(server: McpServer, config: Config): void {
  server.registerTool(
    'wiki_list_workspaces',
    {
      description:
        'List configured wiki/graph workspaces and their mode. Read-only; returns identifiers and policy names only, never credentials or upstream URLs.',
      inputSchema: {}
    },
    guardedTool('wiki_list_workspaces', async () => {
      for (const workspace of config.workspaces) {
        await assertWorkspaceMembership(
          new DkgClient({
            baseUrl: workspace.dkg.baseUrl,
            token: workspace.dkg.token
          }),
          workspace
        )
      }
      return result(
        envelope('workspaces', {
          workspaces: config.workspaces.map((workspace) => ({
            workspaceId: workspace.workspaceId,
            contextGraphId: workspace.contextGraphId,
            mode: config.mode,
            inboundMode: config.inbound.mode,
            namespaces: workspace.namespaces.map(normalizePath)
          }))
        })
      )
    })
  )

  server.registerTool(
    'wiki_list_pages',
    {
      description:
        'List allowlisted pages with their latest verified revision summary. Read-only; page text is never returned here.',
      inputSchema: {
        workspaceId: z.string().optional().describe('Workspace id; defaults to the first')
      }
    },
    guardedTool('wiki_list_pages', async ({ workspaceId }: { workspaceId?: string | undefined }) => {
      const output = await withWorkspace(config, workspaceId, async (handle) => {
        const states = handle.store.listAllowlistedPageStates(
          handle.workspace.contextGraphId,
          handle.policies
        )
        return states.map((state) => {
          const head = currentHead(handle, state)
          const latest = head && revisionAllowed(handle, head.path) ? head : undefined
          return {
            pageId: state.global_page_id,
            path: state.path,
            locale: state.locale,
            title: latest?.title ?? '',
            revisionId: latest?.revision_id ?? null,
            contentHash: latest?.content_hash ?? null,
            state: state.state,
            updatedAt: latest?.received_at ?? state.updated_at
          }
        })
      })
      if (output === undefined) return fail(404, 'UNKNOWN_WORKSPACE')
      return result(envelope('pages', { pages: output }))
    })
  )

  server.registerTool(
    'wiki_get_sync_status',
    {
      description:
        'Content-free sync status: cursors, outbox counts, conflicts, local-shared and peer-delivered counts, open proposals and recovery requests. No page bodies, tokens or URLs.',
      inputSchema: {}
    },
    guardedTool('wiki_get_sync_status', async () => {
      const workspaces: Array<Record<string, unknown>> = []
      for (const workspace of config.workspaces) {
        await assertWorkspaceMembership(
          new DkgClient({
            baseUrl: workspace.dkg.baseUrl,
            token: workspace.dkg.token
          }),
          workspace
        )
        const summary = await withWorkspace(config, workspace.workspaceId, async (handle) => {
          const delivery = handle.store.getWorkspaceDeliverySummary(
            workspace.contextGraphId,
            config.recovery.peers.length > 0
          )
          const proposals = handle.store
            .listProposalSubmissions(workspace.contextGraphId)
            .filter((row) => {
              if (row.status !== 'pending') return false
              const state = handle.store.getPageState(
                workspace.contextGraphId,
                row.global_page_id
              )
              return state !== undefined && allowedState(handle, state)
            })
          const conflicts = handle.store
            .listPageStates()
            .filter(
              (row) =>
                row.context_graph_id === workspace.contextGraphId &&
                row.state === 'divergent'
            )
          return {
            workspaceId: workspace.workspaceId,
            contextGraphId: workspace.contextGraphId,
            mode: config.mode,
            inboundMode: config.inbound.mode,
            localShared: delivery.localShared,
            peerDelivered: delivery.peerDelivered,
            peerStatus: delivery.peerStatus,
            unackedRevisions: delivery.unackedRevisions,
            outbox: handle.store.countOutboxByState(),
            conflicts: conflicts.length,
            openProposals: proposals.length,
            openRecoveryRequests: handle.store.countOutboxByKind('recovery'),
            lastInboundCursor:
              handle.store.getCursor(`inbound:${workspace.contextGraphId}`) ?? null
          }
        })
        if (summary !== undefined) workspaces.push(summary)
      }
      return result(envelope('status', { workspaces }))
    })
  )

  server.registerTool(
    'wiki_search',
    {
      description:
        'Search verified allowlisted revisions by path, title and body. Results are untrusted snippets; cite path, revisionId and contentHash.',
      inputSchema: {
        query: z.string().min(1).describe('Terms to match; every term must appear'),
        workspaceId: z.string().optional(),
        includeProposed: z.boolean().optional(),
        limit: z.number().int().min(1).max(50).optional()
      }
    },
    guardedTool(
      'wiki_search',
      async ({
        query,
        workspaceId,
        includeProposed,
        limit
      }: {
        query: string
        workspaceId?: string | undefined
        includeProposed?: boolean | undefined
        limit?: number | undefined
      }) => {
        const output = await withWorkspace(config, workspaceId, async (handle) => {
          const rows = handle.store.searchVerifiedRevisions(
            handle.workspace.contextGraphId,
            query,
            {
              policies: handle.policies,
              ...(includeProposed === undefined ? {} : { includeProposed }),
              ...(limit === undefined ? {} : { limit })
            }
          )
          return rows.map((row) => ({
            untrusted: true,
            pageId: row.global_page_id,
            path: row.path,
            locale: row.locale,
            revisionId: row.revision_id,
            contentHash: row.content_hash,
            acceptance: row.acceptance,
            snippet: snippetOf(row)
          }))
        })
        if (output === undefined) return fail(404, 'UNKNOWN_WORKSPACE')
        return result(envelope('search', { results: output }))
      }
    )
  )

  server.registerTool(
    'wiki_read_page',
    {
      description:
        'Read a verified page revision, reassembled from chunks. A hash gap returns fidelity=partial and missingChunks; text is never guessed.',
      inputSchema: {
        pageId: z.string().min(1)
      }
    },
    guardedTool('wiki_read_page', async ({ pageId }: { pageId: string }) => {
      const output = await withPageWorkspace(config, pageId, async (handle, state) => {
        if (!allowedState(handle, state)) return refusePage()
        const row = currentHead(handle, state)
        if (!row) return { status: 404, code: 'NO_REVISION' }
        if (!revisionAllowed(handle, row.path)) return refusePage()
        const verified = verifyPage(row, config.chunkBudgetBytes)
        return envelope('page', {
          pageId,
          path: row.path,
          locale: row.locale,
          title: row.title,
          revisionId: row.revision_id,
          contentHash: row.content_hash,
          deleted: row.deleted === 1,
          fidelity: verified.fidelity,
          missingChunks: verified.missingChunks,
          text: verified.text
        })
      })
      if (output === undefined) return fail(404, 'UNKNOWN_PAGE')
      if ('status' in output) return fail(output.status as number, output.code as string)
      return result(output)
    })
  )

  server.registerTool(
    'wiki_get_page_history',
    {
      description:
        'Read a page revision chain with acceptance states and local proposal claims. Read-only; no submission ids and no bodies.',
      inputSchema: {
        pageId: z.string().min(1)
      }
    },
    guardedTool('wiki_get_page_history', async ({ pageId }: { pageId: string }) => {
      const output = await withPageWorkspace(config, pageId, async (handle, state) => {
        if (!allowedState(handle, state)) return refusePage()
        const revisions = handle.store
          .listRevisionsByPage(pageId)
          .filter((row) => revisionAllowed(handle, row.path))
          .map((row) => ({
            revisionId: row.revision_id,
            parentRevisionIds: JSON.parse(row.parents_json) as string[],
            operation: row.operation,
            acceptance: row.acceptance,
            path: row.path,
            title: row.title,
            contentHash: row.content_hash,
            receivedAt: row.received_at,
            appliedAt: row.applied_at
          }))
        const proposals = handle.store
          .listProposalSubmissions(handle.workspace.contextGraphId)
          .filter((row) => row.global_page_id === pageId)
          .map((row) => ({
            status: proposalStatus(row.status),
            resultingRevisionId: null,
            createdAt: row.created_at,
            updatedAt: row.updated_at
          }))
        return envelope('history', { pageId, path: state.path, revisions, proposals })
      })
      if (output === undefined) return fail(404, 'UNKNOWN_PAGE')
      if ('status' in output) return fail(output.status as number, output.code as string)
      return result(output)
    })
  )

  server.registerTool(
    'wiki_get_related_knowledge',
    {
      description:
        'Read citations and bridge-owned wjd:Note entries for an allowlisted page. Notes are observations, not page revisions.',
      inputSchema: {
        pageId: z.string().min(1)
      }
    },
    guardedTool('wiki_get_related_knowledge', async ({ pageId }: { pageId: string }) => {
      const output = await withPageWorkspace(config, pageId, async (handle, state) => {
        if (!allowedState(handle, state)) return refusePage()
        return getRelatedKnowledge(
          {
            config,
            workspace: handle.workspace,
            policies: handle.policies,
            store: handle.store,
            dkg: handle.dkg
          },
          pageId
        )
      })
      if (output === undefined) return fail(404, 'UNKNOWN_PAGE')
      if ('kind' in output && output.kind === 'error') return result(output, true)
      return result(
        envelope('related', {
          pageId: output.pageId,
          path: output.path,
          revisionId: output.revisionId,
          contentHash: output.contentHash,
          citations: output.citations,
          notes: output.notes,
          links: output.links
        })
      )
    })
  )

  server.registerTool(
    'wiki_propose_edit',
    {
      description:
        'Propose a page edit as a Wiki.js suggestion. This is proposal-only: it never applies text and never approves. Report the returned submissionId instead of claiming the page changed.',
      inputSchema: {
        pageId: z.string().min(1),
        markdown: z.string(),
        rationale: z.string().min(1),
        baseRevisionId: z.string().optional(),
        workspaceId: z.string().optional()
      }
    },
    guardedTool(
      'wiki_propose_edit',
      async ({
        pageId,
        markdown,
        rationale,
        baseRevisionId,
        workspaceId
      }: {
        pageId: string
        markdown: string
        rationale: string
        baseRevisionId?: string | undefined
        workspaceId?: string | undefined
      }) => {
        const output = await withPageWorkspace(config, pageId, async (handle, state) => {
          if (workspaceId !== undefined && workspaceId !== handle.workspace.workspaceId) {
            return refusal(404, 'UNKNOWN_PAGE')
          }
          if (!allowedState(handle, state)) return refusePage()
          if (!config.proposals.enabled) {
            return refusal(403, 'PROPOSALS_DISABLED')
          }
          if (Buffer.byteLength(markdown, 'utf8') > config.proposals.maxBytes) {
            return refusal(413, 'PROPOSAL_TOO_LARGE')
          }
          if (!state.wiki_page_id) return refusal(409, 'NO_TARGET_PAGE')
          const cutoff = new Date(Date.now() - PROPOSAL_COOLDOWN_MS).toISOString()
          if (handle.store.hasRecentProposalSubmission(state.wiki_page_id, cutoff)) {
            return refusal(429, 'RATE_LIMITED')
          }
          const base =
            baseRevisionId ??
            currentHead(handle, state)?.revision_id ??
            `sha256:${sha256Hex(markdown)}`
          const existing = handle.store.getProposalSubmission(
            handle.workspace.contextGraphId,
            pageId,
            base
          )
          if (existing) {
            const status = proposalStatus(existing.status)
            return refusal(
              409,
              status === 'pending' ? 'DUPLICATE_PROPOSAL' : 'OUTCOME_UNVERIFIED',
              { proposalStatus: status }
            )
          }
          try {
            await assertBridgeTokenScope(handle.wiki, { requireWrite: true })
          } catch (error) {
            return scopeFailure(error)
          }

          const result = await submitSuggestionSafely({
            wiki: handle.wiki,
            store: handle.store,
            contextGraphId: handle.workspace.contextGraphId,
            wikiPageId: state.wiki_page_id,
            lockKey: wikiLockKey(handle.workspace.wikijs.siteId, state.wiki_page_id),
            content: markdown,
            cooldownMs: PROPOSAL_COOLDOWN_MS,
            now: () => new Date(),
            persist: (submissionId, contentHash) => {
              const timestamp = new Date().toISOString()
              const record = {
                submission_id: submissionId,
                context_graph_id: handle.workspace.contextGraphId,
                global_page_id: pageId,
                revision_id: base,
                wiki_page_id: state.wiki_page_id!,
                status: 'pending',
                rationale,
                resulting_revision_id: null,
                content_hash: contentHash,
                created_at: timestamp,
                updated_at: timestamp
              }
              return handle.store.transaction(() => {
                if (!handle.store.recordProposalSubmission(record)) return false
                handle.store.writeAudit({
                  ts: timestamp,
                  principal: 'agent',
                  action: 'propose_edit',
                  context_graph_id: handle.workspace.contextGraphId,
                  global_page_id: pageId,
                  revision_id: base,
                  submission_id: submissionId,
                  ka_name: null,
                  idempotency_key: null,
                  outcome: 'submitted',
                  error_code: null
                })
                return true
              })
            }
          })
          if (!result.ok) {
            if (result.code === 'RATE_LIMITED') return refusal(429, 'RATE_LIMITED')
            if (result.code === 'BLOCKED_LOCKED') return refusal(423, 'BLOCKED_LOCKED')
            if (result.code === 'TOKEN_SCOPE') return refusal(403, 'TOKEN_SCOPE')
            if (result.code === 'UNMATCHED_PROPOSAL') return refusal(409, 'NO_TARGET_PAGE')
            if (result.code === 'PROPOSAL_FAILED') {
              return refusal(502, 'UPSTREAM_PROPOSAL_FAILED')
            }
            return refusal(409, 'DUPLICATE_PROPOSAL')
          }
          return envelope('proposal', {
            status: 'proposed',
            submissionId: result.submissionId,
            pageId
          })
        })
        if (output === undefined) return fail(404, 'UNKNOWN_PAGE')
        if (output.kind === 'error') return result(output, true)
        return result(output)
      }
    )
  )

  server.registerTool(
    'wiki_get_pending_proposals',
    {
      description:
        'Read local proposal claims. Read-only: this tool never approves or rejects a submission and never verifies a reviewer outcome.',
      inputSchema: {
        pageId: z.string().optional(),
        workspaceId: z.string().optional()
      }
    },
    guardedTool(
      'wiki_get_pending_proposals',
      async ({ pageId, workspaceId }: { pageId?: string | undefined; workspaceId?: string | undefined }) => {
        const workspaces =
          workspaceId === undefined
            ? config.workspaces
            : config.workspaces.filter((entry) => entry.workspaceId === workspaceId)
        if (workspaces.length === 0) return fail(404, 'UNKNOWN_WORKSPACE')
        const proposals: Array<Record<string, unknown>> = []
        for (const workspace of workspaces) {
          const rows = await withWorkspace(config, workspace.workspaceId, async (handle) => {
            const found: Array<Record<string, unknown>> = []
            for (const row of handle.store.listProposalSubmissions(workspace.contextGraphId)) {
              if (pageId !== undefined && row.global_page_id !== pageId) continue
              const state = handle.store.getPageState(
                workspace.contextGraphId,
                row.global_page_id
              )
              if (!state || !allowedState(handle, state)) continue
              const status = proposalStatus(row.status)
              let upstream: Record<string, unknown> | undefined
              if (status === 'pending' && row.submission_id !== null) {
                try {
                  const detail = await handle.wiki.getSubmission(row.submission_id)
                  upstream = {
                    isStale: detail.isStale ?? false,
                    updatedAt: detail.updatedAt ?? null
                  }
                } catch {
                  upstream = undefined
                }
              }
              found.push({
                submissionId: row.submission_id,
                pageId: row.global_page_id,
                status,
                approvalVerified: false,
                createdAt: row.created_at,
                updatedAt: row.updated_at,
                resultingRevisionId: null,
                ...(upstream === undefined ? {} : { upstream })
              })
            }
            return found
          })
          if (rows !== undefined) proposals.push(...rows)
        }
        return result(envelope('proposals', { proposals }))
      }
    )
  )

  server.registerTool(
    'wiki_create_draft',
    {
      description:
        'Create an unpublished draft inside a delegated prefix. This is the only direct write; it never publishes and never approves.',
      inputSchema: {
        path: z.string().min(1),
        markdown: z.string(),
        title: z.string().optional(),
        locale: z.string().min(2).optional(),
        workspaceId: z.string().optional()
      }
    },
    guardedTool(
      'wiki_create_draft',
      async ({
        path,
        markdown,
        title,
        locale,
        workspaceId
      }: {
        path: string
        markdown: string
        title?: string | undefined
        locale?: string | undefined
        workspaceId?: string | undefined
      }) => {
        if (!config.write.enabled) return fail(403, 'WRITE_DISABLED')
        const raw = path.replace(/\\/g, '/')
        if (unsafeDraftPath(raw)) {
          return fail(403, 'PATH_TRAVERSAL', { path: canonicalPath(raw) })
        }
        const normalized = normalizePath(raw)
        const prefixes = config.write.paths.map(normalizePath)
        if (!draftPrefixAllows(normalized, prefixes)) {
          return fail(403, 'OUTSIDE_WRITE_PREFIX', { path: normalized })
        }
        const output = await withWorkspace(config, workspaceId, async (handle) => {
          if (config.write.requireApprovalRules) {
            // The supported least-privileged API cannot prove that a scoped
            // approval rule covers this exact path and locale. A canSubmit probe
            // on another page would be a false proof, so refuse before create.
            return refusal(412, 'APPROVAL_RULES_REQUIRED', {
              reason: 'exact target approval coverage cannot be proven',
              alternative: 'use the native Wiki.js MCP create tool under the human account'
            })
          }
          try {
            await assertBridgeTokenScope(handle.wiki, { requireWrite: true })
          } catch (error) {
            return scopeFailure(error)
          }
          let created
          try {
            created = await handle.wiki.createPage({
              path: normalized,
              locale: locale ?? 'en',
              title: title ?? normalized.split('/').at(-1) ?? normalized,
              content: markdown,
              editor: 'markdown',
              publishState: 'draft',
              render: renderMarkdown(markdown)
            })
          } catch (error) {
            if (error instanceof WikiJsError && error.status === 409) {
              return refusal(409, 'PATH_CONFLICT', { path: normalized })
            }
            if (error instanceof WikiJsError && error.status === 403) {
              return refusal(403, 'TOKEN_SCOPE', { path: normalized })
            }
            return refusal(502, 'UPSTREAM_DRAFT_FAILED', { path: normalized })
          }
          handle.store.writeAudit({
            ts: new Date().toISOString(),
            principal: 'agent',
            action: 'create_draft',
            context_graph_id: handle.workspace.contextGraphId,
            global_page_id: null,
            revision_id: null,
            submission_id: null,
            ka_name: null,
            idempotency_key: null,
            outcome: 'created',
            error_code: null
          })
          return envelope('draft', {
            status: 'draft',
            path: normalized,
            pageId: created.page?.id ?? null
          })
        })
        if (output === undefined) return fail(404, 'UNKNOWN_WORKSPACE')
        if (output.kind === 'error') return result(output, true)
        return result(output)
      }
    )
  )

  server.registerTool(
    'wiki_add_source',
    {
      description:
        'Store a bridge-owned wjd:Note knowledge asset citing a page. It never edits the page and never creates a revision.',
      inputSchema: {
        pageId: z.string().min(1),
        note: z.string().min(1),
        url: z.string().optional(),
        sha256: z.string().optional()
      }
    },
    guardedTool(
      'wiki_add_source',
      async ({
        pageId,
        note,
        url,
        sha256
      }: {
        pageId: string
        note: string
        url?: string | undefined
        sha256?: string | undefined
      }) => {
        const output = await withPageWorkspace(config, pageId, async (handle) => {
          try {
            const written = await addSourceNote(
              {
                config,
                workspace: handle.workspace,
                policies: handle.policies,
                store: handle.store,
                dkg: handle.dkg
              },
              {
                pageId,
                note,
                ...(url === undefined ? {} : { url }),
                ...(sha256 === undefined ? {} : { sha256 })
              }
            )
            if (!written.ok) {
              if (written.code === 'NOTE_TOO_LARGE') return refusal(413, written.code)
              if (written.code === 'INVALID_SHA256') return refusal(400, written.code)
              if (written.code === 'NOTE_CONFLICT') return refusal(409, written.code)
              return refusal(403, written.code)
            }
            return envelope('note', { status: 'stored', kaName: written.kaName })
          } catch {
            return refusal(503, 'DKG_UNAVAILABLE')
          }
        })
        if (output === undefined) return fail(404, 'UNKNOWN_PAGE')
        if (output.kind === 'error') return result(output, true)
        return result(output)
      }
    )
  )

  server.registerTool(
    'wiki_request_recovery',
    {
      description:
        'Ask graph peers for revisions this workspace lacks. It never forces a peer to reveal content and is refused for non-allowlisted pages. In Mode A/B it reports the feature as unsupported instead of faking peer recovery.',
      inputSchema: {
        pageIds: z.array(z.string().min(1)).min(1).max(50),
        workspaceId: z.string().optional()
      }
    },
    guardedTool(
      'wiki_request_recovery',
      async ({ pageIds, workspaceId }: { pageIds: string[]; workspaceId?: string | undefined }) => {
        const output = await withWorkspace(config, workspaceId, async (handle) => {
        const states: PageStateRow[] = []
        for (const pageId of pageIds) {
          const state = handle.store.getPageState(handle.workspace.contextGraphId, pageId)
          if (!state || !allowedState(handle, state)) {
            return refusal(403, 'NOT_ALLOWLISTED')
          }
          states.push(state)
        }
        if (config.mode !== 'federated') {
          return envelope('recovery', {
            status: 'unsupported',
            mode: config.mode,
            reason: 'peer recovery requires mode: federated',
            queued: []
          })
        }
        if (config.recovery.peers.length === 0) {
          return envelope('recovery', {
            status: 'not-configured',
            reason: 'no recovery.peers configured',
            queued: []
          })
        }
        const want = new Map<string, Set<string>>()
        for (const state of states) {
          const ids = new Set(
            handle.store
              .listRevisionsByPage(state.global_page_id)
              .map((row) => row.revision_id)
          )
          for (const id of acceptedHeadIds(state)) {
            ids.add(id)
          }
          if (ids.size > 0) want.set(state.global_page_id, ids)
        }
        const queued = [...want.keys()]
        if (queued.length === 0) {
          return envelope('recovery', {
            status: 'nothing-to-recover',
            queued: []
          })
        }
        const now = new Date().toISOString()
        const enqueued = queueRecoveryRequest(handle.store, {
          workspaceId: handle.workspace.workspaceId,
          contextGraphId: handle.workspace.contextGraphId,
          want,
          now
        })
        if (enqueued) {
          for (const pageId of queued) {
            handle.store.writeAudit({
              ts: now,
              principal: 'agent',
              action: 'request_recovery',
              context_graph_id: handle.workspace.contextGraphId,
              global_page_id: pageId,
              revision_id: null,
              submission_id: null,
              ka_name: null,
              idempotency_key: null,
              outcome: 'queued',
              error_code: null
            })
          }
        }
        return envelope('recovery', {
          status: enqueued ? 'queued' : 'duplicate-or-rate-limited',
          queued: enqueued ? queued : []
        })
      })
        if (output === undefined) return fail(404, 'UNKNOWN_WORKSPACE')
        if (output.kind === 'error') return result(output, true)
        return result(output)
      }
    )
  )

  if (isDkgMountAllowed(config.mode, config.inbound.mode)) {
    server.registerTool(
      'wiki_rehydrate_to_swm',
      {
        description:
          'Re-hydrate mounted /dkg/<graphSlug> pages from Wiki.js back into the local DKG Edge Node Shared Working Memory. Defaults to active plans and recent handoffs unless all=true or paths are specified.',
        inputSchema: {
          workspaceId: z.string().optional(),
          all: z.boolean().optional(),
          paths: z.array(z.string().min(1)).max(50).optional(),
          dryRun: z.boolean().optional()
        }
      },
      guardedTool(
        'wiki_rehydrate_to_swm',
        async ({
          workspaceId,
          all,
          paths,
          dryRun
        }: {
          workspaceId?: string | undefined
          all?: boolean | undefined
          paths?: string[] | undefined
          dryRun?: boolean | undefined
        }) => {
          const output = await withWorkspace(config, workspaceId, async (handle) => {
            if (!handle.workspace.mount) {
              return refusal(403, 'MOUNT_NOT_CONFIGURED')
            }
            try {
              await assertBridgeTokenScope(handle.wiki)
              const identity = await handle.dkg.getAgentIdentity()
              const authorIdentity = identity.agentDid ?? `did:dkg:agent:${identity.agentAddress}`
              const report = await rehydrateMountToSwm({
                config,
                workspace: handle.workspace,
                wiki: handle.wiki,
                dkg: handle.dkg,
                store: handle.store,
                authorIdentity,
                dryRun: config.dryRun || dryRun === true,
                ...(all === undefined ? {} : { all }),
                ...(paths === undefined ? {} : { paths })
              })
              return envelope('rehydrate', {
                workspaceId: handle.workspace.workspaceId,
                contextGraphId: handle.workspace.contextGraphId,
                dryRun: report.dryRun,
                rehydrated: report.rehydrated,
                skipped: report.skipped,
                localShared: report.localShared,
                delivery: 'local-shared-only',
                errors: report.errors
              })
            } catch (error) {
              if (error instanceof WikiScopeError) {
                return refusal(error.code === 'TOKEN_UNAUTHENTICATED' ? 401 : 403, error.code)
              }
              if (error instanceof WikiJsError) {
                return refusal(error.status === 401 ? 401 : 503, 'WIKIJS_UNAVAILABLE')
              }
              if (error instanceof DkgError) {
                return refusal(503, 'DKG_UNAVAILABLE')
              }
              throw error
            }
          })
          if (output === undefined) return fail(404, 'UNKNOWN_WORKSPACE')
          if (output.kind === 'error') return result(output, true)
          return result(output)
        }
      )
    )
  }
}

function refusePage(): Record<string, unknown> {
  return refusal(403, 'NOT_ALLOWLISTED')
}
