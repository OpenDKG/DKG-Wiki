import { buildRevisionParts, pageKeyFor, revisionShort } from '../../src/adapters/dkg/quads.js'
import { chunkRevision, createRevisionEnvelope, REVISION_SCHEMA_VERSION } from '../../src/domain/revisions/envelope.js'
import type { RevisionEnvelope } from '../../src/domain/revisions/envelope.js'
import type { Chunk } from '../../src/canonical/chunker.js'
import type { RevisionRow } from '../../src/storage/store.js'
import type { FakeDkgServer } from './fake-dkg.js'

export const foreignWorkspaceId = 'urn:uuid:66666666-6666-4666-8666-666666666666'
export const foreignAuthor = 'did:dkg:agent:0xf0e1d2c3b4a5968778695a4b3c2d1e0f1a2b3c4d'

export interface SeedRevisionInput {
  pageId: string
  content: string
  path?: string
  title?: string
  operation?: RevisionEnvelope['operation']
  parentRevisionIds?: string[]
  authorIdentity?: string
  workspaceId?: string
  createdAt?: string
  chunkBudgetBytes?: number
  maxKaBytes?: number
  contextGraphId?: string
}

export interface SeededRevision {
  revision: RevisionEnvelope
  chunks: Chunk[]
  names: string[]
}

/** A valid revision KA (or split parts) placed in the fake node's SWM. */
export function seedRevision(dkg: FakeDkgServer, input: SeedRevisionInput): SeededRevision {
  const revision = createRevisionEnvelope({
    schemaVersion: REVISION_SCHEMA_VERSION,
    workspaceId: input.workspaceId ?? foreignWorkspaceId,
    contextGraphId: input.contextGraphId ?? 'docs',
    pageId: input.pageId,
    parentRevisionIds: input.parentRevisionIds ?? [],
    operation: input.operation ?? 'update',
    path: input.path ?? '/docs/remote',
    locale: 'en',
    title: input.title ?? 'Remote',
    description: '',
    format: 'markdown',
    content: input.content,
    authorIdentity: input.authorIdentity ?? foreignAuthor,
    authorType: 'agent',
    originNodeIdentity: '12D3KooWRemote',
    createdAt: input.createdAt ?? new Date().toISOString(),
    tags: [],
    links: [],
    sources: [],
    policyVersion: 1
  })
  const chunks = chunkRevision(revision, input.chunkBudgetBytes ?? 48 * 1024)
  const pageKey = pageKeyFor(revision.pageId)
  const parts = buildRevisionParts({
    revision,
    pageKey,
    revShort: revisionShort(revision.revisionId),
    chunks,
    ...(input.maxKaBytes === undefined ? {} : { maxKaBytes: input.maxKaBytes })
  })
  for (const part of parts) {
    dkg.state.kas.set(part.name, {
      name: part.name,
      contextGraphId: input.contextGraphId ?? 'docs',
      state: 'swm-shared',
      quads: part.quads
    })
  }
  return { revision, chunks, names: parts.map((part) => part.name) }
}

/** Local `revisions` row for a revision this workspace already holds. */
export function localRevisionRow(
  revision: RevisionEnvelope,
  chunks: Chunk[],
  acceptance: RevisionRow['acceptance'] = 'accepted'
): RevisionRow {
  return {
    revision_id: revision.revisionId,
    global_page_id: revision.pageId,
    parents_json: JSON.stringify(revision.parentRevisionIds),
    author_identity: revision.authorIdentity,
    origin_workspace_id: revision.workspaceId,
    schema_version: revision.schemaVersion,
    path: revision.path,
    locale: revision.locale,
    title: revision.title,
    operation: revision.operation,
    deleted: revision.operation === 'delete' ? 1 : 0,
    content_hash: revision.contentHash,
    body: revision.operation === 'delete' ? null : Buffer.from(revision.content, 'utf8'),
    chunk_hashes_json: JSON.stringify(chunks.map((chunk) => chunk.sha256)),
    ka_name: null,
    acceptance,
    received_at: revision.createdAt,
    applied_at: null
  }
}
