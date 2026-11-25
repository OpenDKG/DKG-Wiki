-- 0007_agents.sql - task leases and agent capabilities (SQLite).

ALTER TABLE nodes ADD COLUMN lease_owner TEXT;
ALTER TABLE nodes ADD COLUMN lease_expires_at TEXT;
ALTER TABLE principals ADD COLUMN capabilities_json TEXT NOT NULL DEFAULT '[]';
