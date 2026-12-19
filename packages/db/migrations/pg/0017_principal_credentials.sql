-- SPDX-License-Identifier: GPL-3.0-or-later
-- Persist principal_credentials in schema migrations so exports and restores include login handles and password hashes.

CREATE TABLE IF NOT EXISTS principal_credentials (
  principal_id TEXT PRIMARY KEY REFERENCES principals(id),
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  dkg_identity_anchor TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
