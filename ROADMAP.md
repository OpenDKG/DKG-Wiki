# Roadmap

Phases are ordered so each one is useful alone and testable without the next.
Every phase's exit criteria are in `docs/TEST_PLAN.md` §10; scope decisions are in
`docs/adr/`. Phase names follow the specification: **P1 connection/read-only,
P2 Wiki→DKG, P3 DKG→Wiki + loop prevention, P4 concurrency/DAG/ACKs, P5
recovery/late-joiner, P6 agent MCP, P7 hardening/3-node demo/pilot.**

## P0 — Foundation

Scaffold, CI, research, architecture, protocols, ADRs, issue backlog, PoC harness.
Exit: `pnpm typecheck`, `pnpm test`, `pnpm build` green; gates G1–G7 answered where
the PoC can answer them; planning docs reviewed.

## P1 — Connection and read-only path

- Workspace registration (`workspace` table, one `(site, graph)` pair per bridge).
- PAT auth, site-scoped REST client: page get, search, history.
- Global identity: mint `urn:uuid` page ids on first sight, keep the local mapping.
- JCS revision document + `revisionId` + `contentHash` helpers.
- Cursor persistence in SQLite; resumable full scan.
- Allowlist and private-by-default policy on every read that leads to a write.
Exit: a full site scan produces one revision-ready record per allowlisted page and
survives restart; no page body leaves the machine.

## P2 — DKG write path (Wiki.js → DKG)

- Chunker wired to the envelope; N3 quad builder; KA create
  (`POST /api/knowledge-assets`) → `wm/finalize` → `swm/share`.
- Content-addressed KA names `wj-rev-<pageKey>-<revIdShort>`; duplicate export is
  a no-op.
- Advisory per-workspace head KA; accepted/proposed tips.
- Idempotency key, duplicate suppression, dry-run mode that emits quads only.
Exit: revision visible in the graph with matching hashes; replay writes nothing.

## P3 — Inbound DKG → Wiki.js and loop prevention

- SSE subscriber (`GET /api/events`, `memory_graph_changed`, `project_synced`) with
  reconnect and gap scan; periodic SPARQL poll as backstop.
- Verifier: schema, recomputed `revisionId`, chunk hashes, `contentHash`, parents,
  sender membership, allowlist.
- Durable `revisions` store before apply.
- Fast-forward apply: `PATCH /_api/sites/:siteId/pages/:pageId` for updates,
  `POST .../pages` for creation, `423 pageEditLocked` → `blocked_locked`,
  read-after-write verification, `last_applied_rev_id`.
- Echo suppression: applied-then-captured exports nothing.
Exit: an edit on another installation appears locally within one trigger interval,
and produces no echo revision.

## P4 — Concurrency, revision DAG and replica ACKs

- `parentRevisionIds` on every revision; acceptance sets per workspace.
- Divergence: retain both branches, mark `proposed`, never overwrite; content-equal
  siblings converge without a write.
- Deterministic reconciliation: a merge must cite every tip; expose pending
  proposals.
- Replica ACKs and workspace inventory over `/api/chat`; dedupe; gap detection.
Exit: concurrent edits on two installations are both readable, and a merge resolves
them with no lost branch.

## P5 — Recovery and late joiners

- Durable retention in `revisions` past the SWM TTL; explicit retention policy.
- Inventory comparison → `recovery-request` → selective rehydration into SWM
  preserving `authorIdentity`, `revisionId`, `parentRevisionIds`.
- Chunked `/api/chat` fallback, operator-gated, 64 KiB fragments, audited.
- `UNRECOVERABLE` reporting; `RETENTION_RISK` reporting.
- Drill: kill points, SWM expiry, late join.
Exit: `docs/protocols/RECOVERY_PROTOCOL.md` §6 and the §6 drill pass on a seeded
corpus.

## P6 — Agent MCP surface

- The twelve §21 tools: `wiki_list_workspaces`, `wiki_list_pages`, `wiki_search`,
  `wiki_read_page`, `wiki_get_page_history`, `wiki_create_draft`,
  `wiki_propose_edit`, `wiki_get_pending_proposals`, `wiki_add_source`,
  `wiki_get_related_knowledge`, `wiki_request_recovery`, `wiki_get_sync_status`.
- Untrusted-data envelope on every result; no credentials or raw upstream proxies.
- Proposals and drafts behind policy; approval trace by `submissionId`.
Exit: an agent answers with citations from verified revisions, and a proposed edit
reaches a human approval queue without claiming success.

## P7 — Hardening, three-node demo and pilot

- Threat-model tests, hostile inbound corpus, oversized-input fuzzing, JCS fuzzing.
- Dependency/licence gate, retention and disk-growth checks.
- Three-node demo: Wiki.js A/B/C, edit replication, divergence + merge, late join
  after SWM expiry.
- Tagged `0.1.0` container image and deployment guide; pilot with one operator.
Exit: security checklist signed off; demo script reproducible; release notes list
known gaps.

## Explicitly deferred

- Real-time character-level CRDT co-editing (whole-page revisions with an explicit
  merge are the MVP contract).
- VM/on-chain publishing (ADR-0006).
- Wiki.js 2.x (ADR-0002).
- GraphQL (removed upstream; ADR-0003).
- Block-level sync and per-block conflict handling.
- Storage-module integration (ADR-0001).
- Blob externalization of bodies (not needed under the 3 MiB envelope cap).
- Horizontal scale-out of one workspace (one bridge owns one `(site, graph)` pair).
