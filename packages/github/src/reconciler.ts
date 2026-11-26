// SPDX-License-Identifier: GPL-3.0-or-later
import {
  asGithubRecord,
  buildGithubHeaders,
  DEFAULT_GITHUB_API_BASE,
  frameUntrustedGithubContent,
  GITHUB_REPO_NAME_RE,
  projectGithubObjects,
  type UntrustedGithubEnvelope
} from './app-client.js'
import type { GithubKind, ProjectedObject } from './webhook.js'

export interface GithubRateLimitBudgetSnapshot {
  limit: number
  remaining: number
  resetAt: string | null
  paused: boolean
  pausedUntil: string | null
  minRemaining: number
}

export interface GithubRateLimitBudgetOptions {
  minRemaining?: number
  limit?: number
  remaining?: number
}

export type HeaderBag = Headers | Record<string, string | string[] | undefined>

function readHeader(headers: HeaderBag, name: string): string | null {
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name)
  }
  const lower = name.toLowerCase()
  const record = headers as Record<string, string | string[] | undefined>
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() !== lower || value === undefined) continue
    return Array.isArray(value) ? (value[0] ?? null) : value
  }
  return null
}

function parseNonNegativeInt(raw: string | null): number | null {
  if (raw === null) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed) || parsed < 0) return null
  return Math.floor(parsed)
}

function parseRetryAfterMs(raw: string | null, nowMs: number): number | null {
  if (raw === null) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return nowMs + Math.ceil(seconds * 1000)
  }
  const dateMs = Date.parse(trimmed)
  return Number.isFinite(dateMs) ? dateMs : null
}

/** Tracks GitHub REST API rate-limit headers and pauses requests before quota exhaustion. */
export class GithubRateLimitBudget {
  limit: number
  remaining: number
  resetAtMs: number | null
  pausedUntilMs: number | null
  readonly minRemaining: number

  constructor(options: GithubRateLimitBudgetOptions | number = {}) {
    const normalized = typeof options === 'number' ? { minRemaining: options } : options
    const minRemaining = normalized.minRemaining ?? 50
    this.minRemaining = Number.isFinite(minRemaining) && minRemaining >= 0 ? Math.floor(minRemaining) : 50
    this.limit = normalized.limit ?? 5000
    this.remaining = normalized.remaining ?? this.limit
    this.resetAtMs = null
    this.pausedUntilMs = null
  }

  recordResponse(headers: HeaderBag, status = 200, nowMs = Date.now()): GithubRateLimitBudgetSnapshot {
    const parsedLimit = parseNonNegativeInt(readHeader(headers, 'x-ratelimit-limit'))
    if (parsedLimit !== null) {
      this.limit = parsedLimit
    }

    const rawRemaining = readHeader(headers, 'x-ratelimit-remaining')
    const parsedRemaining = parseNonNegativeInt(rawRemaining)
    if (parsedRemaining !== null) {
      this.remaining = parsedRemaining
    }

    const rawReset = readHeader(headers, 'x-ratelimit-reset')
    const parsedResetSec = rawReset !== null ? Number(rawReset.trim()) : Number.NaN
    if (Number.isFinite(parsedResetSec) && parsedResetSec > 0) {
      this.resetAtMs = Math.floor(parsedResetSec * 1000)
    }

    const retryAfterMs = parseRetryAfterMs(readHeader(headers, 'retry-after'), nowMs)

    const is429 = status === 429
    const isRateLimit403 =
      status === 403 &&
      (retryAfterMs !== null ||
        parsedRemaining === 0 ||
        (parsedRemaining !== null && parsedRemaining <= this.minRemaining) ||
        (rawRemaining === null && Number.isFinite(parsedResetSec)))

    if (is429 && parsedRemaining === null) {
      this.remaining = 0
    }

    const lowBudget = parsedRemaining !== null && parsedRemaining <= this.minRemaining
    if (is429 || isRateLimit403 || lowBudget) {
      const candidates: number[] = []
      if (retryAfterMs !== null && retryAfterMs > nowMs) candidates.push(retryAfterMs)
      if (this.resetAtMs !== null && this.resetAtMs > nowMs) candidates.push(this.resetAtMs)
      this.pausedUntilMs = candidates.length > 0 ? Math.max(...candidates) : nowMs + 60_000
    } else if (parsedRemaining !== null && parsedRemaining > this.minRemaining) {
      if (this.pausedUntilMs !== null && nowMs >= this.pausedUntilMs) {
        this.pausedUntilMs = null
      } else if (status >= 200 && status < 400) {
        this.pausedUntilMs = null
      }
    }

    return this.snapshot(nowMs)
  }

  canProceed(nowMs = Date.now()): boolean {
    if (this.pausedUntilMs !== null && nowMs < this.pausedUntilMs) {
      return false
    }
    return true
  }

  snapshot(nowMs = Date.now()): GithubRateLimitBudgetSnapshot {
    const paused = !this.canProceed(nowMs)
    return {
      limit: this.limit,
      remaining: this.remaining,
      resetAt: this.resetAtMs !== null ? new Date(this.resetAtMs).toISOString() : null,
      paused,
      pausedUntil: paused && this.pausedUntilMs !== null ? new Date(this.pausedUntilMs).toISOString() : null,
      minRemaining: this.minRemaining
    }
  }
}

export class GithubRateLimitError extends Error {
  readonly snapshot: GithubRateLimitBudgetSnapshot

  constructor(snapshot: GithubRateLimitBudgetSnapshot) {
    super('github_rate_limit_budget_exhausted')
    this.name = 'GithubRateLimitError'
    this.snapshot = snapshot
  }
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

export interface ReconcileRepositoryInput {
  token: string
  fullName: string
  fetchImpl?: typeof fetch
  apiBaseUrl?: string
  nowMs?: number
}

export interface ReconcileRepositoryResult {
  fullName: string
  skippedNotModified: boolean
  objects: ProjectedObject[]
}

export interface FetchObjectDetailsInput {
  token: string
  fullName: string
  kind: GithubKind
  number: number
  fetchImpl?: typeof fetch
  apiBaseUrl?: string
  nowMs?: number
}

export interface GithubReconcilerOptions {
  budget?: GithubRateLimitBudget
  minRemaining?: number
  now?: () => number
}

/**
 * Reconciles GitHub repository metadata with ETag 304 conditional caching,
 * rate-limit budget tracking, and on-demand untrusted detail fetching.
 */
export class GithubReconciler {
  readonly etags = new Map<string, string>()
  lastRunAt: string | null = null
  readonly budget: GithubRateLimitBudget
  private readonly now: () => number

  constructor(options: GithubReconcilerOptions = {}) {
    this.budget = options.budget ?? new GithubRateLimitBudget({ minRemaining: options.minRemaining })
    this.now = options.now ?? (() => Date.now())
  }

  status(nowMs = this.now()): GithubRateLimitBudgetSnapshot {
    return this.budget.snapshot(nowMs)
  }

  async reconcileRepository(input: ReconcileRepositoryInput): Promise<ReconcileRepositoryResult> {
    if (!GITHUB_REPO_NAME_RE.test(input.fullName)) {
      throw new Error(`invalid_repo_full_name:${input.fullName}`)
    }
    const nowMs = input.nowMs ?? this.now()
    if (!this.budget.canProceed(nowMs)) {
      throw new GithubRateLimitError(this.budget.snapshot(nowMs))
    }

    const fetchFn = input.fetchImpl ?? fetch
    const baseUrl = (input.apiBaseUrl ?? DEFAULT_GITHUB_API_BASE).replace(/\/+$/, '')

    const issuesKey = `${input.fullName}:issues`
    const pullsKey = `${input.fullName}:pulls`
    const issuesEtag = this.etags.get(issuesKey)
    const pullsEtag = this.etags.get(pullsKey)

    const [issuesRes, pullsRes] = await Promise.all([
      fetchFn(`${baseUrl}/repos/${input.fullName}/issues?state=all&per_page=100`, {
        headers: buildGithubHeaders(`Bearer ${input.token}`, issuesEtag ? { 'if-none-match': issuesEtag } : {})
      }),
      fetchFn(`${baseUrl}/repos/${input.fullName}/pulls?state=all&per_page=100`, {
        headers: buildGithubHeaders(`Bearer ${input.token}`, pullsEtag ? { 'if-none-match': pullsEtag } : {})
      })
    ])

    this.budget.recordResponse(issuesRes.headers, issuesRes.status, nowMs)
    this.budget.recordResponse(pullsRes.headers, pullsRes.status, nowMs)

    if ((issuesRes.status !== 304 && !issuesRes.ok) || (pullsRes.status !== 304 && !pullsRes.ok)) {
      if (!this.budget.canProceed(nowMs)) {
        throw new GithubRateLimitError(this.budget.snapshot(nowMs))
      }
      const failed = issuesRes.status !== 304 && !issuesRes.ok ? issuesRes : pullsRes
      const detail = await failed.text().catch(() => '')
      throw new Error(`github_fetch_failed:${failed.status}:${detail}`)
    }

    const nextIssuesEtag = issuesRes.headers.get('etag')
    if (nextIssuesEtag) this.etags.set(issuesKey, nextIssuesEtag)

    const nextPullsEtag = pullsRes.headers.get('etag')
    if (nextPullsEtag) this.etags.set(pullsKey, nextPullsEtag)

    this.lastRunAt = new Date(nowMs).toISOString()

    if (issuesRes.status === 304 && pullsRes.status === 304) {
      return { fullName: input.fullName, skippedNotModified: true, objects: [] }
    }

    const issuesRaw =
      issuesRes.status === 304
        ? []
        : await this.parseArrayResponse(issuesRes)
    const pullsRaw =
      pullsRes.status === 304
        ? []
        : await this.parseArrayResponse(pullsRes)

    const objects = projectGithubObjects(issuesRaw, pullsRaw, {
      includeIssuePullShadows: pullsRes.status !== 304
    })

    return {
      fullName: input.fullName,
      skippedNotModified: false,
      objects
    }
  }

  async fetchObjectDetails(input: FetchObjectDetailsInput): Promise<UntrustedGithubEnvelope<GithubObjectDetails>> {
    if (!GITHUB_REPO_NAME_RE.test(input.fullName)) {
      throw new Error(`invalid_repo_full_name:${input.fullName}`)
    }
    if (!Number.isInteger(input.number) || input.number < 1) {
      throw new Error(`invalid_object_number:${input.number}`)
    }

    const nowMs = input.nowMs ?? this.now()
    if (!this.budget.canProceed(nowMs)) {
      throw new GithubRateLimitError(this.budget.snapshot(nowMs))
    }

    const fetchFn = input.fetchImpl ?? fetch
    const baseUrl = (input.apiBaseUrl ?? DEFAULT_GITHUB_API_BASE).replace(/\/+$/, '')
    const itemSegment = input.kind === 'pull_request' ? 'pulls' : 'issues'
    const authHeaders = buildGithubHeaders(`Bearer ${input.token}`)

    const [itemRes, commentsRes] = await Promise.all([
      fetchFn(`${baseUrl}/repos/${input.fullName}/${itemSegment}/${input.number}`, { headers: authHeaders }),
      fetchFn(`${baseUrl}/repos/${input.fullName}/issues/${input.number}/comments`, { headers: authHeaders })
    ])

    this.budget.recordResponse(itemRes.headers, itemRes.status, nowMs)
    this.budget.recordResponse(commentsRes.headers, commentsRes.status, nowMs)

    if (!itemRes.ok || !commentsRes.ok) {
      if (!this.budget.canProceed(nowMs)) {
        throw new GithubRateLimitError(this.budget.snapshot(nowMs))
      }
      const failed = !itemRes.ok ? itemRes : commentsRes
      const detail = await failed.text().catch(() => '')
      throw new Error(`github_fetch_failed:${failed.status}:${detail}`)
    }

    const itemJson = asGithubRecord(await itemRes.json())
    const commentsRaw = await this.parseArrayResponse(commentsRes)

    const body = typeof itemJson?.body === 'string' ? itemJson.body : ''
    const comments: GithubObjectComment[] = commentsRaw.map((comment) => {
      const user = asGithubRecord(comment.user)
      return {
        id: typeof comment.id === 'number' && Number.isFinite(comment.id) ? comment.id : 0,
        author: typeof user?.login === 'string' ? user.login : '',
        body: typeof comment.body === 'string' ? comment.body : '',
        createdAt: typeof comment.created_at === 'string' ? comment.created_at : ''
      }
    })

    return frameUntrustedGithubContent<GithubObjectDetails>({ body, comments })
  }

  private async parseArrayResponse(response: Response): Promise<Record<string, unknown>[]> {
    const parsed = (await response.json()) as unknown
    return Array.isArray(parsed)
      ? parsed.map(asGithubRecord).filter((item): item is Record<string, unknown> => item !== null)
      : []
  }
}
