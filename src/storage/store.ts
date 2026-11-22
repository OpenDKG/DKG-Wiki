import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync, inflateSync } from 'node:zlib'
import Database from 'better-sqlite3'
import type { RevisionOperation } from '../domain/revisions/envelope.js'
import { matchPagePath, type WorkspacePolicy } from '../domain/workspaces/policy.js'
import { REVISIONS_APPEND_ONLY_TRIGGER_SQL, SCHEMA_SQL, SCHEMA_VERSION } from './schema.js'

export interface WorkspaceRow {
  workspace_id: string
  site_id: string
  context_graph_id: string
  namespaces_json: string
  role: string
  created_at: string
}

export interface PageStateRow {
  context_graph_id: string
  global_page_id: string
  wiki_site_id: string
  wiki_page_id: string | null
  path: string
  locale: string
  is_private_flag: number
  accepted_head_ids_json: string
  last_applied_rev_id: string | null
  last_exported_rev_id: string | null
  wiki_version_id: string | null
  state: string
  last_error: string | null
  updated_at: string
}

export interface RevisionRow {
  revision_id: string
  global_page_id: string
  parents_json: string
  author_identity: string
  origin_workspace_id: string
  schema_version: number
  path: string
  locale: string
  title: string
  operation: RevisionOperation
  deleted: number
  content_hash: string
  body: Buffer | null
  chunk_hashes_json: string
  ka_name: string | null
  acceptance: 'accepted' | 'proposed' | 'superseded'
  received_at: string
  applied_at: string | null
}

export interface OutboxRow {
  id: string
  idempotency_key: string
  context_graph_id: string
  global_page_id: string
  kind: string
  payload_json: string
  state: string
  attempts: number
  next_attempt_at: string | null
  recovery_job_id: string | null
  last_error: string | null
  created_at: string
  updated_at: string
}

export interface AuditEntry {
  ts: string
  principal: string
  action: string
  context_graph_id: string | null
  target_context_graph_id?: string | null
  global_page_id: string | null
  revision_id: string | null
  submission_id: string | null
  ka_name: string | null
  idempotency_key: string | null
  outcome: string
  error_code: string | null
}

export interface DkgJobRow {
  job_id: string
  kind: string
  ka_name: string | null
  state: string
  last_seen_at: string
}

export interface ProposalSubmissionRow {
  submission_id: string | null
  context_graph_id: string
  global_page_id: string
  revision_id: string
  wiki_page_id: string
  status: string
  rationale: string | null
  resulting_revision_id: string | null
  /** Canonical content hash of the proposed text, for approval correlation. */
  content_hash: string | null
  created_at: string
  updated_at: string
}

export interface SearchRevisionsOptions {
  /** When set, only pages matching this policy are searched. */
  policies?: readonly WorkspacePolicy[]
  includeProposed?: boolean
  limit?: number
}

export interface NoteKaRef {
  ka_name: string
  ts: string
}

export interface DeliverySummary {
  localShared: number
  peerDelivered: number
  pendingOutbox: number
  awaitingRecovery: number
  unackedRevisions: number
  peerStatus: 'not-configured' | 'acked' | 'pending'
}

export interface PeerAckRow {
  peer_id: string
  workspace_id: string
  global_page_id: string
  revision_id: string
  acked_at: string
}

export interface PeerMessageRow {
  message_id: string
  peer_id: string
  kind: string
  received_at: string
  payload_json: string
  handled: number
}

export interface WebhookDeliveryRow {
  id: string
  received_at: string
  event: string
  site_id: string | null
  page_id: string | null
  remote_addr: string | null
  accepted: number
}

export interface OutboxUpdate {
  state?: string
  attempts?: number
  next_attempt_at?: string | null
  recovery_job_id?: string | null
  last_error?: string | null
  updated_at?: string
  /** Replacement payload, e.g. recovery metadata after a 503. */
  payloadJson?: string
}

export interface RecordRevisionExportInput {
  revision: RevisionRow
  kaName: string
  pageState: PageStateRow
  outboxId: string
  updatedAt: string
}

export interface OpenStoreOptions {
  dataDir: string
  filename?: string
}

export interface Store {
  readonly db: Database.Database
  readonly dbPath: string
  /** Close once; a second call is a no-op. */
  close(): void
  transaction<T>(fn: () => T): T
  integrityCheck(): string
  upsertWorkspace(row: WorkspaceRow): void
  listWorkspaces(): WorkspaceRow[]
  getPageState(contextGraphId: string, globalPageId: string): PageStateRow | undefined
  getPageStateByWikiPage(
    contextGraphId: string,
    wikiSiteId: string,
    wikiPageId: string
  ): PageStateRow | undefined
  getPageStateByPath(
    wikiSiteId: string,
    path: string,
    locale: string
  ): PageStateRow | undefined
  listPageStates(): PageStateRow[]
  /** Page states whose path matches the workspace policy for this graph. */
  listAllowlistedPageStates(
    contextGraphId: string,
    policies: readonly WorkspacePolicy[]
  ): PageStateRow[]
  /**
   * Latest accepted (and optionally proposed) revision per page whose
   * path/title/body contains every query term. Bodies stay in the store.
   */
  searchVerifiedRevisions(
    contextGraphId: string,
    query: string,
    options?: SearchRevisionsOptions
  ): RevisionRow[]
  /** Latest accepted revision for a page, or `undefined` when the page has none. */
  latestAcceptedRevision(globalPageId: string): RevisionRow | undefined
  /**
   * Accepted rows named by `accepted_head_ids_json`; never a timestamp sibling.
   * An empty head set falls back to the latest accepted row.
   */
  currentAcceptedRevisions(
    globalPageId: string,
    acceptedHeadIds: readonly string[]
  ): RevisionRow[]
  upsertPageState(row: PageStateRow): void
  appendRevision(row: RevisionRow): boolean
  getRevision(revisionId: string): RevisionRow | undefined
  setAcceptance(revisionId: string, acceptance: RevisionRow['acceptance']): void
  /** One UPDATE so the append-only trigger sees `proposed -> accepted` and an applied time. */
  markAccepted(revisionId: string, appliedAt: string): void
  findRevisionByKaName(kaName: string): RevisionRow | undefined
  hasKaName(kaName: string): boolean
  listRevisionsByPage(globalPageId: string): RevisionRow[]
  /** Retained inbound revisions, so a retry does not depend on the SPARQL window. */
  listProposedRevisions(): RevisionRow[]
  enqueueOutbox(row: OutboxRow): boolean
  getOutboxByKey(idempotencyKey: string): OutboxRow | undefined
  claimOutboxBatch(limit: number, now: string): OutboxRow[]
  updateOutbox(id: string, patch: OutboxUpdate): void
  recoverInflightOutbox(now: string): number
  listAwaitingRecoveryOutbox(): OutboxRow[]
  /** Claim only the given kinds, leaving revision/head rows for the outbox drain. */
  claimOutboxBatchForKinds(kinds: readonly string[], limit: number, now: string): OutboxRow[]
  countOutboxByState(): Record<string, number>
  upsertPeerAck(row: PeerAckRow): void
  listPeerAcksByPage(globalPageId: string): PeerAckRow[]
  listPeerAcksByRevision(revisionId: string): PeerAckRow[]
  countPeerAcks(): number
  recordProposalSubmission(row: ProposalSubmissionRow): boolean
  /** Reuse a rejected submission row for the same base, so a human rejection can be retried. */
  reopenRejectedProposal(row: ProposalSubmissionRow): boolean
  getProposalSubmission(
    contextGraphId: string,
    globalPageId: string,
    revisionId: string
  ): ProposalSubmissionRow | undefined
  listProposalSubmissions(contextGraphId?: string): ProposalSubmissionRow[]
  updateProposalStatus(
    contextGraphId: string,
    globalPageId: string,
    revisionId: string,
    status: string,
    updatedAt: string
  ): void
  /** Record that a human approved/rejected a submission and which revision resulted. */
  linkProposalCapture(
    contextGraphId: string,
    globalPageId: string,
    revisionId: string,
    status: string,
    resultingRevisionId?: string | null
  ): void
  findProposalBySubmissionId(submissionId: string): ProposalSubmissionRow | undefined
  /** Any pending proposal already occupies this Wiki.js target, whatever its base. */
  hasPendingProposalForWikiPage(wikiPageId: string): boolean
  /** Durable cross-process claim naming one Wiki.js target; true when acquired. */
  claimProposalTarget(input: {
    wikiPageId: string
    contextGraphId: string
    owner: string
    now: string
    staleBefore: string
  }): boolean
  releaseProposalTarget(wikiPageId: string, owner: string): void
  /** Cooldown check that uses the `proposal_submission_page` index. */
  hasRecentProposalSubmission(wikiPageId: string, sinceIso: string): boolean
  /** `ka_name` rows from `audit_log`, for bridge-owned notes only. */
  listNoteKaNames(contextGraphId: string, globalPageId: string): NoteKaRef[]
  countOutboxByKind(kind: string): number
  getWorkspaceDeliverySummary(contextGraphId: string, hasPeers: boolean): DeliverySummary
  hasPeerMessage(messageId: string): boolean
  recordPeerMessage(row: PeerMessageRow): boolean
  markPeerMessageHandled(messageId: string): void
  upsertDkgJob(row: DkgJobRow): void
  getDkgJob(jobId: string): DkgJobRow | undefined
  recordRevisionExport(input: RecordRevisionExportInput): void
  recordWebhookDelivery(row: WebhookDeliveryRow): boolean
  getCursor(id: string): string | undefined
  setCursor(id: string, value: string): void
  deleteCursor(id: string): void
  writeAudit(entry: AuditEntry): void
}

/** Owner-only data directory; an existing wider mode is tightened. */
export function ensureDataDir(dataDir: string): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  chmodSync(dataDir, 0o700)
}

function insertRevision(db: Database.Database, row: RevisionRow): boolean {
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO revisions
         (revision_id, global_page_id, parents_json, author_identity, origin_workspace_id,
          schema_version, path, locale, title, operation, deleted, content_hash, body,
          chunk_hashes_json, ka_name, acceptance, received_at, applied_at)
       VALUES
         (@revision_id, @global_page_id, @parents_json, @author_identity, @origin_workspace_id,
          @schema_version, @path, @locale, @title, @operation, @deleted, @content_hash, @body,
          @chunk_hashes_json, @ka_name, @acceptance, @received_at, @applied_at)`
    )
    .run({
      ...row,
      // Store the durable body compressed; tombstones keep NULL.
      body: row.body === null ? null : deflateSync(row.body)
    })
  return result.changes > 0
}

function inflateRevision(row: RevisionRow): RevisionRow {
  return { ...row, body: row.body === null ? null : inflateSync(row.body) }
}

function claimOutbox(
  db: Database.Database,
  limit: number,
  now: string,
  kinds?: readonly string[]
): OutboxRow[] {
  return db.transaction(() => {
    const filter =
      kinds === undefined || kinds.length === 0
        ? ''
        : `AND kind IN (${kinds.map(() => '?').join(', ')})`
    const rows = db
      .prepare(
        `SELECT * FROM outbox
         WHERE state = 'pending'
           AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
           ${filter}
         ORDER BY created_at, id
         LIMIT ?`
      )
      .all(now, ...(kinds ?? []), limit) as OutboxRow[]
    const update = db.prepare(
      `UPDATE outbox
       SET state = 'inflight', attempts = attempts + 1, updated_at = ?
       WHERE id = ? AND state = 'pending'`
    )
    const claimed: OutboxRow[] = []
    for (const row of rows) {
      if (update.run(now, row.id).changes === 0) continue
      claimed.push({ ...row, state: 'inflight', attempts: row.attempts + 1, updated_at: now })
    }
    return claimed
  })()
}

function upsertPageStateRow(db: Database.Database, row: PageStateRow): void {
  db.prepare(
    `INSERT INTO page_state
       (context_graph_id, global_page_id, wiki_site_id, wiki_page_id, path, locale,
        is_private_flag, accepted_head_ids_json, last_applied_rev_id, last_exported_rev_id,
        wiki_version_id, state, last_error, updated_at)
     VALUES
       (@context_graph_id, @global_page_id, @wiki_site_id, @wiki_page_id, @path, @locale,
        @is_private_flag, @accepted_head_ids_json, @last_applied_rev_id, @last_exported_rev_id,
        @wiki_version_id, @state, @last_error, @updated_at)
     ON CONFLICT(context_graph_id, global_page_id) DO UPDATE SET
       wiki_site_id = excluded.wiki_site_id,
       wiki_page_id = excluded.wiki_page_id,
       path = excluded.path,
       locale = excluded.locale,
       is_private_flag = excluded.is_private_flag,
       accepted_head_ids_json = excluded.accepted_head_ids_json,
       last_applied_rev_id = excluded.last_applied_rev_id,
       last_exported_rev_id = excluded.last_exported_rev_id,
       wiki_version_id = excluded.wiki_version_id,
       state = excluded.state,
       last_error = excluded.last_error,
       updated_at = excluded.updated_at`
  ).run(row)
}

function initialize(db: Database.Database): void {
  const existing = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'`)
    .get() as { name: string } | undefined

  if (!existing) {
    db.transaction(() => {
      db.exec(SCHEMA_SQL)
      db.prepare('INSERT INTO schema_meta (version) VALUES (?)').run(SCHEMA_VERSION)
    })()
    return
  }

  const row = db.prepare('SELECT version FROM schema_meta LIMIT 1').get() as
    | { version: number }
    | undefined
  let version = row?.version
  // v3 adds revisions.operation so a retained revision keeps its intent across a
  // restart; v2 rows were never applied with a stored operation, so 'update' is safe.
  if (version === 2) {
    db.transaction(() => {
      // The v2 trigger has no `operation` column to compare, so drop it, add the
      // column, backfill tombstones, then recreate the stricter trigger.
      db.exec('DROP TRIGGER IF EXISTS revisions_append_only')
      db.exec("ALTER TABLE revisions ADD COLUMN operation TEXT NOT NULL DEFAULT 'update'")
      db.prepare("UPDATE revisions SET operation = 'delete' WHERE deleted = 1").run()
      db.exec(REVISIONS_APPEND_ONLY_TRIGGER_SQL)
      db.prepare('UPDATE schema_meta SET version = 3').run()
    })()
    version = 3
  }
  // v4 records the Wiki.js submission behind each routed revision. It is additive,
  // so an existing v3 store keeps every row.
  if (version === 3) {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS proposal_submission (
          submission_id TEXT,
          context_graph_id TEXT NOT NULL,
          global_page_id TEXT NOT NULL,
          revision_id TEXT NOT NULL,
          wiki_page_id TEXT NOT NULL,
          status TEXT NOT NULL,
          rationale TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (context_graph_id, global_page_id, revision_id)
        );
        CREATE INDEX IF NOT EXISTS proposal_submission_page
          ON proposal_submission(wiki_page_id, created_at);`)
      db.prepare('UPDATE schema_meta SET version = 4').run()
    })()
    version = 4
  }
  // v5 records the revision a human approval produced, so a proposal can be
  // traced without reading the wiki back. Additive, nullable.
  if (version === 4) {
    db.transaction(() => {
      db.exec('ALTER TABLE proposal_submission ADD COLUMN resulting_revision_id TEXT')
      db.prepare('UPDATE schema_meta SET version = 5').run()
    })()
    version = 5
  }
  // v6 correlates an approval with the exact proposed text and reserves a Wiki.js
  // target durably, so a second process cannot overwrite the caller's suggestion.
  if (version === 5) {
    db.transaction(() => {
      db.exec('ALTER TABLE proposal_submission ADD COLUMN content_hash TEXT')
      db.exec(`
        CREATE TABLE IF NOT EXISTS proposal_claim (
          wiki_page_id TEXT PRIMARY KEY,
          context_graph_id TEXT NOT NULL,
          owner TEXT NOT NULL,
          claimed_at TEXT NOT NULL
        );`)
      db.prepare('UPDATE schema_meta SET version = 6').run()
    })()
    version = 6
  }
  if (version !== SCHEMA_VERSION) {
    throw new Error(
      `Unsupported store schema version ${version ?? 'unknown'} (expected ${SCHEMA_VERSION})`
    )
  }
}

export function openStore(options: OpenStoreOptions): Store {
  const memory = options.dataDir === ':memory:' || options.filename === ':memory:'
  let dbPath = ':memory:'

  if (!memory) {
    ensureDataDir(options.dataDir)
    dbPath = join(options.dataDir, options.filename ?? 'wikijs-dkg.sqlite')
  }

  const db = new Database(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = FULL')
  db.pragma('busy_timeout = 5000')
  initialize(db)

  if (!memory) chmodSync(dbPath, 0o600)

  let closed = false

  return {
    db,
    dbPath,
    close() {
      if (closed) return
      closed = true
      try {
        if (dbPath !== ':memory:') db.pragma('wal_checkpoint(TRUNCATE)')
      } finally {
        db.close()
      }
    },
    transaction<T>(fn: () => T): T {
      return db.transaction(fn)()
    },
    integrityCheck(): string {
      return db.pragma('integrity_check', { simple: true }) as string
    },
    upsertWorkspace(row) {
      db.prepare(
        `INSERT INTO workspace
           (workspace_id, site_id, context_graph_id, namespaces_json, role, created_at)
         VALUES (@workspace_id, @site_id, @context_graph_id, @namespaces_json, @role, @created_at)
         ON CONFLICT(workspace_id) DO UPDATE SET
           site_id = excluded.site_id,
           context_graph_id = excluded.context_graph_id,
           namespaces_json = excluded.namespaces_json,
           role = excluded.role`
      ).run(row)
    },
    listWorkspaces() {
      return db.prepare('SELECT * FROM workspace ORDER BY created_at').all() as WorkspaceRow[]
    },
    getPageState(contextGraphId, globalPageId) {
      return db
        .prepare('SELECT * FROM page_state WHERE context_graph_id = ? AND global_page_id = ?')
        .get(contextGraphId, globalPageId) as PageStateRow | undefined
    },
    getPageStateByWikiPage(contextGraphId, wikiSiteId, wikiPageId) {
      return db
        .prepare(
          `SELECT * FROM page_state
           WHERE context_graph_id = ? AND wiki_site_id = ? AND wiki_page_id = ?`
        )
        .get(contextGraphId, wikiSiteId, wikiPageId) as PageStateRow | undefined
    },
    getPageStateByPath(wikiSiteId, path, locale) {
      return db
        .prepare('SELECT * FROM page_state WHERE wiki_site_id = ? AND path = ? AND locale = ?')
        .get(wikiSiteId, path, locale) as PageStateRow | undefined
    },
    listPageStates() {
      return db.prepare('SELECT * FROM page_state').all() as PageStateRow[]
    },
    listAllowlistedPageStates(contextGraphId, policies) {
      const rows = db
        .prepare(
          'SELECT * FROM page_state WHERE context_graph_id = ? ORDER BY path, locale'
        )
        .all(contextGraphId) as PageStateRow[]
      return rows.filter((row) => {
        if (row.is_private_flag !== 0) return false
        const decision = matchPagePath(row.path, policies)
        return decision.allowed && decision.workspace.contextGraphId === contextGraphId
      })
    },
    searchVerifiedRevisions(contextGraphId, query, options = {}) {
      const limit = Math.min(Math.max(options.limit ?? 20, 1), 50)
      const states = db
        .prepare('SELECT * FROM page_state WHERE context_graph_id = ? ORDER BY path, locale')
        .all(contextGraphId) as PageStateRow[]
      const rows = db
        .prepare(
          `SELECT r.* FROM revisions r
           JOIN page_state p ON p.global_page_id = r.global_page_id
             AND p.context_graph_id = ?
           ORDER BY r.received_at DESC, r.revision_id DESC`
        )
        .all(contextGraphId) as RevisionRow[]
      const byPage = new Map<string, RevisionRow[]>()
      for (const row of rows) {
        const list = byPage.get(row.global_page_id)
        if (list) list.push(row)
        else byPage.set(row.global_page_id, [row])
      }
      const terms = query
        .toLowerCase()
        .split(/\s+/)
        .filter((term) => term.length > 0)

      const pathAllowed = (path: string): boolean => {
        if (options.policies === undefined) return true
        const decision = matchPagePath(path, options.policies)
        return decision.allowed && decision.workspace.contextGraphId === contextGraphId
      }
      const matchesTerms = (row: RevisionRow): RevisionRow | undefined => {
        if (row.deleted === 1) return undefined
        if (!pathAllowed(row.path)) return undefined
        const body = row.body === null ? undefined : inflateSync(row.body).toString('utf8')
        const haystack = `${row.path}\n${row.title}\n${body ?? ''}`.toLowerCase()
        if (!terms.every((term) => haystack.includes(term))) return undefined
        return body === undefined ? row : { ...row, body: Buffer.from(body, 'utf8') }
      }
      const headIds = (state: PageStateRow): string[] => {
        try {
          const parsed = JSON.parse(state.accepted_head_ids_json) as unknown
          return Array.isArray(parsed)
            ? parsed.filter((entry): entry is string => typeof entry === 'string')
            : []
        } catch {
          return []
        }
      }

      const matches: RevisionRow[] = []
      for (const state of states) {
        if (state.is_private_flag !== 0) continue
        if (!pathAllowed(state.path)) continue
        const pageRows = byPage.get(state.global_page_id) ?? []
        const accepted = pageRows.filter((row) => row.acceptance === 'accepted')
        const ids = headIds(state)
        const heads =
          ids.length > 0
            ? accepted.filter((row) => ids.includes(row.revision_id))
            : accepted.slice(0, 1)
        let hit: RevisionRow | undefined
        for (const row of heads) {
          hit = matchesTerms(row)
          if (hit) break
        }
        const headTombstoned = heads.some((row) => row.deleted === 1)
        if (hit === undefined && !headTombstoned && options.includeProposed === true) {
          for (const row of pageRows) {
            if (row.acceptance !== 'proposed') continue
            hit = matchesTerms(row)
            if (hit) break
          }
        }
        if (!hit) continue
        matches.push(hit)
        if (matches.length >= limit) break
      }
      return matches
    },
    latestAcceptedRevision(globalPageId) {
      const row = db
        .prepare(
          `SELECT * FROM revisions WHERE global_page_id = ? AND acceptance = 'accepted'
           ORDER BY received_at DESC, revision_id DESC LIMIT 1`
        )
        .get(globalPageId) as RevisionRow | undefined
      return row ? inflateRevision(row) : undefined
    },
    currentAcceptedRevisions(globalPageId, acceptedHeadIds) {
      const ids = acceptedHeadIds.filter((id) => typeof id === 'string' && id !== '')
      if (ids.length === 0) {
        const latest = db
          .prepare(
            `SELECT * FROM revisions WHERE global_page_id = ? AND acceptance = 'accepted'
             ORDER BY received_at DESC, revision_id DESC LIMIT 1`
          )
          .get(globalPageId) as RevisionRow | undefined
        return latest ? [inflateRevision(latest)] : []
      }
      const placeholders = ids.map(() => '?').join(', ')
      const rows = db
        .prepare(
          `SELECT * FROM revisions
           WHERE global_page_id = ? AND acceptance = 'accepted'
             AND revision_id IN (${placeholders})
           ORDER BY received_at DESC, revision_id DESC`
        )
        .all(globalPageId, ...ids) as RevisionRow[]
      return rows.map(inflateRevision)
    },
    upsertPageState(row) {
      upsertPageStateRow(db, row)
    },
    appendRevision(row) {
      return insertRevision(db, row)
    },
    getRevision(revisionId) {
      const row = db.prepare('SELECT * FROM revisions WHERE revision_id = ?').get(revisionId) as
        | RevisionRow
        | undefined
      return row ? inflateRevision(row) : undefined
    },
    setAcceptance(revisionId, acceptance) {
      db.prepare('UPDATE revisions SET acceptance = ? WHERE revision_id = ?').run(
        acceptance,
        revisionId
      )
    },
    markAccepted(revisionId, appliedAt) {
      db.prepare(
        `UPDATE revisions SET acceptance = 'accepted', applied_at = ?
         WHERE revision_id = ? AND acceptance = 'proposed'`
      ).run(appliedAt, revisionId)
    },
    findRevisionByKaName(kaName) {
      const row = db.prepare('SELECT * FROM revisions WHERE ka_name = ?').get(kaName) as
        | RevisionRow
        | undefined
      return row ? inflateRevision(row) : undefined
    },
    hasKaName(kaName) {
      return (
        db.prepare('SELECT 1 AS hit FROM revisions WHERE ka_name = ? LIMIT 1').get(kaName) !==
        undefined
      )
    },
    listRevisionsByPage(globalPageId) {
      const rows = db
        .prepare(
          'SELECT * FROM revisions WHERE global_page_id = ? ORDER BY received_at, revision_id'
        )
        .all(globalPageId) as RevisionRow[]
      return rows.map(inflateRevision)
    },
    listProposedRevisions() {
      const rows = db
        .prepare(
          `SELECT * FROM revisions WHERE acceptance = 'proposed'
           ORDER BY received_at, revision_id`
        )
        .all() as RevisionRow[]
      return rows.map(inflateRevision)
    },
    enqueueOutbox(row) {
      const result = db
        .prepare(
          `INSERT INTO outbox
             (id, idempotency_key, context_graph_id, global_page_id, kind, payload_json, state,
              attempts, next_attempt_at, recovery_job_id, last_error, created_at, updated_at)
           VALUES
             (@id, @idempotency_key, @context_graph_id, @global_page_id, @kind, @payload_json,
              @state, @attempts, @next_attempt_at, @recovery_job_id, @last_error, @created_at,
              @updated_at)
           ON CONFLICT(idempotency_key) DO NOTHING`
        )
        .run(row)
      return result.changes > 0
    },
    getOutboxByKey(idempotencyKey) {
      return db
        .prepare('SELECT * FROM outbox WHERE idempotency_key = ?')
        .get(idempotencyKey) as OutboxRow | undefined
    },
    claimOutboxBatch(limit, now) {
      return claimOutbox(db, limit, now)
    },
    claimOutboxBatchForKinds(kinds, limit, now) {
      return claimOutbox(db, limit, now, kinds)
    },
    updateOutbox(id, patch) {
      const columns: string[] = []
      const values: unknown[] = []
      const assign = (column: string, value: unknown): void => {
        columns.push(`${column} = ?`)
        values.push(value)
      }
      if (patch.state !== undefined) assign('state', patch.state)
      if (patch.attempts !== undefined) assign('attempts', patch.attempts)
      if (patch.next_attempt_at !== undefined) assign('next_attempt_at', patch.next_attempt_at)
      if (patch.recovery_job_id !== undefined) assign('recovery_job_id', patch.recovery_job_id)
      if (patch.last_error !== undefined) assign('last_error', patch.last_error)
      if (patch.updated_at !== undefined) assign('updated_at', patch.updated_at)
      if (patch.payloadJson !== undefined) assign('payload_json', patch.payloadJson)
      if (columns.length === 0) return
      db.prepare(`UPDATE outbox SET ${columns.join(', ')} WHERE id = ?`).run(...values, id)
    },
    recoverInflightOutbox(now) {
      return db.transaction(() => {
        const pending = db
          .prepare(
            `UPDATE outbox SET state = 'pending', updated_at = ?
             WHERE state = 'inflight' AND recovery_job_id IS NULL`
          )
          .run(now).changes
        const awaiting = db
          .prepare(
            `UPDATE outbox SET state = 'awaiting_recovery', updated_at = ?
             WHERE state = 'inflight' AND recovery_job_id IS NOT NULL`
          )
          .run(now).changes
        return pending + awaiting
      })()
    },
    listAwaitingRecoveryOutbox() {
      return db
        .prepare(`SELECT * FROM outbox WHERE state = 'awaiting_recovery' ORDER BY created_at, id`)
        .all() as OutboxRow[]
    },
    countOutboxByState() {
      const rows = db
        .prepare('SELECT state, COUNT(*) AS count FROM outbox GROUP BY state')
        .all() as Array<{ state: string; count: number }>
      return Object.fromEntries(rows.map((row) => [row.state, row.count]))
    },
    upsertPeerAck(row) {
      db.prepare(
        `INSERT INTO peer_ack
           (peer_id, workspace_id, global_page_id, revision_id, acked_at)
         VALUES (@peer_id, @workspace_id, @global_page_id, @revision_id, @acked_at)
         ON CONFLICT(peer_id, global_page_id, revision_id) DO UPDATE SET
           workspace_id = excluded.workspace_id,
           acked_at = excluded.acked_at`
      ).run(row)
    },
    listPeerAcksByPage(globalPageId) {
      return db
        .prepare('SELECT * FROM peer_ack WHERE global_page_id = ? ORDER BY acked_at')
        .all(globalPageId) as PeerAckRow[]
    },
    listPeerAcksByRevision(revisionId) {
      return db
        .prepare('SELECT * FROM peer_ack WHERE revision_id = ? ORDER BY acked_at')
        .all(revisionId) as PeerAckRow[]
    },
    countPeerAcks() {
      const row = db.prepare('SELECT COUNT(*) AS count FROM peer_ack').get() as { count: number }
      return row.count
    },
    recordProposalSubmission(row) {
      const result = db
        .prepare(
          `INSERT INTO proposal_submission
             (submission_id, context_graph_id, global_page_id, revision_id, wiki_page_id, status,
              rationale, resulting_revision_id, content_hash, created_at, updated_at)
           VALUES
             (@submission_id, @context_graph_id, @global_page_id, @revision_id, @wiki_page_id,
              @status, @rationale, @resulting_revision_id, @content_hash, @created_at, @updated_at)
           ON CONFLICT(context_graph_id, global_page_id, revision_id) DO NOTHING`
        )
        .run(row)
      return result.changes > 0
    },
    reopenRejectedProposal(row) {
      const result = db
        .prepare(
          `UPDATE proposal_submission
           SET submission_id = @submission_id, wiki_page_id = @wiki_page_id, status = @status,
               rationale = @rationale, resulting_revision_id = @resulting_revision_id,
               content_hash = @content_hash, created_at = @created_at, updated_at = @updated_at
           WHERE context_graph_id = @context_graph_id AND global_page_id = @global_page_id
             AND revision_id = @revision_id AND status = 'rejected'`
        )
        .run(row)
      return result.changes > 0
    },
    getProposalSubmission(contextGraphId, globalPageId, revisionId) {
      return db
        .prepare(
          `SELECT * FROM proposal_submission
           WHERE context_graph_id = ? AND global_page_id = ? AND revision_id = ?`
        )
        .get(contextGraphId, globalPageId, revisionId) as ProposalSubmissionRow | undefined
    },
    listProposalSubmissions(contextGraphId) {
      const rows =
        contextGraphId === undefined
          ? db
              .prepare('SELECT * FROM proposal_submission ORDER BY created_at, revision_id')
              .all()
          : db
              .prepare(
                `SELECT * FROM proposal_submission WHERE context_graph_id = ?
                 ORDER BY created_at, revision_id`
              )
              .all(contextGraphId)
      return rows as ProposalSubmissionRow[]
    },
    updateProposalStatus(contextGraphId, globalPageId, revisionId, status, updatedAt) {
      db.prepare(
        `UPDATE proposal_submission SET status = ?, updated_at = ?
         WHERE context_graph_id = ? AND global_page_id = ? AND revision_id = ?`
      ).run(status, updatedAt, contextGraphId, globalPageId, revisionId)
    },
    linkProposalCapture(
      contextGraphId,
      globalPageId,
      revisionId,
      status,
      resultingRevisionId = null
    ) {
      db.prepare(
        `UPDATE proposal_submission
         SET status = ?, resulting_revision_id = COALESCE(?, resulting_revision_id), updated_at = ?
         WHERE context_graph_id = ? AND global_page_id = ? AND revision_id = ?`
      ).run(
        status,
        resultingRevisionId,
        new Date().toISOString(),
        contextGraphId,
        globalPageId,
        revisionId
      )
    },
    findProposalBySubmissionId(submissionId) {
      return db
        .prepare('SELECT * FROM proposal_submission WHERE submission_id = ? LIMIT 1')
        .get(submissionId) as ProposalSubmissionRow | undefined
    },
    hasPendingProposalForWikiPage(wikiPageId) {
      return (
        db
          .prepare(
            `SELECT 1 AS hit FROM proposal_submission
             WHERE wiki_page_id = ? AND status = 'pending' LIMIT 1`
          )
          .get(wikiPageId) !== undefined
      )
    },
    claimProposalTarget(input) {
      const result = db
        .prepare(
          `INSERT INTO proposal_claim (wiki_page_id, context_graph_id, owner, claimed_at)
           VALUES (@wikiPageId, @contextGraphId, @owner, @now)
           ON CONFLICT(wiki_page_id) DO UPDATE SET
             context_graph_id = excluded.context_graph_id,
             owner = excluded.owner,
             claimed_at = excluded.claimed_at
           WHERE proposal_claim.claimed_at <= @staleBefore`
        )
        .run(input)
      return result.changes > 0
    },
    releaseProposalTarget(wikiPageId, owner) {
      db.prepare('DELETE FROM proposal_claim WHERE wiki_page_id = ? AND owner = ?').run(
        wikiPageId,
        owner
      )
    },
    hasRecentProposalSubmission(wikiPageId, sinceIso) {
      return (
        db
          .prepare(
            `SELECT 1 AS hit FROM proposal_submission
             WHERE wiki_page_id = ? AND created_at > ? LIMIT 1`
          )
          .get(wikiPageId, sinceIso) !== undefined
      )
    },
    listNoteKaNames(contextGraphId, globalPageId) {
      return db
        .prepare(
          `SELECT ka_name, ts FROM audit_log
           WHERE context_graph_id = ? AND global_page_id = ?
             AND action = 'add_source' AND ka_name IS NOT NULL
           ORDER BY ts DESC LIMIT 50`
        )
        .all(contextGraphId, globalPageId) as NoteKaRef[]
    },
    countOutboxByKind(kind) {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS count FROM outbox
           WHERE kind = ? AND state IN ('pending', 'inflight', 'awaiting_recovery')`
        )
        .get(kind) as { count: number }
      return row.count
    },
    getWorkspaceDeliverySummary(contextGraphId, hasPeers) {
      const count = (sql: string): number =>
        (db.prepare(sql).get(contextGraphId) as { count: number }).count
      const localShared = count(
        `SELECT COUNT(*) AS count FROM revisions r
         JOIN page_state p ON p.global_page_id = r.global_page_id
           AND p.context_graph_id = ?
         WHERE r.acceptance = 'accepted' AND r.ka_name IS NOT NULL`
      )
      // A local SWM write is not delivery: only a peer ACK proves a replica holds it.
      const peerDelivered = count(
        `SELECT COUNT(DISTINCT a.revision_id) AS count FROM peer_ack a
         JOIN page_state p ON p.global_page_id = a.global_page_id
           AND p.context_graph_id = ?`
      )
      const unackedRevisions = count(
        `SELECT COUNT(*) AS count FROM revisions r
         JOIN page_state p ON p.global_page_id = r.global_page_id
           AND p.context_graph_id = ?
         WHERE r.acceptance = 'accepted' AND r.ka_name IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM peer_ack a WHERE a.revision_id = r.revision_id)`
      )
      const outbox = db
        .prepare(
          `SELECT state, COUNT(*) AS count FROM outbox
           WHERE context_graph_id = ? AND state IN ('pending', 'awaiting_recovery')
           GROUP BY state`
        )
        .all(contextGraphId) as Array<{ state: string; count: number }>
      const byState = Object.fromEntries(
        outbox.map((entry) => [entry.state, entry.count])
      ) as Record<string, number>
      return {
        localShared,
        peerDelivered,
        pendingOutbox: byState.pending ?? 0,
        awaitingRecovery: byState.awaiting_recovery ?? 0,
        unackedRevisions,
        peerStatus: !hasPeers ? 'not-configured' : peerDelivered > 0 ? 'acked' : 'pending'
      }
    },
    hasPeerMessage(messageId) {
      return (
        db.prepare('SELECT 1 AS hit FROM peer_message WHERE message_id = ? LIMIT 1').get(
          messageId
        ) !== undefined
      )
    },
    recordPeerMessage(row) {
      const result = db
        .prepare(
          `INSERT INTO peer_message
             (message_id, peer_id, kind, received_at, payload_json, handled)
           VALUES (@message_id, @peer_id, @kind, @received_at, @payload_json, @handled)
           ON CONFLICT(message_id) DO NOTHING`
        )
        .run(row)
      return result.changes > 0
    },
    markPeerMessageHandled(messageId) {
      db.prepare('UPDATE peer_message SET handled = 1 WHERE message_id = ?').run(messageId)
    },
    upsertDkgJob(row) {
      db.prepare(
        `INSERT INTO dkg_job (job_id, kind, ka_name, state, last_seen_at)
         VALUES (@job_id, @kind, @ka_name, @state, @last_seen_at)
         ON CONFLICT(job_id) DO UPDATE SET
           kind = excluded.kind,
           ka_name = excluded.ka_name,
           state = excluded.state,
           last_seen_at = excluded.last_seen_at`
      ).run(row)
    },
    getDkgJob(jobId) {
      return db.prepare('SELECT * FROM dkg_job WHERE job_id = ?').get(jobId) as
        | DkgJobRow
        | undefined
    },
    recordRevisionExport(input) {
      db.transaction(() => {
        insertRevision(db, { ...input.revision, ka_name: input.kaName })
        upsertPageStateRow(db, input.pageState)
        db.prepare(
          `UPDATE outbox
           SET state = 'done', recovery_job_id = NULL, last_error = NULL, updated_at = ?
           WHERE id = ?`
        ).run(input.updatedAt, input.outboxId)
      })()
    },
    recordWebhookDelivery(row) {
      const result = db
        .prepare(
          `INSERT INTO webhook_delivery
             (id, received_at, event, site_id, page_id, remote_addr, accepted)
           VALUES
             (@id, @received_at, @event, @site_id, @page_id, @remote_addr, @accepted)
           ON CONFLICT(id) DO NOTHING`
        )
        .run(row)
      return result.changes > 0
    },
    getCursor(id) {
      const row = db.prepare('SELECT value FROM sync_cursor WHERE id = ?').get(id) as
        | { value: string }
        | undefined
      return row?.value
    },
    setCursor(id, value) {
      db.prepare(
        `INSERT INTO sync_cursor (id, value) VALUES (?, ?)
         ON CONFLICT(id) DO UPDATE SET value = excluded.value`
      ).run(id, value)
    },
    deleteCursor(id) {
      db.prepare('DELETE FROM sync_cursor WHERE id = ?').run(id)
    },
    writeAudit(entry) {
      db.prepare(
        `INSERT INTO audit_log
           (ts, principal, action, context_graph_id, target_context_graph_id, global_page_id,
            revision_id, submission_id, ka_name, idempotency_key, outcome, error_code)
         VALUES
           (@ts, @principal, @action, @context_graph_id, @target_context_graph_id, @global_page_id,
            @revision_id, @submission_id, @ka_name, @idempotency_key, @outcome, @error_code)`
      ).run({ ...entry, target_context_graph_id: entry.target_context_graph_id ?? null })
    }
  }
}
