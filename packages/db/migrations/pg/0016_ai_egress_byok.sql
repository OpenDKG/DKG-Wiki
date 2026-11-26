-- 0016_ai_egress_byok.sql - AI data-egress policy, consent and encrypted BYOK keys (PostgreSQL). ADR-0019.
-- Deployment-local: none of these tables is part of EXPORT_TABLES (see src/export.ts).

CREATE TABLE workspace_ai_settings (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
  llm_egress_policy TEXT NOT NULL DEFAULT 'local_only' CHECK (llm_egress_policy IN ('local_only', 'byok_approved', 'disabled')),
  consent_recorded_at TIMESTAMPTZ,
  consent_by TEXT REFERENCES principals(id),
  updated_by TEXT NOT NULL REFERENCES principals(id),
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE module_ai_settings (
  module_id TEXT PRIMARY KEY REFERENCES modules(id),
  llm_egress_policy TEXT NOT NULL CHECK (llm_egress_policy IN ('local_only', 'byok_approved', 'disabled')),
  updated_by TEXT NOT NULL REFERENCES principals(id),
  updated_at TIMESTAMPTZ NOT NULL
);

-- owner_principal_id = '' is the workspace-shared key; otherwise the owning human principal.
-- ciphertext is AES-256-GCM (`v1.<iv>.<tag>.<data>`) bound to workspace + owner + provider as AAD.
CREATE TABLE ai_byok_keys (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  owner_principal_id TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL CHECK (provider IN ('openai', 'anthropic', 'gemini')),
  model TEXT,
  base_url TEXT,
  ciphertext TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES principals(id),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE (workspace_id, owner_principal_id)
);
