-- 0009_radar_and_notes.sql - structured module radar, subscriptions, and smart note profiles (SQLite).

ALTER TABLE module_summaries ADD COLUMN completed_interfaces_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE module_summaries ADD COLUMN active_blockers_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE module_summaries ADD COLUMN spec_changes_json TEXT NOT NULL DEFAULT '[]';

CREATE TABLE module_subscriptions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  upstream_module_id TEXT NOT NULL REFERENCES modules(id),
  downstream_module_id TEXT NOT NULL REFERENCES modules(id),
  created_by TEXT NOT NULL REFERENCES principals(id),
  created_at TEXT NOT NULL,
  UNIQUE (upstream_module_id, downstream_module_id)
);
CREATE INDEX module_subscriptions_ws ON module_subscriptions(workspace_id, upstream_module_id);

CREATE TABLE note_profiles (
  node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  is_pinned INTEGER NOT NULL DEFAULT 0,
  pin_order TEXT,
  color_token TEXT,
  verification_status TEXT NOT NULL DEFAULT 'local_draft' CHECK (verification_status IN ('local_draft', 'indexed', 'dkg_verified')),
  source_type TEXT NOT NULL DEFAULT 'manual',
  last_cited_at TEXT,
  structured_meta_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);
CREATE INDEX note_profiles_sort ON note_profiles(workspace_id, is_pinned, pin_order);
