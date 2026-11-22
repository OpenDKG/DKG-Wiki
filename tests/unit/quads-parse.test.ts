import { describe, expect, it } from 'vitest'
import {
  WJD_NS,
  buildHeadQuads,
  buildRevisionParts,
  buildRevisionQuads,
  mergeRevisionKas,
  pageKeyFor,
  parseHeadQuads,
  parseQuadPayload,
  parseRevisionIri,
  parseRevisionQuads,
  revisionShort,
  toNQuads
} from '../../src/adapters/dkg/quads.js'
import { chunkMarkdown } from '../../src/canonical/chunker.js'
import { REVISION_SCHEMA_VERSION, createRevisionEnvelope } from '../../src/domain/revisions/envelope.js'
import { DkgClient } from '../../src/adapters/dkg/client.js'
import { startFakeDkg } from '../helpers/fake-dkg.js'
import { seedRevision } from '../helpers/revisions.js'

const pageId = 'urn:uuid:11111111-1111-4111-8111-111111111111'
const workspaceId = 'urn:uuid:33333333-3333-4333-8333-333333333333'

function envelope(content: string) {
  return createRevisionEnvelope({
    schemaVersion: REVISION_SCHEMA_VERSION,
    workspaceId,
    contextGraphId: 'docs',
    pageId,
    parentRevisionIds: [`sha256:${'a'.repeat(64)}`],
    operation: 'update',
    path: '/docs/guide',
    locale: 'en',
    title: 'Guide',
    description: 'How to start',
    format: 'markdown',
    content,
    authorIdentity: 'did:dkg:agent:0xabc',
    authorType: 'agent',
    originNodeIdentity: 'peer-1',
    createdAt: '2026-11-21T10:00:00.000Z',
    tags: ['docs'],
    links: ['/docs/other'],
    sources: [],
    policyVersion: 1
  })
}

describe('RDF quad parser', () => {
  it('round-trips the envelope and chunks written by P2', () => {
    const revision = envelope('# Guide\n\nhello\n')
    const chunks = chunkMarkdown(revision.content, 1024)
    const quads = buildRevisionQuads({
      revision,
      pageKey: 'pk',
      revShort: 'rs',
      chunks
    })
    const parsed = parseRevisionQuads(quads)

    expect(parsed).toMatchObject({
      schemaVersion: 2,
      revisionId: revision.revisionId,
      pageId,
      parentRevisionIds: revision.parentRevisionIds,
      authorIdentity: 'did:dkg:agent:0xabc',
      originWorkspace: workspaceId,
      operation: 'update',
      path: '/docs/guide',
      locale: 'en',
      title: 'Guide',
      contentHash: revision.contentHash,
      chunkCount: 1,
      deleted: false,
      description: 'How to start',
      tags: ['docs'],
      links: ['/docs/other']
    })
    const merged = mergeRevisionKas([parsed])
    expect(merged.body).toBe(revision.content)
    expect(merged.missingIndices).toEqual([])
  })

  it('follows split parts and reassembles every chunk in index order', () => {
    const content = 'paragraph line\n\n'.repeat(800)
    const revision = envelope(content)
    const chunks = chunkMarkdown(content, 1_024)
    const parts = buildRevisionParts({
      revision,
      pageKey: 'pk',
      revShort: revisionShort(revision.revisionId),
      chunks,
      maxKaBytes: 8_192
    })
    expect(parts.length).toBeGreaterThan(1)
    expect(parts[0]!.quads.some((entry) => entry.predicate === `${WJD_NS}partName`)).toBe(true)

    const parsed = parts.map((part) => parseRevisionQuads(part.quads))
    expect(parsed[0]!.partNames).toEqual(parts.slice(1).map((part) => part.name))
    const merged = mergeRevisionKas(parsed)
    expect(merged.missingIndices).toEqual([])
    expect(merged.body).toBe(content)
    expect(merged.chunks.map((chunk) => chunk.index)).toEqual(chunks.map((chunk) => chunk.index))
  })

  it('reports a missing chunk index instead of guessing', () => {
    const revision = envelope('x'.repeat(4_000))
    const chunks = chunkMarkdown(revision.content, 1_024)
    const parts = buildRevisionParts({
      revision,
      pageKey: 'pk',
      revShort: 'rs',
      chunks,
      maxKaBytes: 8_192
    })
    const parsed = parts.map((part) => parseRevisionQuads(part.quads))
    const dropped = structuredClone(parsed)
    for (const part of dropped) {
      part.chunks = part.chunks.filter((chunk) => chunk.index !== 1)
    }
    const merged = mergeRevisionKas(dropped)
    expect(merged.missingIndices).toContain(1)
    expect(merged.chunks.map((chunk) => chunk.index)).not.toContain(1)
  })

  it('resolves the greatest generation from an append-only head KA', () => {
    const older = buildHeadQuads({
      pageId,
      workspace: workspaceId,
      workspaceShort: 'abc12345',
      acceptedHead: [`sha256:${'b'.repeat(64)}`],
      proposedTip: [],
      updatedAt: '2026-11-21T10:00:00.000Z',
      generation: 6
    })
    const newer = buildHeadQuads({
      pageId,
      workspace: workspaceId,
      workspaceShort: 'abc12345',
      acceptedHead: [`sha256:${'c'.repeat(64)}`],
      proposedTip: [`sha256:${'d'.repeat(64)}`],
      updatedAt: '2026-11-21T11:00:00.000Z',
      generation: 7
    })
    const head = parseHeadQuads([...older, ...newer])
    expect(head.generation).toBe(7)
    expect(head.acceptedHead).toEqual([
      `sha256:${'b'.repeat(64)}`,
      `sha256:${'c'.repeat(64)}`
    ])
    expect(head.proposedTip).toEqual([`sha256:${'d'.repeat(64)}`])
    expect(head.updatedAt).toBe('2026-11-21T11:00:00.000Z')
  })

  it('accepts N-Quads and JSON-LD transport shapes', () => {
    const revision = envelope('# Guide\n')
    const chunks = chunkMarkdown(revision.content, 1_024)
    const quads = buildRevisionQuads({ revision, pageKey: 'pk', revShort: 'rs', chunks })

    const fromNQuads = parseQuadPayload(toNQuads(quads))
    expect(fromNQuads).toHaveLength(quads.length)
    expect(parseRevisionQuads(fromNQuads).revisionId).toBe(revision.revisionId)

    const fromJsonLd = parseQuadPayload([
      {
        '@id': `${WJD_NS}rev/pk/rs`,
        [`${WJD_NS}revisionId`]: { '@value': revision.revisionId },
        [`${WJD_NS}chunkCount`]: { '@value': '1', '@type': `${'http://www.w3.org/2001/XMLSchema#'}integer` }
      }
    ])
    expect(parseRevisionQuads(fromJsonLd)).toMatchObject({
      revisionId: revision.revisionId,
      chunkCount: 1
    })
  })

  it('maps a revision IRI back to its KA name', async () => {
    const pageKey = pageKeyFor(pageId)
    const iri = `${WJD_NS}rev/${pageKey}/9f3c2a1b4d5e6f70`
    expect(parseRevisionIri(iri)).toEqual({ pageKey, revShort: '9f3c2a1b4d5e6f70' })
    expect(parseRevisionIri(`${WJD_NS}head/x/y`)).toBeUndefined()
  })

  it('emits literals for bare JSON-LD values and IRIs for @id nodes', () => {
    const quads = parseQuadPayload([
      {
        '@id': 'https://example.org/s',
        'https://example.org/name': 'Hello',
        'https://example.org/link': { '@id': 'https://example.org/o' }
      }
    ])
    expect(quads).toContainEqual({
      subject: 'https://example.org/s',
      predicate: 'https://example.org/name',
      object: { value: 'Hello' }
    })
    expect(quads).toContainEqual({
      subject: 'https://example.org/s',
      predicate: 'https://example.org/link',
      object: 'https://example.org/o'
    })
  })

  it('accepts a JSON-LD node array from the layer endpoint', async () => {
    const dkg = await startFakeDkg({ participants: { docs: [] } })
    try {
      const seed = seedRevision(dkg, { pageId, content: '# Guide\n' })
      const ka = dkg.state.kas.get(seed.names[0]!)!
      ka.quads = [
        {
          '@id': 'https://example.org/s',
          'https://example.org/name': 'Hello',
          'https://example.org/link': { '@id': 'https://example.org/o' }
        }
      ] as unknown as typeof ka.quads

      const client = new DkgClient({ baseUrl: dkg.url, token: 'dkg-token' })
      const layer = await client.getKnowledgeAssetLayer(seed.names[0]!, 'swm', 'docs')
      expect(parseQuadPayload(layer.quads)).toContainEqual({
        subject: 'https://example.org/s',
        predicate: 'https://example.org/name',
        object: { value: 'Hello' }
      })
    } finally {
      await dkg.close()
    }
  })

  it('normalizes DKG v10.0.27 N-Triples string objects and rejects trailing graph/quads', () => {
    const quads = parseQuadPayload([
      {
        subject: 'https://example.org/s',
        predicate: 'https://example.org/title',
        object: '"Line 1\\n\\"Quoted\\""'
      },
      {
        subject: 'https://example.org/s',
        predicate: 'https://example.org/count',
        object: '"2"^^<http://www.w3.org/2001/XMLSchema#integer>'
      },
      {
        subject: 'https://example.org/s',
        predicate: 'https://example.org/link',
        object: '<https://example.org/o>'
      },
      {
        subject: 'https://example.org/s',
        predicate: 'https://example.org/injected',
        object: '"ok" <https://example.org/g>'
      }
    ])
    expect(quads[0]).toEqual({
      subject: 'https://example.org/s',
      predicate: 'https://example.org/title',
      object: { value: 'Line 1\n"Quoted"', datatype: 'http://www.w3.org/2001/XMLSchema#string' }
    })
    expect(quads[1]).toEqual({
      subject: 'https://example.org/s',
      predicate: 'https://example.org/count',
      object: { value: '2', datatype: 'http://www.w3.org/2001/XMLSchema#integer' }
    })
    expect(quads[2]).toEqual({
      subject: 'https://example.org/s',
      predicate: 'https://example.org/link',
      object: 'https://example.org/o'
    })
    // Trailing graph term is rejected from N-Triples literal parsing and kept raw (not parsed as a literal).
    expect(quads[3]?.object).toBe('"ok" <https://example.org/g>')
  })
})
