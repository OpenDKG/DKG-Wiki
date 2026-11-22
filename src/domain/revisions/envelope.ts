import { z } from 'zod'
import { canonicalJson } from '../../canonical/jcs.js'
import { chunkMarkdown, sha256Hex, type Chunk } from '../../canonical/chunker.js'
import { URN_UUID_PATTERN } from '../../config/index.js'

/** DATA_MODEL §1/§2 pin the revision document and RDF envelope at schema version 2. */
export const REVISION_SCHEMA_VERSION = 2
export const REVISION_ID_PATTERN = /^sha256:[0-9a-f]{64}$/
const urnUuid = z.string().regex(URN_UUID_PATTERN, 'must be a urn:uuid value')
const digest = z.string().regex(REVISION_ID_PATTERN, 'must be a sha256 digest')

export const revisionOperationSchema = z.enum([
  'create',
  'update',
  'rename',
  'delete',
  'restore',
  'merge'
])

export const revisionEnvelopeSchema = z.object({
  schemaVersion: z.literal(REVISION_SCHEMA_VERSION),
  workspaceId: urnUuid,
  contextGraphId: z.string().min(1),
  pageId: urnUuid,
  revisionId: digest,
  parentRevisionIds: z.array(digest),
  operation: revisionOperationSchema,
  path: z.string().regex(/^\//, 'must be an absolute wiki path'),
  locale: z.string().min(2),
  title: z.string(),
  description: z.string(),
  format: z.literal('markdown'),
  contentHash: digest,
  content: z.string(),
  authorIdentity: z.string().min(1),
  authorType: z.enum(['human', 'agent', 'service']),
  originNodeIdentity: z.string().min(1),
  createdAt: z.iso.datetime(),
  tags: z.array(z.string()),
  links: z.array(z.string()),
  sources: z.array(z.string()),
  policyVersion: z.number().int().nonnegative()
})

export type RevisionEnvelope = z.infer<typeof revisionEnvelopeSchema>
export type RevisionOperation = z.infer<typeof revisionOperationSchema>

/** Everything a revision says except how it was transported or when it was seen. */
export interface RevisionIdentityDocument {
  schemaVersion: number
  pageId: string
  parentRevisionIds: string[]
  authorIdentity: string
  path: string
  locale: string
  title: string
  contentHash: string
  deleted: boolean
}

export type RevisionDraft = Omit<RevisionEnvelope, 'revisionId' | 'contentHash'>

export function computeContentHash(content: string): string {
  return `sha256:${sha256Hex(content)}`
}

export function revisionIdentityDocument(
  revision: Pick<
    RevisionEnvelope,
    | 'schemaVersion'
    | 'pageId'
    | 'parentRevisionIds'
    | 'authorIdentity'
    | 'path'
    | 'locale'
    | 'title'
    | 'contentHash'
    | 'operation'
  >
): RevisionIdentityDocument {
  return {
    schemaVersion: revision.schemaVersion,
    pageId: revision.pageId,
    parentRevisionIds: [...revision.parentRevisionIds],
    authorIdentity: revision.authorIdentity,
    path: revision.path,
    locale: revision.locale,
    title: revision.title,
    contentHash: revision.contentHash,
    deleted: revision.operation === 'delete'
  }
}

export function computeRevisionId(
  revision: Parameters<typeof revisionIdentityDocument>[0]
): string {
  return `sha256:${sha256Hex(canonicalJson(revisionIdentityDocument(revision)))}`
}

/**
 * Fill in the derived pair and validate the whole record. `createdAt`, tags,
 * links and the origin node are deliberately outside `revisionId`: retries and
 * re-chunking must not mint a new identity.
 */
export function createRevisionEnvelope(draft: RevisionDraft): RevisionEnvelope {
  const contentHash = computeContentHash(draft.content)
  const revisionId = computeRevisionId({ ...draft, contentHash })
  return revisionEnvelopeSchema.parse({ ...draft, contentHash, revisionId })
}

export function chunkRevision(revision: RevisionEnvelope, budgetBytes: number): Chunk[] {
  const chunks = chunkMarkdown(revision.content, budgetBytes)
  if (chunks.map((chunk) => chunk.text).join('') !== revision.content) {
    throw new Error('chunker did not round-trip revision content')
  }
  return chunks
}
