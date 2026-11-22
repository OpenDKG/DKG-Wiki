import { describe, expect, it } from 'vitest'
import {
  RDF_TYPE,
  WJD_NS,
  XSD_NS,
  buildHeadQuads,
  buildRevisionParts,
  buildRevisionQuads,
  headIri,
  headKaName,
  noteShortFor,
  pageKeyFor,
  quadDigest,
  revisionIri,
  revisionKaName,
  revisionShort,
  toNQuads,
  workspaceShortFor
} from '../../src/adapters/dkg/quads.js'
import { chunkMarkdown } from '../../src/canonical/chunker.js'
import { canonicalJson } from '../../src/canonical/jcs.js'
import { REVISION_SCHEMA_VERSION, createRevisionEnvelope } from '../../src/domain/revisions/envelope.js'

const workspaceId = 'urn:uuid:33333333-3333-4333-8333-333333333333'
const pageId = 'urn:uuid:11111111-1111-4111-8111-111111111111'

function envelope(content = '# Guide\n\nhello\n', operation: 'create' | 'update' = 'update') {
  return createRevisionEnvelope({
    schemaVersion: REVISION_SCHEMA_VERSION,
    workspaceId,
    contextGraphId: 'docs',
    pageId,
    parentRevisionIds: ['sha256:' + 'a'.repeat(64)],
    operation,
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
    tags: ['docs', 'start'],
    links: ['/docs/other'],
    sources: ['https://example.test/source'],
    policyVersion: 1
  })
}

function objectOf(quads: ReturnType<typeof buildRevisionQuads>, predicate: string): unknown {
  return quads.find((entry) => entry.predicate === `${WJD_NS}${predicate}`)?.object
}

describe('RDF quad builder', () => {
  it('derives the documented names', () => {
    expect(pageKeyFor(pageId)).toHaveLength(16)
    expect(workspaceShortFor(workspaceId)).toHaveLength(8)
    expect(revisionShort(`sha256:${'9'.repeat(64)}`)).toBe('9'.repeat(16))
    expect(revisionShort(`sha256:${'9'.repeat(64)}`, 24)).toBe('9'.repeat(24))
    expect(revisionKaName('abc', 'def')).toBe('wj-rev-abc-def')
    expect(headKaName('abc', '12345678')).toBe('wj-head-abc-12345678')
    expect(revisionIri('abc', 'def')).toBe(`${WJD_NS}rev/abc/def`)
    expect(headIri('abc', '12345678')).toBe(`${WJD_NS}head/abc/12345678`)
  })

  it('serializes the exact DATA_MODEL §2 metadata', () => {
    const revision = envelope()
    const chunks = chunkMarkdown(revision.content, 1024)
    const quads = buildRevisionQuads({
      revision,
      pageKey: 'pk',
      revShort: 'rs',
      chunks
    })

    expect(quads[0]).toEqual({
      subject: `${WJD_NS}rev/pk/rs`,
      predicate: RDF_TYPE,
      object: `${WJD_NS}Revision`
    })
    expect(objectOf(quads, 'schemaVersion')).toEqual({
      value: '2',
      datatype: `${XSD_NS}integer`
    })
    expect(objectOf(quads, 'revisionId')).toEqual({ value: revision.revisionId })
    expect(objectOf(quads, 'pageId')).toEqual({ value: pageId })
    expect(objectOf(quads, 'parentRevisionId')).toEqual({
      value: `sha256:${'a'.repeat(64)}`
    })
    expect(objectOf(quads, 'authorType')).toEqual({ value: 'agent' })
    expect(objectOf(quads, 'originWorkspace')).toEqual({ value: workspaceId })
    expect(objectOf(quads, 'operation')).toEqual({ value: 'update' })
    expect(objectOf(quads, 'format')).toEqual({ value: 'markdown' })
    expect(objectOf(quads, 'policyVersion')).toEqual({
      value: '1',
      datatype: `${XSD_NS}integer`
    })
    expect(objectOf(quads, 'deleted')).toEqual({
      value: 'false',
      datatype: `${XSD_NS}boolean`
    })
    expect(objectOf(quads, 'byteLength')).toEqual({
      value: String(Buffer.byteLength(revision.content, 'utf8')),
      datatype: `${XSD_NS}integer`
    })
    expect(objectOf(quads, 'chunkCount')).toEqual({
      value: '1',
      datatype: `${XSD_NS}integer`
    })

    const presentation = objectOf(quads, 'presentation') as { value: string }
    expect(presentation.value).toBe(
      canonicalJson({
        description: 'How to start',
        links: ['/docs/other'],
        sources: ['https://example.test/source'],
        tags: ['docs', 'start']
      })
    )

    const chunkSubject = `${WJD_NS}chunk/pk/rs/0`
    expect(
      quads.find((entry) => entry.subject === chunkSubject && entry.predicate === `${WJD_NS}body`)
    ).toMatchObject({ object: { value: revision.content } })
    expect(
      quads.find((entry) => entry.subject === chunkSubject && entry.predicate === `${WJD_NS}of`)
    ).toMatchObject({ object: `${WJD_NS}rev/pk/rs` })
  })

  it('produces a stable N-Quads digest and escapes literals', () => {
    const revision = envelope('line "one"\nline two\n')
    const chunks = chunkMarkdown(revision.content, 1024)
    const input = { revision, pageKey: 'pk', revShort: 'rs', chunks }
    const text = toNQuads(buildRevisionQuads(input))

    expect(text).toContain('\\"one\\"')
    expect(text).toContain('\\n')
    expect(quadDigest(buildRevisionQuads(input))).toBe(quadDigest(buildRevisionQuads(input)))
    expect(quadDigest(buildRevisionQuads(input))).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(quadDigest(buildRevisionQuads({ ...input, revShort: 'rt' }))).not.toBe(
      quadDigest(buildRevisionQuads(input))
    )
  })

  it('splits oversized revisions without dropping a chunk', () => {
    const content = 'paragraph text\n\n'.repeat(1_000)
    const revision = envelope(content)
    const chunks = chunkMarkdown(content, 1_024)
    const parts = buildRevisionParts({
      revision,
      pageKey: 'pk',
      revShort: 'rs',
      chunks,
      maxKaBytes: 8_192
    })

    expect(chunks.length).toBeGreaterThan(1)
    expect(parts.length).toBeGreaterThan(1)
    expect(parts[0]!.name).toBe('wj-rev-pk-rs')
    expect(parts[1]!.name).toBe('wj-rev-pk-rs-p2')

    const manifest = parts[0]!.quads.filter(
      (entry) => entry.predicate === `${WJD_NS}partName`
    )
    expect(manifest).toHaveLength(parts.length - 1)

    const bodies = new Map<number, string>()
    for (const part of parts) {
      for (const entry of part.quads) {
        if (entry.predicate !== `${WJD_NS}body`) continue
        const index = part.quads.find(
          (candidate) =>
            candidate.subject === entry.subject && candidate.predicate === `${WJD_NS}index`
        )
        const value = (index?.object as { value?: string } | undefined)?.value
        if (value !== undefined && typeof entry.object === 'object') {
          bodies.set(Number(value), entry.object.value)
        }
      }
      expect(part.quads.some((entry) => entry.predicate === `${WJD_NS}revisionId`)).toBe(true)
    }
    const reassembled = [...bodies.entries()]
      .sort((left, right) => left[0] - right[0])
      .map(([, body]) => body)
      .join('')
    expect(reassembled).toBe(content)
  })

  it('builds the advisory head with workspace, tips and generation', () => {
    const quads = buildHeadQuads({
      pageId,
      workspace: workspaceId,
      workspaceShort: 'abc12345',
      acceptedHead: [`sha256:${'b'.repeat(64)}`],
      proposedTip: [`sha256:${'c'.repeat(64)}`],
      updatedAt: '2026-11-21T10:05:00.000Z',
      generation: 7
    })
    const subject = `${WJD_NS}head/${pageKeyFor(pageId)}/abc12345`
    expect(quads.every((entry) => entry.subject === subject)).toBe(true)
    expect(objectOf(quads, 'pageId')).toEqual({ value: pageId })
    expect(objectOf(quads, 'workspace')).toEqual({ value: workspaceId })
    expect(objectOf(quads, 'acceptedHead')).toEqual({
      value: `sha256:${'b'.repeat(64)}`
    })
    expect(objectOf(quads, 'proposedTip')).toEqual({
      value: `sha256:${'c'.repeat(64)}`
    })
    expect(objectOf(quads, 'generation')).toEqual({
      value: '7',
      datatype: `${XSD_NS}integer`
    })
    expect(objectOf(quads, 'updatedAt')).toEqual({
      value: '2026-11-21T10:05:00.000Z',
      datatype: `${XSD_NS}dateTime`
    })
  })

  it('enforces the short-id length range', () => {
    expect(() => revisionShort(`sha256:${'a'.repeat(64)}`, 8)).toThrow(/16\.\.64/)
    expect(() => revisionShort(`sha256:${'a'.repeat(64)}`, 65)).toThrow(/16\.\.64/)
  })

  it('derives note names from a canonical tuple, not pipe concatenation', () => {
    const digest = `sha256:${'a'.repeat(64)}`
    const left = noteShortFor('x|https://a.test/p', 'https://b.test', digest)
    const right = noteShortFor('x', 'https://a.test/p|https://b.test', digest)
    expect(left).not.toBe(right)
  })
})
