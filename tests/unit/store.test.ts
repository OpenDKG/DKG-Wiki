import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { REVISION_SCHEMA_VERSION } from '../../src/domain/revisions/envelope.js'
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
  schema_version: REVISION_SCHEMA_VERSION,
  path: '/docs/guide',
  locale: 'en',
  title: 'Guide',
  operation: 'create',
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
      'proposal_claim',
      'proposal_submission',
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

  it('drives the outbox state machine and commits exports atomically', () => {
    const store = openStore({ dataDir: dataDir() })
    const globalPageId = 'urn:uuid:11111111-1111-4111-8111-111111111111'
    const pageState = {
      context_graph_id: 'docs',
      global_page_id: globalPageId,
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
    store.upsertPageState(pageState)

    const outboxRow = (id: string, key: string, state = 'pending') => ({
      id,
      idempotency_key: key,
      context_graph_id: 'docs',
      global_page_id: globalPageId,
      kind: 'revision',
      payload_json: '{}',
      state,
      attempts: 0,
      next_attempt_at: null,
      recovery_job_id: null,
      last_error: null,
      created_at: '2026-11-21T10:00:00.000Z',
      updated_at: '2026-11-21T10:00:00.000Z'
    })
    store.enqueueOutbox(outboxRow('out-1', 'key-1'))
    store.enqueueOutbox(outboxRow('out-2', 'key-2'))
    store.enqueueOutbox({
      ...outboxRow('out-3', 'key-3'),
      next_attempt_at: '2026-11-21T11:00:00.000Z'
    })

    const claimed = store.claimOutboxBatch(2, '2026-11-21T10:01:00.000Z')
    expect(claimed.map((row) => row.id)).toEqual(['out-1', 'out-2'])
    expect(claimed[0]!.attempts).toBe(1)
    expect(claimed.every((row) => row.state === 'inflight')).toBe(true)
    expect(store.claimOutboxBatch(2, '2026-11-21T10:01:00.000Z')).toHaveLength(0)

    store.updateOutbox('out-1', {
      state: 'awaiting_recovery',
      recovery_job_id: 'job-1',
      updated_at: '2026-11-21T10:02:00.000Z'
    })
    expect(store.recoverInflightOutbox('2026-11-21T10:03:00.000Z')).toBe(1)
    expect(store.getOutboxByKey('key-2')?.state).toBe('pending')
    expect(store.listAwaitingRecoveryOutbox().map((row) => row.id)).toEqual(['out-1'])
    expect(store.countOutboxByState()).toMatchObject({ pending: 2, awaiting_recovery: 1 })

    store.upsertDkgJob({
      job_id: 'job-1',
      kind: 'swm-share',
      ka_name: 'wj-rev-1',
      state: 'running',
      last_seen_at: '2026-11-21T10:03:00.000Z'
    })
    store.upsertDkgJob({
      job_id: 'job-1',
      kind: 'swm-share',
      ka_name: 'wj-rev-1',
      state: 'succeeded',
      last_seen_at: '2026-11-21T10:04:00.000Z'
    })
    expect(store.getDkgJob('job-1')?.state).toBe('succeeded')

    const row = revision('5')
    store.recordRevisionExport({
      revision: { ...row, global_page_id: globalPageId },
      kaName: 'wj-rev-test',
      pageState: {
        ...pageState,
        last_exported_rev_id: row.revision_id,
        accepted_head_ids_json: JSON.stringify([row.revision_id]),
        state: 'synced',
        updated_at: '2026-11-21T10:05:00.000Z'
      },
      outboxId: 'out-1',
      updatedAt: '2026-11-21T10:05:00.000Z'
    })
    expect(store.getOutboxByKey('key-1')?.state).toBe('done')
    expect(store.getPageState('docs', globalPageId)?.last_exported_rev_id).toBe(row.revision_id)
    expect(store.hasKaName('wj-rev-test')).toBe(true)
    expect(store.findRevisionByKaName('wj-rev-test')?.revision_id).toBe(row.revision_id)
    expect(store.listRevisionsByPage(globalPageId)).toHaveLength(1)

    const delivery = {
      id: 'delivery-1',
      received_at: '2026-11-21T10:06:00.000Z',
      event: 'page:edit',
      site_id: workspace.site_id,
      page_id: '22222222-2222-4222-8222-222222222222',
      remote_addr: '127.0.0.1',
      accepted: 1
    }
    expect(store.recordWebhookDelivery(delivery)).toBe(true)
    expect(store.recordWebhookDelivery(delivery)).toBe(false)
    store.close()
  })

  it('separates local sharing from peer delivery, and counts proposals', () => {
    const store = openStore({ dataDir: dataDir() })
    const globalPageId = 'urn:uuid:11111111-1111-4111-8111-111111111111'
    store.upsertPageState({
      context_graph_id: 'docs',
      global_page_id: globalPageId,
      wiki_site_id: workspace.site_id,
      wiki_page_id: '22222222-2222-4222-8222-222222222222',
      path: '/docs/guide',
      locale: 'en',
      is_private_flag: 0,
      accepted_head_ids_json: '[]',
      last_applied_rev_id: null,
      last_exported_rev_id: null,
      wiki_version_id: null,
      state: 'synced',
      last_error: null,
      updated_at: '2026-11-21T10:00:00.000Z'
    })
    const row = { ...revision('6'), global_page_id: globalPageId, ka_name: 'wj-rev-test' }
    store.appendRevision(row)
    store.recordProposalSubmission({
      submission_id: '99999999-9999-4999-8999-999999999999',
      context_graph_id: 'docs',
      global_page_id: globalPageId,
      revision_id: row.revision_id,
      wiki_page_id: '22222222-2222-4222-8222-222222222222',
      status: 'pending',
      rationale: 'test',
      resulting_revision_id: null,
      content_hash: null,
      created_at: '2026-11-21T10:00:00.000Z',
      updated_at: '2026-11-21T10:00:00.000Z'
    })
    store.enqueueOutbox({
      id: 'out-delivery',
      idempotency_key: 'delivery-key',
      context_graph_id: 'docs',
      global_page_id: globalPageId,
      kind: 'revision',
      payload_json: '{}',
      state: 'pending',
      attempts: 0,
      next_attempt_at: null,
      recovery_job_id: null,
      last_error: null,
      created_at: '2026-11-21T10:00:00.000Z',
      updated_at: '2026-11-21T10:00:00.000Z'
    })

    const local = store.getWorkspaceDeliverySummary('docs', false)
    expect(local).toMatchObject({
      localShared: 1,
      peerDelivered: 0,
      unackedRevisions: 1,
      pendingOutbox: 1,
      peerStatus: 'not-configured'
    })
    expect(store.getWorkspaceDeliverySummary('docs', true).peerStatus).toBe('pending')

    store.upsertPeerAck({
      peer_id: 'peer-b',
      workspace_id: workspace.workspace_id,
      global_page_id: globalPageId,
      revision_id: row.revision_id,
      acked_at: '2026-11-21T10:01:00.000Z'
    })
    expect(store.getWorkspaceDeliverySummary('docs', true)).toMatchObject({
      peerDelivered: 1,
      unackedRevisions: 0,
      peerStatus: 'acked'
    })
    expect(store.listProposalSubmissions('docs')).toHaveLength(1)
    store.updateProposalStatus(
      'docs',
      globalPageId,
      row.revision_id,
      'approved',
      '2026-11-21T10:02:00.000Z'
    )
    expect(store.getProposalSubmission('docs', globalPageId, row.revision_id)?.status).toBe('approved')
    store.close()
  })

  it('migrates a v2 store and reads a retained revision', () => {
    const directory = dataDir()
    mkdirSync(directory, { recursive: true })
    const db = new Database(join(directory, 'wikijs-dkg.sqlite'))
    db.exec(`
      CREATE TABLE schema_meta (version INTEGER NOT NULL);
      INSERT INTO schema_meta (version) VALUES (2);
      CREATE TABLE revisions (
        revision_id TEXT PRIMARY KEY,
        global_page_id TEXT NOT NULL,
        parents_json TEXT NOT NULL,
        author_identity TEXT NOT NULL,
        origin_workspace_id TEXT NOT NULL,
        schema_version INTEGER NOT NULL,
        path TEXT NOT NULL,
        locale TEXT NOT NULL,
        title TEXT NOT NULL,
        deleted INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        body BLOB,
        chunk_hashes_json TEXT NOT NULL,
        ka_name TEXT,
        acceptance TEXT NOT NULL,
        received_at TEXT NOT NULL,
        applied_at TEXT
      );
      CREATE TRIGGER revisions_append_only
      BEFORE UPDATE ON revisions
      WHEN NOT (
        OLD.acceptance = 'proposed'
        AND NEW.acceptance IN ('accepted', 'superseded')
        AND NEW.revision_id IS OLD.revision_id
        AND NEW.global_page_id IS OLD.global_page_id
        AND NEW.parents_json IS OLD.parents_json
        AND NEW.author_identity IS OLD.author_identity
        AND NEW.origin_workspace_id IS OLD.origin_workspace_id
        AND NEW.schema_version IS OLD.schema_version
        AND NEW.path IS OLD.path
        AND NEW.locale IS OLD.locale
        AND NEW.title IS OLD.title
        AND NEW.deleted IS OLD.deleted
        AND NEW.content_hash IS OLD.content_hash
        AND NEW.body IS OLD.body
        AND NEW.chunk_hashes_json IS OLD.chunk_hashes_json
        AND NEW.ka_name IS OLD.ka_name
        AND NEW.received_at IS OLD.received_at
      )
      BEGIN
        SELECT RAISE(ABORT, 'revisions are append-only');
      END;
      CREATE TRIGGER revisions_no_delete
      BEFORE DELETE ON revisions
      BEGIN
        SELECT RAISE(ABORT, 'revisions are append-only');
      END;
      INSERT INTO revisions VALUES (
        'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        'urn:uuid:11111111-1111-4111-8111-111111111111', '[]', 'did:dkg:agent:0xabc',
        'urn:uuid:33333333-3333-4333-8333-333333333333', 2, '/docs/guide', 'en', 'Guide',
        0, 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
        NULL, '[]', NULL, 'proposed', '2026-11-21T10:01:00.000Z', NULL
      );
      INSERT INTO revisions VALUES (
        'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        'urn:uuid:22222222-2222-4222-8222-222222222222', '[]', 'did:dkg:agent:0xabc',
        'urn:uuid:33333333-3333-4333-8333-333333333333', 2, '/docs/gone', 'en', 'Gone',
        1, 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
        NULL, '[]', NULL, 'proposed', '2026-11-21T10:02:00.000Z', NULL
      );
    `)
    db.close()

    const store = openStore({ dataDir: directory })
    const migrated = store.getRevision(
      'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    )
    expect(migrated?.operation).toBe('update')
    expect(
      store.getRevision('sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
        ?.operation
    ).toBe('delete')
    expect(store.db.prepare('SELECT version FROM schema_meta').get()).toEqual({ version: 6 })
    expect(() =>
      store.db
        .prepare("UPDATE revisions SET operation = 'create' WHERE revision_id = ?")
        .run(migrated!.revision_id)
    ).toThrow('revisions are append-only')
    store.close()
  })

  it('migrates a v3 store to v6 without losing rows', () => {
    const directory = dataDir()
    mkdirSync(directory, { recursive: true })
    const db = new Database(join(directory, 'wikijs-dkg.sqlite'))
    db.exec(`
      CREATE TABLE schema_meta (version INTEGER NOT NULL);
      INSERT INTO schema_meta (version) VALUES (3);
      CREATE TABLE workspace (
        workspace_id TEXT PRIMARY KEY,
        site_id TEXT NOT NULL,
        context_graph_id TEXT NOT NULL,
        namespaces_json TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (site_id, context_graph_id)
      );
      INSERT INTO workspace VALUES (
        'urn:uuid:33333333-3333-4333-8333-333333333333',
        '0f8fad5b-d9cb-469f-a165-70867728950e',
        'docs', '["/docs"]', 'primary', '2026-11-21T10:00:00.000Z'
      );
    `)
    db.close()

    const store = openStore({ dataDir: directory })
    expect(store.db.prepare('SELECT version FROM schema_meta').get()).toEqual({ version: 6 })
    expect(store.listWorkspaces()).toHaveLength(1)
    expect(
      store.recordProposalSubmission({
        submission_id: '99999999-9999-4999-8999-999999999999',
        context_graph_id: 'docs',
        global_page_id: 'urn:uuid:11111111-1111-4111-8111-111111111111',
        revision_id: `sha256:${'a'.repeat(64)}`,
        wiki_page_id: '22222222-2222-4222-8222-222222222222',
        status: 'pending',
        rationale: 'test',
        resulting_revision_id: null,
        content_hash: null,
        created_at: '2026-11-21T10:00:00.000Z',
        updated_at: '2026-11-21T10:00:00.000Z'
      })
    ).toBe(true)
    expect(store.listProposalSubmissions('docs')).toHaveLength(1)
    expect(
      (
        store.db.prepare('PRAGMA table_info(proposal_submission)').all() as Array<{
          name: string
        }>
      ).map((column) => column.name)
    ).toContain('resulting_revision_id')
    expect(
      (
        store.db.prepare('PRAGMA table_info(proposal_submission)').all() as Array<{
          name: string
        }>
      ).map((column) => column.name)
    ).toContain('content_hash')
    expect(
      store.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'proposal_claim'")
        .get()
    ).toEqual({ name: 'proposal_claim' })
    store.close()
  })

  it('claims one Wiki target durably across two connections', () => {
    const directory = dataDir()
    const first = openStore({ dataDir: directory })
    const second = openStore({ dataDir: directory })
    const input = {
      wikiPageId: '22222222-2222-4222-8222-222222222222',
      contextGraphId: 'docs',
      now: '2026-11-22T10:00:00.000Z'
    }
    expect(first.claimProposalTarget({ ...input, owner: 'owner-a' })).toBe(true)
    expect(second.claimProposalTarget({ ...input, owner: 'owner-b' })).toBe(false)
    // Clock advancement never fences an upstream write; the claim stays held.
    expect(
      second.claimProposalTarget({
        ...input,
        owner: 'owner-b',
        now: '2026-11-22T11:00:00.000Z'
      })
    ).toBe(false)
    second.releaseProposalTarget(input.wikiPageId, 'owner-b')
    expect(first.claimProposalTarget({ ...input, owner: 'owner-c' })).toBe(false)
    first.releaseProposalTarget(input.wikiPageId, 'owner-a')
    expect(first.claimProposalTarget({ ...input, owner: 'owner-c' })).toBe(true)
    first.close()
    second.close()
  })

  it('migrates a v5 proposal row additively', () => {
    const directory = dataDir()
    mkdirSync(directory, { recursive: true })
    const db = new Database(join(directory, 'wikijs-dkg.sqlite'))
    db.exec(`
      CREATE TABLE schema_meta (version INTEGER NOT NULL);
      INSERT INTO schema_meta (version) VALUES (5);
      CREATE TABLE proposal_submission (
        submission_id TEXT,
        context_graph_id TEXT NOT NULL,
        global_page_id TEXT NOT NULL,
        revision_id TEXT NOT NULL,
        wiki_page_id TEXT NOT NULL,
        status TEXT NOT NULL,
        rationale TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        resulting_revision_id TEXT,
        PRIMARY KEY (context_graph_id, global_page_id, revision_id)
      );
      INSERT INTO proposal_submission VALUES (
        '99999999-9999-4999-8999-999999999999',
        'docs', 'urn:uuid:11111111-1111-4111-8111-111111111111',
        'sha256:${'a'.repeat(64)}', '22222222-2222-4222-8222-222222222222',
        'pending', 'legacy', '2026-11-21T10:00:00.000Z',
        '2026-11-21T10:00:00.000Z', NULL
      );
    `)
    db.close()

    const store = openStore({ dataDir: directory })
    expect(store.db.prepare('SELECT version FROM schema_meta').get()).toEqual({ version: 6 })
    expect(store.listProposalSubmissions('docs')[0]).toMatchObject({
      status: 'pending',
      resulting_revision_id: null,
      content_hash: null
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

  it('lists cursors by literal prefix without wildcard leaks', () => {
    const store = openStore({ dataDir: dataDir() })
    try {
      store.setCursor('mount:asset:cg1:sub:a', '1')
      store.setCursor('mount:asset:cg1:sub:b', '2')
      store.setCursor('mount_asset:cg1:sub:c', '3')
      store.setCursor('inbound:cg1', '4')

      expect(store.listCursorsByPrefix('mount:asset:cg1:')).toEqual([
        { id: 'mount:asset:cg1:sub:a', value: '1' },
        { id: 'mount:asset:cg1:sub:b', value: '2' }
      ])
    } finally {
      store.close()
    }
  })
})
