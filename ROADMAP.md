# Roadmap

Phases are ordered so each one is useful alone and testable without the next.
Every phase's exit criteria are in `docs/TEST_PLAN.md`; scope decisions are in
`docs/adr/`.

## P0 — Foundation (this commit)

Scaffold, CI, research, architecture, protocols, ADRs, issue backlog.
Exit: `pnpm typecheck`, `pnpm test`, `pnpm build` green; planning docs reviewed.

## P1 — Wiki.js read path

- PAT auth, site-scoped REST client (`GET /_api/sites/:siteId/pages/:pageIdOrHash`,
  search, history).
- Page → `RevisionEnvelope` canonical form (stable JSON, deterministic ordering).
- Cursor persistence in SQLite; resumable full scan.
Exit: a full site scan produces one envelope per page and survives restart.

## P2 — DKG write path

- Chunker wired to envelope; N3 quad builder; KA create (`POST /api/knowledge-assets`)
  → `wm/finalize` → `swm/share`.
- Head KA per page; idempotency key and duplicate suppression.
- Dry-run mode that emits quads without writing.
Exit: revision visible in the graph with matching chunk hashes; replay writes nothing.

## P3 — Ingest and reconciliation

- Webhook receiver: header check, body discarded, event enqueued.
- Reconciler: poll delta by `updatedAt`, verify head KA, repair gaps, handle
  rename/delete/restore.
Exit: edits made during a DKG outage converge after recovery with no duplicates.

## P4 — Agent retrieval

- SQLite text index over envelopes; `search_pages`, `get_revision`, `list_chunks`,
  `graph_status` MCP tools.
- Pointer-only manifests over `/api/chat` (ack/recovery), no bodies.
Exit: an agent answers a question from graph content with correct citations.

## P5 — Agent write-back

- Wiki.js edit suggestions (`POST .../suggestions/self`) behind policy.
- Direct write only inside a delegated namespace, with approval rules enabled.
Exit: proposal → human approval → new revision captured, all traced by one ID.

## P6 — Recovery and observability

- Outbox replay, DKG share-job observation, partial-replication detection.
- Metrics: cursor lag, outbox depth, chunk failures, share recovery states.
Exit: `docs/protocols/RECOVERY_PROTOCOL.md` drill passes on a seeded corpus.

## P7 — Hardening and release

- Threat-model tests, oversized-input fuzzing, dependency/licence gate, docs pass.
- Tagged `0.1.0` container image and deployment guide.
Exit: security checklist signed off; release notes list known gaps.

## Explicitly deferred

- VM/on-chain publishing (ADR-0006).
- Wiki.js 2.x (ADR-0002).
- GraphQL (removed upstream; ADR-0003).
- Two-way live editing, CRDT, per-block sync.
- Storage-module integration (ADR-0001).
- Blob externalization of bodies (not needed under the 3 MiB envelope cap).
