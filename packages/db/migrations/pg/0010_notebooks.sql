-- 0010_notebooks.sql - AI Notebook Workspace tables (PostgreSQL).

CREATE TABLE notebooks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  module_id TEXT REFERENCES modules(id),
  title TEXT NOT NULL,
  editor_draft TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL REFERENCES principals(id),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX notebooks_ws ON notebooks(workspace_id, module_id, updated_at);

CREATE TABLE notebook_sources (
  id TEXT PRIMARY KEY,
  notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  source_node_id TEXT REFERENCES nodes(id),
  source_type TEXT NOT NULL,
  title TEXT NOT NULL,
  dkg_ual TEXT,
  content_hash TEXT NOT NULL,
  is_selected BOOLEAN NOT NULL DEFAULT true,
  sync_status TEXT NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('pending', 'indexed', 'error')),
  sync_error TEXT,
  created_by TEXT NOT NULL REFERENCES principals(id),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX notebook_sources_nb ON notebook_sources(notebook_id, is_selected);

CREATE TABLE source_chunks (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES notebook_sources(id) ON DELETE CASCADE,
  notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  heading_path TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  embedding_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX source_chunks_source ON source_chunks(source_id, chunk_index);
CREATE INDEX source_chunks_nb ON source_chunks(notebook_id);

CREATE TABLE notebook_notes (
  id TEXT PRIMARY KEY,
  notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  note_node_id TEXT REFERENCES nodes(id),
  origin_type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  citations_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  promoted_source_id TEXT,
  created_by TEXT NOT NULL REFERENCES principals(id),
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX notebook_notes_nb ON notebook_notes(notebook_id, created_at);

CREATE TABLE notebook_messages (
  id TEXT PRIMARY KEY,
  notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  body TEXT NOT NULL,
  citations_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by TEXT NOT NULL REFERENCES principals(id),
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX notebook_messages_nb ON notebook_messages(notebook_id, created_at);
