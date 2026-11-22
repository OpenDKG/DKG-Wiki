# ADR-0009: SQLite (better-sqlite3) for local state

- Status: Accepted
- Date: 2026-11-21

## Context

The bridge needs durable local state for: page→revision mapping, an outbox with
unique idempotency keys, a chunk cache for replay, a poll cursor, and observed DKG
jobs. It must survive crashes mid-transaction, run on a single host, and require no
extra service.

Options: SQLite, a JSON/append-only file, an embedded key-value store, or Postgres.

## Decision

`better-sqlite3`, one file under `BRIDGE_DATA_DIR`, WAL mode, schema versioned in
`schema_meta`.

## Rationale

- **Transactions.** The critical invariant — "outbox row done **and** page_state
  updated, or neither" — is a single transaction. Hand-rolled file formats cannot
  promise that without reimplementing a database.
- **UNIQUE constraints** make the idempotency key enforcement structural rather than
  a code convention.
- **Zero operations.** No server, no credentials, no port. The bridge is one process
  plus one file.
- **Performance.** Synchronous driver is fine: capture is I/O bound on HTTP, and the
  driver avoids callback overhead and race conditions with an async wrapper.
- **Testability.** `:memory:` gives fast, hermetic unit tests.

## Consequences

- Single-writer by design; horizontal scale-out is out of scope (documented
  limitation, `ARCHITECTURE.md` §5).
- No at-rest encryption; host filesystem permissions are the control (accepted risk
  R3 in `THREAT_MODEL.md`).
- A native module means a build step for `better-sqlite3`; pnpm's
  `onlyBuiltDependencies` allow-lists exactly that one package, and CI asserts no
  lifecycle scripts appear in `package.json` itself.
- Deployments that need HA must use a shared Postgres variant later — a deliberate
  non-goal for 0.1.

## Alternatives

| Alternative | Rejected because |
| --- | --- |
| JSON files | No atomic multi-record commit; corruption on kill is easy |
| RocksDB / LMDB | Native complexity without relational queries we actually use |
| Postgres | Extra service to operate for a single-host bridge |
| No local state | Cannot implement idempotency or recovery |
