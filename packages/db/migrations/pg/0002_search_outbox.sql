-- 0002_search_outbox.sql - keyword search and outbox leasing (PostgreSQL).

ALTER TABLE outbox ADD COLUMN lease_owner TEXT;
ALTER TABLE outbox ADD COLUMN lease_expires_at TIMESTAMPTZ;
ALTER TABLE outbox ADD COLUMN last_error TEXT;

CREATE TABLE node_search (
  node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  search_vector TSVECTOR NOT NULL
);
CREATE INDEX node_search_vector ON node_search USING GIN(search_vector);
