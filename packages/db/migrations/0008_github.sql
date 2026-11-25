-- 0008_github.sql - repository mapping, mirrored objects and webhook deliveries (SQLite).

CREATE TABLE github_repositories (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  module_id TEXT REFERENCES modules(id),
  full_name TEXT NOT NULL UNIQUE,
  default_branch TEXT NOT NULL DEFAULT 'main',
  created_at TEXT NOT NULL,
  last_synced_at TEXT
);

CREATE TABLE github_objects (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES github_repositories(id),
  kind TEXT NOT NULL CHECK (kind IN ('issue', 'pull_request')),
  number INTEGER NOT NULL,
  state TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  author_login TEXT NOT NULL DEFAULT '',
  checks TEXT NOT NULL DEFAULT 'unknown',
  review_state TEXT NOT NULL DEFAULT 'none',
  body_digest TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (repo_id, kind, number)
);

CREATE TABLE github_deliveries (
  delivery_id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL
);
