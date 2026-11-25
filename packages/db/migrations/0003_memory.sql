-- 0003_memory.sql - memory receipts, peers, acks and archive manifests (SQLite).

CREATE TABLE peers (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  display_name TEXT NOT NULL DEFAULT '',
  public_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at TEXT NOT NULL,
  rotated_at TEXT
);
CREATE INDEX peers_workspace ON peers(workspace_id);

CREATE TABLE memory_receipts (
  revision_id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  tier TEXT NOT NULL CHECK (tier IN ('wm', 'swm', 'archive')),
  subgraph TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  dkg_ref TEXT,
  local_state TEXT NOT NULL CHECK (local_state IN ('written', 'failed')),
  delivery_state TEXT NOT NULL CHECK (delivery_state IN ('LOCAL_ONLY', 'QUEUED_FOR_PEER', 'DELIVERED_ACKED', 'FAILED_RETRY')),
  peer_set_json TEXT NOT NULL DEFAULT '[]',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX memory_receipts_workspace ON memory_receipts(workspace_id, created_at);

CREATE TABLE peer_acks (
  id TEXT PRIMARY KEY,
  revision_id TEXT NOT NULL,
  peer_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  signature TEXT NOT NULL,
  received_at TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0,
  UNIQUE (revision_id, peer_id)
);

CREATE TABLE archive_manifests (
  revision_id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  content_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('PENDING', 'CONFIRMED', 'FAILED')),
  dkg_ref TEXT,
  created_at TEXT NOT NULL,
  confirmed_at TEXT
);
