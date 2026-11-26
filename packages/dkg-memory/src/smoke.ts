// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { uuidv7 } from '@opendkg/core'
import { createMemoryStore, migrate, openSqliteDatabase, type ArchiveManifestRow } from '@opendkg/db'
import type { DeliveryState } from '@opendkg/shared'
import { createPeerIdentity, signAck } from './acks.js'
import { HttpDkgV10Adapter } from './http-adapter.js'
import { MemoryService } from './service.js'

export interface DkgLiveSmokeOptions {
  baseUrl: string
  apiKey?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
  epochsNum?: number
  blockchain?: string
}

export interface DkgLiveSmokeResult {
  ok: true
  nodeVersion: string
  revisionId: string
  dkgRef: string
  deliveryState: DeliveryState
  archiveState: ArchiveManifestRow['state']
  rehydrated: boolean
  fetchedMatch: boolean
  archiveFetchedMatch: boolean
}

async function probeNodeVersion(options: {
  baseUrl: string
  apiKey?: string
  fetchImpl: typeof fetch
  timeoutMs: number
}): Promise<string> {
  const base = options.baseUrl.replace(/\/+$/, '')
  const headers: Record<string, string> = { accept: 'application/json' }
  if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`

  for (const path of ['/info', '/v1/info']) {
    try {
      const res = await options.fetchImpl(`${base}${path}`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(options.timeoutMs)
      })
      if (!res.ok) continue
      const data = (await res.json()) as Record<string, unknown>
      const version = data.version ?? data.nodeVersion
      if (typeof version === 'string' && version.trim().length > 0) {
        return version.trim()
      }
    } catch {
      // Optional info probe; caller proceeds with unknown if unavailable.
    }
  }
  return 'unknown'
}

/**
 * Execute an end-to-end smoke check against an OriginTrail DKG V10 node:
 * `/info` version probe -> putWM -> promoteToSWM -> signed Ed25519 ACK ->
 * promoteToArchive -> fetch & fetchArchive verification -> rehydrateFromArchive.
 */
export async function runDkgLiveSmoke(options: DkgLiveSmokeOptions): Promise<DkgLiveSmokeResult> {
  if (!options.baseUrl || !options.baseUrl.trim()) {
    throw new Error('DKG baseUrl is required (--url or DKG_URL)')
  }

  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 30_000
  const nodeVersion = await probeNodeVersion({
    baseUrl: options.baseUrl,
    apiKey: options.apiKey,
    fetchImpl,
    timeoutMs
  })

  const tempDir = mkdtempSync(join(tmpdir(), 'opendkg-dkg-smoke-'))
  const handle = openSqliteDatabase(join(tempDir, 'smoke.db'))

  try {
    await migrate(handle)
    const workspaceId = uuidv7()
    const nodeId = uuidv7()
    const revisionId = `smoke-${uuidv7()}`
    const subgraph = 'smoke/live-gate'
    const content = `# DKG Live Smoke\n\nRevision ${revisionId} verified with DEL:\x7F safe escaping.`

    handle.raw
      .prepare('INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)')
      .run(workspaceId, `smoke-${workspaceId.slice(0, 8)}`, 'Smoke Check', new Date().toISOString())

    const store = createMemoryStore(handle)
    const peer = createPeerIdentity('smoke-peer')
    await store.savePeer({
      id: peer.peerId,
      workspaceId,
      displayName: 'Smoke Peer',
      publicKey: peer.publicKeyPem,
      status: 'active',
      createdAt: new Date().toISOString(),
      rotatedAt: null
    })

    const adapter = new HttpDkgV10Adapter({
      baseUrl: options.baseUrl,
      apiKey: options.apiKey,
      fetchImpl,
      timeoutMs,
      epochsNum: options.epochsNum,
      blockchain: options.blockchain
    })
    const service = new MemoryService(store, adapter)
    const ref = { revisionId, nodeId, workspaceId, subgraph, content }

    const wmReceipt = await service.putWM(ref)
    if (wmReceipt.deliveryState !== 'LOCAL_ONLY') {
      throw new Error(`Expected WM deliveryState LOCAL_ONLY, got ${wmReceipt.deliveryState}`)
    }

    const swmReceipt = await service.promoteToSWM(ref, [peer.peerId])
    if (swmReceipt.deliveryState !== 'QUEUED_FOR_PEER') {
      throw new Error(`Expected SWM deliveryState QUEUED_FOR_PEER, got ${swmReceipt.deliveryState}`)
    }

    const ack = signAck(peer, service.buildAck(swmReceipt, peer))
    const ackResult = await service.ingestAck(ack)
    if (ackResult.status !== 'accepted' || ackResult.receipt.deliveryState !== 'DELIVERED_ACKED') {
      throw new Error(`Expected DELIVERED_ACKED after peer ACK, got ${JSON.stringify(ackResult)}`)
    }

    const manifest = await service.promoteToArchive(ref)
    if (manifest.state !== 'CONFIRMED' || !manifest.dkgRef) {
      throw new Error(`Expected CONFIRMED archive manifest with dkgRef, got ${manifest.state}`)
    }

    const fetchedAsset = await adapter.fetch(revisionId)
    const fetchedMatch = fetchedAsset?.content === content
    if (!fetchedMatch) {
      throw new Error('adapter.fetch content mismatch against uploaded smoke content')
    }

    const archivedAsset = await adapter.fetchArchive(revisionId)
    const archiveFetchedMatch = archivedAsset?.content === content
    if (!archiveFetchedMatch) {
      throw new Error('adapter.fetchArchive content mismatch against uploaded smoke content')
    }

    const rehydration = await service.rehydrateFromArchive(revisionId)
    const rehydrated =
      rehydration.fidelity === 'restored' && rehydration.hashMatches && rehydration.content === content
    if (!rehydrated) {
      throw new Error(`rehydrateFromArchive failed: fidelity=${rehydration.fidelity}, hashMatches=${rehydration.hashMatches}`)
    }

    return {
      ok: true,
      nodeVersion,
      revisionId,
      dkgRef: manifest.dkgRef,
      deliveryState: ackResult.receipt.deliveryState,
      archiveState: manifest.state,
      rehydrated,
      fetchedMatch,
      archiveFetchedMatch
    }
  } finally {
    handle.raw.close()
    rmSync(tempDir, { recursive: true, force: true })
  }
}
