-- 0011_whiteboards.sql - Collaborative Infinite Whiteboard tables (PostgreSQL).

CREATE TABLE whiteboards (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL UNIQUE REFERENCES nodes(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  module_id TEXT REFERENCES modules(id),
  title TEXT NOT NULL,
  scene_id TEXT NOT NULL UNIQUE,
  snapshot_revision INTEGER NOT NULL DEFAULT 0,
  pending_updates_count INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL REFERENCES principals(id),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX whiteboards_ws ON whiteboards(workspace_id, module_id, updated_at);

CREATE TABLE whiteboard_snapshots (
  id TEXT PRIMARY KEY,
  whiteboard_id TEXT NOT NULL REFERENCES whiteboards(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  state_base64 TEXT NOT NULL,
  element_count INTEGER NOT NULL DEFAULT 0,
  restored_from_revision INTEGER,
  reason TEXT NOT NULL DEFAULT 'manual',
  author_principal_id TEXT NOT NULL REFERENCES principals(id),
  created_at TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX whiteboard_snapshots_rev ON whiteboard_snapshots(whiteboard_id, revision);

CREATE TABLE whiteboard_updates (
  id TEXT PRIMARY KEY,
  whiteboard_id TEXT NOT NULL REFERENCES whiteboards(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  update_base64 TEXT NOT NULL,
  author_principal_id TEXT NOT NULL REFERENCES principals(id),
  created_at TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX whiteboard_updates_seq ON whiteboard_updates(whiteboard_id, seq);

CREATE TABLE whiteboard_cards (
  id TEXT PRIMARY KEY,
  whiteboard_id TEXT NOT NULL REFERENCES whiteboards(id) ON DELETE CASCADE,
  card_node_id TEXT NOT NULL REFERENCES nodes(id),
  element_id TEXT NOT NULL,
  ref_node_id TEXT REFERENCES nodes(id),
  label TEXT NOT NULL,
  x DOUBLE PRECISION NOT NULL DEFAULT 0,
  y DOUBLE PRECISION NOT NULL DEFAULT 0,
  w DOUBLE PRECISION NOT NULL DEFAULT 240,
  h DOUBLE PRECISION NOT NULL DEFAULT 120,
  created_by TEXT NOT NULL REFERENCES principals(id),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX whiteboard_cards_elem ON whiteboard_cards(whiteboard_id, element_id);
CREATE INDEX whiteboard_cards_ref ON whiteboard_cards(ref_node_id);
