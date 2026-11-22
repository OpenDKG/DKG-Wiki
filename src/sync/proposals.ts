import { randomUUID } from 'node:crypto'
import { WikiJsError, type WikiJsClient, type WikiPage } from '../adapters/wikijs/client.js'
import { computeContentHash } from '../domain/revisions/envelope.js'
import { isFederatedApplyAllowed, matchPagePath, normalizePath } from '../domain/workspaces/policy.js'
import type { ProposalSubmissionRow, Store } from '../storage/store.js'
import type { InboundContext, VerifiedRevision } from './inbound.js'
import { wikiLockKey, withOrderedLocks } from './locks.js'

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

export interface SecureSuggestionInput {
  wiki: WikiJsClient
  store: Store
  contextGraphId: string
  wikiPageId: string
  /** Shared with the apply path, so a suggestion and a page write never overlap. */
  lockKey: string
  content: string
  cooldownMs: number
  now: () => Date
  /** Persist the submission row; false means another row already owns it. */
  persist: (submissionId: string, contentHash: string) => boolean
}

export type SecureSuggestionResult =
  | { ok: true; submissionId: string; contentHash: string }
  | { ok: false; code: ProposalCode; detail?: string }

/**
 * One serialized check + preflight + PUT + persist for a Wiki.js target. The
 * in-process ordered lock covers both callers in this process; the SQLite claim
 * covers a second bridge process. No SQLite transaction is held across the await.
 *
 * The claim never expires automatically. Once a PUT may have reached Wiki.js, the
 * reservation is retained until an operator reconciles it, because the upstream API
 * has no fencing token that would make a second write safe.
 */
export async function submitSuggestionSafely(
  input: SecureSuggestionInput
): Promise<SecureSuggestionResult> {
  const contentHash = computeContentHash(input.content)
  return withOrderedLocks([input.lockKey], async () => {
    const now = input.now()
    const sealed = (): boolean =>
      input.cooldownMs > 0 &&
      input.store.hasRecentProposalSubmission(
        input.wikiPageId,
        new Date(now.getTime() - input.cooldownMs).toISOString()
      )
    if (sealed()) return { ok: false, code: 'RATE_LIMITED' }
    if (input.store.hasPendingProposalForWikiPage(input.wikiPageId)) {
      return { ok: false, code: 'DUPLICATE_SUBMISSION' }
    }

    const owner = randomUUID()
    const claimed = input.store.claimProposalTarget({
      wikiPageId: input.wikiPageId,
      contextGraphId: input.contextGraphId,
      owner,
      now: now.toISOString()
    })
    if (!claimed) return { ok: false, code: 'DUPLICATE_SUBMISSION' }

    let release = true
    try {
      // Re-read after taking the claim: another process may have finished between
      // the first check and this reservation.
      if (sealed()) return { ok: false, code: 'RATE_LIMITED' }
      if (input.store.hasPendingProposalForWikiPage(input.wikiPageId)) {
        return { ok: false, code: 'DUPLICATE_SUBMISSION' }
      }

      let own
      try {
        own = await input.wiki.getOwnSuggestion(input.wikiPageId)
      } catch (error) {
        if (error instanceof WikiJsError && error.status === 404) {
          return { ok: false, code: 'UNMATCHED_PROPOSAL' }
        }
        if (error instanceof WikiJsError && error.status === 403) {
          return { ok: false, code: 'TOKEN_SCOPE' }
        }
        if (error instanceof WikiJsError && error.status === 423) {
          return { ok: false, code: 'BLOCKED_LOCKED' }
        }
        return { ok: false, code: 'PROPOSAL_FAILED' }
      }

      // An upstream suggestion with no durable local intent is not ours to adopt:
      // attributing this rationale, base or principal to it would be a false record.
      if (own.submission) {
        return { ok: false, code: 'DUPLICATE_SUBMISSION', detail: 'target already occupied' }
      }
      if (!own.canSubmit) {
        return { ok: false, code: 'TOKEN_SCOPE', detail: 'suggestion not permitted for target' }
      }

      let submission
      try {
        submission = await input.wiki.createSuggestion(input.wikiPageId, {
          content: input.content
        })
      } catch (error) {
        if (error instanceof WikiJsError && error.status === 423) {
          return { ok: false, code: 'BLOCKED_LOCKED' }
        }
        if (error instanceof WikiJsError && error.status === 403) {
          return { ok: false, code: 'TOKEN_SCOPE' }
        }
        // Timeout, network error or 5xx: a write may have happened. Keep the claim.
        release = false
        return { ok: false, code: 'PROPOSAL_FAILED', detail: 'write outcome uncertain' }
      }
      // The PUT may have reached Wiki.js. Keep the reservation unless the local
      // submission and audit row are committed durably.
      release = false
      if (!input.persist(submission.submission.id, contentHash)) {
        return { ok: false, code: 'DUPLICATE_SUBMISSION', detail: 'local commit failed' }
      }
      release = true
      return { ok: true, submissionId: submission.submission.id, contentHash }
    } finally {
      if (release) input.store.releaseProposalTarget(input.wikiPageId, owner)
    }
  })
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

  if (options.dryRun === true) {
    return outcome(revision, 'planned', 'PROPOSAL_PLANNED', { detail: target.id })
  }

  return submitSuggestion(context, revision, target, options)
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

async function submitSuggestion(
  context: InboundContext,
  revision: VerifiedRevision,
  target: WikiPage,
  options: RouteProposalOptions
): Promise<ProposalOutcome> {
  const { envelope } = revision
  const contextGraphId = context.workspace.contextGraphId
  const result = await submitSuggestionSafely({
    wiki: context.wiki,
    store: context.store,
    contextGraphId,
    wikiPageId: target.id,
    lockKey: wikiLockKey(context.workspace.wikijs.siteId, target.id),
    content: envelope.content,
    cooldownMs: options.cooldownMs ?? PROPOSAL_COOLDOWN_MS,
    now: () => context.now?.() ?? new Date(),
    persist: (submissionId, contentHash) => {
      const timestamp = (context.now?.() ?? new Date()).toISOString()
      const row: ProposalSubmissionRow = {
        submission_id: submissionId,
        context_graph_id: contextGraphId,
        global_page_id: envelope.pageId,
        revision_id: envelope.revisionId,
        wiki_page_id: target.id,
        status: 'pending',
        rationale: `Inbound revision ${envelope.revisionId.slice(7, 23)} from ${envelope.authorIdentity}`,
        resulting_revision_id: null,
        content_hash: contentHash,
        created_at: timestamp,
        updated_at: timestamp
      }
      return context.store.transaction(() => {
        if (!context.store.recordProposalSubmission(row)) return false
        context.store.writeAudit({
          ts: timestamp,
          principal: 'bridge',
          action: 'propose_edit',
          context_graph_id: contextGraphId,
          global_page_id: envelope.pageId,
          revision_id: envelope.revisionId,
          submission_id: submissionId,
          ka_name: revision.kaName === '' ? null : revision.kaName,
          idempotency_key: null,
          outcome: 'submitted',
          error_code: null
        })
        return true
      })
    }
  })
  if (!result.ok) {
    return outcome(revision, 'skipped', result.code, {
      ...(result.detail === undefined ? {} : { detail: result.detail })
    })
  }
  return outcome(revision, 'submitted', 'PROPOSAL_SUBMITTED', {
    submissionId: result.submissionId
  })
}
