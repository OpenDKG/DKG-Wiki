import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WorkspaceConfig } from '../config/index.js'
import type { Store } from '../storage/store.js'

export const PAGE_WEBHOOK_EVENTS = [
  'page:create',
  'page:edit',
  'page:rename',
  'page:delete'
] as const

/** Approval events are read-only triggers: the bridge records the outcome, never approves. */
export const SUBMISSION_WEBHOOK_EVENTS = ['submission:approve', 'submission:reject'] as const

export const WEBHOOK_EVENTS = [...PAGE_WEBHOOK_EVENTS, ...SUBMISSION_WEBHOOK_EVENTS] as const

export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number]

export interface WebhookPayload {
  event: WebhookEvent
  siteId: string
  pageId: string
  submissionId?: string
  deliveryId: string
  remoteAddr: string | null
}

/** One bearer token authorizes only the workspaces listed here. */
export interface WebhookTokenRoute {
  token: string
  workspaces: readonly WorkspaceConfig[]
}

export interface WebhookHandlerOptions {
  /** Legacy single token: authorizes every configured workspace. */
  webhookToken?: string
  /** Per-token workspace groups; mutually exclusive with `webhookToken`. */
  tokenRoutes?: readonly WebhookTokenRoute[]
  workspaces: readonly WorkspaceConfig[]
  /** Dedupe lives in each workspace's own SQLite database. */
  storeFor(workspace: WorkspaceConfig): Store
  /** Trigger only; the handler re-reads the page over authenticated REST. */
  onEvent(payload: WebhookPayload, workspace: WorkspaceConfig): Promise<void> | void
  maxBodyBytes?: number
  now?: () => Date
}

const DEFAULT_MAX_BODY_BYTES = 64 * 1024

/**
 * A token must never authorize a workspace it was not configured for, and two
 * routes must not claim the same token or workspace. Ambiguity is a startup error.
 */
function webhookRoutes(options: WebhookHandlerOptions): readonly WebhookTokenRoute[] {
  if ((options.webhookToken === undefined) === (options.tokenRoutes === undefined)) {
    throw new Error('webhook handler needs exactly one of webhookToken or tokenRoutes')
  }
  if (options.webhookToken !== undefined) {
    if (options.webhookToken === '') throw new Error('webhook token must not be empty')
    return [{ token: options.webhookToken, workspaces: options.workspaces }]
  }
  const routes = options.tokenRoutes ?? []
  if (routes.length === 0) throw new Error('webhook token routes must not be empty')
  const configured = new Map(options.workspaces.map((workspace) => [workspace.workspaceId, workspace]))
  const tokens = new Set<string>()
  const workspaceIds = new Set<string>()
  for (const route of routes) {
    if (route.token === '') throw new Error('webhook token must not be empty')
    if (tokens.has(route.token)) throw new Error('ambiguous webhook token route')
    tokens.add(route.token)
    if (route.workspaces.length === 0) throw new Error('webhook token route has no workspaces')
    for (const workspace of route.workspaces) {
      if (!configured.has(workspace.workspaceId)) {
        throw new Error('webhook token route names an unconfigured workspace')
      }
      if (workspaceIds.has(workspace.workspaceId)) {
        throw new Error('ambiguous webhook workspace route')
      }
      workspaceIds.add(workspace.workspaceId)
    }
  }
  return routes
}

/**
 * Wiki.js 3.5.0 webhooks are unsigned, so the body is a hint with no authority:
 * authenticate the caller, dedupe the delivery, discard the body, trigger capture.
 */
export function createWebhookHandler(
  options: WebhookHandlerOptions
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const routes = webhookRoutes(options)

  const handle = async (
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> => {
    if (request.method !== 'POST') {
      send(response, 405, { error: 'method not allowed' })
      return
    }
    const route = authorizedRoute(request, routes)
    if (route === undefined) {
      send(response, 401, { error: 'unauthorized' })
      return
    }

    const body = await readBody(request, maxBodyBytes)
    if (body === undefined) {
      send(response, 413, { error: 'payload too large' })
      return
    }

    const parsed = parseJson(body)
    if (!parsed || typeof parsed !== 'object') {
      send(response, 400, { error: 'invalid payload' })
      return
    }
    const raw = parsed as Record<string, unknown>
    const event = webhookEvent(raw, request)
    // Wiki.js 3.5.0 sends `{ event, sentAt, instance, data }`; older builds used flat fields.
    const data = raw.data && typeof raw.data === 'object' ? (raw.data as Record<string, unknown>) : undefined
    const siteId = firstString(
      nested(data, 'siteId'),
      nested(nested(data, 'site'), 'id'),
      raw.siteId,
      nested(raw.site, 'id')
    )
    const pageId = firstString(
      nested(data, 'pageId'),
      nested(data, 'id'),
      raw.pageId,
      nested(raw.page, 'id')
    )
    const submissionId = firstString(
      nested(data, 'submissionId'),
      nested(nested(data, 'submission'), 'id'),
      raw.submissionId
    )
    const isSubmission = event?.startsWith('submission:') === true
    if (
      !event ||
      !siteId ||
      (isSubmission ? !submissionId : !pageId)
    ) {
      send(response, 400, {
        error: isSubmission
          ? 'event, siteId and submissionId are required'
          : 'event, siteId and pageId are required'
      })
      return
    }

    const deliveryId =
      headerValue(request, 'x-webhook-delivery') ??
      firstString(raw.deliveryId) ??
      `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`
    const remoteAddr = request.socket.remoteAddress ?? null
    const receivedAt = (options.now?.() ?? new Date()).toISOString()

    let accepted = 0
    let duplicate = true
    for (const workspace of route.workspaces) {
      if (workspace.wikijs.siteId !== siteId) continue
      const store = options.storeFor(workspace)
      const fresh = store.recordWebhookDelivery({
        id: `${workspace.workspaceId}\u0000${deliveryId}`,
        received_at: receivedAt,
        event,
        site_id: siteId,
        page_id: pageId ?? null,
        remote_addr: remoteAddr,
        accepted: 1
      })
      if (!fresh) continue
      duplicate = false
      accepted += 1

      if (isSubmission) {
        const proposal = store.findProposalBySubmissionId(submissionId!)
        if (!proposal || proposal.context_graph_id !== workspace.contextGraphId) continue
        const approved = event === 'submission:approve'
        const claimedStatus = approved ? 'approval-claimed' : 'rejection-claimed'
        // The event is an unauthenticated hint. Record only the claim and clear any
        // legacy resulting-revision value; never promote it to a verified approval.
        store.linkProposalCapture(
          proposal.context_graph_id,
          proposal.global_page_id,
          proposal.revision_id,
          claimedStatus
        )
        if (approved) {
          const payload: WebhookPayload = {
            event,
            siteId,
            pageId: proposal.wiki_page_id,
            submissionId: submissionId!,
            deliveryId,
            remoteAddr
          }
          try {
            // Capture only reads the page over authenticated REST; the event body
            // remains an unverified hint and is never used as content.
            await options.onEvent(payload, workspace)
          } catch {
            // The poller remains the backstop for a failed approval trigger.
          }
        }
        store.writeAudit({
          ts: receivedAt,
          principal: 'bridge',
          action: approved ? 'proposal_approve' : 'proposal_reject',
          context_graph_id: proposal.context_graph_id,
          global_page_id: proposal.global_page_id,
          revision_id: proposal.revision_id,
          submission_id: submissionId!,
          ka_name: null,
          idempotency_key: null,
          outcome: claimedStatus,
          error_code: null
        })
        continue
      }

      const payload: WebhookPayload = { event, siteId, pageId: pageId!, deliveryId, remoteAddr }
      try {
        await options.onEvent(payload, workspace)
      } catch {
        // The poller is the backstop; a failed trigger never blocks the webhook.
      }
    }

    send(response, duplicate ? 200 : 202, { accepted: true, duplicate, triggered: accepted })
  }

  return async (request, response) => {
    try {
      await handle(request, response)
    } catch {
      if (!response.headersSent) send(response, 500, { error: 'internal error' })
      else response.end()
    }
  }
}

function authorizedRoute(
  request: IncomingMessage,
  routes: readonly WebhookTokenRoute[]
): WebhookTokenRoute | undefined {
  const header = headerValue(request, 'authorization')
  const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : headerValue(request, 'x-webhook-token')
  if (!token) return undefined
  const left = Buffer.from(token, 'utf8')
  let found: WebhookTokenRoute | undefined
  for (const route of routes) {
    const right = Buffer.from(route.token, 'utf8')
    // Compare every route: returning early would leak which token prefix matched.
    if (left.length === right.length && timingSafeEqual(left, right)) found = route
  }
  return found
}

function headerValue(request: IncomingMessage, name: string): string | undefined {
  const raw = request.headers[name]
  return Array.isArray(raw) ? raw[0] : raw
}

function webhookEvent(raw: Record<string, unknown>, request: IncomingMessage): WebhookEvent | undefined {
  const candidate = firstString(raw.event) ?? headerValue(request, 'x-wikijs-event')
  return WEBHOOK_EVENTS.find((event) => event === candidate)
}

async function readBody(request: IncomingMessage, maxBytes: number): Promise<string | undefined> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buffer.length
    if (total > maxBytes) {
      request.resume()
      return undefined
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload)
  })
  response.end(payload)
}

function nested(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object') return undefined
  return (value as Record<string, unknown>)[key]
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) if (typeof value === 'string' && value !== '') return value
  return undefined
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
