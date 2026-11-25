-- 0012_federation.sql - Multi-node hybrid federation, offline relay queue, conflicts & idempotent bundles (PostgreSQL).

CREATE TABLE federation_peers (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  peer_id TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  public_key TEXT NOT NULL,
  encryption_public_key TEXT,
  relay_url TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'hybrid' CHECK (mode IN ('local', 'self_hosted', 'hybrid')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'revoked')),
  sync_cursor INTEGER NOT NULL DEFAULT 0,
  last_bundle_digest TEXT,
  last_synced_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  rotated_at TIMESTAMPTZ,
  UNIQUE (workspace_id, peer_id)
);
CREATE INDEX federation_peers_ws ON federation_peers(workspace_id, status);

CREATE TABLE federation_queue (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  peer_id TEXT NOT NULL,
  bundle_id TEXT NOT NULL,
  bundle_digest TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'delta_bundle' CHECK (kind IN ('delta_bundle', 'swm_handoff', 'archive_resync')),
  envelope_json JSONB NOT NULL,
  lamport_clock INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'in_flight', 'acked', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ,
  last_error TEXT,
  ack_json JSONB,
  acked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE (workspace_id, peer_id, bundle_digest)
);
CREATE INDEX federation_queue_ws_state ON federation_queue(workspace_id, peer_id, state, next_attempt_at);

CREATE TABLE federation_conflicts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  node_id TEXT NOT NULL REFERENCES nodes(id),
  local_revision_id TEXT NOT NULL,
  remote_revision_id TEXT NOT NULL,
  winning_revision_id TEXT NOT NULL,
  losing_revision_id TEXT NOT NULL,
  local_lamport INTEGER NOT NULL,
  remote_lamport INTEGER NOT NULL,
  local_digest TEXT NOT NULL,
  remote_digest TEXT NOT NULL,
  source_peer_id TEXT NOT NULL,
  resolution_policy TEXT NOT NULL,
  losing_snapshot_json JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_at TIMESTAMPTZ NOT NULL,
  resolved_at TIMESTAMPTZ
);
CREATE INDEX federation_conflicts_ws ON federation_conflicts(workspace_id, node_id, created_at);

CREATE TABLE federation_bundles (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  bundle_id TEXT NOT NULL,
  bundle_digest TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('outbound', 'inbound')),
  peer_id TEXT NOT NULL,
  lamport_clock INTEGER NOT NULL DEFAULT 0,
  item_count INTEGER NOT NULL DEFAULT 0,
  archive_resync BOOLEAN NOT NULL DEFAULT false,
  summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL,
  applied_at TIMESTAMPTZ,
  UNIQUE (workspace_id, direction, peer_id, bundle_digest)
);
CREATE INDEX federation_bundles_ws ON federation_bundles(workspace_id, direction, created_at);
