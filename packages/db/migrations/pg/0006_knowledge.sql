-- 0006_knowledge.sql - page bodies and agent proposals (PostgreSQL).

ALTER TABLE nodes ADD COLUMN body TEXT NOT NULL DEFAULT '';

CREATE TABLE proposals (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES nodes(id),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  base_version INTEGER NOT NULL,
  body TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  author_principal_id TEXT NOT NULL REFERENCES principals(id),
  status TEXT NOT NULL CHECK (status IN ('open', 'accepted', 'rejected', 'superseded')),
  decided_by TEXT REFERENCES principals(id),
  decided_at TIMESTAMPTZ,
  decision_note TEXT,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX proposals_node ON proposals(node_id, status);
