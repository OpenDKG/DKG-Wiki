import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { openStore, type RevisionRow, type WorkspaceRow } from '../../src/storage/store.js'

const directories: string[] = []

function dataDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'wikijs-dkg-store-'))
  directories.push(directory)
  return join(directory, 'data')
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const workspace: WorkspaceRow = {
  workspace_id: 'urn:uuid:33333333-3333-4333-8333-333333333333',
  site_id: '0f8fad5b-d9cb-469f-a165-70867728950e',
  context_graph_id: 'docs',
  namespaces_json: '["/docs"]',
  role: 'primary',
  created_at: '2026-11-21T10:00:00.000Z'
}

const revision = (id: string): RevisionRow => ({
  revision_id: `sha256:${id.padEnd(64, '0')}`,
  global_page_id: 'urn:uuid:11111111-1111-4111-8111-111111111111',
  parents_json: '[]',
  author_identity: 'did:dkg:agent:0xabc',
  origin_workspace_id: workspace.workspace_id,
  schema_version: 1,
  path: '/docs/guide',
  locale: 'en',
  title: 'Guide',
  deleted: 0,
  content_hash: `sha256:${'c'.repeat(64)}`,
  body: Buffer.from('body'),
  chunk_hashes_json: '[]',
  ka_name: null,
  acceptance: 'accepted',
  received_at: '2026-11-21T10:01:00.000Z',
  applied_at: null
})

describe('sqlite store', () => {
  it('creates the full schema in an owner-only data directory', () => {
    const directory = dataDir()
    const store = openStore({ dataDir: directory })
    const tables = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => (row as { name: string }).name)
      .filter((name) => name !== 'sqlite_sequence')

    expect(tables).toEqual([
      'audit_log',
      'dkg_job',
      'outbox',
      'page_state',
      'peer_ack',
      'peer_message',
      'revisions',
      'schema_meta',
      'sync_cursor',
      'webhook_delivery',
      'workspace'
    ])
    expect(statSync(directory).mode & 0o777).toBe(0o700)
    expect(statSync(store.dbPath).mode & 0o777).toBe(0o600)
    expect(store.integrityCheck()).toBe('ok')
    store.close()
    store.close()
  })

  it('is idempotent for revisions and outbox rows', () => {
    const store = openStore({ dataDir: dataDir() })
    const row = revision('1')
    expect(store.appendRevision(row)).toBe(true)
    expect(store.appendRevision(row)).toBe(false)
    expect(store.getRevision(row.revision_id)?.title).toBe('Guide')

    const outbox = {
      id: 'out-1',
      idempotency_key: 'key-1',
      context_graph_id: 'docs',
      global_page_id: row.global_page_id,
      kind: 'revision',
      payload_json: '{}',
      state: 'pending',
      attempts: 0,
      next_attempt_at: null,
      recovery_job_id: null,
      last_error: null,
      created_at: '2026-11-21T10:00:00.000Z',
      updated_at: '2026-11-21T10:00:00.000Z'
    }
    expect(store.enqueueOutbox(outbox)).toBe(true)
    expect(store.enqueueOutbox({ ...outbox, id: 'out-2' })).toBe(false)
    expect(store.getOutboxByKey('key-1')?.id).toBe('out-1')
    store.close()
  })

  it('keeps revision bodies append-only but allows only forward acceptance moves', () => {
    const store = openStore({ dataDir: dataDir() })
    const row = { ...revision('2'), acceptance: 'proposed' as const }
    store.appendRevision(row)

    expect(() =>
      store.db
        .prepare('UPDATE revisions SET body = ? WHERE revision_id = ?')
        .run(Buffer.from('tampered'), row.revision_id)
    ).toThrow(/append-only/)

    store.setAcceptance(row.revision_id, 'accepted')
    expect(store.getRevision(row.revision_id)?.acceptance).toBe('accepted')
    expect(() => store.setAcceptance(row.revision_id, 'proposed')).toThrow(/append-only/)
    expect(() => store.setAcceptance(row.revision_id, 'superseded')).toThrow(/append-only/)
    expect(() =>
      store.db.prepare('DELETE FROM revisions WHERE revision_id = ?').run(row.revision_id)
    ).toThrow(/append-only/)
    store.close()
  })

  it('round-trips compressed revision bodies and tombstones', () => {
    const store = openStore({ dataDir: dataDir() })
    const body = Buffer.from('compress me '.repeat(10_000))
    const row = { ...revision('3'), body }
    store.appendRevision(row)

    const stored = store.db
      .prepare('SELECT body FROM revisions WHERE revision_id = ?')
      .get(row.revision_id) as { body: Buffer }
    expect(stored.body.length).toBeLessThan(body.length)
    expect(store.getRevision(row.revision_id)?.body?.equals(body)).toBe(true)

    const tombstone = { ...revision('4'), body: null, deleted: 1 }
    store.appendRevision(tombstone)
    expect(store.getRevision(tombstone.revision_id)?.body).toBeNull()
    store.close()
  })

  it('rolls back a failed transaction', () => {
    const store = openStore({ dataDir: dataDir() })
    expect(() =>
      store.transaction(() => {
        store.upsertWorkspace(workspace)
        throw new Error('boom')
      })
    ).toThrow(/boom/)
    expect(store.listWorkspaces()).toHaveLength(0)
    store.close()
  })

  it('stores page state by both global id and wiki page id', () => {
    const store = openStore({ dataDir: dataDir() })
    const row = {
      context_graph_id: 'docs',
      global_page_id: 'urn:uuid:11111111-1111-4111-8111-111111111111',
      wiki_site_id: workspace.site_id,
      wiki_page_id: '22222222-2222-4222-8222-222222222222',
      path: '/docs/guide',
      locale: 'en',
      is_private_flag: 0,
      accepted_head_ids_json: '[]',
      last_applied_rev_id: null,
      last_exported_rev_id: null,
      wiki_version_id: null,
      state: 'pending',
      last_error: null,
      updated_at: '2026-11-21T10:00:00.000Z'
    }
    store.upsertPageState(row)
    expect(store.getPageState('docs', row.global_page_id)?.path).toBe('/docs/guide')
    expect(
      store.getPageStateByWikiPage('docs', workspace.site_id, row.wiki_page_id)?.global_page_id
    ).toBe(row.global_page_id)

    store.setCursor('outbound:recent', '2026-11-21T10:00:00.000Z')
    expect(store.getCursor('outbound:recent')).toBe('2026-11-21T10:00:00.000Z')
    store.close()
  })

  it('stores audit entries with submission, KA and idempotency keys', () => {
    const store = openStore({ dataDir: dataDir() })
    store.writeAudit({
      ts: '2026-11-21T10:00:00.000Z',
      principal: 'bridge',
      action: 'capture',
      context_graph_id: 'docs',
      global_page_id: 'urn:uuid:11111111-1111-4111-8111-111111111111',
      revision_id: null,
      submission_id: '99999999-9999-4999-8999-999999999999',
      ka_name: 'wj-rev-abc',
      idempotency_key: 'key-1',
      outcome: 'blocked',
      error_code: 'CROSS_GRAPH_MOVE_BLOCKED'
    })
    expect(store.db.prepare('SELECT * FROM audit_log').get()).toMatchObject({
      target_context_graph_id: null,
      submission_id: '99999999-9999-4999-8999-999999999999',
      ka_name: 'wj-rev-abc',
      idempotency_key: 'key-1',
      error_code: 'CROSS_GRAPH_MOVE_BLOCKED'
    })
    store.close()
  })

  it('refuses an unknown schema version', () => {
    const directory = dataDir()
    const store = openStore({ dataDir: directory })
    store.close()

    const db = new Database(join(directory, 'wikijs-dkg.sqlite'))
    db.prepare('UPDATE schema_meta SET version = 99').run()
    db.close()

    expect(() => openStore({ dataDir: directory })).toThrow(/Unsupported store schema version/)
  })
})
