-- 0002_search_outbox.sql - keyword search and outbox leasing (SQLite).

ALTER TABLE outbox ADD COLUMN lease_owner TEXT;
ALTER TABLE outbox ADD COLUMN lease_expires_at TEXT;
ALTER TABLE outbox ADD COLUMN last_error TEXT;

CREATE VIRTUAL TABLE node_search USING fts5(
  node_id UNINDEXED,
  text,
  tokenize = 'unicode61'
);
