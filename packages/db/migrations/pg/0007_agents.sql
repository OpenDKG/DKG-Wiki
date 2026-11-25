-- 0007_agents.sql - task leases and agent capabilities (PostgreSQL).

ALTER TABLE nodes ADD COLUMN lease_owner TEXT;
ALTER TABLE nodes ADD COLUMN lease_expires_at TIMESTAMPTZ;
ALTER TABLE principals ADD COLUMN capabilities_json JSONB NOT NULL DEFAULT '[]'::jsonb;
