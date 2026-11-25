import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { sha256Hex } from '@opendkg/core'
import {
  createDocumentStore,
  createIdentityStore,
  dumpDatabase,
  migrate,
  openSqliteDatabase,
  restoreDatabase,
  type DocumentStore
} from '../src/index.js'
import { sqliteFixture, type Fixture } from './fixtures.js'

function simpleVec(seed: number): number[] {
  const vec = new Array<number>(64).fill(0)
  vec[seed % 64] = 1
  return vec
}

describe('DocumentStore (#50)', () => {
  let fixture: Fixture
  let docStore: DocumentStore

  beforeEach(async () => {
    fixture = await sqliteFixture()
    docStore = createDocumentStore(fixture.handle)
  })

  afterEach(async () => {
    await fixture.close()
  })

  it('creates documents, versions, folders, and strictly filters searchChunks by allowedModuleIds in SQL', async () => {
    const scope = fixture.scope()
    const identity = createIdentityStore(fixture.handle)
    const modB = await identity.createModule({ projectId: scope.projectId, slug: 'billing', name: 'Billing' })

    const docA = await docStore.createDocument({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      moduleId: scope.moduleId,
      folderPath: '/specs/auth',
      filename: 'auth-flow.md',
      title: 'Auth Flow Spec',
      mimeType: 'text/markdown',
      objectKey: 'blobs/aa/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      sha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      byteSize: 120,
      extractedText: 'Zero privilege escalation token policy',
      preview: { kind: 'markdown', text: 'Zero privilege escalation token policy' },
      extractionStatus: 'indexed',
      createdBy: scope.principalId
    })

    const docB = await docStore.createDocument({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      moduleId: modB.id,
      folderPath: '/finance',
      filename: 'secret-billing.md',
      title: 'Billing Secret',
      mimeType: 'text/markdown',
      objectKey: 'blobs/bb/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      sha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      byteSize: 140,
      extractedText: 'Confidential token billing secret policy',
      preview: { kind: 'markdown', text: 'Confidential token billing secret policy' },
      extractionStatus: 'indexed',
      createdBy: scope.principalId
    })

    await docStore.replaceChunks({
      documentId: docA.document.id,
      versionNumber: 1,
      workspaceId: scope.workspaceId,
      moduleId: scope.moduleId,
      chunks: [
        {
          chunkIndex: 0,
          headingPath: 'Auth',
          content: 'Zero privilege escalation token policy',
          contentHash: sha256Hex('Zero privilege escalation token policy'),
          embedding: simpleVec(1)
        }
      ]
    })

    await docStore.replaceChunks({
      documentId: docB.document.id,
      versionNumber: 1,
      workspaceId: scope.workspaceId,
      moduleId: modB.id,
      chunks: [
        {
          chunkIndex: 0,
          headingPath: 'Billing',
          content: 'Confidential token billing secret policy',
          contentHash: sha256Hex('Confidential token billing secret policy'),
          embedding: simpleVec(1)
        }
      ]
    })

    // Only modA allowed -> zero leak from modB in both FTS and semantic modes
    const ftsScoped = await docStore.searchChunks({
      workspaceId: scope.workspaceId,
      allowedModuleIds: [scope.moduleId],
      q: 'token policy',
      queryEmbedding: simpleVec(1),
      mode: 'fts'
    })
    expect(ftsScoped.map((h) => h.documentId)).toEqual([docA.document.id])

    const semanticScoped = await docStore.searchChunks({
      workspaceId: scope.workspaceId,
      allowedModuleIds: [scope.moduleId],
      q: 'completely unrelated query',
      queryEmbedding: simpleVec(1),
      mode: 'semantic'
    })
    expect(semanticScoped.map((h) => h.documentId)).toEqual([docA.document.id])

    // Empty allowedModuleIds -> empty result
    expect(
      await docStore.searchChunks({
        workspaceId: scope.workspaceId,
        allowedModuleIds: [],
        q: 'token',
        queryEmbedding: simpleVec(1)
      })
    ).toEqual([])

    // Folders strictly scoped
    expect(await docStore.listFolders(scope.workspaceId, undefined, [scope.moduleId])).toEqual(['/specs/auth'])

    // Add v2 to docA and verify chunks & versions update
    const v2 = await docStore.addVersion({
      documentId: docA.document.id,
      objectKey: 'blobs/cc/cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      sha256: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      byteSize: 200,
      mimeType: 'text/markdown',
      extractedText: 'Updated v2 OAuth token rotation',
      preview: { kind: 'markdown', text: 'Updated v2 OAuth token rotation' },
      createdBy: scope.principalId
    })
    expect(v2?.document.currentVersion).toBe(2)
    expect((await docStore.listVersions(docA.document.id)).map((v) => v.versionNumber)).toEqual([2, 1])
  })

  it('stages extractions, enforces atomic approval, and supports dump/restore parity', async () => {
    const scope = fixture.scope()
    const created = await docStore.createDocument({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      moduleId: scope.moduleId,
      folderPath: '/notes',
      filename: 'spec.txt',
      title: 'Spec',
      mimeType: 'text/plain',
      objectKey: 'blobs/dd/dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
      sha256: 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
      byteSize: 32,
      extractedText: 'Spec body text',
      createdBy: scope.principalId
    })
    await docStore.replaceChunks({
      documentId: created.document.id,
      versionNumber: 1,
      workspaceId: scope.workspaceId,
      moduleId: scope.moduleId,
      chunks: [
        {
          chunkIndex: 0,
          headingPath: '',
          content: 'Spec body text',
          contentHash: sha256Hex('Spec body text'),
          embedding: simpleVec(2)
        }
      ]
    })

    const ext = await docStore.createExtraction({
      documentId: created.document.id,
      versionNumber: 1,
      workspaceId: scope.workspaceId,
      moduleId: scope.moduleId,
      proposedTitle: 'Spec',
      proposedBody: 'Spec body text',
      framedContent: '<untrusted_document_content trust="untrusted">\nSpec body text\n</untrusted_document_content>',
      createdBy: scope.principalId
    })
    expect(ext.status).toBe('pending')

    const approved = await docStore.decideExtraction({
      id: ext.id,
      status: 'approved',
      decidedBy: scope.principalId,
      decisionNote: 'Reviewed'
    })
    expect(approved?.status).toBe('approved')

    // Second decision fails atomically
    expect(
      await docStore.decideExtraction({
        id: ext.id,
        status: 'rejected',
        decidedBy: scope.principalId
      })
    ).toBeNull()

    // Dump and restore into a fresh database
    const dump = await dumpDatabase(fixture.handle)
    expect(dump.tables.documents).toHaveLength(1)
    expect(dump.tables.document_versions).toHaveLength(1)
    expect(dump.tables.document_chunks).toHaveLength(1)
    expect(dump.tables.document_extractions).toHaveLength(1)

    const target = openSqliteDatabase(':memory:')
    await migrate(target)
    await restoreDatabase(target, dump)
    const restoredDocs = createDocumentStore(target)
    const hits = await restoredDocs.searchChunks({
      workspaceId: scope.workspaceId,
      q: 'Spec',
      queryEmbedding: simpleVec(2)
    })
    expect(hits).toHaveLength(1)
    expect(hits[0]!.documentId).toBe(created.document.id)
    target.raw.close()
  })
})
