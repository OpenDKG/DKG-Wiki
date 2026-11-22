export const SCHEMA_VERSION = 1

/** Exact bridge-local schema from docs/architecture/DATA_MODEL.md §5. */
export const SCHEMA_SQL = `
CREATE TABLE schema_meta (version INTEGER NOT NULL);

CREATE TABLE workspace (
  workspace_id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  context_graph_id TEXT NOT NULL,
  namespaces_json TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (site_id, context_graph_id)
);

CREATE TABLE page_state (
  context_graph_id TEXT NOT NULL,
  global_page_id TEXT NOT NULL,
  wiki_site_id TEXT NOT NULL,
  wiki_page_id TEXT,
  path TEXT NOT NULL,
  locale TEXT NOT NULL,
  is_private_flag INTEGER NOT NULL DEFAULT 1,
  accepted_head_ids_json TEXT NOT NULL,
  last_applied_rev_id TEXT,
  last_exported_rev_id TEXT,
  wiki_version_id TEXT,
  state TEXT NOT NULL,
  last_error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (context_graph_id, global_page_id)
);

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
CREATE INDEX revisions_page ON revisions(global_page_id, received_at);

CREATE TABLE peer_ack (
  peer_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  global_page_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  acked_at TEXT NOT NULL,
  PRIMARY KEY (peer_id, global_page_id, revision_id)
);

CREATE TABLE peer_message (
  message_id TEXT PRIMARY KEY,
  peer_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  received_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  handled INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  context_graph_id TEXT NOT NULL,
  global_page_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  recovery_job_id TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE dkg_job (
  job_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  ka_name TEXT,
  state TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE sync_cursor (
  id TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE webhook_delivery (
  id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL,
  event TEXT NOT NULL,
  site_id TEXT,
  page_id TEXT,
  remote_addr TEXT,
  accepted INTEGER NOT NULL
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  principal TEXT NOT NULL,
  action TEXT NOT NULL,
  context_graph_id TEXT,
  global_page_id TEXT,
  revision_id TEXT,
  outcome TEXT NOT NULL,
  error_code TEXT
);

CREATE TRIGGER revisions_append_only
BEFORE UPDATE ON revisions
WHEN NEW.revision_id IS NOT OLD.revision_id
  OR NEW.global_page_id IS NOT OLD.global_page_id
  OR NEW.parents_json IS NOT OLD.parents_json
  OR NEW.author_identity IS NOT OLD.author_identity
  OR NEW.origin_workspace_id IS NOT OLD.origin_workspace_id
  OR NEW.schema_version IS NOT OLD.schema_version
  OR NEW.path IS NOT OLD.path
  OR NEW.locale IS NOT OLD.locale
  OR NEW.title IS NOT OLD.title
  OR NEW.deleted IS NOT OLD.deleted
  OR NEW.content_hash IS NOT OLD.content_hash
  OR NEW.body IS NOT OLD.body
  OR NEW.chunk_hashes_json IS NOT OLD.chunk_hashes_json
  OR NEW.ka_name IS NOT OLD.ka_name
  OR NEW.received_at IS NOT OLD.received_at
  OR NEW.applied_at IS NOT OLD.applied_at
BEGIN
  SELECT RAISE(ABORT, 'revisions are append-only');
END;
`
