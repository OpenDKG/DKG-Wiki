import { describe, expect, it } from 'vitest'
import {
  createIdentityStore,
  createMemoryStore,
  createNodeStore,
  createNoteStore,
  dumpDatabase,
  migrate,
  normalizeRowForDialect,
  openSqliteDatabase,
  restoreDatabase,
  type DbHandle,
  type Dump
} from '../src/index.js'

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
})
