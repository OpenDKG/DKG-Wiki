# Architecture

## 1. Position

`wikijs-dkg` is a standalone Node process deployed beside **one** Wiki.js 3.x
instance and **one** DKG V10 node. It touches each only through its public HTTP
API. It is not a plugin, not a storage module, and not a database client
(ADR-0001).

Several such bridges, on independent installations, form a replication network:

```
 Wiki.js A ── bridge A ─┐
 Wiki.js B ── bridge B ─┼──▶ DKG Context Graph (SWM) ◀── revision DAG
 Wiki.js C ── bridge C ─┘
```

The wiki stays the place humans write. The Context Graph is the durable,
queryable, replicated memory that agents read and (with approval) contribute to.
Each bridge is both a producer and a consumer of revisions.

## 2. Components

| Component | Responsibility | Does not |
| --- | --- | --- |
| `config` | Zod-validated env config; loopback-only DKG; refused admin scopes | read files outside `BRIDGE_DATA_DIR` |
| `wikijs client` | Site-scoped REST: read, `PATCH`, create, suggestions; `423` typed | retry a locked page or clear a lock |
| `ingest` | Webhook delivery: header check, record and enqueue | trust or store body content |
| `outbound reconciler` | Poll changed pages, read over REST, enqueue captures | write to Wiki.js |
| `canonicalizer` | Page → revision identity document + envelope + chunks + hashes | decide what to sync |
| `inbound subscriber` | `GET /api/events` SSE + SPARQL poll; enqueue scans | treat an event as content |
| `inbound verifier` | Fetch KA, verify schema/revisionId/contentHash/parents/membership | apply an unverified revision |
| `inbound applier` | Fast-forward `PATCH`/create, `423` handling, read-after-write | merge text, unlock pages, overwrite a path conflict |
| `dag` | Parent tracking, acceptance sets, divergence retention, merge validation | pick a winner by timestamp |
| `dkg client` | KA create/write/finalize/share, head update, job observation | publish to VM (MVP) |
| `chat` | Replica ACKs, inventories, recovery requests; dedupe | carry bodies by default |
| `store` | SQLite: workspace, page state, revisions, outbox, ACKs, cursors | hold secrets |
| `mcp` | The twelve §21 tools, untrusted-data envelopes | proxy raw wiki/DKG credentials |
| `writeback` | Drafts and proposals only | publish or approve |
| `admin api` | `/healthz`, `/readyz`, `/status` on loopback | expose content |

Each component is a module with a narrow interface. Only `store`, `dag` and
`dkg client` hold mutable state, and all three are idempotent by contract.

## 3. Data flow

### Outbound (Wiki.js → DKG)

1. `page:create|edit|rename|delete` arrives (or the poll timer fires).
2. Ingest verifies `Authorization` matches `WIKIJS_WEBHOOK_TOKEN`, then enqueues
   `{siteId, pageId, cause}`. The body is discarded.
3. Worker reads the page with `GET /_api/sites/:siteId/pages/:pageIdOrHash`.
4. Policy check: allowlisted namespace, not private, not a cross-graph move.
5. Canonicalizer mints or loads `globalPageId`, computes `contentHash`, builds the
   JCS revision document and `revisionId`, chunks the Markdown.
6. If the content hash equals the newest local revision's, nothing is written
   (this is also the echo-suppression path, §4).
7. Otherwise: create the revision KA, write chunk quads, finalize, `swm/share`,
   then update the (advisory) head KA.
8. Mark `page_state` and the outbox row done in one SQLite transaction.

### Inbound (DKG → Wiki.js)

1. SSE `memory_graph_changed` (filtered to this Context Graph and `swm`) or
   `project_synced` enqueues a scan; the poll timer is the backstop.
2. Scan reads revision rows from SWM by SPARQL with an overlap window.
3. Verifier fetches the KA, checks schema, recomputes `revisionId`, reassembles
   chunks, checks `contentHash`, resolves parents and membership.
4. The complete revision is persisted in `revisions` before anything else happens.
5. If it extends the local accepted tip, apply with `PATCH` or `POST` (create).
   `423` → `blocked_locked`; path occupied by another global id → `path_conflict`.
6. Read-after-write verifies the content hash; then `last_applied_rev_id` and the
   accepted tip are recorded, and an echo-suppression entry is written.
7. If it diverges, keep it as `proposed`; expose the conflict; never overwrite.

### Coordination (bridge ↔ bridge)

- `replica-ack`, `workspace-inventory`, `recovery-request` over `/api/chat`
  (E2E encrypted and signed upstream, 256 KiB per body, 24 h outbox).
- ACKs are advisory; inventories drive gap detection; recovery requests drive
  rehydration from a peer's durable `revisions` table.

## 4. Loop prevention

Applying a revision must not look like a local edit. The applier records
`(siteId, pageId) → (contentHash, wikiVersionId)` and the capture path refuses to
export content whose hash already equals the applied revision's hash. The check is
content-based, so it survives restarts, version bumps, and webhook reordering.
`SYNC_PROTOCOL.md` §6 has the algorithm and the invariant asserted in tests.

## 5. Why this shape

- **Revisions, not a shared register.** Whole-page Markdown plus a parent DAG gives
  convergent replication with an explicit, auditable merge. Character-level CRDT
  would need a shared session, which Wiki.js does not offer.
- **Global identity, local ids.** A `urn:uuid` page id decouples history from
  `siteId`/`wikiPageId`/`path`, so renames, moves and re-imports cannot fork a
  page's history by accident.
- **Webhook and SSE as hints** removes the need for signatures upstream does not
  offer, and makes ordering irrelevant (ADR-0007).
- **External process** keeps Wiki.js upgradeable and AGPL boundaries clean
  (ADR-0001).
- **SQLite is the durability layer.** SWM is TTL-bounded; local `revisions` is not
  (ADR-0009).
- **No VM publishing** keeps private content off an irreversible surface (ADR-0006).

## 6. Deployment

One container or systemd unit per wiki, one process. Requirements:

- Node `>=22.13.0`
- DKG node reachable on loopback (default `http://127.0.0.1:9200`)
- Wiki.js reachable over HTTPS with a PAT (`pages:read`; `pages` once inbound apply
  ships)
- A private Context Graph the bridge's DKG agent is a member of
- Writable `BRIDGE_DATA_DIR` (SQLite; the durable revision store)

Scaling: one bridge per `(site, graph)` pair. Two bridges on the same site would
race on inbound applies; the `workspace` row records the claim, and startup warns
when the data directory already holds a different `site_id` for the same graph.
Horizontal scale-out of a single workspace is out of scope for 0.1.

### Three-node demo (P7)

```
node1: Wiki.js A + bridge A + DKG node
node2: Wiki.js B + bridge B        (same or peered DKG node)
node3: Wiki.js C + bridge C        (late joiner, starts after A goes offline)
```

Acceptance: an edit on A appears on B and C; concurrent edits on B and C diverge
visibly and merge deterministically; C recovers A's history after SWM expiry.

## 7. Failure behaviour

| Failure | Behaviour |
| --- | --- |
| Wiki.js down | Webhooks stop; polling fails; inbound applies defer; no data loss |
| DKG node down | Outbox grows; revisions retained locally; retries resume |
| SSE dropped | Reconnect with backoff; one scan covers the gap |
| Share needs recovery | Outbox row holds `recovery_job_id`; observe, never resubmit |
| Crash mid-apply | Revision already retained; re-apply is idempotent (hash check) |
| Page locked (`423`) | `blocked_locked`; reported; never unlocked by the bridge |
| Path collision | `path_conflict`; human resolves; never overwritten |
| Divergent revisions | Both retained; `proposed`; deterministic merge required |
| SWM expired | Rehydrate from a peer's `revisions`; else `UNRECOVERABLE` |
| Chunk mismatch | Report `partial`; re-fetch; never splice |
| Clock skew | Timestamps are advisory; ordering comes from parent links |

## 8. Observability

- Structured Pino logs, one line per state transition, tokens redacted.
- `GET /status`: outbound cursor, inbound cursor, outbox depth by state, conflicts
  (`divergent`, `blocked_locked`, `path_conflict`), open recovery requests, SSE
  connection state, unacked revisions.
- Metrics (P7): `capture_lag_seconds`, `apply_lag_seconds`, `outbox_depth{state}`,
  `chunk_failures_total`, `share_recovery_open`, `divergent_pages`,
  `recovery_requests_open`, `rehydration_failures_total`, `echo_suppressed_total`.

## 9. Extension points

- New sources: another wiki engine or CMS implements the same `SourceAdapter`
  (list changed pages, fetch page) and reuses the canonicalizer and DKG writer.
- New consumers: MCP is one adapter; a search UI or RAG pipeline reads the same
  revisions.
- VM publishing: a separate, explicitly authorized publisher (ADR-0006).
