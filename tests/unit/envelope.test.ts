import { describe, expect, it } from 'vitest'
import {
  REVISION_SCHEMA_VERSION,
  chunkRevision,
  computeContentHash,
  computeRevisionId,
  createRevisionEnvelope,
  revisionEnvelopeSchema,
  type RevisionDraft
} from '../../src/domain/revisions/envelope.js'

const base: RevisionDraft = {
  schemaVersion: REVISION_SCHEMA_VERSION,
  workspaceId: 'urn:uuid:33333333-3333-4333-8333-333333333333',
  contextGraphId: 'docs',
  pageId: 'urn:uuid:11111111-1111-4111-8111-111111111111',
  parentRevisionIds: [],
  operation: 'create',
  path: '/docs/onboarding',
  locale: 'en',
  title: 'Onboarding',
  description: 'How to start',
  format: 'markdown',
  content: '# Onboarding\n\nWelcome.\n',
  authorIdentity: 'did:dkg:agent:0xabc',
  authorType: 'agent',
  originNodeIdentity: '12D3KooWExample',
  createdAt: '2026-11-21T10:04:05.000Z',
  tags: ['docs'],
  links: [],
  sources: [],
  policyVersion: 1
}

const parentA = `sha256:${'a'.repeat(64)}`
const parentB = `sha256:${'b'.repeat(64)}`

describe('revision envelope', () => {
  it('derives contentHash from the UTF-8 body and revisionId from the identity document', () => {
    const revision = createRevisionEnvelope(base)
    expect(revision.contentHash).toBe(computeContentHash(base.content))
    expect(revision.revisionId).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(revisionEnvelopeSchema.safeParse(revision).success).toBe(true)
  })

  it('is deterministic and ignores provenance outside the identity document', () => {
    const first = createRevisionEnvelope(base)
    const second = createRevisionEnvelope({
      ...base,
      createdAt: '2027-01-01T00:00:00.000Z',
      workspaceId: 'urn:uuid:44444444-4444-4444-8444-444444444444',
      originNodeIdentity: 'other-peer',
      tags: ['different', 'provenance'],
      links: ['/somewhere'],
      sources: ['https://example.org']
    })
    expect(second.revisionId).toBe(first.revisionId)
    expect(second.contentHash).toBe(first.contentHash)
  })

  it('changes revisionId when parents are reordered', () => {
    const first = createRevisionEnvelope({
      ...base,
      operation: 'merge',
      parentRevisionIds: [parentA, parentB]
    })
    const second = createRevisionEnvelope({
      ...base,
      operation: 'merge',
      parentRevisionIds: [parentB, parentA]
    })
    expect(first.contentHash).toBe(second.contentHash)
    expect(first.revisionId).not.toBe(second.revisionId)
  })

  it('changes contentHash and revisionId on a whitespace-only edit', () => {
    const first = createRevisionEnvelope(base)
    const second = createRevisionEnvelope({ ...base, content: `${base.content} ` })
    expect(second.contentHash).not.toBe(first.contentHash)
    expect(second.revisionId).not.toBe(first.revisionId)
  })

  it('treats a rename as a new revision with unchanged content', () => {
    const first = createRevisionEnvelope({ ...base, operation: 'update' })
    const renamed = createRevisionEnvelope({
      ...base,
      operation: 'rename',
      path: '/docs/getting-started'
    })
    expect(renamed.contentHash).toBe(first.contentHash)
    expect(renamed.revisionId).not.toBe(first.revisionId)
  })

  it('distinguishes a tombstone from an ordinary empty revision', () => {
    const tombstone = createRevisionEnvelope({ ...base, operation: 'delete', content: '' })
    const empty = createRevisionEnvelope({ ...base, operation: 'update', content: '' })
    expect(tombstone.contentHash).toBe(empty.contentHash)
    expect(tombstone.revisionId).not.toBe(empty.revisionId)
  })

  it('does not include the chunk budget in the revision identity', () => {
    const revision = createRevisionEnvelope({
      ...base,
      content: 'paragraph. '.repeat(2_000)
    })
    const small = chunkRevision(revision, 1_024)
    const large = chunkRevision(revision, 8_192)
    expect(small.length).toBeGreaterThan(large.length)
    expect(small.map((chunk) => chunk.text).join('')).toBe(revision.content)
    expect(computeRevisionId(revision)).toBe(revision.revisionId)
  })

  it('rejects malformed identifiers and missing fields', () => {
    expect(
      revisionEnvelopeSchema.safeParse({ ...base, revisionId: 'sha256:short' }).success
    ).toBe(false)
    expect(
      revisionEnvelopeSchema.safeParse({ ...base, pageId: 'not-a-urn' }).success
    ).toBe(false)
    expect(
      revisionEnvelopeSchema.safeParse({ ...base, schemaVersion: 3 }).success
    ).toBe(false)
  })
})
