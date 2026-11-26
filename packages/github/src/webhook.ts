// SPDX-License-Identifier: GPL-3.0-or-later
import { createHmac, timingSafeEqual } from 'node:crypto'
import { sha256Hex } from '@opendkg/core'

/** HMAC-SHA256 signature helper formatted for `x-hub-signature-256`. */
export function signWebhookPayload(secret: string, rawBody: string): string {
  return `sha256=${createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}`
}

/** HMAC-SHA256 over the raw body, as GitHub sends it in `x-hub-signature-256`. */
export function verifySignature(secret: string, rawBody: string, header: string | undefined): boolean {
  if (!header || !header.startsWith('sha256=')) return false
  const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')
  const received = header.slice('sha256='.length)
  if (received.length !== expected.length) return false
  return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(received, 'hex'))
}

export type GithubKind = 'issue' | 'pull_request'
export type GithubState = 'open' | 'closed' | 'merged'
export type CheckState = 'unknown' | 'pending' | 'passing' | 'failing'

export interface ProjectedObject {
  kind: GithubKind
  number: number
  state: GithubState
  title: string
  authorLogin: string
  checks: CheckState
  reviewState: 'none' | 'pending' | 'approved' | 'changes_requested'
  bodyDigest: string
  updatedAt: string
}

export interface MappedEvent {
  repoFullName: string
  object: ProjectedObject | null
  eventKind?: string
  summary?: string
}

type Json = Record<string, unknown>

function asObject(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function pullNumber(payload: Json): number | null {
  const pull = asObject(payload.pull_request)
  if (pull) return num(pull.number)
  const check = asObject(payload.check_run) ?? asObject(payload.check_suite)
  const list = asObject(check)?.['pull_requests']
  if (Array.isArray(list) && list.length > 0) {
    const first = asObject(list[0])
    if (first) return num(first['number'])
  }
  return null
}

/**
 * Map a webhook to the projection it changes. Unknown events return null:
 * the endpoint answers 202 and does nothing, which is the correct default for
 * an event we did not ask for.
 */
export function mapEvent(event: string, payload: Json): MappedEvent | null {
  const repository = asObject(payload['repository'])
  const repoFullName = str(repository?.['full_name'])

  if (event === 'ping') {
    return {
      repoFullName: repoFullName || 'github/ping',
      object: null,
      eventKind: 'ping',
      summary: str(payload['zen'], 'pong')
    }
  }

  if (!repoFullName) return null

  if (event === 'issues') {
    const issue = asObject(payload['issue'])
    const number = num(issue?.['number'])
    if (!issue || number === null) return null
    const state = str(issue['state']) === 'closed' ? 'closed' : 'open'
    return {
      repoFullName,
      object: {
        kind: 'issue',
        number,
        state,
        title: str(issue['title']),
        authorLogin: str(asObject(issue['user'])?.['login']),
        checks: 'unknown',
        reviewState: 'none',
        bodyDigest: sha256Hex(str(issue['body'])),
        updatedAt: str(issue['updated_at'], new Date().toISOString())
      }
    }
  }

  if (event === 'pull_request') {
    const pull = asObject(payload['pull_request'])
    const number = num(pull?.['number'])
    if (!pull || number === null) return null
    const merged = pull['merged'] === true
    const closed = str(pull['state']) === 'closed'
    return {
      repoFullName,
      object: {
        kind: 'pull_request',
        number,
        state: merged ? 'merged' : closed ? 'closed' : 'open',
        title: str(pull['title']),
        authorLogin: str(asObject(pull['user'])?.['login']),
        checks: 'unknown',
        reviewState: 'none',
        bodyDigest: sha256Hex(str(pull['body'])),
        updatedAt: str(pull['updated_at'], new Date().toISOString())
      }
    }
  }

  if (event === 'check_run' || event === 'check_suite') {
    const number = pullNumber(payload)
    if (number === null) return null
    const check = asObject(payload[event]) ?? {}
    const status = str(check['status'])
    const conclusion = str(check['conclusion'])
    const checks: CheckState =
      status !== 'completed' ? 'pending' : conclusion === 'success' ? 'passing' : 'failing'
    return {
      repoFullName,
      eventKind: event,
      object: {
        kind: 'pull_request',
        number,
        state: 'open',
        title: '',
        authorLogin: '',
        checks,
        reviewState: 'none',
        bodyDigest: '',
        updatedAt: new Date().toISOString()
      }
    }
  }

  if (event === 'pull_request_review') {
    const pull = asObject(payload['pull_request'])
    const review = asObject(payload['review'])
    const number = num(pull?.['number'])
    if (!pull || number === null || !review) return null
    const rawReviewState = str(review['state']).toLowerCase()
    const reviewState: ProjectedObject['reviewState'] =
      rawReviewState === 'approved'
        ? 'approved'
        : rawReviewState === 'changes_requested'
          ? 'changes_requested'
          : 'pending'
    const merged = pull['merged'] === true
    const closed = str(pull['state']) === 'closed'
    return {
      repoFullName,
      eventKind: 'pull_request_review',
      object: {
        kind: 'pull_request',
        number,
        state: merged ? 'merged' : closed ? 'closed' : 'open',
        title: str(pull['title']),
        authorLogin: str(asObject(pull['user'])?.['login']),
        checks: 'unknown',
        reviewState,
        bodyDigest: sha256Hex(str(pull['body'])),
        updatedAt: str(review['submitted_at'], str(pull['updated_at'], new Date().toISOString()))
      }
    }
  }

  return null
}
