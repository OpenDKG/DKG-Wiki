// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest'
import { sha256Hex } from '@opendkg/core'
import {
  createDocumentStore,
  createFederationStore,
  createIdentityStore,
  createMemoryStore,
  createNodeStore,
  createNoteStore,
  dumpDatabase,
  migrate,
  openPgDatabase,
  openSqliteDatabase,
  normalizeRowForDialect,
  PGVECTOR_DIMS,
  restoreDatabase,
  type DbHandle,
  type Dump
} from '../src/index.js'
import { wipeDatabase } from './fixtures.js'

describe('cross-dialect export and restore (#47)', () => {
  it('normalizes JSON, boolean, and Date columns for sqlite and postgres', () => {
    const createdAt = new Date('2026-11-24T12:00:00.000Z')

    const forSqlite = normalizeRowForDialect(
      {
        id: 'n1',
        created_at: createdAt,
        capabilities_json: ['task.claim'],
        meta_json: { tags: ['alpha'] },
        snapshot: { title: 'Doc' },
        diff: null,
        meta: { pinOrder: 1 },
        verified: true,
        is_pinned: false
      },
      'sqlite'
    )

    expect(forSqlite).toEqual({
      id: 'n1',
      created_at: '2026-11-24T12:00:00.000Z',
      capabilities_json: '["task.claim"]',
      meta_json: '{"tags":["alpha"]}',
      snapshot: '{"title":"Doc"}',
      diff: null,
      meta: '{"pinOrder":1}',
      verified: 1,
      is_pinned: 0
    })

    const forPostgres = normalizeRowForDialect(
      {
        id: 'n1',
        created_at: '2026-11-24T12:00:00.000Z',
        capabilities_json: '["task.claim"]',
        meta_json: '{"tags":["alpha"]}',
        snapshot: '{"title":"Doc"}',
        diff: null,
        meta: '{"pinOrder":1}',
        verified: 1,
        is_pinned: 0
      },
      'postgres'
    )

    expect(forPostgres).toEqual({
      id: 'n1',
      created_at: '2026-11-24T12:00:00.000Z',
      capabilities_json: ['task.claim'],
      meta_json: { tags: ['alpha'] },
      snapshot: { title: 'Doc' },
      diff: null,
      meta: { pinOrder: 1 },
      verified: true,
      is_pinned: false
    })
  })

  it('restores a postgres dump into SQLite and preserves JSON, booleans, and search', async () => {
    const now = new Date('2026-11-24T10:00:00.000Z')
    const pgDump: Dump = {
      format: 'opendkg-export/1',
      dialect: 'postgres',
      exportedAt: now.toISOString(),
      tables: {
        workspaces: [{ id: 'ws1', slug: 'acme', name: 'Acme', created_at: now }],
        principals: [
          {
            id: 'pr1',
            kind: 'human',
            display_name: 'Ada',
            owner_principal_id: null,
            capabilities_json: ['agent.register'],
            status: 'active',
            created_at: now
          }
        ],
        projects: [{ id: 'prj1', workspace_id: 'ws1', slug: 'core', name: 'Core', created_at: now }],
        modules: [{ id: 'mod1', project_id: 'prj1', slug: 'api', name: 'API', description: '', created_at: now }],
        nodes: [
          {
            id: 'node1',
            type: 'note',
            workspace_id: 'ws1',
            project_id: 'prj1',
            module_id: 'mod1',
            key: 'note/pg-1',
            title: 'Postgres Note',
            body: 'Cross dialect restore works',
            status: 'active',
            version: 1,
            created_by: 'pr1',
            updated_by: 'pr1',
            created_at: now,
            updated_at: now,
            deleted_at: null,
            dkg_ref: null,
            lease_owner: null,
            lease_expires_at: null,
            meta_json: { tags: ['pg', 'migration'], pinned: true }
          }
        ],
        node_revisions: [
          {
            id: 'rev1',
            node_id: 'node1',
            version: 1,
            snapshot_json: { title: 'Postgres Note', body: 'Cross dialect restore works' },
            diff_json: null,
            author_principal_id: 'pr1',
            cause_node_id: null,
            created_at: now
          }
        ],
        peer_acks: [
          {
            id: 'ack1',
            revision_id: 'rev1',
            peer_id: 'peer1',
            content_hash: 'sha256:abc',
            signature: 'sig',
            received_at: now,
            verified: true
          }
        ],
        note_profiles: [
          {
            node_id: 'node1',
            workspace_id: 'ws1',
            is_pinned: true,
            pin_order: '00001',
            color_token: 'amber',
            verification_status: 'local_draft',
            source_type: 'manual',
            last_cited_at: null,
            structured_meta_json: { tags: ['pg'] },
            updated_at: now
          }
        ]
      }
    }

    const target = openSqliteDatabase(':memory:')
    await migrate(target)

    const result = await restoreDatabase(target, pgDump)
    expect(result.rows).toBe(8)

    const nodeStore = createNodeStore(target)
    const noteStore = createNoteStore(target)
    const memoryStore = createMemoryStore(target)
    const identityStore = createIdentityStore(target)

    const principal = await identityStore.getPrincipal('pr1')
    expect(principal?.capabilities).toEqual(['agent.register'])

    const node = await nodeStore.get('node1')
    expect(node?.meta).toEqual({ tags: ['pg', 'migration'], pinned: true })

    const hits = await nodeStore.search({ workspaceId: 'ws1', q: 'Cross' })
    expect(hits.map((item) => item.id)).toEqual(['node1'])

    const notes = await noteStore.queryNotes({ workspaceId: 'ws1', pinned: true })
    expect(notes).toHaveLength(1)
    expect(notes[0]!.structuredMeta).toEqual({ tags: ['pg'] })

    const acks = await memoryStore.listAcks('rev1')
    expect(acks).toHaveLength(1)
    expect(acks[0]!.verified).toBe(true)

    target.raw.close()
  })

  it('restores a SQLite dump into postgres using $1..$n parameters and parsed JSON/booleans', async () => {
    const source = openSqliteDatabase(':memory:')
    await migrate(source)
    const identity = createIdentityStore(source)
    const nodes = createNodeStore(source)
    const notes = createNoteStore(source)

    const ws = await identity.createWorkspace({ slug: 'acme', name: 'Acme' })
    const pr = await identity.createPrincipal({
      kind: 'human',
      displayName: 'Ada',
      capabilities: ['agent.register']
    })
    const prj = await identity.createProject({ workspaceId: ws.id, slug: 'core', name: 'Core' })
    const note = await nodes.create({
      type: 'note',
      workspaceId: ws.id,
      projectId: prj.id,
      key: 'note/1',
      title: 'SQLite Note',
      body: 'Hello PG',
      status: 'active',
      createdBy: pr.id,
      meta: { tags: ['sqlite'] }
    })
    await notes.upsertProfile({
      nodeId: note.id,
      workspaceId: ws.id,
      isPinned: true,
      pinOrder: 'a0',
      structuredMeta: { auto_tags: ['sqlite'] }
    })

    const dump = await dumpDatabase(source)
    source.raw.close()

    const queries: { sql: string; params?: unknown[] }[] = []
    const mockPgHandle = {
      dialect: 'postgres',
      pool: {
        async connect() {
          return {
            async query(sql: string, params?: unknown[]) {
              queries.push({ sql, params })
              return { rows: [] }
            },
            release() {}
          }
        }
      }
    } as unknown as DbHandle

    const restored = await restoreDatabase(mockPgHandle, dump)
    expect(restored.rows).toBeGreaterThan(0)
    expect(queries[0]!.sql).toBe('BEGIN')
    expect(queries[queries.length - 1]!.sql).toBe('COMMIT')

    const noteProfileInsert = queries.find((q) => q.sql.startsWith('INSERT INTO note_profiles'))
    expect(noteProfileInsert).toBeDefined()
    expect(noteProfileInsert!.sql).toContain('$3')
    expect(noteProfileInsert!.sql).toContain('::jsonb')
    expect(noteProfileInsert!.params).toContain(true)
    expect(noteProfileInsert!.params).toContain('{"auto_tags":["sqlite"]}')
  })

  it('round-trips federation tables with archive_resync boolean and JSON columns across dialects', async () => {
    const source = openSqliteDatabase(':memory:')
    await migrate(source)
    const identity = createIdentityStore(source)
    const nodes = createNodeStore(source)
    const fed = createFederationStore(source)

    const ws = await identity.createWorkspace({ slug: 'fed-exp', name: 'Fed Exp' })
    const pr = await identity.createPrincipal({ kind: 'human', displayName: 'Ada' })
    const prj = await identity.createProject({ workspaceId: ws.id, slug: 'core', name: 'Core' })
    const node = await nodes.create({
      type: 'page',
      workspaceId: ws.id,
      projectId: prj.id,
      key: 'fed/1',
      title: 'Fed Page',
      body: 'Body',
      status: 'active',
      createdBy: pr.id
    })

    await fed.savePeer({
      workspaceId: ws.id,
      peerId: 'peer-hub',
      publicKey: 'ed-pub',
      encryptionPublicKey: 'x-pub',
      relayUrl: 'https://hub.test',
      mode: 'hybrid'
    })
    await fed.enqueueBundle({
      workspaceId: ws.id,
      peerId: 'peer-hub',
      bundleId: 'bnd-1',
      bundleDigest: 'sha256:b1',
      kind: 'archive_resync',
      envelope: { envelopeVersion: 1, ciphertext: 'abc' },
      lamportClock: 2
    })
    await fed.recordConflict({
      workspaceId: ws.id,
      nodeId: node.id,
      localRevisionId: 'r1',
      remoteRevisionId: 'r2',
      winningRevisionId: 'r1',
      losingRevisionId: 'r2',
      localLamport: 2,
      remoteLamport: 2,
      localDigest: 'sha256:ff',
      remoteDigest: 'sha256:11',
      sourcePeerId: 'peer-hub',
      resolutionPolicy: 'sha256_tiebreak',
      losingSnapshot: { title: 'Old' }
    })
    await fed.recordBundle({
      workspaceId: ws.id,
      bundleId: 'bnd-1',
      bundleDigest: 'sha256:b1',
      direction: 'outbound',
      peerId: 'peer-hub',
      lamportClock: 2,
      itemCount: 1,
      archiveResync: true,
      summary: { resync: true }
    })

    const dump = await dumpDatabase(source)
    source.raw.close()

    const pgBundleRow = normalizeRowForDialect(dump.tables.federation_bundles![0]!, 'postgres')
    expect(pgBundleRow.archive_resync).toBe(true)
    expect(pgBundleRow.summary_json).toEqual({ resync: true })

    const target = openSqliteDatabase(':memory:')
    await migrate(target)
    await restoreDatabase(target, dump)
    const restoredFed = createFederationStore(target)
    expect((await restoredFed.listPeers(ws.id))[0]?.peerId).toBe('peer-hub')
    expect((await restoredFed.listQueue(ws.id))[0]?.envelope).toEqual({ envelopeVersion: 1, ciphertext: 'abc' })
    expect((await restoredFed.listConflicts(ws.id))[0]?.losingSnapshot).toEqual({ title: 'Old' })
    expect((await restoredFed.listBundles(ws.id))[0]?.archiveResync).toBe(true)
    target.raw.close()
  })

  it('strips pgvector embedding_vec on PG dump and backfills embedding_vec on PG restore when column exists (#109)', async () => {
    const mockDumpHandle = {
      dialect: 'postgres',
      pool: {
        async query(sql: string) {
          if (sql === 'SELECT * FROM document_chunks') {
            return {
              rows: [
                {
                  id: 'chk-1',
                  document_id: 'doc-1',
                  version_number: 1,
                  workspace_id: 'ws-1',
                  module_id: 'mod-1',
                  chunk_index: 0,
                  heading_path: 'Intro',
                  content: 'Hello pgvector',
                  content_hash: 'h1',
                  embedding_json: [1, 0],
                  embedding_vec: '[1,0]',
                  created_at: '2026-11-25T00:00:00.000Z'
                }
              ]
            }
          }
          return { rows: [] }
        }
      }
    } as unknown as DbHandle

    const dump = await dumpDatabase(mockDumpHandle)
    expect(dump.tables.document_chunks).toHaveLength(1)
    expect(dump.tables.document_chunks![0]).not.toHaveProperty('embedding_vec')

    const queries: Array<{ sql: string; params?: unknown[] }> = []
    const mockRestoreHandle = {
      dialect: 'postgres',
      pool: {
        async connect() {
          return {
            async query(sql: string, params?: unknown[]) {
              queries.push({ sql, params })
              if (sql.includes('information_schema.columns') && sql.includes('embedding_vec')) {
                return { rows: [{ present: 1 }] }
              }
              return { rows: [] }
            },
            release() {}
          }
        }
      }
    } as unknown as DbHandle

    await restoreDatabase(mockRestoreHandle, dump)
    const backfillQuery = queries.find((q) => q.sql.startsWith('UPDATE document_chunks'))
    expect(backfillQuery).toBeDefined()
    expect(backfillQuery!.sql).toContain('SET embedding_vec = embedding_json::text::vector')
  })

  it('rejects untrusted or injected column identifiers during SQLite restore', async () => {
    const db = openSqliteDatabase(':memory:')
    await migrate(db)
    const maliciousDump = {
      format: 'opendkg-export/1' as const,
      dialect: 'sqlite' as const,
      exportedAt: new Date().toISOString(),
      tables: {
        workspaces: [
          {
            id: 'ws-1',
            'slug) VALUES (1); DROP TABLE workspaces; --': 'pwn'
          }
        ]
      }
    }
    await expect(restoreDatabase(db, maliciousDump)).rejects.toThrow('invalid or disallowed column')
    db.raw.close()
  })
})

const pgUrl = process.env.TEST_POSTGRES_URL
if (pgUrl) {
  describe('postgres export/restore parity (#109)', () => {
    it('round-trips SQLite <-> PostgreSQL with documents, chunks, search, notes, and federation rows', async () => {
      const source = openSqliteDatabase(':memory:')
      await migrate(source)
      const identity = createIdentityStore(source)
      const nodes = createNodeStore(source)
      const notes = createNoteStore(source)
      const docs = createDocumentStore(source)

      const ws = await identity.createWorkspace({ slug: 'pg-parity', name: 'PG Parity' })
      const pr = await identity.createPrincipal({ kind: 'human', displayName: 'Ada' })
      const prj = await identity.createProject({ workspaceId: ws.id, slug: 'core', name: 'Core' })
      const mod = await identity.createModule({ projectId: prj.id, slug: 'api', name: 'API' })

      const page = await nodes.create({
        type: 'page',
        workspaceId: ws.id,
        projectId: prj.id,
        moduleId: mod.id,
        key: 'page/parity',
        title: 'Parity Architecture',
        body: 'Live postgres round trip verification',
        status: 'published',
        createdBy: pr.id,
        meta: { tags: ['parity'] }
      })
      await notes.upsertProfile({
        nodeId: page.id,
        workspaceId: ws.id,
        isPinned: true,
        pinOrder: 'a1',
        structuredMeta: { auto_tags: ['parity'] }
      })

      const vec = new Array<number>(PGVECTOR_DIMS).fill(0)
      vec[9] = 1
      const doc = await docs.createDocument({
        workspaceId: ws.id,
        projectId: prj.id,
        moduleId: mod.id,
        folderPath: '/parity',
        filename: 'pgvector-spec.pdf',
        title: 'PGVector Parity Spec',
        mimeType: 'application/pdf',
        objectKey: 'blobs/99/9999999999999999999999999999999999999999999999999999999999999999',
        sha256: '9999999999999999999999999999999999999999999999999999999999999999',
        byteSize: 256,
        extractedText: 'Vector index parity chunk text',
        extractionStatus: 'indexed',
        createdBy: pr.id
      })
      await docs.replaceChunks({
        documentId: doc.document.id,
        versionNumber: 1,
        workspaceId: ws.id,
        moduleId: mod.id,
        chunks: [
          {
            chunkIndex: 0,
            headingPath: 'Vectors',
            content: 'Vector index parity chunk text',
            contentHash: sha256Hex('Vector index parity chunk text'),
            embedding: vec
          }
        ]
      })

      const sqliteDump = await dumpDatabase(source)
      source.raw.close()

      const pg = openPgDatabase(pgUrl)
      try {
        await migrate(pg)
        await wipeDatabase(pg)

        const pgImported = await restoreDatabase(pg, sqliteDump)
        expect(pgImported.rows).toBeGreaterThan(0)

        const pgNodes = createNodeStore(pg)
        const pgDocs = createDocumentStore(pg)
        expect((await pgNodes.search({ workspaceId: ws.id, q: 'Parity' })).map((n) => n.id)).toEqual([page.id])
        expect(
          (
            await pgDocs.searchChunks({
              workspaceId: ws.id,
              q: 'Vector index',
              queryEmbedding: vec,
              mode: 'fts'
            })
          ).map((h) => h.documentId)
        ).toEqual([doc.document.id])
        expect(
          (
            await pgDocs.searchChunks({
              workspaceId: ws.id,
              q: 'unrelated',
              queryEmbedding: vec,
              mode: 'semantic'
            })
          ).map((h) => h.documentId)
        ).toEqual([doc.document.id])

        const pgDump = await dumpDatabase(pg)
        expect(pgDump.tables.document_chunks![0]).not.toHaveProperty('embedding_vec')

        const sqliteTarget = openSqliteDatabase(':memory:')
        await migrate(sqliteTarget)
        const sqliteImported = await restoreDatabase(sqliteTarget, pgDump)
        expect(sqliteImported.rows).toBe(pgImported.rows)

        const restoredDocs = createDocumentStore(sqliteTarget)
        expect(
          (
            await restoredDocs.searchChunks({
              workspaceId: ws.id,
              q: 'Vector index',
              queryEmbedding: vec,
              mode: 'hybrid'
            })
          ).map((h) => h.documentId)
        ).toEqual([doc.document.id])
        sqliteTarget.raw.close()
      } finally {
        await pg.pool.end()
      }
    })
  })
} else {
  describe('postgres export/restore parity (#109)', () => {
    it.skip('runs when TEST_POSTGRES_URL is set', () => {})
  })
}
