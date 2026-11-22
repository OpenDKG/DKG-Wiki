# ADR-0009: SQLite (better-sqlite3) for local state and durable revisions

- Status: Accepted
- Date: 2026-11-21 (revised: revisions are durable, not a cache)

## Context

The bridge needs durable local state for: workspace identity, the global-page ↔
local-page mapping, the full revision history it has verified, an outbox with unique
idempotency keys, peer acknowledgements and message dedupe, poll cursors, and
observed DKG jobs. It must survive crashes mid-transaction, run on a single host,
and require no extra service.

The first draft treated the revision body cache as prunable once the head verified.
That assumed SWM was durable. It is TTL-bounded, so the local store is now the
durability layer that makes late-joiner recovery possible (ADR-0006).

Options: SQLite, a JSON/append-only file, an embedded key-value store, or Postgres.

## Decision

`better-sqlite3`, one file under `BRIDGE_DATA_DIR`, WAL mode, schema versioned in
`schema_meta`, with these contracts:

- `page_state` is the mapping
  `(contextGraphId, global_page_id) ↔ (wiki_site_id, wiki_page_id, path, locale,
  last_applied_rev_id, last_exported_rev_id)`.
- `revisions` is append-only and holds the full Markdown (zlib) plus parents,
  author, hashes and acceptance state. It is **not** a cache; its retention is an
  operator policy, not a timer.
- `accepted_head_ids` is per page and per workspace, because acceptance is local.
- The outbox row and the corresponding state change commit in one transaction.
- Peer ACKs and chat messages are stored so a restart does not re-ask or re-apply.

## Rationale

- **Transactions.** The critical invariant — "outbox row done **and** page_state
  updated, or neither" — is a single transaction. Hand-rolled file formats cannot
  promise that without reimplementing a database.
- **UNIQUE constraints** make the idempotency key and the
  `(pageId, revisionId)` history structural rather than a code convention.
- **Recovery without the network.** A full revision row is enough to rehydrate a KA
  or answer a peer, even when SWM has expired and the wiki is down.
- **Zero operations.** No server, no credentials, no port. The bridge is one process
  plus one file.
- **Performance.** Synchronous driver is fine: work is I/O bound on HTTP, and the
  driver avoids callback overhead and races with an async wrapper.
- **Testability.** `:memory:` gives fast, hermetic unit tests for the DAG and policy.

## Consequences

- Single-writer by design; horizontal scale-out is out of scope, and one bridge owns
  one `(site, graph)` pair (`ARCHITECTURE.md` §6).
- No at-rest encryption; host filesystem permissions are the control (accepted risk
  R3 in `THREAT_MODEL.md`).
- Disk grows with history. Pruning requires (a) another replica's ACK, (b) a
  superseded or accepted state, and (c) the SWM window elapsed. There is no
  automatic prune.
- A native module means a build step for `better-sqlite3`; pnpm's
  `onlyBuiltDependencies` allow-lists exactly that one package, and CI asserts no
  lifecycle scripts appear in `package.json` itself.
- Deployments that need HA must use a shared Postgres variant later — a deliberate
  non-goal for 0.1.

## Alternatives

| Alternative | Rejected because |
| --- | --- |
| JSON files | No atomic multi-record commit; corruption on kill is easy |
| RocksDB / LMDB | Native complexity without the relational queries we actually use |
| Postgres | Extra service to operate for a single-host bridge |
| Object store for bodies | Adds credentials and availability failure modes; SQLite already holds the bytes |
| No local state | Cannot implement idempotency, verification, or recovery |
