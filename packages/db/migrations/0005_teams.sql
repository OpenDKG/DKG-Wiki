-- 0005_teams.sql - invitations and module radar summaries (SQLite).

CREATE TABLE invitations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  role TEXT NOT NULL CHECK (role IN ('viewer', 'member', 'maintainer', 'admin')),
  module_id TEXT REFERENCES modules(id),
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL REFERENCES principals(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  accepted_by TEXT REFERENCES principals(id),
  revoked_at TEXT
);
CREATE INDEX invitations_workspace ON invitations(workspace_id);

CREATE TABLE module_summaries (
  module_id TEXT PRIMARY KEY REFERENCES modules(id),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  summary TEXT NOT NULL,
  updated_by TEXT NOT NULL REFERENCES principals(id),
  updated_at TEXT NOT NULL
);
