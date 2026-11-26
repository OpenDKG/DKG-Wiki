// SPDX-License-Identifier: GPL-3.0-or-later
import { canonicalJson, sha256Hex } from '@opendkg/core'
import {
  createFederationStore,
  createLedgerStore,
  dumpDatabase,
  EXPORT_TABLES,
  isBooleanColumn,
  isJsonColumn,
  migrate,
  normalizeTimestamp,
  restoreDatabase,
  type DbHandle,
  type FederationPeerRow
} from '@opendkg/db'
import { createFederationNodeIdentity, type FederationNodeIdentity } from '@opendkg/dkg-memory'
import { countWorkspaces, openFromUrl } from './init.js'

export const MIGRATION_MODES = [
  'local-to-self-hosted',
  'local-to-hybrid',
  'self-hosted-to-local'
] as const

export type MigrationMode = (typeof MIGRATION_MODES)[number]

export interface LedgerHeadParity {
  workspaceId: string
  sourceCount: number
  targetCount: number
  sourceHeadSeq: number
  targetHeadSeq: number
  sourceHeadHash: string | null
  targetHeadHash: string | null
  sourceChainValid: boolean
  targetChainValid: boolean
  match: boolean
}

export interface MigrationParityReport {
  ok: boolean
  sourceDialect: 'sqlite' | 'postgres'
  targetDialect: 'sqlite' | 'postgres'
  counts: Record<string, { source: number; target: number; match: boolean }>
  entitiesChecked: number
  revisionsChecked: number
  revisionHashesMatched: boolean
  agentIdentitiesChecked: number
  ualsChecked: number
  ualParity: boolean
  ledgerHeads: LedgerHeadParity[]
  mismatches: string[]
}

export class MigrationParityError extends Error {
  constructor(readonly report: MigrationParityReport) {
    super(`Migration parity verification failed: ${report.mismatches.join('; ')}`)
    this.name = 'MigrationParityError'
  }
}

export interface MigrateModeOptions {
  mode: MigrationMode
  sourceUrl?: string
  targetUrl?: string
  sourceHandle?: DbHandle
  targetHandle?: DbHandle
  verifyOnly?: boolean
  hybridPeer?: {
    workspaceId?: string
    peerId: string
    displayName?: string
    relayUrl: string
    publicKey?: string
    encryptionPublicKey?: string
  }
}

export interface MigrateModeResult {
  mode: MigrationMode
  sourceDialect: 'sqlite' | 'postgres'
  targetDialect: 'sqlite' | 'postgres'
  migratedRows: number
  hybridPeer: FederationPeerRow | null
  localIdentity?: FederationNodeIdentity
  parity: MigrationParityReport
}

function canonicalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [col, raw] of Object.entries(row)) {
    if (raw === null || raw === undefined) {
      out[col] = null
      continue
    }
    if (raw instanceof Date) {
      out[col] = raw.toISOString()
      continue
    }
    if (isBooleanColumn(col)) {
      out[col] = typeof raw === 'boolean' ? raw : typeof raw === 'number' ? raw !== 0 : raw === 'true' || raw === '1'
      continue
    }
    if (isJsonColumn(col)) {
      out[col] = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw
      continue
    }
    if (typeof raw === 'string' && (col.endsWith('_at') || col === 'createdAt' || col === 'updatedAt')) {
      out[col] = normalizeTimestamp(raw)
      continue
    }
    out[col] = raw
  }
  return out
}

function rowHash(row: Record<string, unknown>): string {
  return `sha256:${sha256Hex(canonicalJson(canonicalizeRow(row)))}`
}

function indexById(rows: Record<string, unknown>[], key = 'id'): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>()
  for (const row of rows) {
    map.set(String(row[key]), canonicalizeRow(row))
  }
  return map
}

async function closeHandle(handle: DbHandle): Promise<void> {
  if (handle.dialect === 'sqlite') handle.raw.close()
  else await handle.pool.end()
}

/**
 * Verify 100% parity between source and target databases across:
 * - all EXPORT_TABLES row counts
 * - entity rows & canonical hashes
 * - revision histories & snapshot hashes
 * - agent/human principal identities & tokens
 * - DKG UAL provenance (nodes.dkg_ref, archive_manifests, memory_receipts, notebook_sources.dkg_ual)
 * - audit ledger hash chain validity & head hash per workspace
 */
export async function verifyMigrationParity(
  source: DbHandle,
  target: DbHandle
): Promise<MigrationParityReport> {
  const sourceDump = await dumpDatabase(source)
  const targetDump = await dumpDatabase(target)
  const mismatches: string[] = []
  const counts: MigrationParityReport['counts'] = {}

  for (const table of EXPORT_TABLES) {
    const srcCount = (sourceDump.tables[table] ?? []).length
    const tgtCount = (targetDump.tables[table] ?? []).length
    const match = srcCount === tgtCount
    counts[table] = { source: srcCount, target: tgtCount, match }
    if (!match) {
      mismatches.push(`table ${table} count mismatch: source=${srcCount}, target=${tgtCount}`)
    }
  }

  // 1. Entities (nodes) parity
  const srcNodes = indexById(sourceDump.tables.nodes ?? [])
  const tgtNodes = indexById(targetDump.tables.nodes ?? [])
  for (const [id, srcRow] of srcNodes) {
    const tgtRow = tgtNodes.get(id)
    if (!tgtRow) {
      mismatches.push(`missing node ${id} in target`)
      continue
    }
    if (rowHash(srcRow) !== rowHash(tgtRow)) {
      mismatches.push(`node ${id} content/metadata hash mismatch`)
    }
  }

  // 2. Revision histories & revision hashes parity
  const srcRevs = indexById(sourceDump.tables.node_revisions ?? [])
  const tgtRevs = indexById(targetDump.tables.node_revisions ?? [])
  let revisionHashesMatched = true
  for (const [id, srcRow] of srcRevs) {
    const tgtRow = tgtRevs.get(id)
    if (!tgtRow) {
      revisionHashesMatched = false
      mismatches.push(`missing revision ${id} in target`)
      continue
    }
    if (rowHash(srcRow) !== rowHash(tgtRow)) {
      revisionHashesMatched = false
      mismatches.push(`revision ${id} hash mismatch`)
    }
  }

  // 3. Agent & human identities parity
  const srcPrincipals = indexById(sourceDump.tables.principals ?? [])
  const tgtPrincipals = indexById(targetDump.tables.principals ?? [])
  for (const [id, srcRow] of srcPrincipals) {
    const tgtRow = tgtPrincipals.get(id)
    if (!tgtRow || rowHash(srcRow) !== rowHash(tgtRow)) {
      mismatches.push(`principal ${id} parity mismatch`)
    }
  }
  const srcTokens = indexById(sourceDump.tables.principal_tokens ?? [])
  const tgtTokens = indexById(targetDump.tables.principal_tokens ?? [])
  for (const [id, srcRow] of srcTokens) {
    const tgtRow = tgtTokens.get(id)
    if (!tgtRow || rowHash(srcRow) !== rowHash(tgtRow)) {
      mismatches.push(`principal_token ${id} parity mismatch`)
    }
  }

  // 4. DKG UAL provenance parity
  let ualsChecked = 0
  let ualParity = true
  for (const [id, srcNode] of srcNodes) {
    const tgtNode = tgtNodes.get(id)
    if (srcNode.dkg_ref !== null || (tgtNode && tgtNode.dkg_ref !== null)) {
      ualsChecked += 1
      if (!tgtNode || srcNode.dkg_ref !== tgtNode.dkg_ref) {
        ualParity = false
        mismatches.push(`node ${id} dkg_ref mismatch`)
      }
    }
  }
  const srcManifests = indexById(sourceDump.tables.archive_manifests ?? [], 'revision_id')
  const tgtManifests = indexById(targetDump.tables.archive_manifests ?? [], 'revision_id')
  for (const [revId, srcRow] of srcManifests) {
    ualsChecked += 1
    const tgtRow = tgtManifests.get(revId)
    if (!tgtRow || rowHash(srcRow) !== rowHash(tgtRow)) {
      ualParity = false
      mismatches.push(`archive_manifest ${revId} provenance mismatch`)
    }
  }
  const srcReceipts = indexById(sourceDump.tables.memory_receipts ?? [], 'revision_id')
  const tgtReceipts = indexById(targetDump.tables.memory_receipts ?? [], 'revision_id')
  for (const [revId, srcRow] of srcReceipts) {
    ualsChecked += 1
    const tgtRow = tgtReceipts.get(revId)
    if (!tgtRow || rowHash(srcRow) !== rowHash(tgtRow)) {
      ualParity = false
      mismatches.push(`memory_receipt ${revId} provenance mismatch`)
    }
  }
  const srcNbSources = indexById(sourceDump.tables.notebook_sources ?? [])
  const tgtNbSources = indexById(targetDump.tables.notebook_sources ?? [])
  for (const [id, srcRow] of srcNbSources) {
    if (srcRow.dkg_ual !== null) {
      ualsChecked += 1
      const tgtRow = tgtNbSources.get(id)
      if (!tgtRow || srcRow.dkg_ual !== tgtRow.dkg_ual) {
        ualParity = false
        mismatches.push(`notebook_source ${id} dkg_ual mismatch`)
      }
    }
  }

  // 5. Event ledger hash-chain verification & head comparison per workspace
  const srcLedger = createLedgerStore(source)
  const tgtLedger = createLedgerStore(target)
  const srcEvents = (sourceDump.tables.events ?? []).map(canonicalizeRow)
  const tgtEvents = (targetDump.tables.events ?? []).map(canonicalizeRow)

  const workspaceIds = [
    ...new Set([
      ...(sourceDump.tables.workspaces ?? []).map((w) => String(w.id)),
      ...(targetDump.tables.workspaces ?? []).map((w) => String(w.id))
    ])
  ]

  const ledgerHeads: LedgerHeadParity[] = []
  for (const workspaceId of workspaceIds) {
    const wsSrcEvents = srcEvents
      .filter((e) => String(e.workspace_id) === workspaceId)
      .sort((a, b) => Number(a.seq) - Number(b.seq))
    const wsTgtEvents = tgtEvents
      .filter((e) => String(e.workspace_id) === workspaceId)
      .sort((a, b) => Number(a.seq) - Number(b.seq))

    const srcHead = wsSrcEvents.at(-1)
    const tgtHead = wsTgtEvents.at(-1)
    const srcVerify = await srcLedger.verifyChain(workspaceId)
    const tgtVerify = await tgtLedger.verifyChain(workspaceId)

    const srcHeadHash = srcHead ? String(srcHead.hash) : null
    const tgtHeadHash = tgtHead ? String(tgtHead.hash) : null
    const srcHeadSeq = srcHead ? Number(srcHead.seq) : 0
    const tgtHeadSeq = tgtHead ? Number(tgtHead.seq) : 0

    const match =
      wsSrcEvents.length === wsTgtEvents.length &&
      srcHeadSeq === tgtHeadSeq &&
      srcHeadHash === tgtHeadHash &&
      srcVerify.valid &&
      tgtVerify.valid

    if (!match) {
      mismatches.push(
        `ledger parity mismatch for workspace ${workspaceId}: src=(count=${wsSrcEvents.length}, valid=${srcVerify.valid}, head=${srcHeadHash}), tgt=(count=${wsTgtEvents.length}, valid=${tgtVerify.valid}, head=${tgtHeadHash})`
      )
    }

    ledgerHeads.push({
      workspaceId,
      sourceCount: wsSrcEvents.length,
      targetCount: wsTgtEvents.length,
      sourceHeadSeq: srcHeadSeq,
      targetHeadSeq: tgtHeadSeq,
      sourceHeadHash: srcHeadHash,
      targetHeadHash: tgtHeadHash,
      sourceChainValid: srcVerify.valid,
      targetChainValid: tgtVerify.valid,
      match
    })
  }

  return {
    ok: mismatches.length === 0,
    sourceDialect: source.dialect,
    targetDialect: target.dialect,
    counts,
    entitiesChecked: srcNodes.size,
    revisionsChecked: srcRevs.size,
    revisionHashesMatched,
    agentIdentitiesChecked: srcPrincipals.size,
    ualsChecked,
    ualParity,
    ledgerHeads,
    mismatches
  }
}

/**
 * Zero-data-loss mode migration:
 * - `local-to-self-hosted` (SQLite -> PostgreSQL / target)
 * - `local-to-hybrid` (SQLite -> central PostgreSQL + optional pinned hybrid federation peer)
 * - `self-hosted-to-local` (PostgreSQL -> SQLite)
 */
export async function migrateMode(options: MigrateModeOptions): Promise<MigrateModeResult> {
  if (!MIGRATION_MODES.includes(options.mode)) {
    throw new Error(`unsupported migration mode "${String(options.mode)}"; expected one of ${MIGRATION_MODES.join(', ')}`)
  }
  if (!options.sourceHandle && !options.sourceUrl) {
    throw new Error('source database (--from) is required')
  }
  if (!options.targetHandle && !options.targetUrl) {
    throw new Error('target database (--to) is required')
  }
  if (options.sourceUrl && options.targetUrl && options.sourceUrl === options.targetUrl) {
    throw new Error('source and target database URLs must be different')
  }

  const ownSource = !options.sourceHandle
  const ownTarget = !options.targetHandle
  const source = options.sourceHandle ?? openFromUrl(options.sourceUrl!)
  const target = options.targetHandle ?? openFromUrl(options.targetUrl!)

  try {
    await migrate(source)
    await migrate(target)

    if (options.verifyOnly) {
      const parity = await verifyMigrationParity(source, target)
      if (!parity.ok) throw new MigrationParityError(parity)
      return {
        mode: options.mode,
        sourceDialect: source.dialect,
        targetDialect: target.dialect,
        migratedRows: 0,
        hybridPeer: null,
        parity
      }
    }

    if ((await countWorkspaces(target)) > 0) {
      throw new Error('target database is not empty; migration requires an empty target schema')
    }

    const dump = await dumpDatabase(source)
    const { rows: migratedRows } = await restoreDatabase(target, dump)

    const parity = await verifyMigrationParity(source, target)
    if (!parity.ok) {
      throw new MigrationParityError(parity)
    }

    let hybridPeer: FederationPeerRow | null = null
    let localIdentity: FederationNodeIdentity | undefined

    if (options.mode === 'local-to-hybrid' && options.hybridPeer) {
      const wsId =
        options.hybridPeer.workspaceId ??
        (dump.tables.workspaces?.[0]?.id ? String(dump.tables.workspaces[0].id) : undefined)
      if (!wsId) {
        throw new Error('cannot configure hybrid peer without a workspace')
      }
      if (!options.hybridPeer.publicKey || !options.hybridPeer.encryptionPublicKey) {
        localIdentity = createFederationNodeIdentity(options.hybridPeer.peerId)
      }
      const fedStore = createFederationStore(target)
      hybridPeer = await fedStore.savePeer({
        workspaceId: wsId,
        peerId: options.hybridPeer.peerId,
        displayName: options.hybridPeer.displayName ?? options.hybridPeer.peerId,
        publicKey: options.hybridPeer.publicKey ?? localIdentity!.signingPublicKeyPem,
        encryptionPublicKey: options.hybridPeer.encryptionPublicKey ?? localIdentity!.encryptionPublicKeyPem,
        relayUrl: options.hybridPeer.relayUrl,
        mode: 'hybrid',
        status: 'active'
      })
    }

    return {
      mode: options.mode,
      sourceDialect: source.dialect,
      targetDialect: target.dialect,
      migratedRows,
      hybridPeer,
      localIdentity,
      parity
    }
  } finally {
    if (ownSource) await closeHandle(source)
    if (ownTarget) await closeHandle(target)
  }
}
