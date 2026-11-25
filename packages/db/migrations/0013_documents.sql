-- 0013_documents.sql - Documents & File Management Pipeline tables (SQLite).

CREATE TABLE documents (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  module_id TEXT REFERENCES modules(id),
  file_node_id TEXT REFERENCES nodes(id),
  folder_path TEXT NOT NULL DEFAULT '/',
  filename TEXT NOT NULL,
  title TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  current_version INTEGER NOT NULL DEFAULT 1,
  current_sha256 TEXT NOT NULL,
  current_byte_size INTEGER NOT NULL DEFAULT 0,
  extraction_status TEXT NOT NULL DEFAULT 'pending' CHECK (extraction_status IN ('pending', 'indexed', 'failed')),
  extraction_error TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT NOT NULL REFERENCES principals(id),
  updated_by TEXT NOT NULL REFERENCES principals(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX documents_ws_folder ON documents(workspace_id, module_id, folder_path, deleted_at, updated_at);
CREATE UNIQUE INDEX documents_ws_folder_name ON documents(workspace_id, folder_path, filename) WHERE deleted_at IS NULL;

CREATE TABLE document_versions (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  version_number INTEGER NOT NULL,
  object_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  mime_type TEXT NOT NULL,
  extracted_text TEXT NOT NULL DEFAULT '',
  preview_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT NOT NULL REFERENCES principals(id),
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX document_versions_doc_ver ON document_versions(document_id, version_number);
CREATE INDEX document_versions_key ON document_versions(object_key);

CREATE TABLE document_chunks (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  module_id TEXT REFERENCES modules(id),
  chunk_index INTEGER NOT NULL,
  heading_path TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  embedding_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX document_chunks_doc ON document_chunks(document_id, version_number, chunk_index);
CREATE INDEX document_chunks_scope ON document_chunks(workspace_id, module_id);

CREATE VIRTUAL TABLE document_chunk_search USING fts5(
  chunk_id UNINDEXED,
  content,
  tokenize = 'unicode61'
);

CREATE TABLE document_extractions (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  module_id TEXT REFERENCES modules(id),
  proposal_id TEXT REFERENCES proposals(id),
  target_node_id TEXT REFERENCES nodes(id),
  target_type TEXT NOT NULL DEFAULT 'page',
  proposed_title TEXT NOT NULL,
  proposed_body TEXT NOT NULL,
  framed_content TEXT NOT NULL,
  trust TEXT NOT NULL DEFAULT 'untrusted',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  promoted_node_id TEXT REFERENCES nodes(id),
  created_by TEXT NOT NULL REFERENCES principals(id),
  decided_by TEXT REFERENCES principals(id),
  decided_at TEXT,
  decision_note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX document_extractions_doc ON document_extractions(document_id, status, created_at);
CREATE INDEX document_extractions_ws ON document_extractions(workspace_id, status);
