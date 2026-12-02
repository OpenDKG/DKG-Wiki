// SPDX-License-Identifier: GPL-3.0-or-later
import type { IncomingMessage, ServerResponse } from 'node:http'
import { canonicalJson } from '@opendkg/core'
import type { MemoryStore, NodeStore, PeerAckRow, PrincipalRow } from '@opendkg/db'
import { manifestDigestFor, type AckEnvelope, type MemoryService, type RevisionRef } from '@opendkg/dkg-memory'
import type { Action } from '@opendkg/identity'
import type { NodeEnvelope, NodeRevision } from '@opendkg/shared'
import type { OutboxHandler } from '../worker.js'

export interface MemoryRouteContext {
  request: IncomingMessage
  response: ServerResponse
  url: URL
  segments: string[]
  principal: PrincipalRow | null
  store: NodeStore
  memory?: MemoryService
  memoryStore?: MemoryStore
  denied: (action: Action, workspaceId: string, moduleId?: string | null) => Promise<boolean>
  sendJson: (status: number, body: unknown, headers?: Record<string, string>) => void
  sendProblem: (status: number, code: string, title: string, detail?: string) => void
  readJsonBody: () => Promise<unknown>
  publishLatest: (workspaceId: string) => Promise<void>
}

export function revisionRefForNode(node: NodeEnvelope, revision: NodeRevision): RevisionRef {
  return {
    revisionId: revision.id,
    nodeId: node.id,
    workspaceId: node.workspaceId,
    subgraph: node.moduleId ? `module/${node.moduleId}` : `workspace/${node.workspaceId}`,
    content: canonicalJson(revision.snapshot),
    path: node.key
  }
}

function asRecord(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error('body_must_be_object')
  }
  return body as Record<string, unknown>
}

function requiredString(body: Record<string, unknown>, key: string): string {
  const value = body[key]
  if (typeof value !== 'string' || value.length === 0) throw new Error(`missing_${key}`)
  return value
}

function parsePositiveLimit(raw: string | null, fallback = 50, max = 500): number {
  if (raw === null || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1) return fallback
  return Math.min(n, max)
}

function parseAckEnvelope(raw: unknown): AckEnvelope {
  const body = asRecord(raw)
  if (body.ackVersion !== 1) throw new Error('invalid_ackVersion')
  return {
    ackVersion: 1,
    revisionId: requiredString(body, 'revisionId'),
    contentHash: requiredString(body, 'contentHash'),
    subgraph: requiredString(body, 'subgraph'),
    peerId: requiredString(body, 'peerId'),
    peerPublicKey: requiredString(body, 'peerPublicKey'),
    manifestDigest: requiredString(body, 'manifestDigest'),
    receivedAt: requiredString(body, 'receivedAt'),
    signature: requiredString(body, 'signature')
  }
}

const HUMAN_APPROVED_SWM_STATUSES = new Set(['published', 'approved', 'archived'])

/**
 * Outbox handler for `memory.publish` events: writes the latest node revision
 * into local Working Memory (subject to publication boundary checks) and
 * promotes to Shared Working Memory ONLY after an explicit human approval /
 * publish transition (never from generic draft or agent-update events).
 */
export function createMemoryOutboxHandlers(input: {
  store: NodeStore
  memory: MemoryService
}): Record<string, OutboxHandler> {
  const { store, memory } = input

  return {
    'memory.publish': async (claim) => {
      const event = await store.getEvent(claim.eventId)
      if (!event?.nodeId) return

      const changed = event.payload?.changed
      if (event.type === 'node.updated' && Array.isArray(changed) && changed.length === 1 && changed[0] === 'dkgRef') {
        return
      }

      const node = await store.get(event.nodeId)
      if (!node || node.deletedAt) return
      // Uploaded file nodes remain local until human approval promotes extracted knowledge.
      if (node.type === 'file') return

      const revisions = await store.revisions(node.id)
      const latest = revisions[0]
      if (!latest) return

      const ref = revisionRefForNode(node, latest)
      await memory.putWM(ref)

      // Human-gated SWM promotion: never auto-promote unapproved drafts or
      // agent-only handoffs without an explicit human publish/approval status.
      const isHumanApproved =
        HUMAN_APPROVED_SWM_STATUSES.has(node.status) ||
        (node.type === 'handoff' && node.meta?.humanApproved === true)
      if (!isHumanApproved) return

      const peers = await memory.listActivePeers(node.workspaceId)
      if (peers.length > 0) {
        await memory.promoteToSWM(
          ref,
          peers.map((peer) => peer.id)
        )
      }
    }
  }
}

/** Resolve real provenance state for a node from MemoryReceipt / ArchiveManifest. */
export async function resolveNodeProvenance(input: {
  node: NodeEnvelope
  revisions: NodeRevision[]
  memory?: MemoryService
  memoryStore?: MemoryStore
}): Promise<{
  dkgRef: string | null
  deliveryState: string
  fidelity: string
  tier: string | null
  archiveState: string | null
  lastError: string | null
  manifestDigest: string | null
  acks: PeerAckRow[]
}> {
  const { node, revisions, memory, memoryStore } = input

  let receipt = null
  let manifest = null
  for (const rev of revisions) {
    const revReceipt = memoryStore ? await memoryStore.getReceipt(rev.id) : memory ? await memory.delivery(rev.id) : null
    const revManifest = memoryStore ? await memoryStore.getManifest(rev.id) : memory ? await memory.getManifest(rev.id) : null
    if (revReceipt || revManifest) {
      receipt = revReceipt
      manifest = revManifest
      break
    }
  }

  const dkgRef = manifest?.dkgRef ?? receipt?.dkgRef ?? node.dkgRef

  let deliveryState: string
  if (manifest?.state === 'CONFIRMED' && (!receipt || receipt.deliveryState === 'LOCAL_ONLY')) {
    deliveryState = 'CONFIRMED'
  } else if (receipt) {
    deliveryState = receipt.deliveryState
  } else {
    deliveryState = node.dkgRef ? 'CONFIRMED' : 'LOCAL_ONLY'
  }

  let fidelity: string
  if (manifest?.state === 'CONFIRMED') {
    fidelity = 'confirmed'
  } else if (receipt?.localState === 'failed') {
    fidelity = 'missing'
  } else if (receipt?.tier === 'swm' || receipt?.tier === 'archive') {
    fidelity = 'confirmed'
  } else if (node.dkgRef) {
    fidelity = 'confirmed'
  } else {
    fidelity = 'local_only'
  }

  const targetRevisionId = receipt?.revisionId ?? manifest?.revisionId ?? null
  const targetContentHash = receipt?.contentHash ?? manifest?.contentHash ?? null
  const subgraph = receipt?.subgraph ?? (node.moduleId ? `module/${node.moduleId}` : `workspace/${node.workspaceId}`)
  const manifestDigest =
    targetRevisionId && targetContentHash
      ? manifestDigestFor(targetRevisionId, targetContentHash, subgraph)
      : null
  const acks =
    targetRevisionId && memoryStore
      ? (await memoryStore.listAcks(targetRevisionId)).filter((ack) => ack.verified)
      : []

  return {
    dkgRef,
    deliveryState,
    fidelity,
    tier: receipt?.tier ?? null,
    archiveState: manifest?.state ?? null,
    lastError: receipt?.lastError ?? null,
    manifestDigest,
    acks
  }
}

/** Handle `/api/v1/memory/*` and `/api/v1/nodes/:id/publish`. */
export async function handleMemoryRoutes(ctx: MemoryRouteContext): Promise<boolean> {
  const {
    request,
    url,
    segments,
    principal,
    store,
    memory,
    memoryStore,
    denied,
    sendJson,
    sendProblem,
    readJsonBody,
    publishLatest
  } = ctx

  const isV1 = segments[0] === 'api' && segments[1] === 'v1'
  if (!isV1) return false

  if (segments[2] === 'memory' && segments[3] === 'acks' && segments.length === 4 && request.method === 'POST') {
    if (!principal) {
      sendProblem(401, 'unauthenticated', 'A bearer token is required')
      return true
    }
    if (!memory) {
      sendProblem(503, 'memory_unavailable', 'DKG memory service is not configured')
      return true
    }

    const envelope = parseAckEnvelope(await readJsonBody())
    const receipt = await memory.delivery(envelope.revisionId)
    if (!receipt) {
      sendProblem(404, 'unknown_revision', 'No memory receipt exists for this revision')
      return true
    }
    const node = await store.get(receipt.nodeId)
    if (await denied('write', receipt.workspaceId, node?.moduleId ?? null)) return true

    const result = await memory.ingestAck(envelope)
    if (result.status === 'rejected') {
      const status =
        result.reason === 'unknown_revision'
          ? 404
          : result.reason === 'content_mismatch' || result.reason === 'manifest_mismatch'
            ? 409
            : 403
      sendProblem(status, result.reason, `Acknowledgement rejected: ${result.reason}`)
      return true
    }

    sendJson(200, result)
    return true
  }

  if (segments[2] === 'memory' && segments[3] === 'receipts' && segments.length === 4 && request.method === 'GET') {
    const workspaceId = url.searchParams.get('workspaceId')
    if (!workspaceId) {
      sendProblem(400, 'missing_workspace', 'workspaceId is required')
      return true
    }
    if (await denied('read', workspaceId)) return true
    if (!memory && !memoryStore) {
      sendProblem(503, 'memory_unavailable', 'DKG memory service is not configured')
      return true
    }

    const limit = parsePositiveLimit(url.searchParams.get('limit'), 50, 500)
    const items = memory ? await memory.queryMemory(workspaceId, limit) : await memoryStore!.listReceipts(workspaceId, limit)
    sendJson(200, { items })
    return true
  }

  if (segments[2] === 'memory' && segments[3] === 'rehydrate' && segments.length === 4 && request.method === 'POST') {
    if (!principal) {
      sendProblem(401, 'unauthenticated', 'A bearer token is required')
      return true
    }
    if (!memory) {
      sendProblem(503, 'memory_unavailable', 'DKG memory service is not configured')
      return true
    }

    const body = asRecord(await readJsonBody())
    const revisionId = requiredString(body, 'revisionId')
    const receipt = await memory.delivery(revisionId)
    const manifest = memoryStore ? await memoryStore.getManifest(revisionId) : await memory.getManifest(revisionId)
    const workspaceId = receipt?.workspaceId ?? manifest?.workspaceId
    const nodeId = receipt?.nodeId ?? manifest?.nodeId
    if (!workspaceId || !nodeId) {
      sendProblem(404, 'not_found', 'Memory receipt or archive manifest not found')
      return true
    }

    const node = await store.get(nodeId)
    if (await denied('write', workspaceId, node?.moduleId ?? null)) return true

    const result = await memory.rehydrateFromArchive(revisionId)
    sendJson(200, { revisionId, ...result })
    return true
  }

  if (segments[2] === 'nodes' && segments[3] && segments[4] === 'publish' && segments.length === 5 && request.method === 'POST') {
    if (!principal) {
      sendProblem(401, 'unauthenticated', 'A bearer token is required')
      return true
    }
    const node = await store.get(segments[3]!)
    if (!node) {
      sendProblem(404, 'not_found', 'Node not found')
      return true
    }
    if (await denied('write', node.workspaceId, node.moduleId)) return true
    if (principal.kind !== 'human') {
      sendProblem(403, 'human_approval_required', 'Only a human may publish a node to the DKG archive')
      return true
    }
    if (node.deletedAt) {
      sendProblem(409, 'node_deleted', 'Cannot publish a deleted node')
      return true
    }
    if (!memory) {
      sendProblem(503, 'memory_unavailable', 'DKG memory service is not configured')
      return true
    }

    const revisions = await store.revisions(node.id)
    const latest = revisions[0]
    if (!latest) {
      sendProblem(404, 'revision_not_found', 'No revision found for node')
      return true
    }

    const manifest = await memory.promoteToArchive(revisionRefForNode(node, latest))
    if (manifest.state === 'CONFIRMED' && manifest.dkgRef) {
      const updated = await store.update({
        id: node.id,
        expectedVersion: node.version,
        authorPrincipalId: principal.id,
        patch: { dkgRef: manifest.dkgRef }
      })
      await publishLatest(updated.workspaceId)
      sendJson(200, { manifest, node: updated }, { etag: `"${updated.version}"` })
      return true
    }

    sendJson(502, {
      type: 'about:blank',
      title: 'Archive promotion failed',
      status: 502,
      code: 'archive_failed',
      manifest
    })
    return true
  }

  return false
}
