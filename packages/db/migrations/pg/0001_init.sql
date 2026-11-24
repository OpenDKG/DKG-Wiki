-- 0001_init.sql - OpenDKG Workspace core schema (PostgreSQL / Self-hosted).
-- Column names, constraints and index names match the SQLite migration.

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX projects_ws_slug ON projects(workspace_id, slug);

CREATE TABLE modules (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX modules_project_slug ON modules(project_id, slug);

CREATE TABLE principals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('human', 'agent', 'system')),
  display_name TEXT NOT NULL,
  owner_principal_id TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'revoked')),
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE memberships (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  principal_id TEXT NOT NULL REFERENCES principals(id),
  role TEXT NOT NULL CHECK (role IN ('admin', 'maintainer', 'member', 'viewer')),
  module_id TEXT REFERENCES modules(id),
  created_at TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX memberships_unique
  ON memberships(workspace_id, principal_id, role, module_id);

CREATE TABLE nodes (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  module_id TEXT REFERENCES modules(id),
  key TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL REFERENCES principals(id),
  updated_by TEXT NOT NULL REFERENCES principals(id),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  deleted_at TIMESTAMPTZ,
  dkg_ref TEXT,
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE UNIQUE INDEX nodes_scope_key ON nodes(workspace_id, type, key);
CREATE INDEX nodes_scope_list ON nodes(workspace_id, type, module_id, deleted_at);

CREATE TABLE node_links (
  id TEXT PRIMARY KEY,
  from_node_id TEXT NOT NULL REFERENCES nodes(id),
  to_node_id TEXT NOT NULL REFERENCES nodes(id),
  relation TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES principals(id),
  created_at TIMESTAMPTZ NOT NULL,
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE UNIQUE INDEX node_links_unique ON node_links(from_node_id, to_node_id, relation);
CREATE INDEX node_links_target ON node_links(to_node_id);

CREATE TABLE node_revisions (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES nodes(id),
  version INTEGER NOT NULL,
  snapshot_json JSONB NOT NULL,
  diff_json JSONB,
  author_principal_id TEXT NOT NULL REFERENCES principals(id),
  cause_node_id TEXT,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX node_revisions_version ON node_revisions(node_id, version);

CREATE TABLE events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  node_id TEXT,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  prev_hash TEXT,
  hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX events_ws_seq ON events(workspace_id, seq);

CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id),
  consumer TEXT NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'leased', 'done', 'failed')),
  created_at TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX outbox_event_consumer ON outbox(event_id, consumer);
