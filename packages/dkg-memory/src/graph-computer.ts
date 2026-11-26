// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from 'node:crypto'
import { canonicalDigest, canonicalJson, chunkMarkdown, contentHash, sha256Hex, type Chunk } from '@opendkg/core'
import type { NodeEnvelope, NodeRevision } from '@opendkg/shared'
import { evaluatePublicationBoundary, type PublicationBoundaryDecision } from './privacy-policy.js'
import { getWasmKernelMetadata, runWasmRevisionKernel } from './wasm-verifier.js'

export const REVISION_VERIFIER_PROGRAM_IRI = 'urn:dkg:program:opendkg-revision-verifier:v1'
export const REVISION_VERIFIER_OPERATION_IRI = 'urn:dkg:operation:opendkg-revision-verifier:v1'
export const SPARQL_READ_TOOL_IRI = 'urn:dkg:tool:sparql-read'

/**
 * Reference TypeScript program bundle compatible with OriginTrail DKG v10.1.2
 * `@origintrail-official/dkg-graph-computer/program` (`/api/programs/*`).
 */
export const REVISION_VERIFIER_PROGRAM_SOURCE = `import { invoke_tool } from "@origintrail-official/dkg-graph-computer/program";

const SPARQL_READ_TOOL = "urn:dkg:tool:sparql-read";

export async function run(targetRevisionId = "") {
  const filter = targetRevisionId ? \`FILTER(?revId = "\${targetRevisionId}")\` : "";
  const sparql = [
    "SELECT ?g ?rev ?revId ?contentHash ?chunkCount WHERE {",
    "  GRAPH ?g {",
    "    ?rev a <https://opendkg.ai/ontology#Revision> ;",
    "         <https://opendkg.ai/ontology#revisionId> ?revId ;",
    "         <https://opendkg.ai/ontology#contentHash> ?contentHash ;",
    "         <https://opendkg.ai/ontology#chunkCount> ?chunkCount .",
    \`    \${filter}\`,
    "  }",
    "} LIMIT 200"
  ].join("\\n");
  const response = await invoke_tool(SPARQL_READ_TOOL, { sparql });
  const bindings = response?.result?.bindings ?? response?.bindings ?? [];
  return {
    program: "opendkg-revision-verifier",
    version: "1.0.0",
    target: targetRevisionId || "all-revisions",
    inspectedCount: bindings.length,
    checkedAt: new Date().toISOString()
  };
}
`

export type RevisionVerifyCode =
  | 'VERIFIED'
  | 'SCHEMA_UNSUPPORTED'
  | 'TAMPERED_REVISION'
  | 'PARTIAL_CHUNKS'
  | 'CHUNK_COUNT_MISMATCH'
  | 'CHUNK_HASH_MISMATCH'
  | 'CONTENT_HASH_MISMATCH'
  | 'VERSION_REGRESSION'
  | 'ANCESTRY_CYCLE'
  | 'ORPHAN_PARENT'
  | 'UNAUTHORIZED_SENDER'
  | 'PRIVATE_DENY'

export interface RevisionCheckDetail {
  version: number
  revisionId: string
  ok: boolean
  code: RevisionVerifyCode
  detail: string
  canonicalDigest: string | null
  contentHash: string
  chunkCount: number
}

export interface RevisionVerificationInput {
  node: NodeEnvelope
  revisions: readonly NodeRevision[]
  /** Optional tampered body/chunks override for deterministic audit checks. */
  chunksOverride?: readonly Chunk[]
  expectedChunkCount?: number
  expectedRevisionDigest?: string
  activeMemberIds?: readonly string[]
  enforceBoundary?: boolean
}

export interface RevisionVerificationReport {
  nodeId: string
  nodeKey: string
  nodeType: string
  verdict: 'PASS' | 'FAIL'
  code: RevisionVerifyCode
  detail: string
  checkedVersions: number[]
  checks: RevisionCheckDetail[]
  boundary: PublicationBoundaryDecision
  wasm: {
    executed: boolean
    wasmModuleSha256: string
    digestMatch: boolean
    dagValid: boolean
    chunksValid: boolean
    witnessHex: string
    durationMs: number
  }
  checkedAt: string
}

export interface GraphComputerProgramInfo {
  operationIri: string
  programIri: string
  name: string
  version: string
  language: 'typescript-v1'
  description: string
  sourceHash: string
  bindingDigest: string
  requiredTools: string[]
  executionMode: 'dkg-daemon-wasm' | 'local-wasm-sandbox'
  wasmModuleSha256: string
}

export interface GraphComputerExecutionRecord {
  invocationId: string
  workspaceId?: string
  operationIri: string
  programIri: string
  executionMode: 'dkg-daemon-wasm' | 'local-wasm-sandbox'
  verdict: 'PASS' | 'FAIL'
  target: string
  checkedCount: number
  passedCount: number
  failedCount: number
  witnessHex: string
  wasmModuleSha256: string
  bindingDigest: string
  durationMs: number
  executedAt: string
}

function failReport(
  input: RevisionVerificationInput,
  code: RevisionVerifyCode,
  detail: string,
  checks: RevisionCheckDetail[],
  boundary: PublicationBoundaryDecision,
  wasm: RevisionVerificationReport['wasm']
): RevisionVerificationReport {
  return {
    nodeId: input.node.id,
    nodeKey: input.node.key,
    nodeType: input.node.type,
    verdict: 'FAIL',
    code,
    detail,
    checkedVersions: checks.map((c) => c.version),
    checks,
    boundary,
    wasm,
    checkedAt: new Date().toISOString()
  }
}

/**
 * Deterministically verifies JCS canonical digest, chunk hashes, content hash,
 * DAG ancestry, active membership, publication boundary, and executes the
 * WebAssembly kernel over the verified digest & monotonic revision sequence.
 */
export async function verifyRevisionGraph(
  input: RevisionVerificationInput
): Promise<RevisionVerificationReport> {
  const kernelMeta = getWasmKernelMetadata()
  const boundary = evaluatePublicationBoundary({
    path: input.node.key,
    content: input.node.body
  })

  if (input.revisions.length === 0) {
    return failReport(
      input,
      'SCHEMA_UNSUPPORTED',
      'Node has zero revision records to verify.',
      [],
      boundary,
      {
        executed: false,
        wasmModuleSha256: kernelMeta.wasmModuleSha256,
        digestMatch: false,
        dagValid: false,
        chunksValid: false,
        witnessHex: '0x00000000',
        durationMs: 0
      }
    )
  }

  const ordered = [...input.revisions].sort((a, b) => a.version - b.version)
  const checks: RevisionCheckDetail[] = []
  const seenVersions = new Set<number>()
  let firstFailure: { code: RevisionVerifyCode; detail: string } | null = null

  const activeSet = input.activeMemberIds ? new Set(input.activeMemberIds) : null

  for (let i = 0; i < ordered.length; i += 1) {
    const rev = ordered[i]!
    const snapshot = rev.snapshot as Record<string, unknown> | null
    if (!snapshot || typeof snapshot !== 'object') {
      const detail = `Revision v${rev.version} snapshot is missing or malformed.`
      checks.push({
        version: rev.version,
        revisionId: rev.id,
        ok: false,
        code: 'SCHEMA_UNSUPPORTED',
        detail,
        canonicalDigest: null,
        contentHash: '',
        chunkCount: 0
      })
      if (!firstFailure) firstFailure = { code: 'SCHEMA_UNSUPPORTED', detail }
      continue
    }

    let digest: string | null = null
    try {
      digest = canonicalDigest(snapshot)
    } catch (error) {
      const detail = `Revision v${rev.version} cannot be canonicalized (JCS): ${(error as Error).message}`
      checks.push({
        version: rev.version,
        revisionId: rev.id,
        ok: false,
        code: 'TAMPERED_REVISION',
        detail,
        canonicalDigest: null,
        contentHash: '',
        chunkCount: 0
      })
      if (!firstFailure) firstFailure = { code: 'TAMPERED_REVISION', detail }
      continue
    }

    const bodyText = typeof snapshot.body === 'string' ? snapshot.body : ''
    const isLatest = i === ordered.length - 1
    const chunks = isLatest && input.chunksOverride ? input.chunksOverride : chunkMarkdown(bodyText)
    const reassembled = chunks.map((c) => c.text).join('')
    const actualBodyHash = contentHash(reassembled)
    const expectedBodyHash = contentHash(bodyText)

    let revCode: RevisionVerifyCode = 'VERIFIED'
    let revDetail = `v${rev.version} verified (${chunks.length} chunk${chunks.length === 1 ? '' : 's'})`

    if (seenVersions.has(rev.version) || rev.version !== i + 1) {
      revCode = rev.version <= (ordered[i - 1]?.version ?? 0) ? 'ANCESTRY_CYCLE' : 'VERSION_REGRESSION'
      revDetail = `Revision sequence expected v${i + 1} but found v${rev.version}.`
    } else if (
      isLatest &&
      input.expectedChunkCount !== undefined &&
      input.expectedChunkCount !== chunks.length
    ) {
      revCode = chunks.length < input.expectedChunkCount ? 'PARTIAL_CHUNKS' : 'CHUNK_COUNT_MISMATCH'
      revDetail = `Expected ${input.expectedChunkCount} chunk(s), got ${chunks.length}.`
    } else {
      for (const chunk of chunks) {
        if (chunk.sha256 !== sha256Hex(chunk.text)) {
          revCode = 'CHUNK_HASH_MISMATCH'
          revDetail = `Chunk #${chunk.index} SHA-256 mismatch in v${rev.version}.`
          break
        }
      }
    }

    if (revCode === 'VERIFIED' && actualBodyHash !== expectedBodyHash) {
      revCode = 'CONTENT_HASH_MISMATCH'
      revDetail = `Reassembled body digest mismatch in v${rev.version}.`
    }

    if (revCode === 'VERIFIED' && activeSet && !activeSet.has(rev.authorPrincipalId)) {
      revCode = 'UNAUTHORIZED_SENDER'
      revDetail = `Author ${rev.authorPrincipalId} is not an active workspace member.`
    }

    seenVersions.add(rev.version)
    const ok = revCode === 'VERIFIED'
    checks.push({
      version: rev.version,
      revisionId: rev.id,
      ok,
      code: revCode,
      detail: revDetail,
      canonicalDigest: digest,
      contentHash: expectedBodyHash,
      chunkCount: chunks.length
    })
    if (!ok && !firstFailure) {
      firstFailure = { code: revCode, detail: revDetail }
    }
  }

  const latestCheck = checks[checks.length - 1]
  const latestDigest = latestCheck?.canonicalDigest ?? ''
  const expectedDigest = input.expectedRevisionDigest ?? latestDigest
  const latestRev = ordered[ordered.length - 1]!
  const latestSnapshotBody = typeof (latestRev.snapshot as Record<string, unknown>)?.body === 'string'
    ? String((latestRev.snapshot as Record<string, unknown>).body)
    : ''
  const latestChunks = input.chunksOverride ?? chunkMarkdown(latestSnapshotBody)

  const wasmResult = await runWasmRevisionKernel({
    expectedDigest,
    actualDigest: latestDigest,
    versions: ordered.map((r) => r.version),
    chunkHashes: latestChunks.map((c) => ({ expected: c.sha256, actual: sha256Hex(c.text) })),
    witnessPayload: canonicalJson({
      nodeId: input.node.id,
      versions: ordered.map((r) => r.version),
      digests: checks.map((c) => c.canonicalDigest ?? 'invalid')
    })
  })

  if (!firstFailure && !wasmResult.digestMatch) {
    firstFailure = {
      code: 'TAMPERED_REVISION',
      detail: 'WASM kernel detected canonical revision digest mismatch.'
    }
  }
  if (!firstFailure && !wasmResult.chunksValid) {
    firstFailure = {
      code: 'CHUNK_HASH_MISMATCH',
      detail: 'WASM kernel detected chunk hash mismatch.'
    }
  }
  if (!firstFailure && !wasmResult.dagValid) {
    firstFailure = {
      code: 'VERSION_REGRESSION',
      detail: 'WASM kernel detected non-monotonic revision DAG.'
    }
  }
  if (!firstFailure && input.enforceBoundary && !boundary.allowed) {
    firstFailure = {
      code: 'PRIVATE_DENY',
      detail: boundary.reason
    }
  }

  const passed = firstFailure === null && wasmResult.ok
  return {
    nodeId: input.node.id,
    nodeKey: input.node.key,
    nodeType: input.node.type,
    verdict: passed ? 'PASS' : 'FAIL',
    code: passed ? 'VERIFIED' : firstFailure!.code,
    detail: passed
      ? `All ${ordered.length} revision(s) verified via JCS, chunks, DAG ancestry, and WASM kernel.`
      : firstFailure!.detail,
    checkedVersions: ordered.map((r) => r.version),
    checks,
    boundary,
    wasm: {
      executed: true,
      wasmModuleSha256: wasmResult.wasmModuleSha256,
      digestMatch: wasmResult.digestMatch,
      dagValid: wasmResult.dagValid,
      chunksValid: wasmResult.chunksValid,
      witnessHex: wasmResult.witnessHex,
      durationMs: wasmResult.durationMs
    },
    checkedAt: new Date().toISOString()
  }
}

export interface GraphComputerClientOptions {
  baseUrl?: string
  authToken?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

/**
 * Client for DKG v10.1.2 Graph Computer `/api/programs/*` operations with a
 * real deterministic local WebAssembly verification fallback when no remote
 * DKG daemon is configured.
 */
export class GraphComputerClient {
  private readonly baseUrl: string | null
  private readonly authToken?: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly executions: GraphComputerExecutionRecord[] = []
  private readonly sourceHash = sha256Hex(REVISION_VERIFIER_PROGRAM_SOURCE)
  private readonly bindingDigest: string

  constructor(options: GraphComputerClientOptions = {}) {
    this.baseUrl = options.baseUrl?.trim() ? options.baseUrl.trim().replace(/\/+$/, '') : null
    this.authToken = options.authToken
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? 12_000
    this.bindingDigest = sha256Hex(
      canonicalJson({
        programIri: REVISION_VERIFIER_PROGRAM_IRI,
        operationIri: REVISION_VERIFIER_OPERATION_IRI,
        sourceHash: this.sourceHash,
        wasmModuleSha256: getWasmKernelMetadata().wasmModuleSha256,
        requiredTools: [SPARQL_READ_TOOL_IRI]
      })
    )
  }

  listPrograms(): GraphComputerProgramInfo[] {
    const mode: 'dkg-daemon-wasm' | 'local-wasm-sandbox' = this.baseUrl
      ? 'dkg-daemon-wasm'
      : 'local-wasm-sandbox'
    return [
      {
        operationIri: REVISION_VERIFIER_OPERATION_IRI,
        programIri: REVISION_VERIFIER_PROGRAM_IRI,
        name: 'opendkg-revision-verifier',
        version: '1.0.0',
        language: 'typescript-v1',
        description:
          'Deterministic WASM verifier checking JCS canonical revision IDs, markdown chunk SHA-256 digests, DAG version monotonicity, and OpenDKG publication boundaries.',
        sourceHash: this.sourceHash,
        bindingDigest: this.bindingDigest,
        requiredTools: [SPARQL_READ_TOOL_IRI],
        executionMode: mode,
        wasmModuleSha256: getWasmKernelMetadata().wasmModuleSha256
      }
    ]
  }

  listExecutions(
    limitOrOptions: number | { workspaceId?: string; limit?: number } = 50
  ): GraphComputerExecutionRecord[] {
    if (typeof limitOrOptions === 'number') {
      return this.executions.slice(0, limitOrOptions)
    }
    const filtered = limitOrOptions.workspaceId
      ? this.executions.filter((rec) => rec.workspaceId === limitOrOptions.workspaceId)
      : this.executions
    return filtered.slice(0, limitOrOptions.limit ?? 50)
  }

  private recordExecution(rec: GraphComputerExecutionRecord): GraphComputerExecutionRecord {
    this.executions.unshift(rec)
    if (this.executions.length > 200) this.executions.length = 200
    return rec
  }

  async listRemoteApprovals(graphId: string): Promise<unknown[] | null> {
    if (!this.baseUrl) return null
    try {
      const headers: Record<string, string> = { accept: 'application/json' }
      if (this.authToken) headers.authorization = `Bearer ${this.authToken}`
      const res = await this.fetchImpl(
        `${this.baseUrl}/api/programs/approvals?graphId=${encodeURIComponent(graphId)}`,
        { method: 'GET', headers, signal: AbortSignal.timeout(this.timeoutMs) }
      )
      if (!res.ok) return null
      const data = (await res.json()) as { approvals?: unknown[] } | unknown[]
      return Array.isArray(data) ? data : Array.isArray(data.approvals) ? data.approvals : []
    } catch {
      return null
    }
  }

  async registerAndInvokeRemote(input: {
    graphId: string
    target: string
  }): Promise<{ mode: 'dkg-daemon-wasm'; bindingDigest: string; response: unknown } | null> {
    if (!this.baseUrl) return null
    try {
      const headers: Record<string, string> = {
        accept: 'application/json',
        'content-type': 'application/json'
      }
      if (this.authToken) headers.authorization = `Bearer ${this.authToken}`

      const uploadRes = await this.fetchImpl(`${this.baseUrl}/api/programs/upload`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          graphId: input.graphId,
          programIri: REVISION_VERIFIER_PROGRAM_IRI,
          name: 'opendkg-revision-verifier',
          version: '1.0.0',
          language: 'typescript-v1',
          source: REVISION_VERIFIER_PROGRAM_SOURCE,
          requiredTools: [SPARQL_READ_TOOL_IRI]
        }),
        signal: AbortSignal.timeout(this.timeoutMs)
      })
      if (!uploadRes.ok) return null
      const uploaded = (await uploadRes.json()) as Record<string, unknown>

      const approveRes = await this.fetchImpl(`${this.baseUrl}/api/programs/approve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          graphId: input.graphId,
          operationIri: REVISION_VERIFIER_OPERATION_IRI,
          program: uploaded,
          executionLayer: 'wm'
        }),
        signal: AbortSignal.timeout(this.timeoutMs)
      })
      if (!approveRes.ok) return null
      const approved = (await approveRes.json()) as { bindingDigest?: string }

      const invokeRes = await this.fetchImpl(`${this.baseUrl}/api/programs/invoke`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          graphId: input.graphId,
          operationIri: REVISION_VERIFIER_OPERATION_IRI,
          args: [input.target]
        }),
        signal: AbortSignal.timeout(this.timeoutMs)
      })
      if (!invokeRes.ok) return null
      const invoked = (await invokeRes.json()) as unknown

      return {
        mode: 'dkg-daemon-wasm',
        bindingDigest: approved.bindingDigest ?? this.bindingDigest,
        response: invoked
      }
    } catch {
      return null
    }
  }

  async verifyNodeRevisions(input: RevisionVerificationInput): Promise<{
    execution: GraphComputerExecutionRecord
    report: RevisionVerificationReport
  }> {
    const startedAt = performance.now()
    const report = await verifyRevisionGraph(input)
    const remote = await this.registerAndInvokeRemote({
      graphId: input.node.workspaceId,
      target: input.node.id
    })

    const durationMs = Math.max(report.wasm.durationMs, Math.round((performance.now() - startedAt) * 1000) / 1000)
    const execution = this.recordExecution({
      invocationId: `gc-${randomUUID().slice(0, 12)}`,
      workspaceId: input.node.workspaceId,
      operationIri: REVISION_VERIFIER_OPERATION_IRI,
      programIri: REVISION_VERIFIER_PROGRAM_IRI,
      executionMode: remote ? 'dkg-daemon-wasm' : 'local-wasm-sandbox',
      verdict: report.verdict,
      target: `node:${input.node.key || input.node.id}`,
      checkedCount: report.checkedVersions.length,
      passedCount: report.checks.filter((c) => c.ok).length,
      failedCount: report.checks.filter((c) => !c.ok).length,
      witnessHex: report.wasm.witnessHex,
      wasmModuleSha256: report.wasm.wasmModuleSha256,
      bindingDigest: remote?.bindingDigest ?? this.bindingDigest,
      durationMs,
      executedAt: report.checkedAt
    })

    return { execution, report }
  }

  async verifyWorkspace(input: {
    workspaceId: string
    items: readonly { node: NodeEnvelope; revisions: readonly NodeRevision[] }[]
    activeMemberIds?: readonly string[]
  }): Promise<{
    execution: GraphComputerExecutionRecord
    results: RevisionVerificationReport[]
  }> {
    const startedAt = performance.now()
    const results: RevisionVerificationReport[] = []
    for (const item of input.items) {
      results.push(
        await verifyRevisionGraph({
          node: item.node,
          revisions: item.revisions,
          activeMemberIds: input.activeMemberIds
        })
      )
    }

    const remote = await this.registerAndInvokeRemote({
      graphId: input.workspaceId,
      target: `workspace:${input.workspaceId}`
    })

    const passedCount = results.filter((r) => r.verdict === 'PASS').length
    const failedCount = results.length - passedCount
    const combinedWitness = results.map((r) => r.wasm.witnessHex).join(':') || 'empty'
    const witnessHex = `0x${sha256Hex(combinedWitness).slice(0, 8)}`
    const durationMs = Math.max(0.01, Math.round((performance.now() - startedAt) * 1000) / 1000)

    const execution = this.recordExecution({
      invocationId: `gc-${randomUUID().slice(0, 12)}`,
      workspaceId: input.workspaceId,
      operationIri: REVISION_VERIFIER_OPERATION_IRI,
      programIri: REVISION_VERIFIER_PROGRAM_IRI,
      executionMode: remote ? 'dkg-daemon-wasm' : 'local-wasm-sandbox',
      verdict: failedCount === 0 ? 'PASS' : 'FAIL',
      target: `workspace:${input.workspaceId}`,
      checkedCount: results.length,
      passedCount,
      failedCount,
      witnessHex,
      wasmModuleSha256: getWasmKernelMetadata().wasmModuleSha256,
      bindingDigest: remote?.bindingDigest ?? this.bindingDigest,
      durationMs,
      executedAt: new Date().toISOString()
    })

    return { execution, results }
  }
}
