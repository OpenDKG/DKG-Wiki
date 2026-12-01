// SPDX-License-Identifier: GPL-3.0-or-later
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { sha256Hex } from '@opendkg/core'
import {
  createDocumentStore,
  createIdentityStore,
  dumpDatabase,
  formatPgVector,
  migrate,
  openSqliteDatabase,
  PGVECTOR_DIMS,
  restoreDatabase,
  type DbHandle,
  type DocumentStore
} from '../src/index.js'
import { pgFixture, sqliteFixture, type Fixture } from './fixtures.js'

function simpleVec(seed: number): number[] {
  const vec = new Array<number>(PGVECTOR_DIMS).fill(0)
  vec[seed % PGVECTOR_DIMS] = 1
  return vec
}

function documentStoreSuite(name: string, make: () => Promise<Fixture>): void {
  describe(name, () => {
    let fixture: Fixture
    let docStore: DocumentStore

    beforeAll(async () => {
      fixture = await make()
      docStore = createDocumentStore(fixture.handle)
    })

    afterAll(async () => {
      await fixture.close()
    })

    beforeEach(async () => {
      await fixture.reset()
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

      // Dump and restore into a fresh SQLite database
      const dump = await dumpDatabase(fixture.handle)
      expect(dump.tables.documents).toHaveLength(1)
      expect(dump.tables.document_versions).toHaveLength(1)
      expect(dump.tables.document_chunks).toHaveLength(1)
      expect(dump.tables.document_extractions).toHaveLength(1)
      expect(dump.tables.document_chunks![0]).not.toHaveProperty('embedding_vec')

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

    it('searches semantic chunks beyond 500 rows via bounded keyset scanning (#109)', async () => {
      const scope = fixture.scope()
      const doc = await docStore.createDocument({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        moduleId: scope.moduleId,
        folderPath: '/large',
        filename: 'large-manual.md',
        title: 'Large Manual',
        mimeType: 'text/markdown',
        objectKey: 'blobs/ee/eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
        sha256: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
        byteSize: 4096,
        extractedText: 'Large manual',
        extractionStatus: 'indexed',
        createdBy: scope.principalId
      })

      const chunks = Array.from({ length: 560 }, (_, idx) => {
        const content = idx === 555 ? 'Needle chunk beyond five hundred entries' : `Filler section number ${idx}`
        return {
          chunkIndex: idx,
          headingPath: `Section ${idx}`,
          content,
          contentHash: sha256Hex(content),
          embedding: idx === 555 ? simpleVec(42) : simpleVec(0)
        }
      })

      await docStore.replaceChunks({
        documentId: doc.document.id,
        versionNumber: 1,
        workspaceId: scope.workspaceId,
        moduleId: scope.moduleId,
        chunks
      })

      const hits = await docStore.searchChunks({
        workspaceId: scope.workspaceId,
        q: 'completely unrelated query',
        queryEmbedding: simpleVec(42),
        mode: 'semantic',
        limit: 5
      })

      expect(hits).toHaveLength(1)
      expect(hits[0]!.chunkIndex).toBe(555)
      expect(hits[0]!.content).toBe('Needle chunk beyond five hundred entries')
      expect(hits[0]!.semanticScore).toBe(1)
    })
  })
}

documentStoreSuite('sqlite document store (#50, #109)', sqliteFixture)

const pgUrl = process.env.TEST_POSTGRES_URL
if (pgUrl) {
  documentStoreSuite('postgres document store (#50, #109)', () => pgFixture(pgUrl))
} else {
  describe('postgres document store (#50, #109)', () => {
    it.skip('runs when TEST_POSTGRES_URL is set', () => {})
  })
}

describe('pgvector ANN query & write helpers (#109)', () => {
  it('validates fixed-length vectors with formatPgVector', () => {
    const vec = simpleVec(3)
    vec[0] = -0
    const literal = formatPgVector(vec)
    expect(literal).toBeTypeOf('string')
    expect(literal!.startsWith('[0,')).toBe(true)
    expect(formatPgVector([1, 2, 3])).toBeNull()
    const bad = simpleVec(0)
    bad[10] = Number.NaN
    expect(formatPgVector(bad)).toBeNull()
  })

  it('writes embedding_vec and queries pgvector cosine distance when embedding_vec column exists', async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = []
    const targetVec = simpleVec(7)

    const queryFn = async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params })
      if (sql.includes('information_schema.columns') && sql.includes('embedding_vec')) {
        return { rows: [{ present: 1 }] }
      }
      if (sql.includes('c.embedding_vec <=>') && sql.includes('ORDER BY c.embedding_vec <=>')) {
        return {
          rows: [
            {
              id: 'chunk-vec-1',
              document_id: 'doc-1',
              version_number: 1,
              workspace_id: 'ws-1',
              module_id: 'mod-1',
              chunk_index: 0,
              heading_path: 'Vector Heading',
              content: 'Indexed vector content',
              content_hash: 'hash-1',
              embedding_json: targetVec,
              created_at: '2026-11-25T00:00:00.000Z',
              document_title: 'Vector Doc',
              document_filename: 'vector.pdf',
              folder_path: '/',
              mime_type: 'application/pdf'
            }
          ]
        }
      }
      return { rows: [] }
    }

    const mockPgHandle = {
      dialect: 'postgres',
      pool: {
        query: queryFn,
        async connect() {
          return {
            query: queryFn,
            release() {}
          }
        }
      }
    } as unknown as DbHandle

    const store = createDocumentStore(mockPgHandle)
    await store.replaceChunks({
      documentId: 'doc-1',
      versionNumber: 1,
      workspaceId: 'ws-1',
      moduleId: 'mod-1',
      chunks: [
        {
          chunkIndex: 0,
          headingPath: 'Vector Heading',
          content: 'Indexed vector content',
          contentHash: 'hash-1',
          embedding: targetVec
        }
      ]
    })

    const insertChunkQuery = queries.find((q) => q.sql.startsWith('INSERT INTO document_chunks'))
    expect(insertChunkQuery).toBeDefined()
    expect(insertChunkQuery!.sql).toContain('embedding_vec')
    expect(insertChunkQuery!.sql).toContain('$11::vector')
    expect(insertChunkQuery!.params).toContain(formatPgVector(targetVec))

    const hits = await store.searchChunks({
      workspaceId: 'ws-1',
      q: 'unrelated query',
      queryEmbedding: targetVec,
      mode: 'semantic',
      limit: 10
    })

    expect(hits.map((h) => h.chunkId)).toEqual(['chunk-vec-1'])
    expect(hits[0]!.semanticScore).toBe(1)

    const annQuery = queries.find((q) => q.sql.includes('ORDER BY c.embedding_vec <=>'))
    expect(annQuery).toBeDefined()
    expect(annQuery!.params).toContain(formatPgVector(targetVec))
    expect(queries.some((q) => q.sql.includes('c.embedding_vec IS NULL'))).toBe(true)
  })
})
