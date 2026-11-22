# Changelog

All notable changes are recorded here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow SemVer.

## [Unreleased]

### Added

- P2 Wiki.js → DKG write path: deterministic `wjd:Revision`/`wjd:Chunk` quads,
  content-addressed revision KAs with `revIdShort` collision widening and
  `…-p2` splitting, outbox worker (create → finalize → share, 503 recovery jobs,
  backoff, owner-conflict dedupe), advisory `wjd:Head` repair, REST re-read
  capture with tombstones, and a deduplicating webhook handler.
- `sync --dry-run` now emits a deterministic quad digest and per-workspace diff;
  live `sync` captures, drains the outbox and repairs heads without `vm/publish`.
- P1 read-only foundation: multi-workspace Zod configuration (loopback-only DKG,
  forbidden admin scopes refused), JCS revision envelopes and chunking, namespace
  and cross-graph policy, revision-DAG decisions, the SQLite store from
  `DATA_MODEL.md`, typed Wiki.js and DKG V10 clients, and the `wikijs-dkg` CLI
  (`doctor`, `init`, `workspace list`, `sync --dry-run`).
- Section 33 planning baseline: research, architecture, protocols, test plan,
  bounty alignment, and ADRs 0001–0010.
- TypeScript/pnpm scaffold: Zod config loading, Pino logger, MUTF-8 Markdown
  chunker with round-trip tests, in-memory SQLite and N3 smoke coverage.
- CI: typecheck, tests, build, plus guards for licence, Node engine, and the
  absence of install lifecycle scripts.

### Changed

- Replaced the single-wiki, one-way interpretation with revision-based
  **bidirectional replication**: global `urn:uuid` page ids, content-addressed
  `revisionId` (RFC 8785 JCS SHA-256), `parentRevisionIds`, and per-workspace
  acceptance sets. Real-time character-level CRDT stays out of scope.
- Inbound DKG → Wiki.js sync specified: SSE (`GET /api/events`) plus SPARQL poll,
  hash-verified fetch, durable local retention, `PATCH` apply, `423 pageEditLocked`
  handling, read-after-write verification, and echo suppression.
- Concurrency policy: divergent branches retained as `proposed`; deterministic
  merge that must cite every tip; no silent last-writer-wins.
- Recovery: local revision durability past the SWM TTL, replica ACKs and workspace
  inventories over `/api/chat`, selective rehydration preserving original identity,
  and an operator-gated chunked chat fallback.
- MCP surface aligned to specification §21 (12 tools) with untrusted-data framing
  and no raw credentials or upstream proxy for ordinary agents.
- Roadmap re-cut to P1 connection, P2 Wiki→DKG, P3 DKG→Wiki + loop prevention,
  P4 DAG/ACKs, P5 recovery/late joiner, P6 agent MCP, P7 hardening/3-node demo.

### Verified

- Wiki.js `3.5.0` (`860f83ac861fc14db3778e404dd6eafefeb4c502`): `PATCH` is the page
  update verb; edit-locked pages answer `423 pageEditLocked`; no `isPrivate` field
  exists in the page API or model.
- DKG `v10.0.27` (`c97d978f0b70d7c6a3fe7b9cbf0f8afc106a7ca6`), floor `>=10.0.23`.
- DKG safe RDF literal ceiling: 60,000 Java MUTF-8 bytes.
- DKG SSE `GET /api/events` with `memory_graph_changed` and `project_synced`.
- DKG chat is E2E encrypted (XChaCha20-Poly1305 over X25519) and Ed25519-signed,
  capped at 256 KiB per body, with a 24 h outbox retry window.

[Unreleased]: https://github.com/OpenDKG/wikijs-dkg/commits/main
