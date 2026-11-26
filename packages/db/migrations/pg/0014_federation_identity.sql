-- 0014_federation_identity.sql - Persistent local federation node keypair storage (PostgreSQL).

CREATE TABLE federation_node_identity (
  slot TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  ed25519_public_key TEXT NOT NULL,
  ed25519_private_key TEXT NOT NULL,
  x25519_public_key TEXT NOT NULL,
  x25519_private_key TEXT NOT NULL,
  encrypted BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
