-- SPDX-License-Identifier: GPL-3.0-or-later
-- Cloudflare D1 schema for the unified DKG Swarm Community Hub Worker ($0/mo free tier).

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL,
  redirect_uris_json TEXT NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  grant_types_json TEXT NOT NULL,
  response_types_json TEXT NOT NULL,
  scope TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  token_kind TEXT NOT NULL CHECK(token_kind IN ('access', 'refresh')),
  token_family_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  resource TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  writer_grant_id TEXT,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_family ON oauth_tokens(token_family_id);

CREATE TABLE IF NOT EXISTS writer_codes (
  code_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL UNIQUE,
  memo TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS community_missions (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('social_brief', 'collective_push')),
  context_graph_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  expires_at TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  mission_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_missions_graph_status ON community_missions(context_graph_id, status, expires_at);

CREATE TABLE IF NOT EXISTS wm_staging_drafts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('wm_draft', 'mission_contribution')),
  context_graph_id TEXT NOT NULL,
  mission_id TEXT,
  contributor_family_hash TEXT NOT NULL,
  slug_or_handle TEXT,
  status TEXT NOT NULL DEFAULT 'staged_wm' CHECK(status IN ('staged_wm', 'approved', 'rejected')),
  payload_json TEXT NOT NULL,
  review_notes TEXT,
  reviewed_by TEXT,
  reviewed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_staging_status ON wm_staging_drafts(status, created_at);

CREATE TABLE IF NOT EXISTS swm_entries (
  id TEXT PRIMARY KEY,
  context_graph_id TEXT NOT NULL,
  title TEXT NOT NULL,
  text TEXT NOT NULL,
  source_url TEXT,
  publisher TEXT,
  source_tier TEXT,
  published_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_swm_graph_created ON swm_entries(context_graph_id, created_at);

CREATE TABLE IF NOT EXISTS policy_documents (
  version INTEGER PRIMARY KEY,
  context_graph_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  policy_json TEXT NOT NULL,
  published_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS activity_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family_hash TEXT NOT NULL,
  tool TEXT,
  graph_id TEXT NOT NULL,
  ok INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activity_created ON activity_events(created_at);

CREATE TABLE IF NOT EXISTS cached_kv (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Pre-seed legacy client_id "grok" with all 8 redirect URIs from OpenDKG/dkgswarm/oauth.mjs.
INSERT OR IGNORE INTO oauth_clients (
  client_id,
  client_name,
  redirect_uris_json,
  token_endpoint_auth_method,
  grant_types_json,
  response_types_json,
  scope,
  created_at
) VALUES (
  'grok',
  'Grok',
  '["https://grok.com/auth/mcp/callback","https://grok.com/connectors/oauth/callback","https://grok.com/api/mcp/oauth/callback","https://grok.com/connectors-oauth-exchange-code/","https://x.ai/oauth/callback","https://www.cursor.com/agents/mcp/oauth/callback","https://cursor.com/agents/mcp/oauth/callback","http://localhost:8787/callback"]',
  'none',
  '["authorization_code","refresh_token"]',
  '["code"]',
  'dkg:read dkg:write',
  '2026-12-19T00:00:00.000Z'
);
