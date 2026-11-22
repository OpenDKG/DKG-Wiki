import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Config, WorkspaceConfig } from '../config/index.js'
import { DkgClient } from '../adapters/dkg/client.js'
import { WikiJsClient, WikiJsError } from '../adapters/wikijs/client.js'
import { chunkMarkdown, sha256Hex } from '../canonical/chunker.js'
import { computeContentHash } from '../domain/revisions/envelope.js'
import {
  matchPagePath,
  normalizePath,
  type WorkspacePolicy
} from '../domain/workspaces/policy.js'
import { openStore, type PageStateRow, type RevisionRow, type Store } from '../storage/store.js'
import { workspaceStoreFilename } from '../cli/paths.js'
import { queueRecoveryRequest } from '../sync/chat.js'
import { addSourceNote, getRelatedKnowledge } from '../sync/notes.js'
import { PROPOSAL_COOLDOWN_MS } from '../sync/proposals.js'
import { renderMarkdown } from '../sync/inbound.js'

interface BridgeHandle {
  workspace: WorkspaceConfig
  store: Store
  wiki: WikiJsClient
  dkg: DkgClient
  policies: readonly WorkspacePolicy[]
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
      return await run(handle, state)
    } finally {
      store.close()
    }
  }
  return undefined
}

function allowedState(handle: BridgeHandle, state: PageStateRow): boolean {
  const decision = matchPagePath(state.path, handle.policies)
  return (
    decision.allowed &&
    decision.workspace.contextGraphId === handle.workspace.contextGraphId
  )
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
  handle: BridgeHandle,
  row: RevisionRow,
  chunkBudgetBytes: number
): VerifiedPage {
  const fidelity =
    row.origin_workspace_id === handle.workspace.workspaceId ? 'confirmed' : 'restored'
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
  const policies = policiesOf(config)

  server.registerTool(
    'wiki_list_workspaces',
    {
      description:
        'List configured wiki/graph workspaces and their mode. Read-only; returns identifiers and policy names only, never credentials or upstream URLs.',
      inputSchema: {}
    },
    () =>
      result(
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
    async ({ workspaceId }) => {
      const output = await withWorkspace(config, workspaceId, async (handle) => {
        const states = handle.store.listAllowlistedPageStates(
          handle.workspace.contextGraphId,
          handle.policies
        )
        return states.map((state) => {
          const latest = handle.store.latestAcceptedRevision(state.global_page_id)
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
    }
  )

  server.registerTool(
    'wiki_get_sync_status',
    {
      description:
        'Content-free sync status: cursors, outbox counts, conflicts, local-shared and peer-delivered counts, open proposals and recovery requests. No page bodies, tokens or URLs.',
      inputSchema: {}
    },
    () => {
      const workspaces = config.workspaces.map((workspace) => {
        const handle = handleFor(config, workspace, policies)
        try {
          const delivery = handle.store.getWorkspaceDeliverySummary(
            workspace.contextGraphId,
            config.recovery.peers.length > 0
          )
          const proposals = handle.store
            .listProposalSubmissions(workspace.contextGraphId)
            .filter((row) => row.status === 'pending')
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
        } finally {
          handle.store.close()
        }
      })
      return result(envelope('status', { workspaces }))
    }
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
    async ({ query, workspaceId, includeProposed, limit }) => {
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

  server.registerTool(
    'wiki_read_page',
    {
      description:
        'Read a verified page revision, reassembled from chunks. A hash gap returns fidelity=partial and missingChunks; text is never guessed.',
      inputSchema: {
        pageId: z.string().min(1)
      }
    },
    async ({ pageId }) => {
      const output = await withPageWorkspace(config, pageId, async (handle, state) => {
        if (!allowedState(handle, state)) return refusePage()
        const row = handle.store.latestAcceptedRevision(pageId)
        if (!row) return { status: 404, code: 'NO_REVISION' }
        const verified = verifyPage(handle, row, config.chunkBudgetBytes)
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
    }
  )

  server.registerTool(
    'wiki_get_page_history',
    {
      description:
        'Read a page revision chain with acceptance states and linked approved proposals. Read-only; no submission ids and no bodies.',
      inputSchema: {
        pageId: z.string().min(1)
      }
    },
    async ({ pageId }) => {
      const output = await withPageWorkspace(config, pageId, async (handle, state) => {
        if (!allowedState(handle, state)) return refusePage()
        const revisions = handle.store.listRevisionsByPage(pageId).map((row) => ({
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
            status: row.status,
            resultingRevisionId: row.resulting_revision_id,
            createdAt: row.created_at,
            updatedAt: row.updated_at
          }))
        return envelope('history', { pageId, path: state.path, revisions, proposals })
      })
      if (output === undefined) return fail(404, 'UNKNOWN_PAGE')
      if ('status' in output) return fail(output.status as number, output.code as string)
      return result(output)
    }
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
    async ({ pageId }) => {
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
    }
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
    async ({ pageId, markdown, rationale, baseRevisionId, workspaceId }) => {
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
        const cutoffIso = new Date(Date.now() - PROPOSAL_COOLDOWN_MS).toISOString()
        if (handle.store.hasRecentProposalSubmission(state.wiki_page_id, cutoffIso)) {
          return refusal(429, 'RATE_LIMITED')
        }
        // A pending suggestion already occupies the page upstream, whatever base
        // the caller now claims; a rejected one frees the page again.
        const pending = handle.store
          .listProposalSubmissions(handle.workspace.contextGraphId)
          .some((row) => row.global_page_id === pageId && row.status === 'pending')
        if (pending) return refusal(409, 'DUPLICATE_PROPOSAL')
        const base =
          baseRevisionId ??
          handle.store.latestAcceptedRevision(pageId)?.revision_id ??
          `sha256:${sha256Hex(markdown)}`
        const existing = handle.store.getProposalSubmission(
          handle.workspace.contextGraphId,
          pageId,
          base
        )
        if (existing && existing.status !== 'rejected') {
          return refusal(409, 'DUPLICATE_PROPOSAL')
        }
        let submission
        try {
          submission = await handle.wiki.createSuggestion(state.wiki_page_id, {
            content: markdown
          })
        } catch (error) {
          // Upstream messages are not copied into the envelope; only the class.
          if (error instanceof WikiJsError && error.status === 423) {
            return refusal(423, 'BLOCKED_LOCKED')
          }
          if (error instanceof WikiJsError && error.status === 403) {
            return refusal(403, 'TOKEN_SCOPE')
          }
          return refusal(502, 'UPSTREAM_PROPOSAL_FAILED')
        }
        const timestamp = new Date().toISOString()
        const record = {
          submission_id: submission.submission.id,
          context_graph_id: handle.workspace.contextGraphId,
          global_page_id: pageId,
          revision_id: base,
          wiki_page_id: state.wiki_page_id,
          status: 'pending',
          rationale,
          resulting_revision_id: null,
          created_at: timestamp,
          updated_at: timestamp
        }
        const fresh = existing
          ? handle.store.reopenRejectedProposal(record)
          : handle.store.recordProposalSubmission(record)
        if (!fresh) return refusal(409, 'DUPLICATE_PROPOSAL')
        handle.store.writeAudit({
          ts: timestamp,
          principal: 'agent',
          action: 'propose_edit',
          context_graph_id: handle.workspace.contextGraphId,
          global_page_id: pageId,
          revision_id: base,
          submission_id: submission.submission.id,
          ka_name: null,
          idempotency_key: null,
          outcome: 'submitted',
          error_code: null
        })
        return envelope('proposal', {
          status: 'proposed',
          submissionId: submission.submission.id,
          pageId
        })
      })
      if (output === undefined) return fail(404, 'UNKNOWN_PAGE')
      if (output.kind === 'error') return result(output, true)
      return result(output)
    }
  )

  server.registerTool(
    'wiki_get_pending_proposals',
    {
      description:
        'Read proposal status and any resulting revision. Read-only: this tool never approves or rejects a submission.',
      inputSchema: {
        pageId: z.string().optional(),
        workspaceId: z.string().optional()
      }
    },
    async ({ pageId, workspaceId }) => {
      const workspaces =
        workspaceId === undefined
          ? config.workspaces
          : config.workspaces.filter((entry) => entry.workspaceId === workspaceId)
      if (workspaces.length === 0) return fail(404, 'UNKNOWN_WORKSPACE')
      const proposals: Array<Record<string, unknown>> = []
      for (const workspace of workspaces) {
        const handle = handleFor(config, workspace, policies)
        try {
          for (const row of handle.store.listProposalSubmissions(workspace.contextGraphId)) {
            if (pageId !== undefined && row.global_page_id !== pageId) continue
            let resultingRevisionId = row.resulting_revision_id
            if (row.status === 'approved' && resultingRevisionId === null) {
              const captured = handle.store
                .listRevisionsByPage(row.global_page_id)
                .filter(
                  (revision) =>
                    revision.acceptance === 'accepted' &&
                    revision.received_at >= row.created_at
                )
                .at(-1)
              if (captured) {
                resultingRevisionId = captured.revision_id
                handle.store.linkProposalCapture(
                  workspace.contextGraphId,
                  row.global_page_id,
                  row.revision_id,
                  'approved',
                  captured.revision_id
                )
              }
            }
            let upstream: Record<string, unknown> | undefined
            if (row.status === 'pending' && row.submission_id !== null) {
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
            proposals.push({
              submissionId: row.submission_id,
              pageId: row.global_page_id,
              status: row.status,
              createdAt: row.created_at,
              updatedAt: row.updated_at,
              resultingRevisionId,
              ...(upstream === undefined ? {} : { upstream })
            })
          }
        } finally {
          handle.store.close()
        }
      }
      return result(envelope('proposals', { proposals }))
    }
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
    async ({ path, markdown, title, locale, workspaceId }) => {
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
          const probe = handle.store
            .listAllowlistedPageStates(handle.workspace.contextGraphId, handle.policies)
            .find((state) => state.wiki_page_id !== null)
          if (!probe?.wiki_page_id) return refusal(412, 'APPROVAL_RULES_REQUIRED')
          try {
            const own = await handle.wiki.getOwnSuggestion(probe.wiki_page_id)
            if (!own.canSubmit) return refusal(412, 'APPROVAL_RULES_REQUIRED')
          } catch {
            return refusal(412, 'APPROVAL_RULES_REQUIRED')
          }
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
    async ({ pageId, note, url, sha256 }) => {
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
    async ({ pageIds, workspaceId }) => {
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
          for (const id of JSON.parse(state.accepted_head_ids_json) as string[]) {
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
}

function refusePage(): Record<string, unknown> {
  return refusal(403, 'NOT_ALLOWLISTED')
}
