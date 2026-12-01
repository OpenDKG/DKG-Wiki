// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, createPublicKey, timingSafeEqual } from 'node:crypto'
import { FederationScopeError, type FederationConflictStatus, type FederationMode, type FederationPeerStatus } from '@opendkg/db'
import {
  createHttpRelayTransport,
  sealRelayEnvelope,
  validateRelayUrl,
  type FederationDeltaBundle,
  type RelayEnvelope
} from '@opendkg/dkg-memory'
import {
  asRecord,
  optionalString,
  optionalStringArray,
  parsePositiveLimit,
  readJsonBody,
  requiredString,
  sendJson,
  sendProblem,
  type RouteContext
} from '../http.js'
import { ValidationError, validateEnum, validatePositiveInt } from '../validation.js'

const FEDERATION_MODES = ['local', 'self_hosted', 'hybrid'] as const
const FEDERATION_PEER_STATUSES = ['active', 'paused', 'revoked'] as const
const CONFLICT_STATUSES = ['open', 'resolved'] as const

function matchesRelayToken(authHeader: string | undefined, configuredToken: string | undefined): boolean {
  if (!configuredToken || !authHeader || !authHeader.startsWith('Bearer ')) return false
  const supplied = authHeader.slice('Bearer '.length).trim()
  if (!supplied) return false
  const expectedDigest = createHash('sha256').update(configuredToken).digest()
  const actualDigest = createHash('sha256').update(supplied).digest()
  return timingSafeEqual(expectedDigest, actualDigest)
}

function validateKeyPem(pem: string, expectedType: 'ed25519' | 'x25519', field: string): string {
  try {
    const key = createPublicKey(pem)
    if (key.asymmetricKeyType !== expectedType) {
      throw new ValidationError(`${field} must be an ${expectedType} public key in PEM format`)
    }
    return pem
  } catch (error) {
    if (error instanceof ValidationError) throw error
    throw new ValidationError(`${field} must be a valid ${expectedType} PEM public key`)
  }
}

function parseRelayEnvelope(raw: unknown): RelayEnvelope {
  const rec = asRecord(raw)
  const candidate = rec.envelope !== undefined ? asRecord(rec.envelope) : rec
  if (candidate.envelopeVersion !== 1) {
    throw new ValidationError('envelopeVersion must be 1')
  }
  const kind = candidate.kind
  if (kind !== 'delta_bundle' && kind !== 'swm_handoff' && kind !== 'archive_resync') {
    throw new ValidationError('kind must be delta_bundle, swm_handoff, or archive_resync')
  }
  const lamportClock = validatePositiveInt(candidate.lamportClock, 'lamportClock', { min: 0 })
  const toCursor =
    candidate.toCursor !== undefined
      ? validatePositiveInt(candidate.toCursor, 'toCursor', { min: 0 })
      : undefined
  return {
    envelopeVersion: 1,
    envelopeId: requiredString(candidate, 'envelopeId'),
    workspaceId: requiredString(candidate, 'workspaceId'),
    kind,
    senderPeerId: requiredString(candidate, 'senderPeerId'),
    senderPublicKey: requiredString(candidate, 'senderPublicKey'),
    recipientPeerId: requiredString(candidate, 'recipientPeerId'),
    bundleId: requiredString(candidate, 'bundleId'),
    bundleDigest: requiredString(candidate, 'bundleDigest'),
    lamportClock,
    ...(toCursor !== undefined ? { toCursor } : {}),
    ephemeralPublicKey: requiredString(candidate, 'ephemeralPublicKey'),
    salt: requiredString(candidate, 'salt'),
    iv: requiredString(candidate, 'iv'),
    createdAt: requiredString(candidate, 'createdAt'),
    authTag: requiredString(candidate, 'authTag'),
    ciphertext: requiredString(candidate, 'ciphertext'),
    signature: requiredString(candidate, 'signature')
  }
}

function parseDeltaBundle(raw: unknown): FederationDeltaBundle {
  const candidate = asRecord(raw)
  if (candidate.bundleVersion !== 1) {
    throw new ValidationError('bundleVersion must be 1')
  }
  return {
    bundleVersion: 1,
    bundleId: requiredString(candidate, 'bundleId'),
    workspaceId: requiredString(candidate, 'workspaceId'),
    sourcePeerId: requiredString(candidate, 'sourcePeerId'),
    lamportClock: validatePositiveInt(candidate.lamportClock, 'lamportClock', { min: 0 }),
    sinceCursor: validatePositiveInt(candidate.sinceCursor ?? 0, 'sinceCursor', { min: 0 }),
    toCursor: validatePositiveInt(candidate.toCursor ?? 0, 'toCursor', { min: 0 }),
    createdAt: requiredString(candidate, 'createdAt'),
    archiveResync: Boolean(candidate.archiveResync),
    principals: Array.isArray(candidate.principals) ? (candidate.principals as FederationDeltaBundle['principals']) : [],
    projects: Array.isArray(candidate.projects) ? (candidate.projects as FederationDeltaBundle['projects']) : [],
    modules: Array.isArray(candidate.modules) ? (candidate.modules as FederationDeltaBundle['modules']) : [],
    nodes: Array.isArray(candidate.nodes) ? (candidate.nodes as FederationDeltaBundle['nodes']) : [],
    links: Array.isArray(candidate.links) ? (candidate.links as FederationDeltaBundle['links']) : [],
    archiveManifests: Array.isArray(candidate.archiveManifests)
      ? (candidate.archiveManifests as FederationDeltaBundle['archiveManifests'])
      : [],
    bundleDigest: requiredString(candidate, 'bundleDigest'),
    bundleSignature: optionalString(candidate, 'bundleSignature')
  }
}

function mapRelayError(sendProblem: (s: number, code: string, title: string, detail?: string) => void, error: unknown): boolean {
  if (error instanceof FederationScopeError) {
    sendProblem(403, error.code, 'Cross-workspace replication rejected', error.message)
    return true
  }
  if (!(error instanceof Error)) return false
  if (error.message === 'unsigned_delta_bundle') {
    sendProblem(401, error.message, 'Signed delta bundle is required', error.message)
    return true
  }
  if (
    error.message === 'untrusted_peer' ||
    error.message === 'sender_key_mismatch' ||
    error.message === 'peer_key_mismatch' ||
    error.message === 'peer_identity_mismatch' ||
    error.message === 'invalid_envelope_signature' ||
    error.message === 'invalid_bundle_signature' ||
    error.message === 'envelope_bundle_mismatch' ||
    error.message === 'cross_workspace_bundle_rejected'
  ) {
    sendProblem(403, error.message, 'Federation authentication or scope check failed', error.message)
    return true
  }
  if (error.message === 'bundle_digest_mismatch' || error.message === 'unsupported_envelope_version') {
    sendProblem(400, error.message, 'Invalid relay envelope or bundle', error.message)
    return true
  }
  if (error.message.includes('Unsupported state or unable to authenticate data')) {
    sendProblem(400, 'decryption_failed', 'Unable to decrypt or authenticate relay envelope')
    return true
  }
  return false
}

/** Handles `/api/v1/federation/*` routes for Multi-Node Hybrid Federation. */
export async function handleFederationRoutes(ctx: RouteContext): Promise<boolean> {
  const { request, response, url, segments, options, denied, publishLatest } = ctx
  const isV1 = segments[0] === 'api' && segments[1] === 'v1'
  if (!isV1 || segments[2] !== 'federation') return false

  const federation = options.federation
  const engine = options.federationEngine
  if (!federation || !engine) {
    sendProblem(response, 503, 'federation_unavailable', 'Federation subsystem is not configured')
    return true
  }

  // POST/GET /api/v1/federation/peers (admin-gated)
  if (segments[3] === 'peers' && segments.length === 4) {
    if (request.method === 'GET') {
      const workspaceId = url.searchParams.get('workspaceId')
      if (!workspaceId) {
        sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
        return true
      }
      if (await denied('admin', workspaceId)) return true
      const rawStatus = url.searchParams.get('status')
      const status: FederationPeerStatus | undefined = rawStatus
        ? validateEnum(rawStatus, FEDERATION_PEER_STATUSES, 'status')
        : undefined
      const items = await federation.listPeers(workspaceId, status)
      sendJson(response, 200, { items })
      return true
    }

    if (request.method === 'POST') {
      const body = asRecord(await readJsonBody(request))
      const workspaceId = requiredString(body, 'workspaceId')
      if (await denied('admin', workspaceId)) return true

      const peerId = requiredString(body, 'peerId')
      const publicKey = validateKeyPem(requiredString(body, 'publicKey'), 'ed25519', 'publicKey')
      const rawEncKey = optionalString(body, 'encryptionPublicKey')
      const encryptionPublicKey = rawEncKey ? validateKeyPem(rawEncKey, 'x25519', 'encryptionPublicKey') : null
      const mode: FederationMode = body.mode !== undefined ? validateEnum(body.mode, FEDERATION_MODES, 'mode') : 'hybrid'
      const status: FederationPeerStatus =
        body.status !== undefined ? validateEnum(body.status, FEDERATION_PEER_STATUSES, 'status') : 'active'
      const syncCursor =
        body.syncCursor !== undefined ? validatePositiveInt(body.syncCursor, 'syncCursor', { min: 0 }) : undefined
      const rawRelayUrl = optionalString(body, 'relayUrl')
      let relayUrl = ''
      if (rawRelayUrl) {
        try {
          relayUrl = validateRelayUrl(rawRelayUrl, {
            allowInsecureDev: Boolean(options.allowInsecureFederationDev)
          })
            .toString()
            .replace(/\/+$/, '')
        } catch (error) {
          sendProblem(
            response,
            400,
            'invalid_relay_url',
            'Invalid or unsafe federation relayUrl',
            error instanceof Error ? error.message : String(error)
          )
          return true
        }
      }

      const peer = await federation.savePeer({
        workspaceId,
        peerId,
        displayName: optionalString(body, 'displayName') ?? peerId,
        publicKey,
        encryptionPublicKey,
        relayUrl,
        mode,
        status,
        syncCursor
      })

      if (options.memoryStore) {
        await options.memoryStore.savePeer({
          id: peer.peerId,
          workspaceId: peer.workspaceId,
          displayName: peer.displayName,
          publicKey: peer.publicKey,
          status: peer.status === 'active' ? 'active' : 'revoked',
          createdAt: peer.createdAt,
          rotatedAt: peer.rotatedAt
        })
      }

      sendJson(response, 201, peer)
      return true
    }
  }

  // DELETE /api/v1/federation/peers/:peerId?workspaceId=...
  if (segments[3] === 'peers' && segments[4] && segments.length === 5 && request.method === 'DELETE') {
    const workspaceId = url.searchParams.get('workspaceId')
    if (!workspaceId) {
      sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
      return true
    }
    if (await denied('admin', workspaceId)) return true
    const revoked = await federation.revokePeer(workspaceId, segments[4]!)
    if (!revoked) {
      sendProblem(response, 404, 'not_found', 'Federation peer not found')
      return true
    }
    sendJson(response, 200, { revoked: true, peerId: segments[4] })
    return true
  }

  // POST /api/v1/federation/relay (E2EE sealed RelayEnvelope ingestion)
  if (segments[3] === 'relay' && segments.length === 4 && request.method === 'POST') {
    const body = asRecord(await readJsonBody(request))
    const envelope = parseRelayEnvelope(body)
    const relayAuthorized = matchesRelayToken(request.headers.authorization, options.federationRelayToken)
    if (!relayAuthorized && (await denied('write', envelope.workspaceId))) return true

    try {
      const result = await engine.receiveRelayEnvelope(envelope)
      await publishLatest(envelope.workspaceId)
      sendJson(response, 200, result)
      return true
    } catch (error) {
      if (mapRelayError((s, c, t, d) => sendProblem(response, s, c, t, d), error)) return true
      throw error
    }
  }

  // POST /api/v1/federation/sync/push
  if (segments[3] === 'sync' && segments[4] === 'push' && segments.length === 5 && request.method === 'POST') {
    const body = asRecord(await readJsonBody(request))

    if (body.envelope !== undefined) {
      const envelope = parseRelayEnvelope(body.envelope)
      if (await denied('write', envelope.workspaceId)) return true
      try {
        const result = await engine.receiveRelayEnvelope(envelope)
        await publishLatest(envelope.workspaceId)
        sendJson(response, 200, result)
        return true
      } catch (error) {
        if (mapRelayError((s, c, t, d) => sendProblem(response, s, c, t, d), error)) return true
        throw error
      }
    }

    if (body.bundle !== undefined) {
      const bundle = parseDeltaBundle(body.bundle)
      if (await denied('write', bundle.workspaceId)) return true
      const wantUnverified = body.allowUnverified === true
      if (wantUnverified) {
        if (!options.allowInsecureFederationDev) {
          sendProblem(
            response,
            403,
            'unsigned_bundle_forbidden',
            'Unverified bundles are disabled; a pinned Ed25519 peer signature is required'
          )
          return true
        }
        if (await denied('admin', bundle.workspaceId)) return true
      }
      const peerId = optionalString(body, 'peerId') ?? bundle.sourcePeerId
      const peer = await federation.getPeer(bundle.workspaceId, peerId)
      try {
        const result = await engine.applyDeltaBundle({
          bundle,
          peerId,
          expectedPeerPublicKey: peer?.publicKey,
          allowUnverifiedBundle: wantUnverified
        })
        await publishLatest(bundle.workspaceId)
        sendJson(response, 200, result)
        return true
      } catch (error) {
        if (mapRelayError((s, c, t, d) => sendProblem(response, s, c, t, d), error)) return true
        throw error
      }
    }

    const workspaceId = requiredString(body, 'workspaceId')
    if (await denied('write', workspaceId)) return true
    const peerId = requiredString(body, 'peerId')
    const archiveResync = body.archiveResync === true
    const nodeIds = optionalStringArray(body, 'nodeIds')
    const queued = await engine.queueOutboundSync({
      workspaceId,
      peerId,
      archiveResync,
      nodeIds
    })

    const peer = await federation.getPeer(workspaceId, peerId)
    const shouldDeliver = body.deliver !== false && Boolean(peer?.relayUrl && /^https?:\/\//i.test(peer.relayUrl))
    if (shouldDeliver) {
      const replay = await engine.replayQueue({
        workspaceId,
        peerId,
        transport: createHttpRelayTransport({
          relayToken: options.federationRelayToken,
          allowedTokenHosts: options.federationRelayAllowedHosts,
          allowInsecureDev: Boolean(options.allowInsecureFederationDev)
        })
      })
      sendJson(response, 200, {
        queued: true,
        bundleId: queued.bundle.bundleId,
        bundleDigest: queued.bundle.bundleDigest,
        queueItem: queued.queueItem,
        replay
      })
      return true
    }

    sendJson(response, 200, {
      queued: true,
      bundleId: queued.bundle.bundleId,
      bundleDigest: queued.bundle.bundleDigest,
      queueItem: queued.queueItem
    })
    return true
  }

  // GET or POST /api/v1/federation/sync/pull
  if (segments[3] === 'sync' && segments[4] === 'pull' && segments.length === 5 && (request.method === 'GET' || request.method === 'POST')) {
    const body = request.method === 'POST' ? asRecord(await readJsonBody(request)) : {}
    const workspaceId =
      request.method === 'GET' ? url.searchParams.get('workspaceId') : optionalString(body, 'workspaceId') ?? null
    if (!workspaceId) {
      sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
      return true
    }
    if (await denied('read', workspaceId)) return true

    const peerId = request.method === 'GET' ? url.searchParams.get('peerId') ?? undefined : optionalString(body, 'peerId')
    const peer = peerId ? await federation.getPeer(workspaceId, peerId) : null

    const rawCursor =
      request.method === 'GET' ? url.searchParams.get('sinceCursor') : body.sinceCursor
    const sinceCursor =
      rawCursor !== null && rawCursor !== undefined && rawCursor !== ''
        ? validatePositiveInt(rawCursor, 'sinceCursor', { min: 0 })
        : peer?.syncCursor ?? 0

    const archiveResync =
      request.method === 'GET'
        ? url.searchParams.get('archiveResync') === 'true'
        : body.archiveResync === true
    const seal =
      request.method === 'GET'
        ? url.searchParams.get('seal') === 'true'
        : body.seal === true

    const bundle = await engine.buildDeltaBundle({
      workspaceId,
      sinceCursor,
      archiveResync
    })

    if (seal) {
      if (!peer || !peer.encryptionPublicKey) {
        sendProblem(response, 400, 'missing_encryption_key', 'Peer with encryptionPublicKey is required to seal pull bundle')
        return true
      }
      const envelope = sealRelayEnvelope({
        bundle,
        sender: engine.identity,
        recipient: { peerId: peer.peerId, encryptionPublicKeyPem: peer.encryptionPublicKey }
      })
      sendJson(response, 200, { bundle, envelope })
      return true
    }

    sendJson(response, 200, { bundle })
    return true
  }

  // GET /api/v1/federation/status?workspaceId=...
  if (segments[3] === 'status' && segments.length === 4 && request.method === 'GET') {
    const workspaceId = url.searchParams.get('workspaceId')
    if (!workspaceId) {
      sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
      return true
    }
    if (await denied('read', workspaceId)) return true

    const [peers, queue, conflicts, inboundBundles, outboundBundles, lamportClock] = await Promise.all([
      federation.listPeers(workspaceId),
      federation.listQueue(workspaceId, { limit: 200 }),
      federation.listConflicts(workspaceId, { status: 'open', limit: 200 }),
      federation.listBundles(workspaceId, 'inbound', 50),
      federation.listBundles(workspaceId, 'outbound', 50),
      engine.currentLamportClock(workspaceId)
    ])

    const queueCounts = { queued: 0, inFlight: 0, acked: 0, failed: 0 }
    for (const item of queue) {
      if (item.state === 'queued') queueCounts.queued += 1
      else if (item.state === 'in_flight') queueCounts.inFlight += 1
      else if (item.state === 'acked') queueCounts.acked += 1
      else if (item.state === 'failed') queueCounts.failed += 1
    }

    sendJson(response, 200, {
      workspaceId,
      nodeId: engine.identity.nodeId,
      publicKey: engine.identity.signingPublicKeyPem,
      encryptionPublicKey: engine.identity.encryptionPublicKeyPem,
      lamportClock,
      peers,
      queue: {
        ...queueCounts,
        total: queue.length,
        items: queue
      },
      conflictsOpen: conflicts.length,
      bundles: {
        inbound: inboundBundles.length,
        outbound: outboundBundles.length
      }
    })
    return true
  }

  // GET /api/v1/federation/conflicts?workspaceId=...
  if (segments[3] === 'conflicts' && segments.length === 4 && request.method === 'GET') {
    const workspaceId = url.searchParams.get('workspaceId')
    if (!workspaceId) {
      sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
      return true
    }
    if (await denied('read', workspaceId)) return true

    const nodeId = url.searchParams.get('nodeId') ?? undefined
    const rawStatus = url.searchParams.get('status')
    const status: FederationConflictStatus | undefined = rawStatus
      ? validateEnum(rawStatus, CONFLICT_STATUSES, 'status')
      : undefined
    const limit = parsePositiveLimit(url.searchParams.get('limit'), 100, 500)

    const items = await federation.listConflicts(workspaceId, { nodeId, status, limit })
    sendJson(response, 200, { items })
    return true
  }

  // POST /api/v1/federation/conflicts/:id/resolve
  if (
    segments[3] === 'conflicts' &&
    segments[4] &&
    segments[5] === 'resolve' &&
    segments.length === 6 &&
    request.method === 'POST'
  ) {
    const body = asRecord(await readJsonBody(request))
    const workspaceId = optionalString(body, 'workspaceId') ?? url.searchParams.get('workspaceId')
    if (!workspaceId) {
      sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
      return true
    }
    if (await denied('write', workspaceId)) return true

    const resolved = await federation.resolveConflict(segments[4]!)
    if (!resolved || resolved.workspaceId !== workspaceId) {
      sendProblem(response, 404, 'not_found', 'Federation conflict not found')
      return true
    }
    sendJson(response, 200, { conflict: resolved })
    return true
  }

  return false
}
