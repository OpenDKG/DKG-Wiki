# Architecture

## 1. Position

`wikijs-dkg` is a standalone Node process. It is deployed beside a Wiki.js 3.x
instance and a DKG V10 node, and touches each only through its public HTTP API.
It is not a plugin, not a storage module, and not a database client (ADR-0001).

```
                 ┌──────────────── wikijs-dkg ────────────────┐
Wiki.js 3.x      │                                            │      DKG V10 node
  │  webhook ───▶│ ingest ──▶ work queue ──▶ canonicalizer ──┐│
  │              │              ▲                            ││
  │◀─ REST ──────│ reconciler ──┘                            ├┼──▶ KA lifecycle
  │  /_api       │              │                            ││    (create/wm/swm)
  │              │              ▼                            ││
  │              │        SQLite state ◀── outbox ───────────┘│
  │              │              ▲                            ││
  agents ◀─ MCP ─│ mcp server ──┘                            ││──▶ /api/chat (pointers)
                 └────────────────────────────────────────────┘
```

## 2. Components

| Component | Responsibility | Does not |
| --- | --- | --- |
| `config` | Zod-validated env config; loopback-only DKG, no admin tokens | read files outside `BRIDGE_DATA_DIR` |
| `ingest` | Accept webhook deliveries, verify the configured header, record and enqueue | trust or store body content |
| `reconciler` | Poll changed pages by cursor, read pages over REST, enqueue revisions | write to Wiki.js |
| `canonicalizer` | Page → `RevisionEnvelope` + ordered chunks + SHA-256 | decide what to sync |
| `dkg client` | KA create/write/finalize/share, head update, job observation | publish to VM (MVP) |
| `store` | SQLite: page state, cache, outbox, cursor, job observations | hold secrets |
| `mcp` | Read tools plus proposal tools for agents | bypass Wiki.js approvals |
| `writeback` | Propose edits (default), direct write only in a delegated namespace | write outside that namespace |
| `admin api` | `/healthz`, `/readyz`, `/status` on loopback | expose content |

Each component is a module with a narrow interface; only `store` and `dkg client`
hold mutable state, and both are idempotent by contract.

## 3. Data flow

### Capture (Wiki.js → DKG)

1. `page:create|edit|rename|delete` arrives (or the poll timer fires).
2. Ingest verifies `Authorization` matches `WIKIJS_WEBHOOK_TOKEN`, then enqueues
   `{siteId, pageId, cause}`. The body is discarded.
3. Worker reads the page with `GET /_api/sites/:siteId/pages/:pageIdOrHash`.
4. Canonicalizer produces the envelope; `sourceSha256` over the Markdown plus the
   metadata that affects meaning (path, locale, title, versionId).
5. If `page_state.source_sha256` already matches, nothing is written.
6. Otherwise: cache chunk bodies locally, create the revision KA, write chunk
   quads, finalize, `swm/share`, then update the head KA.
7. Mark `page_state` and the outbox row done in one SQLite transaction.

### Retrieval (agents ← DKG)

MCP tools read from the local index for speed and from the DKG node for
authoritative reads. Both return the same envelope shape and hashes, so an answer
can be verified regardless of path.

### Proposal (agents → Wiki.js)

`propose_edit` calls `POST /_api/sites/:siteId/pages/:pageId/suggestions/self`.
Approval is a human action in Wiki.js. The next capture cycle sees the resulting
revision and syncs it like any other edit.

## 4. Why this shape

- **Webhook as hint** removes the need for signature verification that upstream
  does not offer, and makes ordering irrelevant (ADR-0007).
- **External process** keeps Wiki.js upgradeable and AGPL boundaries clean
  (ADR-0001).
- **SQLite** gives transactional outbox semantics without running a database, and
  survives restarts on a single host (ADR-0009).
- **Head + immutable revisions** means a reader can always answer "what is current"
  with one KA lookup, while history stays append-only (ADR-0005).

## 5. Deployment

Single container or systemd unit, one process. Requirements:

- Node `>=22.13.0`
- DKG node reachable on loopback (default `http://127.0.0.1:9200`)
- Wiki.js reachable over HTTPS with a `pages:read` PAT
- A private Context Graph the bridge's DKG agent is a member of
- Writable `BRIDGE_DATA_DIR` (SQLite + chunk cache)

Scaling: one bridge per site per host. Two bridges on the same site would double
writes; the head KA update is idempotent, so the failure mode is wasted work, not
divergence. Horizontal scale-out is explicitly out of scope for 0.1.

## 6. Failure behaviour

| Failure | Behaviour |
| --- | --- |
| Wiki.js down | Webhooks stop; poll fails; outbox drains what it has; no data loss, cursor unchanged |
| DKG node down | Outbox grows; revisions cached; retries resume; nothing lost while `BRIDGE_DATA_DIR` exists |
| Share needs recovery | Outbox row holds `recovery_job_id`; worker observes, never resubmits |
| Crash mid-write | SQLite transaction boundary: either the outbox row is pending (retry) or complete |
| Chunk mismatch on read | Report `partial: true` with missing indices; never fabricate |
| Clock skew | Timestamps are advisory; ordering comes from `updatedAt` + `wikiVersionId`, not local time |

## 7. Observability

- Structured Pino logs, one line per state transition, tokens redacted.
- `GET /status`: cursor, outbox depth by state, last successful capture, DKG
  reachability, recovery jobs open.
- Metrics (P6): `capture_lag_seconds`, `outbox_depth{state}`, `chunk_failures_total`,
  `share_recovery_open`, `envelope_bytes` histogram.

## 8. Extension points

- New sources: another wiki engine or CMS implements the same `SourceAdapter`
  (list changed pages, fetch page) and reuses the canonicalizer and DKG writer.
- New consumers: MCP is one adapter; a search UI or RAG pipeline reads the same
  envelopes.
- VM publishing: a separate, explicitly authorized publisher plugin (ADR-0006).
