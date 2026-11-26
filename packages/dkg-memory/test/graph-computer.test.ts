// SPDX-License-Identifier: GPL-3.0-or-later
import { canonicalDigest, chunkMarkdown, sha256Hex } from '@opendkg/core'
import type { NodeEnvelope, NodeRevision } from '@opendkg/shared'
import { describe, expect, it } from 'vitest'
import {
  detectAssetKind,
  evaluatePublicationBoundary,
  getWasmKernelMetadata,
  GraphComputerClient,
  OPENDKG_HANDBOOK_PUBLICATION_POLICY,
  parseNQuadsToSimpleQuads,
  projectQuadsToMarkdown,
  REVISION_VERIFIER_OPERATION_IRI,
  runWasmRevisionKernel,
  verifyRevisionGraph,
  WASM_VERIFIER_BYTES
} from '../src/index.js'

function makeNode(overrides: Partial<NodeEnvelope> = {}): NodeEnvelope {
  return {
    id: 'node-1',
    type: 'page',
    workspaceId: 'ws-1',
    projectId: 'proj-1',
    moduleId: 'mod-1',
    key: 'specs/architecture',
    title: 'Architecture Spec',
    body: '# Architecture\n\nDeterministic knowledge state.',
    status: 'published',
    version: 2,
    createdBy: 'usr-1',
    updatedBy: 'usr-1',
    createdAt: '2026-11-25T00:00:00.000Z',
    updatedAt: '2026-11-25T01:00:00.000Z',
    deletedAt: null,
    dkgRef: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    meta: {},
    ...overrides
  }
}

function makeRevisions(node: NodeEnvelope): NodeRevision[] {
  const snap1 = { ...node, version: 1, body: '# Architecture\n\nInitial draft.' }
  const snap2 = { ...node, version: 2 }
  return [
    {
      id: 'rev-1',
      nodeId: node.id,
      version: 1,
      snapshot: snap1,
      diff: null,
      authorPrincipalId: 'usr-1',
      causeNodeId: null,
      createdAt: '2026-11-25T00:00:00.000Z'
    },
    {
      id: 'rev-2',
      nodeId: node.id,
      version: 2,
      snapshot: snap2,
      diff: { body: { from: snap1.body, to: snap2.body } },
      authorPrincipalId: 'usr-1',
      causeNodeId: null,
      createdAt: '2026-11-25T01:00:00.000Z'
    }
  ]
}

describe('WASM verification kernel (#28)', () => {
  it('validates real WebAssembly binary and executes hash, DAG, and checksum exports', async () => {
    const meta = getWasmKernelMetadata()
    expect(meta.validated).toBe(true)
    expect(WASM_VERIFIER_BYTES.slice(0, 4)).toEqual(new Uint8Array([0x00, 0x61, 0x73, 0x6d]))
    expect(meta.exports).toEqual([
      'memory',
      'verify_hash_eq',
      'verify_dag_versions',
      'compute_witness_checksum'
    ])

    const okRes = await runWasmRevisionKernel({
      expectedDigest: 'sha256:abc123',
      actualDigest: 'sha256:abc123',
      versions: [1, 2, 3],
      chunkHashes: [{ expected: 'deadbeef', actual: 'deadbeef' }],
      witnessPayload: 'node-1:[1,2,3]'
    })
    expect(okRes.ok).toBe(true)
    expect(okRes.digestMatch).toBe(true)
    expect(okRes.dagValid).toBe(true)
    expect(okRes.chunksValid).toBe(true)
    expect(okRes.witnessHex).toMatch(/^0x[0-9a-f]{8}$/)

    const badDag = await runWasmRevisionKernel({
      expectedDigest: 'sha256:abc123',
      actualDigest: 'sha256:abc123',
      versions: [1, 3],
      chunkHashes: [],
      witnessPayload: 'node-1:[1,3]'
    })
    expect(badDag.ok).toBe(false)
    expect(badDag.dagValid).toBe(false)

    const badDigest = await runWasmRevisionKernel({
      expectedDigest: 'sha256:abc123',
      actualDigest: 'sha256:abc124',
      versions: [1, 2],
      chunkHashes: [],
      witnessPayload: 'node-1:[1,2]'
    })
    expect(badDigest.ok).toBe(false)
    expect(badDigest.digestMatch).toBe(false)
  })
})

describe('Graph Computer revision verifier & DKG v10.1.2 client (#28)', () => {
  it('verifies JCS digest, chunk hashes, DAG ancestry, and detects tampering', async () => {
    const node = makeNode()
    const revisions = makeRevisions(node)

    const valid = await verifyRevisionGraph({ node, revisions, activeMemberIds: ['usr-1'] })
    expect(valid.verdict).toBe('PASS')
    expect(valid.code).toBe('VERIFIED')
    expect(valid.wasm.executed).toBe(true)
    expect(valid.wasm.dagValid).toBe(true)

    const tamperedChunk = chunkMarkdown(node.body).map((chunk, idx) =>
      idx === 0 ? { ...chunk, sha256: '0'.repeat(64) } : chunk
    )
    const badChunkReport = await verifyRevisionGraph({ node, revisions, chunksOverride: tamperedChunk })
    expect(badChunkReport.verdict).toBe('FAIL')
    expect(badChunkReport.code).toBe('CHUNK_HASH_MISMATCH')

    const partialReport = await verifyRevisionGraph({ node, revisions, expectedChunkCount: 3 })
    expect(partialReport.verdict).toBe('FAIL')
    expect(partialReport.code).toBe('PARTIAL_CHUNKS')

    const gapReport = await verifyRevisionGraph({ node, revisions: [revisions[1]!] })
    expect(gapReport.verdict).toBe('FAIL')
    expect(gapReport.code).toBe('VERSION_REGRESSION')

    const digestMismatch = await verifyRevisionGraph({
      node,
      revisions,
      expectedRevisionDigest: `sha256:${'f'.repeat(64)}`
    })
    expect(digestMismatch.verdict).toBe('FAIL')
    expect(digestMismatch.code).toBe('TAMPERED_REVISION')

    const loneSurrogateRev: NodeRevision = {
      ...revisions[1]!,
      snapshot: { ...node, body: 'bad\uD800surrogate' }
    }
    const surrogateReport = await verifyRevisionGraph({ node, revisions: [revisions[0]!, loneSurrogateRev] })
    expect(surrogateReport.verdict).toBe('FAIL')
    expect(surrogateReport.code).toBe('TAMPERED_REVISION')
  })

  it('invokes remote /api/programs/* when DKG node is configured and records local fallback otherwise', async () => {
    const node = makeNode()
    const revisions = makeRevisions(node)

    const localClient = new GraphComputerClient()
    const localRes = await localClient.verifyNodeRevisions({ node, revisions })
    expect(localRes.execution.executionMode).toBe('local-wasm-sandbox')
    expect(localRes.execution.verdict).toBe('PASS')
    expect(localClient.listExecutions()).toHaveLength(1)

    const seenPaths: string[] = []
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input)
      seenPaths.push(new URL(url).pathname)
      if (url.endsWith('/api/programs/upload')) {
        return Response.json({ programIri: 'urn:dkg:program:opendkg-revision-verifier:v1' })
      }
      if (url.endsWith('/api/programs/approve')) {
        return Response.json({ bindingDigest: 'bd-live-123' })
      }
      if (url.endsWith('/api/programs/invoke')) {
        return Response.json({ ok: true, verdict: 'PASS' })
      }
      return new Response('not found', { status: 404 })
    }

    const remoteClient = new GraphComputerClient({
      baseUrl: 'http://127.0.0.1:9200',
      authToken: 'dkg-secret',
      fetchImpl: mockFetch
    })
    const remoteRes = await remoteClient.verifyNodeRevisions({ node, revisions })
    expect(remoteRes.execution.executionMode).toBe('dkg-daemon-wasm')
    expect(remoteRes.execution.bindingDigest).toBe('bd-live-123')
    expect(remoteRes.execution.operationIri).toBe(REVISION_VERIFIER_OPERATION_IRI)
    expect(seenPaths).toEqual(['/api/programs/upload', '/api/programs/approve', '/api/programs/invoke'])
  })
})

describe('GraphSpark & Source-Watch projections + handbook privacy boundary (#28)', () => {
  it('projects gs:SparkClip and sw:CitationAlert into /dkg/<graphSlug>/ mounts', () => {
    const sparkNQuads = [
      '<urn:graphspark:clip:001> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <urn:graphspark:SparkClip> .',
      '<urn:graphspark:clip:001> <http://www.w3.org/ns/oa#hasTarget> <https://origintrail.io/dkg-v10> .',
      '<urn:graphspark:clip:001> <https://schema.org/name> "DKG v10 Graph Computer Notes" .',
      '<urn:graphspark:clip:001> <urn:graphspark:intent> "architecture-evidence" .',
      '<urn:graphspark:clip:001> <urn:graphspark:quote> "Graph Computer executes deterministic TypeScript WASM modules." .',
      '<urn:graphspark:clip:001> <urn:graphspark:note> "Cross-check against DKG-Wiki verifier" .',
      '<urn:graphspark:clip:001> <urn:graphspark:tag> "wasm" .',
      '<urn:graphspark:clip:001> <urn:graphspark:tag> "dkg-v10" .'
    ].join('\n')

    const sparkQuads = parseNQuadsToSimpleQuads(sparkNQuads)
    expect(detectAssetKind(sparkQuads)).toBe('spark_clip')
    const sparkProj = projectQuadsToMarkdown({
      graphSlug: 'Core Team',
      kaName: 'dkg-v10-clip',
      quads: sparkQuads,
      layer: 'swm'
    })
    expect(sparkProj.mountPath).toBe('/dkg/core-team/sparks/dkg-v10-clip.md')
    expect(sparkProj.markdown).toContain('GraphSpark Clip')
    expect(sparkProj.markdown).toContain('architecture-evidence')
    expect(sparkProj.boundary.allowed).toBe(true)

    const alertQuads = [
      { subject: 'dkgrec_99', predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: '<urn:source-watch:CitationAlert>' },
      { subject: 'dkgrec_99', predicate: 'urn:source-watch:canonicalSourceUrl', object: '<https://docs.origintrail.io/spec>' },
      { subject: 'dkgrec_99', predicate: 'urn:source-watch:sourceId', object: '"src-spec-01"' },
      { subject: 'dkgrec_99', predicate: 'urn:source-watch:status', object: '"drifted"' },
      { subject: 'dkgrec_99', predicate: 'urn:source-watch:reviewAction', object: '"flag_for_update"' },
      { subject: 'dkgrec_99', predicate: 'urn:source-watch:passageDigest', object: `"${sha256Hex('passage')}"` }
    ]
    expect(detectAssetKind(alertQuads)).toBe('citation_alert')
    const alertProj = projectQuadsToMarkdown({
      graphSlug: 'core-team',
      kaName: 'spec-drift-99',
      quads: alertQuads
    })
    expect(alertProj.mountPath).toBe('/dkg/core-team/alerts/spec-drift-99.md')
    expect(alertProj.markdown).toContain('Source-Watch Alert')
    expect(alertProj.markdown).toContain('flag_for_update')
    expect(alertProj.boundary.allowed).toBe(true)
  })

  it('enforces OpenDKG handbook private.deny, excludePaths, and secret detection', () => {
    expect(OPENDKG_HANDBOOK_PUBLICATION_POLICY.sourceDoc).toBe('OpenDKG/handbook/meta/publication-boundaries.md')

    const denyHandbook = evaluatePublicationBoundary({ path: '/handbook/strategy/2026-plan.md' })
    expect(denyHandbook.allowed).toBe(false)
    expect(denyHandbook.decision).toBe('deny_path')

    const denyFinance = evaluatePublicationBoundary({ path: 'finance/revenue-split.md' })
    expect(denyFinance.allowed).toBe(false)

    const denyKey = evaluatePublicationBoundary({ path: 'public/keys/node.pem' })
    expect(denyKey.allowed).toBe(false)

    const denySecret = evaluatePublicationBoundary({
      path: 'docs/public-guide.md',
      content: 'Never paste tokens like ghp_1234567890abcdefghijklmno in markdown'
    })
    expect(denySecret.allowed).toBe(false)
    expect(denySecret.decision).toBe('deny_secret')

    const allowPublic = evaluatePublicationBoundary({
      path: '/dkg/core/sparks/public-note.md',
      content: '# Public Architecture Overview\n\nConfirmed and reviewed capability.'
    })
    expect(allowPublic.allowed).toBe(true)
    expect(canonicalDigest({ ok: true })).toMatch(/^sha256:/)
  })
})
