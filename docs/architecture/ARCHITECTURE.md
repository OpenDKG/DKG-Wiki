# Architecture

Status labels: `Implemented`, `Tested with mocks`, `Verified against live upstream`,
`Proposed`, `Deferred`, `Blocked` (definitions in `README.md`).

## 1. Position

`wikijs-dkg` is a **Shared Wiki** product. One authoritative Wiki.js 3.x wiki holds
what the team agreed on; a standalone Node bridge beside it exports accepted pages as
immutable revisions into the team's DKG V10 Context Graph, where agents can retrieve
them with a verifiable citation. The bridge touches Wiki.js and the DKG node only
through their public HTTP APIs. It is not a plugin, not a storage module, and not a
database client (ADR-0001).

| Mode | Shape | Status |
| --- | --- | --- |
| **A — Shared Wiki** (default) | One Wiki.js + Postgres, one bridge, one DKG node, one Shared Context Graph; coworker agents read it | Mode switch + export **Implemented**, **Tested with mocks**; agent surface **Proposed** |
| **B — Protected Shared Wiki** | Mode A + backup/restore (`mode: protected`) | **Proposed** |
| **C — Federated Wiki** | Several independent Wiki.js sites replicate revisions through one graph | **Implemented**, **Tested with mocks**; optional, **Deferred** |

```
Mode A (default)

 humans ──▶ Wiki.js 3.x + Postgres (authoritative)
                 ▲   │
   suggestions   │   └── webhook (hint) ──▶ bridge ──▶ SWM revision KA
   (no PATCH)    │                              │           │
                 └──────────────────────────────┘           ▼
                                                    Shared Context Graph
                                                            ▲
                                              read/query ───┘
                                        coworker DKG nodes & agents
```

Mode C is preserved in the same repository behind `mode: federated` and is described
in §5. It is not the default and is not required to run Mode A.

## 2. Components

| Component | Responsibility | Does not | Status |
| --- | --- | --- | --- |
| `config` | Zod-validated env config; `mode`, `inbound.mode`, loopback-only DKG, refused admin scopes | read files outside `BRIDGE_DATA_DIR`; allow `inbound.mode: federated-apply` outside `mode: federated` | **Implemented**, **Tested with mocks** |
| `wikijs client` | Site-scoped REST: read, search, history, suggestions; `PATCH`/create gated by mode; `423` typed | retry a locked page, clear a lock, or `PATCH` in shared mode | **Implemented**, **Tested with mocks** |
| `ingest` | Webhook delivery: header check, record and enqueue | trust or store body content | **Implemented**, **Tested with mocks** |
| `outbound reconciler` | Poll changed pages, read over REST, enqueue captures | write to Wiki.js | **Implemented**, **Tested with mocks** |
| `canonicalizer` | Page → revision identity document + envelope + chunks + hashes | decide what to sync | **Implemented**, **Tested with mocks** |
| `inbound subscriber` | `GET /api/events` SSE + SPARQL poll; enqueue scans | treat an event as content | **Implemented** (Mode C), **Tested with mocks** |
| `inbound verifier` | Fetch KA, verify schema/revisionId/contentHash/parents/membership | apply an unverified revision | **Implemented**, **Tested with mocks** |
| `inbound applier` | Mode C: fast-forward `PATCH`/create, `423`, read-after-write. Mode A: route to Wiki.js suggestions only | merge text, unlock pages, overwrite a path conflict, or auto-apply in shared mode | Mode C path **Implemented**; Mode A proposal routing **Proposed** |
| `dag` | Parent tracking, acceptance sets, divergence retention, merge validation | pick a winner by timestamp | **Implemented**, **Tested with mocks** (Mode C) |
| `dkg client` | KA create/write/finalize/share, head update, job observation | publish to VM (MVP) | **Implemented**, **Tested with mocks** |
| `chat` | Replica ACKs, inventories, recovery requests; dedupe | carry bodies by default | **Implemented** (coordination), **Tested with mocks**; rehydration **Proposed** |
| `store` | SQLite: workspace, page state, revisions, outbox, ACKs, cursors | hold secrets | **Implemented**, **Tested with mocks** |
| `mcp` (bridge) | DKG-native tools with untrusted-data envelopes | proxy raw wiki CRUD or DKG credentials | **Proposed** |
| `backup` | Mode B: Postgres, config, assets, SQLite; checksums; restore drill | store backups in the graph | **Proposed** |
| `admin api` | `/healthz`, `/readyz`, `/status` on loopback | expose content | **Proposed** (CLI `doctor` exists) |

Only `store`, `dag` and `dkg client` hold mutable state, and all three are idempotent
by contract. `mode` is a root configuration field, not a per-workspace one: authorisation is a
deployment decision, and a process serves one mode. Changing it means editing the
configuration and restarting, never a per-page override.

## 3. Mode A data flow

### 3.1 Wiki.js → graph (export)

1. `page:create|edit|rename|delete` arrives (or the poll timer fires).
2. Ingest verifies `Authorization` matches `WIKIJS_WEBHOOK_TOKEN`, then enqueues
   `{siteId, pageId, cause}`. The body is discarded.
3. Worker reads the page over `GET /_api/sites/:siteId/pages/:pageIdOrHash`.
4. Policy check: allowlisted namespace, not private, published, not a cross-graph
   move.
5. Canonicalizer mints or loads `globalPageId`, computes `contentHash`, builds the
   JCS revision document and `revisionId`, chunks the Markdown.
6. If the content hash equals the newest local revision's, nothing is written.
7. Otherwise: create the revision KA, write chunk quads, finalize, `swm/share`, then
   update the (advisory) head KA.
8. Mark `page_state` and the outbox row done in one SQLite transaction.
9. Record **two independent statuses**: `local-shared` (the node confirmed
   `swmShared: true`) and `peer-delivered` (a peer ACK or verified pull). The second
   is not implied by the first (§3.3).

### 3.2 Graph → Wiki.js (proposals only)

Shared mode has **no page overwrite path**. There are three inbound actions, all
human-gated:

1. **Suggestion routing.** A DKG-authored change that names a page becomes a Wiki.js
   edit suggestion (`PUT .../suggestions/self`) when the bridge is so configured, or
   a message to the reviewer with the exact proposed text and rationale. It is never
   a `PATCH`.
2. **Annotation/comment.** A note that does not change text becomes a Wiki.js comment
   where the API allows it, or a bridge note KA linked to the page.
3. **Draft creation.** A new page may be created unpublished under a delegated
   prefix, only when `write.enabled` and approval rules exist.

The reviewer approves in Wiki.js. The approval fires `submission:*`, the next capture
exports the reviewer's write, and the revision is attributed to the reviewer — the
original DKG author is recorded only as provenance in the proposal metadata.

### 3.3 Local share vs peer delivery

On a zero-chain graph, `swm/share` can answer `201 swm-shared` while member peers
answer `503 CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE` and read `0` bindings
(`FEASIBILITY_REPORT.md` §3.1, §3.2). Therefore:

- `local-shared` means "this node holds the KA and confirmed it locally". It is not
  replication.
- `peer-delivered` requires a peer ACK over `/api/chat` or a verified pull from the
  peer's own store.
- A coworker agent may query the **same** node's SWM directly, or a peer node only
  when delivery is verified. Any UI or tool output that cannot distinguish these must
  say `local-shared, delivery unverified`.

This is why Mode A works on one host without any chain, and why a multi-node pilot
(Milestone F) measures delivery instead of assuming it.

### 3.4 Mode B backup flow

```
Postgres dump ─┐
Wiki.js config ─┤
assets/        ├──▶ encrypted backup target (operator-owned) ──▶ restore drill
bridge SQLite ─┘                                               (clean host)
```

- The backup is **outside** the graph. A graph revision is a knowledge record, not a
  database backup, and must never be used to restore users, page rules or assets.
- Restore order: Postgres → Wiki.js config/assets → bridge SQLite → start Wiki.js →
  start bridge → verify page hashes and `revisionId` continuity → one capture cycle.
- RPO/RTO and the exact drill are in `docs/protocols/RECOVERY_PROTOCOL.md` §3 and
  ADR-0013.

## 4. Loop prevention (Mode C applies; Mode A has no inbound write)

Applying a revision must not look like a local edit. The applier records
`(siteId, pageId) → (contentHash, wikiVersionId)` and the capture path refuses to
export content whose hash already equals the applied revision's hash. The check is
content-based, so it survives restarts, version bumps, and webhook reordering.
`SYNC_PROTOCOL.md` §6 has the algorithm and the invariant asserted in tests.

In Mode A the same content check still prevents a re-export after a suggestion is
approved and captured, but there is no inbound page write to suppress.

## 5. Mode C federation boundary (preserved)

```
 Wiki.js A ── bridge A ─┐
 Wiki.js B ── bridge B ─┼──▶ one Context Graph (SWM) ◀── revision DAG
 Wiki.js C ── bridge C ─┘
```

- No authoritative site; revisions replicate in both directions.
- Global `urn:uuid` page identity decouples history from `siteId`, `wikiPageId` and
  `path`.
- Divergent branches are retained as `proposed`; a merge must cite every tip.
- Recovery rehydrates retained revisions from a peer after SWM expires.
- Enabled only with `mode: federated`. The full protocol remains in
  `docs/protocols/SYNC_PROTOCOL.md` §Modes and §4–§9, and the tests remain in CI as
  Mode C regression tests.

Mode A and Mode C share the canonicalizer, store, DKG client and outbound capture.
They differ in **authority** (one wiki vs a DAG) and in **inbound behaviour**
(proposals vs verified apply). Keeping one codebase with an explicit mode is cheaper
and safer than two forks, and it keeps the DAG honest where it is used.

## 6. Why this shape

- **One authoritative wiki is what a team actually has.** Most deployments have one
  wiki, not three. Making federation the default forced a merge workflow and a
  conflict UI onto users who never needed them.
- **Agents need memory, not a second editor.** Export plus verified citations gives
  agents durable knowledge without giving them a write path into accepted text.
- **Reusing native `/_mcp` avoids duplicating wiki CRUD.** The wiki already enforces
  page rules and authorship; a parallel CRUD surface would drift and widen risk.
- **Revisions, not a shared register.** Whole-page Markdown plus a parent DAG gives
  convergent replication with an explicit, auditable merge where federation is used.
- **Webhook and SSE as hints** removes the need for signatures upstream does not
  offer, and makes ordering irrelevant (ADR-0007).
- **External process** keeps Wiki.js upgradeable and AGPL boundaries clean
  (ADR-0001).
- **SQLite is the durability layer.** SWM is TTL-bounded; local `revisions` is not
  (ADR-0009). Postgres is the wiki's durability layer, and Mode B backs it up.
- **No VM publishing** keeps private content off an irreversible surface (ADR-0006).

## 7. Deployment

### Mode A / B single host

One container or systemd unit per wiki, one process. Requirements:

- Node `>=22.13.0`
- DKG node reachable on loopback (default `http://127.0.0.1:9200`)
- Wiki.js reachable over HTTPS with a PAT (`pages:read`; `pages` for suggestions,
  `approvals` for proposal status)
- A private Context Graph the bridge's DKG agent is a member of
- Writable `BRIDGE_DATA_DIR` (SQLite; the durable revision store)
- Mode B: a backup target the operator controls

`wikijs-dkg serve` is the single long-lived process. It binds loopback only, runs one
serialized cycle at a time, and wakes on each workspace's `pollIntervalMs` or a
bounded webhook hint. Planning is the default (`dryRun: true`); a live cycle first
proves the Wiki.js token is not administrative and that the bridge agent is a current
member of the workspace graph. `/healthz` is liveness only; `/readyz` is `200` only
after a successful permitted cycle. Shutdown waits for an issued mutation to finish,
then stops at the next work-item boundary. Docker/systemd packaging is a later
increment (`docs/BACKLOG.md` D2).

### Mode C / three-node pilot

```
node1: Wiki.js A + bridge A + DKG node
node2: Wiki.js B + bridge B        (same or peered DKG node)
node3: Wiki.js C + bridge C        (late joiner, starts after A goes offline)
```

Acceptance: an edit on A appears on B and C; concurrent edits diverge visibly and
merge deterministically; C recovers A's history after SWM expiry. For a Mode A
pilot, replace "appears on B and C" with "a coworker agent reads it through a
verified path", and report `peer-delivered` honestly.

Scaling: one bridge per `(site, graph)` pair. Two bridges on the same site would race
on inbound applies; the `workspace` row records the claim. Horizontal scale-out of a
single workspace is out of scope for 0.1.

## 8. Failure behaviour

| Failure | Behaviour |
| --- | --- |
| Wiki.js down | Webhooks stop; polling fails; no data loss; export resumes |
| DKG node down | Outbox grows; revisions retained locally; retries resume |
| SSE dropped (Mode C) | Reconnect with backoff; one scan covers the gap |
| Share needs recovery | Outbox row holds `recovery_job_id`; observe, never resubmit |
| Local share, no peer ACK | Report `local-shared`; do not claim delivery; retry manifests |
| Crash mid-apply | Revision already retained; re-apply is idempotent (hash check) |
| Page locked (`423`) | `blocked_locked`; reported; never unlocked by the bridge |
| Path collision | `path_conflict`; human resolves; never overwritten |
| Divergent revisions (Mode C) | Both retained; `proposed`; deterministic merge required |
| SWM expired (Mode C) | Rehydrate from a peer's `revisions`; else `UNRECOVERABLE` |
| Postgres lost (Mode A) | Restore from Mode B backup; graph is not a substitute |
| Chunk mismatch | Report `partial`; re-fetch; never splice |
| Clock skew | Timestamps are advisory; ordering comes from parent links |

## 9. Observability

- Structured Pino logs, one line per state transition, tokens redacted.
- `/status` (Implemented for the service; **tested with mocks**): effective dry-run,
  service state, cycle timing/counters, and per-workspace outbox depth, open
  proposals, recovery counts, unacked revisions and
  `delivery{local_shared, peer_delivered}` counts. It reuses the same collector as
  `workspace status`; no raw sync report, path, title, body or upstream error text.
- Metrics (Milestone F): `capture_lag_seconds`, `apply_lag_seconds`,
  `outbox_depth{state}`, `local_shared_total`, `peer_acked_total`,
  `chunk_failures_total`, `share_recovery_open`, `divergent_pages`,
  `recovery_requests_open`, `rehydration_failures_total`,
  `echo_suppressed_total`, `backup_age_seconds`, `restore_drill_last_success`.

## 10. Extension points

- New sources: another wiki engine or CMS implements the same `SourceAdapter`
  (list changed pages, fetch page) and reuses the canonicalizer and DKG writer.
- New consumers: MCP is one adapter; a search UI or RAG pipeline reads the same
  revisions.
- New proposal sources: a DKG note or an external agent can feed the proposal router
  without gaining a page write.
- VM publishing: a separate, explicitly authorized publisher (ADR-0006).
