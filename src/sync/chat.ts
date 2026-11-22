import { z } from 'zod'
import { canonicalJson } from '../canonical/jcs.js'
import { sha256Hex } from '../canonical/chunker.js'
import type { DkgClient } from '../adapters/dkg/client.js'
import { chatSender } from '../adapters/dkg/client.js'
import type { WorkspaceConfig } from '../config/index.js'
import type { Store } from '../storage/store.js'
import { collectActiveTips } from './merge.js'

/** Confirmed `POST /api/chat` request-body cap (API_COMPATIBILITY §Agent surface). */
export const CHAT_BODY_LIMIT_BYTES = 256 * 1024
/** Longest peer identifier the request envelope has to carry (a peer id or a DID). */
const MAX_PEER_ID_BYTES = 128

/**
 * Bytes of the body `DkgClient.sendChat` posts. The message is re-serialised
 * inside `text`, so JSON escaping, the digest and the envelope all count.
 */
function chatBodyBytes(text: string, contextGraphId: string): number {
  return Buffer.byteLength(
    JSON.stringify({ to: 'x'.repeat(MAX_PEER_ID_BYTES), text, contextGraphId }),
    'utf8'
  )
}

export interface RevisionAvailableMessage {
  kind: 'revision-available'
  contextGraphId: string
  workspaceId: string
  pageId: string
  revisionId: string
  kaName: string
}

export interface ReplicaAckMessage {
  kind: 'replica-ack'
  contextGraphId: string
  workspaceId: string
  pageId: string
  revisionId: string
  appliedAt: string
}

export interface InventoryPage {
  pageId: string
  tips: string[]
  revisionCount: number
}

export interface WorkspaceInventoryMessage {
  kind: 'workspace-inventory'
  contextGraphId: string
  workspaceId: string
  generatedAt: string
  pages: InventoryPage[]
  digest: string
}

export interface RecoveryRequestMessage {
  kind: 'recovery-request'
  contextGraphId: string
  workspaceId: string
  want: Array<{ pageId: string; revisionIds: string[] }>
}

export type CoordinationMessage =
  | RevisionAvailableMessage
  | ReplicaAckMessage
  | WorkspaceInventoryMessage
  | RecoveryRequestMessage

const revisionAvailableSchema = z.object({
  kind: z.literal('revision-available'),
  contextGraphId: z.string().min(1),
  workspaceId: z.string().min(1),
  pageId: z.string().min(1),
  revisionId: z.string().min(1),
  kaName: z.string().min(1)
})

const replicaAckSchema = z.object({
  kind: z.literal('replica-ack'),
  contextGraphId: z.string().min(1),
  workspaceId: z.string().min(1),
  pageId: z.string().min(1),
  revisionId: z.string().min(1),
  appliedAt: z.string().min(1)
})

const inventorySchema = z.object({
  kind: z.literal('workspace-inventory'),
  contextGraphId: z.string().min(1),
  workspaceId: z.string().min(1),
  generatedAt: z.string().min(1),
  pages: z.array(
    z.object({
      pageId: z.string().min(1),
      tips: z.array(z.string()),
      revisionCount: z.number().int().nonnegative()
    })
  ),
  digest: z.string().min(1)
})

const recoveryRequestSchema = z.object({
  kind: z.literal('recovery-request'),
  contextGraphId: z.string().min(1),
  workspaceId: z.string().min(1),
  want: z.array(
    z.object({
      pageId: z.string().min(1),
      revisionIds: z.array(z.string())
    })
  )
})

const coordinationSchema = z.discriminatedUnion('kind', [
  revisionAvailableSchema,
  replicaAckSchema,
  inventorySchema,
  recoveryRequestSchema
])

/** Parse a chat text field; anything not a P4 coordination manifest is ignored. */
export function parseCoordinationMessage(text: string): CoordinationMessage | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return undefined
  }
  const result = coordinationSchema.safeParse(raw)
  return result.success ? (result.data as CoordinationMessage) : undefined
}

const BODY_KEYS = new Set(['body', 'content', 'markdown', 'chunks', 'bodyBase64'])

/**
 * P4 coordination messages are body-free. This is a guard for builders and tests;
 * a page body travels only in the P5 chunked encrypted transport.
 */
export function assertBodyFree(message: object): void {
  for (const [key, value] of Object.entries(message)) {
    if (BODY_KEYS.has(key)) throw new Error(`coordination message carries a body field: ${key}`)
    if (typeof value === 'string' && Buffer.byteLength(value, 'utf8') > 4 * 1024) {
      throw new Error(`coordination message field ${key} is too large to be a pointer`)
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== null && typeof item === 'object') assertBodyFree(item as object)
      }
    } else if (value !== null && typeof value === 'object') {
      assertBodyFree(value as object)
    }
  }
}

export function inventoryPayload(
  message: Omit<WorkspaceInventoryMessage, 'digest'>
): Omit<WorkspaceInventoryMessage, 'digest'> {
  return {
    kind: message.kind,
    contextGraphId: message.contextGraphId,
    workspaceId: message.workspaceId,
    generatedAt: message.generatedAt,
    pages: message.pages.map((page) => ({
      pageId: page.pageId,
      tips: [...page.tips].sort(),
      revisionCount: page.revisionCount
    }))
  }
}

/** `sha256(JCS(payload without digest))` (SYNC_PROTOCOL §8). */
export function inventoryDigest(message: Omit<WorkspaceInventoryMessage, 'digest'>): string {
  return `sha256:${sha256Hex(canonicalJson(inventoryPayload(message)))}`
}

export function revisionAvailableMessage(
  message: Omit<RevisionAvailableMessage, 'kind'>
): RevisionAvailableMessage {
  const built: RevisionAvailableMessage = { kind: 'revision-available', ...message }
  assertBodyFree(built)
  return built
}

export function verifyInventoryDigest(message: WorkspaceInventoryMessage): boolean {
  return inventoryDigest(message) === message.digest
}

/**
 * One message per group of pages, each strictly below the 256 KiB body cap and
 * carrying its own digest, so a truncated page is detectable.
 */
export function buildInventoryMessages(input: {
  contextGraphId: string
  workspaceId: string
  generatedAt: string
  pages: readonly InventoryPage[]
}): WorkspaceInventoryMessage[] {
  const sorted = [...input.pages]
    .map((page) => ({
      pageId: page.pageId,
      tips: [...page.tips].sort(),
      revisionCount: page.revisionCount
    }))
    .sort((left, right) => left.pageId.localeCompare(right.pageId))

  const messages: WorkspaceInventoryMessage[] = []
  let current: InventoryPage[] = []
  const build = (pages: InventoryPage[]): WorkspaceInventoryMessage => {
    const payload = inventoryPayload({
      kind: 'workspace-inventory',
      contextGraphId: input.contextGraphId,
      workspaceId: input.workspaceId,
      generatedAt: input.generatedAt,
      pages
    })
    const message: WorkspaceInventoryMessage = { ...payload, digest: inventoryDigest(payload) }
    assertBodyFree(message)
    return message
  }
  const flush = (): void => {
    if (current.length === 0) return
    messages.push(build(current))
    current = []
  }
  for (const page of sorted) {
    if (current.length > 0) {
      const body = chatBodyBytes(
        JSON.stringify(build([...current, page])),
        input.contextGraphId
      )
      if (body >= CHAT_BODY_LIMIT_BYTES) flush()
    }
    current.push(page)
  }
  flush()
  return messages
}

export function inventoryForWorkspace(
  store: Store,
  contextGraphId: string,
  generatedAt: string,
  workspaceId: string
): InventoryPage[] {
  return store
    .listPageStates()
    .filter((state) => state.context_graph_id === contextGraphId)
    .map((state) => ({
      pageId: state.global_page_id,
      tips: collectActiveTips(store, contextGraphId, state.global_page_id),
      revisionCount: store.listRevisionsByPage(state.global_page_id).length
    }))
}

function chatOutboxKey(workspaceId: string, kind: string, digest: string): string {
  return sha256Hex(`${workspaceId}|chat|${kind}|${digest}`)
}

function enqueueChat(
  store: Store,
  args: {
    workspaceId: string
    contextGraphId: string
    pageId: string
    kind: 'ack' | 'recovery'
    digest: string
    message: CoordinationMessage
    now: string
  }
): boolean {
  const idempotencyKey = chatOutboxKey(args.workspaceId, args.kind, args.digest)
  return store.enqueueOutbox({
    id: `out-chat-${sha256Hex(idempotencyKey).slice(0, 32)}`,
    idempotency_key: idempotencyKey,
    context_graph_id: args.contextGraphId,
    global_page_id: args.pageId,
    kind: args.kind,
    payload_json: JSON.stringify({ kind: args.kind, message: args.message }),
    state: 'pending',
    attempts: 0,
    next_attempt_at: null,
    recovery_job_id: null,
    last_error: null,
    created_at: args.now,
    updated_at: args.now
  })
}

/** Queue one ACK per revision; dedupe is the outbox idempotency key. */
export function queueReplicaAck(
  store: Store,
  args: {
    workspaceId: string
    contextGraphId: string
    pageId: string
    revisionId: string
    appliedAt: string
  }
): boolean {
  const message: ReplicaAckMessage = {
    kind: 'replica-ack',
    contextGraphId: args.contextGraphId,
    workspaceId: args.workspaceId,
    pageId: args.pageId,
    revisionId: args.revisionId,
    appliedAt: args.appliedAt
  }
  assertBodyFree(message)
  return enqueueChat(store, {
    workspaceId: args.workspaceId,
    contextGraphId: args.contextGraphId,
    pageId: args.pageId,
    kind: 'ack',
    digest: args.revisionId,
    message,
    now: args.appliedAt
  })
}

/** Queue a body-free recovery request; identical want lists collapse into one row. */
export function queueRecoveryRequest(
  store: Store,
  args: {
    workspaceId: string
    contextGraphId: string
    want: ReadonlyMap<string, ReadonlySet<string>>
    now?: string
  }
): boolean {
  const want = [...args.want.entries()]
    .map(([pageId, revisionIds]) => ({
      pageId,
      revisionIds: [...revisionIds].sort()
    }))
    .filter((entry) => entry.revisionIds.length > 0)
    .sort((left, right) => left.pageId.localeCompare(right.pageId))
  if (want.length === 0) return false
  const message: RecoveryRequestMessage = {
    kind: 'recovery-request',
    contextGraphId: args.contextGraphId,
    workspaceId: args.workspaceId,
    want
  }
  assertBodyFree(message)
  return enqueueChat(store, {
    workspaceId: args.workspaceId,
    contextGraphId: args.contextGraphId,
    pageId: want[0]!.pageId,
    kind: 'recovery',
    digest: `sha256:${sha256Hex(canonicalJson(want))}`,
    message,
    now: args.now ?? new Date().toISOString()
  })
}

export interface ChatFlushReport {
  sent: number
  failed: number
  skipped: number
}

/** Send queued ACK/recovery rows; a transient chat error never blocks the caller. */
export async function flushChat(options: {
  store: Store
  dkg: DkgClient
  workspace: Pick<WorkspaceConfig, 'workspaceId' | 'contextGraphId'>
  peers: readonly string[]
  now?: () => Date
}): Promise<ChatFlushReport> {
  const report: ChatFlushReport = { sent: 0, failed: 0, skipped: 0 }
  const timestamp = (options.now?.() ?? new Date()).toISOString()
  const rows = options.store.claimOutboxBatchForKinds(['ack', 'recovery'], 50, timestamp)
  for (const row of rows) {
    let message: CoordinationMessage | undefined
    try {
      const parsed = JSON.parse(row.payload_json) as { message?: CoordinationMessage }
      message = parsed.message
    } catch {
      message = undefined
    }
    if (!message || options.peers.length === 0) {
      options.store.updateOutbox(row.id, {
        state: 'done',
        last_error: message ? 'no peers configured' : 'malformed chat payload',
        updated_at: timestamp
      })
      report.skipped += 1
      continue
    }
    const text = JSON.stringify(message)
    try {
      await Promise.all(
        options.peers.map((peer) =>
          options.dkg.sendChat({
            to: peer,
            text,
            contextGraphId: options.workspace.contextGraphId
          })
        )
      )
      options.store.updateOutbox(row.id, {
        state: 'done',
        last_error: null,
        updated_at: timestamp
      })
      report.sent += 1
    } catch (error) {
      // Retry on the next cycle; the revision export path is unaffected.
      options.store.updateOutbox(row.id, {
        state: 'pending',
        last_error: (error as Error).message,
        updated_at: timestamp
      })
      report.failed += 1
    }
  }
  return report
}

export interface ChatPollReport {
  received: number
  handled: number
  skipped: number
  acks: number
  gaps: number
  available: number
  requests: number
  failed: number
}

function normalizePeer(value: string): string {
  const lower = value.trim().toLowerCase()
  return lower.startsWith('did:dkg:agent:') ? lower.slice('did:dkg:agent:'.length) : lower
}

/** A chat sender must be an active Context Graph member; a stranger is not trusted. */
function isAllowedSender(sender: string, members: ReadonlySet<string>): boolean {
  return members.has(normalizePeer(sender))
}

export interface ChatPollOptions {
  store: Store
  dkg: DkgClient
  workspace: Pick<WorkspaceConfig, 'workspaceId' | 'contextGraphId'>
  peers?: readonly string[]
  now?: () => Date
  limit?: number
}

/**
 * Read `/api/messages`, verify the sender, dedupe on `messageId`, then advance the
 * `chat:<peer>` cursor. Duplicate delivery is a no-op (SYNC_PROTOCOL §8).
 */
export async function pollChat(options: ChatPollOptions): Promise<ChatPollReport> {
  const report: ChatPollReport = {
    received: 0,
    handled: 0,
    skipped: 0,
    acks: 0,
    gaps: 0,
    available: 0,
    requests: 0,
    failed: 0
  }
  let members: Set<string>
  try {
    const participants = await options.dkg.listParticipants(options.workspace.contextGraphId)
    members = new Set(participants.allowedAgents.map(normalizePeer))
  } catch {
    // Membership is unproven: process nothing rather than trust an arbitrary sender.
    report.failed += 1
    return report
  }

  let body
  try {
    const since = Number.parseInt(options.store.getCursor('chat:since') ?? '', 10)
    body = await options.dkg.readMessages({
      direction: 'in',
      order: 'asc',
      limit: options.limit ?? 200,
      ...(Number.isFinite(since) && since > 0 ? { since } : {})
    })
  } catch {
    report.failed += 1
    return report
  }

  const want = new Map<string, Set<string>>()
  const cursorAt = new Map<string, number>()
  const held = new Set<string>()
  let newest = 0
  let heldBefore: number | undefined
  // A failed message holds its sender's cursor strictly before it, so it is re-read.
  const hold = (sender: string, ts: number): void => {
    held.add(sender)
    const before = Math.max(0, ts - 1)
    cursorAt.set(sender, before)
    heldBefore = heldBefore === undefined ? before : Math.min(heldBefore, before)
  }

  for (const message of body.messages) {
    report.received += 1
    const sender = chatSender(message)
    if (sender === undefined || !isAllowedSender(sender, members)) {
      report.skipped += 1
      continue
    }
    if (held.has(sender)) {
      report.skipped += 1
      continue
    }
    const cursorKey = `chat:${sender}`
    const sinceCursor = Number.parseInt(options.store.getCursor(cursorKey) ?? '0', 10)
    if (Number.isFinite(sinceCursor) && message.ts <= sinceCursor && sinceCursor > 0) {
      report.skipped += 1
      continue
    }
    if (options.store.hasPeerMessage(message.id)) {
      report.skipped += 1
      continue
    }
    const parsed = parseCoordinationMessage(message.text)
    if (parsed === undefined) {
      // Never retain an unverified chat body; only coordination is stored.
      report.failed += 1
      hold(sender, message.ts)
      continue
    }
    const applicable =
      parsed.contextGraphId === options.workspace.contextGraphId &&
      (parsed.kind !== 'workspace-inventory' || verifyInventoryDigest(parsed))
    if (!applicable) {
      // Recorded only after validation, so a rejected message is re-read next poll.
      report.skipped += 1
      hold(sender, message.ts)
      continue
    }
    const kind = parsed.kind
    options.store.recordPeerMessage({
      message_id: message.id,
      peer_id: sender,
      kind,
      received_at: new Date(message.ts).toISOString(),
      payload_json: message.text,
      handled: 0
    })

    if (parsed.kind === 'replica-ack') {
      options.store.upsertPeerAck({
        peer_id: sender,
        workspace_id: parsed.workspaceId,
        global_page_id: parsed.pageId,
        revision_id: parsed.revisionId,
        acked_at: parsed.appliedAt
      })
      report.acks += 1
    } else if (parsed.kind === 'workspace-inventory') {
      for (const page of parsed.pages) {
        for (const tip of page.tips) {
          if (options.store.getRevision(tip) !== undefined) continue
          const pageWant = want.get(page.pageId) ?? new Set<string>()
          pageWant.add(tip)
          want.set(page.pageId, pageWant)
        }
      }
    } else if (parsed.kind === 'revision-available') {
      // A pointer, not a body: discovery re-reads and verifies the KA on the next scan.
      report.available += 1
    } else if (parsed.kind === 'recovery-request') {
      // Serving a peer's request is P5; until then the request is recorded and counted,
      // never dropped silently.
      report.requests += 1
    }
    // A recovery request or revision pointer is P5 work: counted and cursored, but
    // left `handled = 0` so a later pass can still serve it.
    const deferred = parsed.kind === 'recovery-request' || parsed.kind === 'revision-available'
    if (!deferred) {
      report.handled += 1
      options.store.markPeerMessageHandled(message.id)
    }
    cursorAt.set(sender, Math.max(cursorAt.get(sender) ?? 0, message.ts))
    newest = Math.max(newest, message.ts)
  }

  if (want.size > 0) {
    // The request is durable before the cursor moves past the inventory.
    queueRecoveryRequest(options.store, {
      workspaceId: options.workspace.workspaceId,
      contextGraphId: options.workspace.contextGraphId,
      want,
      ...(options.now === undefined ? {} : { now: options.now().toISOString() })
    })
    report.gaps += want.size
  }
  // Advance only after the message has been recorded and its effect applied.
  for (const [sender, ts] of cursorAt) {
    options.store.setCursor(`chat:${sender}`, String(ts))
  }
  if (newest > 0) {
    options.store.setCursor(
      'chat:since',
      String(heldBefore === undefined ? newest : Math.min(newest, heldBefore))
    )
  }
  return report
}
