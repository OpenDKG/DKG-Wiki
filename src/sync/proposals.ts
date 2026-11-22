import { WikiJsError, type WikiPage } from '../adapters/wikijs/client.js'
import { computeContentHash } from '../domain/revisions/envelope.js'
import { isFederatedApplyAllowed, matchPagePath, normalizePath } from '../domain/workspaces/policy.js'
import type { ProposalSubmissionRow } from '../storage/store.js'
import type { InboundContext, VerifiedRevision } from './inbound.js'

/** Same-page proposals are spaced out so a scan loop cannot flood Wiki.js. */
export const PROPOSAL_COOLDOWN_MS = 60_000

export type ProposalCode =
  | 'PROPOSAL_PLANNED'
  | 'PROPOSAL_SUBMITTED'
  | 'PROPOSALS_DISABLED'
  | 'PROPOSAL_ROUTING_DISABLED'
  | 'PROPOSAL_TOO_LARGE'
  | 'OUT_OF_SCOPE'
  | 'UNMATCHED_PROPOSAL'
  | 'TOMBSTONE_NOT_ROUTED'
  | 'NOOP_CONTENT_EQUAL'
  | 'DUPLICATE_SUBMISSION'
  | 'RATE_LIMITED'
  | 'BLOCKED_LOCKED'
  | 'TOKEN_SCOPE'
  | 'PROPOSAL_FAILED'

export interface ProposalOutcome {
  revisionId: string
  pageId: string
  path?: string
  action: 'planned' | 'submitted' | 'skipped'
  code: ProposalCode
  detail?: string
  submissionId?: string
}

export interface RouteProposalOptions {
  dryRun?: boolean
  cooldownMs?: number
}

function outcome(
  revision: VerifiedRevision,
  action: ProposalOutcome['action'],
  code: ProposalCode,
  extra: { detail?: string; submissionId?: string } = {}
): ProposalOutcome {
  return {
    revisionId: revision.envelope.revisionId,
    pageId: revision.envelope.pageId,
    path: normalizePath(revision.envelope.path),
    action,
    code,
    ...extra
  }
}

function canApplyInbound(context: InboundContext): boolean {
  return isFederatedApplyAllowed(
    context.mode ?? context.config.mode,
    context.inboundMode ?? context.config.inbound.mode
  )
}

/**
 * Mode A/B inbound: turn a verified graph revision into a Wiki.js suggestion.
 * A partial revision never reaches this function — verification rejects it first.
 * This never writes a page and never approves a submission.
 */
export async function routeInboundProposal(
  context: InboundContext,
  revision: VerifiedRevision,
  options: RouteProposalOptions = {}
): Promise<ProposalOutcome> {
  const { envelope } = revision
  const proposals = context.config.proposals

  if (canApplyInbound(context)) {
    return outcome(revision, 'skipped', 'PROPOSAL_ROUTING_DISABLED', {
      detail: 'federated-apply mode applies revisions instead of proposing them'
    })
  }
  if (proposals.routeInbound !== true) {
    return outcome(revision, 'skipped', 'PROPOSAL_ROUTING_DISABLED')
  }
  if (!proposals.enabled) {
    // Retained as `proposed`; no suggestion is created.
    return outcome(revision, 'skipped', 'PROPOSALS_DISABLED')
  }
  if (Buffer.byteLength(envelope.content, 'utf8') > proposals.maxBytes) {
    return outcome(revision, 'skipped', 'PROPOSAL_TOO_LARGE', {
      detail: `body exceeds proposals.maxBytes (${proposals.maxBytes})`
    })
  }
  if (envelope.operation === 'delete') {
    // A tombstone has no page body to suggest; it stays retained for a human.
    return outcome(revision, 'skipped', 'TOMBSTONE_NOT_ROUTED')
  }

  const decision = matchPagePath(envelope.path, context.policies)
  if (!decision.allowed || decision.workspace.workspaceId !== context.workspace.workspaceId) {
    return outcome(revision, 'skipped', 'OUT_OF_SCOPE')
  }

  const contextGraphId = context.workspace.contextGraphId
  if (context.store.getProposalSubmission(contextGraphId, envelope.pageId, envelope.revisionId)) {
    return outcome(revision, 'skipped', 'DUPLICATE_SUBMISSION')
  }

  const target = await resolveTargetPage(
    context,
    envelope.pageId,
    envelope.path,
    envelope.locale
  )
  if (!target) {
    return outcome(revision, 'skipped', 'UNMATCHED_PROPOSAL')
  }

  if (computeContentHash(target.content ?? '') === envelope.contentHash) {
    return outcome(revision, 'skipped', 'NOOP_CONTENT_EQUAL')
  }

  if (recentSubmission(context, target.id, options.cooldownMs ?? PROPOSAL_COOLDOWN_MS)) {
    return outcome(revision, 'skipped', 'RATE_LIMITED')
  }

  if (options.dryRun === true) {
    return outcome(revision, 'planned', 'PROPOSAL_PLANNED', { detail: target.id })
  }

  return submitSuggestion(context, revision, target)
}

async function resolveTargetPage(
  context: InboundContext,
  pageId: string,
  path: string,
  locale: string
): Promise<WikiPage | undefined> {
  const wanted = normalizePath(path)
  // The local mapping is the cheapest and most authoritative target.
  const mappedByPage = context.store.getPageState(
    context.workspace.contextGraphId,
    pageId
  )
  if (mappedByPage?.wiki_page_id) {
    try {
      return await context.wiki.getPageById(mappedByPage.wiki_page_id, { locale })
    } catch (error) {
      if (!(error instanceof WikiJsError && error.status === 404)) throw error
    }
  }
  const mapped = context.store.getPageStateByPath(
    context.workspace.wikijs.siteId,
    wanted,
    locale
  )
  if (mapped?.wiki_page_id) {
    try {
      return await context.wiki.getPageById(mapped.wiki_page_id, { locale })
    } catch (error) {
      if (!(error instanceof WikiJsError && error.status === 404)) throw error
    }
  }

  const results = await context.wiki.searchPages({
    path: wanted,
    locales: locale,
    limit: 25
  })
  const match = results.find(
    (entry) => normalizePath(entry.path) === wanted && entry.locale === locale
  )
  if (match) return context.wiki.getPageById(match.id, { locale })

  // Search is an index, not the tree: a page created after the last reindex is
  // still a valid target when the tree names it.
  const tree = await context.wiki.listTreePages({ locale, limit: 500 })
  const node = tree.find((entry) => {
    const candidate = normalizePath(
      entry.folderPath === undefined || entry.folderPath === ''
        ? `/${entry.fileName ?? ''}`
        : `/${entry.folderPath}/${entry.fileName ?? ''}`
    )
    return candidate === wanted
  })
  return node ? context.wiki.getPageById(node.id, { locale }) : undefined
}

function recentSubmission(
  context: InboundContext,
  wikiPageId: string,
  cooldownMs: number
): boolean {
  if (cooldownMs <= 0) return false
  const now = (context.now?.() ?? new Date()).getTime()
  return context.store.hasRecentProposalSubmission(
    wikiPageId,
    new Date(now - cooldownMs).toISOString()
  )
}

async function submitSuggestion(
  context: InboundContext,
  revision: VerifiedRevision,
  target: WikiPage
): Promise<ProposalOutcome> {
  const { envelope } = revision
  const timestamp = (context.now?.() ?? new Date()).toISOString()
  let submission
  try {
    submission = await context.wiki.createSuggestion(target.id, { content: envelope.content })
  } catch (error) {
    if (error instanceof WikiJsError && error.status === 423) {
      return outcome(revision, 'skipped', 'BLOCKED_LOCKED', { detail: error.message })
    }
    if (error instanceof WikiJsError && error.status === 403) {
      return outcome(revision, 'skipped', 'TOKEN_SCOPE', { detail: error.message })
    }
    return outcome(revision, 'skipped', 'PROPOSAL_FAILED', {
      detail: (error as Error).message
    })
  }

  const row: ProposalSubmissionRow = {
    submission_id: submission.submission.id,
    context_graph_id: context.workspace.contextGraphId,
    global_page_id: envelope.pageId,
    revision_id: envelope.revisionId,
    wiki_page_id: target.id,
    status: 'pending',
    rationale: `Inbound revision ${envelope.revisionId.slice(7, 23)} from ${envelope.authorIdentity}`,
    resulting_revision_id: null,
    created_at: timestamp,
    updated_at: timestamp
  }
  if (!context.store.recordProposalSubmission(row)) {
    return outcome(revision, 'skipped', 'DUPLICATE_SUBMISSION')
  }
  context.store.writeAudit({
    ts: timestamp,
    principal: 'bridge',
    action: 'propose_edit',
    context_graph_id: context.workspace.contextGraphId,
    global_page_id: envelope.pageId,
    revision_id: envelope.revisionId,
    submission_id: submission.submission.id,
    ka_name: revision.kaName === '' ? null : revision.kaName,
    idempotency_key: null,
    outcome: 'submitted',
    error_code: null
  })

  return outcome(revision, 'submitted', 'PROPOSAL_SUBMITTED', {
    submissionId: submission.submission.id
  })
}
