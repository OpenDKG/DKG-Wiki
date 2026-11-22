# Recovery protocol

Goal: after any single failure — process crash, DKG node restart, Wiki.js outage,
lost webhook, lost SSE event, failed share, expired SWM, a lost host, or a *new
installation joining late* — every workspace converges to a well-defined state, with
no duplicates, no silent gaps, and no invented content.

Four recoveries are easy to conflate and must stay separate. They have different
owners, different data and different promises.

| # | Recovery | What is at risk | Where the truth lives | Mode | Status |
| --- | --- | --- | --- | --- | --- |
| 1 | **Knowledge persistence** | The accepted text humans wrote | Wiki.js PostgreSQL | A/B | Wiki.js responsibility; **not** the graph |
| 2 | **Agent knowledge availability** | An agent's access to graph knowledge | The bridge's SWM/local `revisions`, plus verified peer delivery | A | Partial: local reads **Implemented**; peer delivery **Proposed** |
| 3 | **Mode B backup & disaster recovery** | The whole host: DB, config, assets, bridge state | Operator-owned backup target | B | **Proposed** |
| 4 | **Mode C federation recovery** | Revision history after SWM expiry, late joiners | Peer `revisions` tables | C | **Proposed**; durability parts **Implemented** |

If a failure is in one row, do not "fix" it with another: a graph re-share cannot
restore Postgres users, and a database restore cannot recreate a revision no peer
retained.

## 1. Durable state (bridge)

Everything the bridge needs is in SQLite: `workspace`, `page_state`, `revisions`,
`outbox`, `peer_ack`, `peer_message`, `sync_cursor`, `dkg_job`, `audit_log`. Nothing
needed for recovery is held only in memory. The DKG node is never assumed to
remember a request the bridge did not record.

The `revisions` table is the bridge's durability guarantee, not SWM. SWM is
TTL-bounded (node policy; 30 days in the tested deployment). Once a revision is
verified it is kept locally **in full**, including Markdown, for as long as the
workspace exists and the operator's retention policy allows. That local copy is what
recovery 2 and 4 serve from.

## 2. Startup sequence

1. Open SQLite, verify `schema_meta.version`, refuse to run on an unknown version.
2. `GET /api/status` on the DKG node — reachable? If not, log and stay `degraded`;
   do not exit (webhooks and local captures still queue).
3. Recover `inflight` outbox rows to `pending` (the process died mid-attempt;
   idempotency keys make replay safe).
4. For rows with `recovery_job_id`, move to `awaiting_recovery` and observe.
5. Open the SSE stream and drain `pending`, then run one outbound poll and one
   inbound scan.
6. `readyz` goes green only after one successful capture **or** one verified no-op,
   plus a successful inbound scan.

In a shared or protected workspace a failed inbound scan is not a readiness blocker for export, but it
is reported: proposals may be delayed.

## 3. Mode B — backup and disaster recovery

Mode B protects the **Shared Wiki host**. It is not SWM retention and not federation
recovery. The graph holds knowledge revisions; it does not hold users, page rules,
sessions, assets, or the bridge queue.

### 3.1 What is backed up

| Asset | Method | Why it cannot be skipped |
| --- | --- | --- |
| PostgreSQL database | `pg_dump` (custom format) or a consistent snapshot | Pages, revisions, users, groups, page rules, comments, approvals |
| Wiki.js configuration | Copy `config.yml` and the secrets it references | DB/SSL/upload settings; without it a restore starts but cannot connect |
| Asset/upload directory | Filesystem copy | Images and attachments are not in the Markdown |
| Bridge SQLite | Consistent copy (`VACUUM INTO` or stop-the-world) | `revisions`, outbox, cursors, audit; avoids re-exporting everything |
| `.env` / deployment config | Operator secret store, **not** the repo | Tokens and connection strings |

Each artefact carries a SHA-256 checksum and a timestamp in a manifest. A backup
without a manifest is treated as absent.

### 3.2 Rules

- **Never store a backup in the Context Graph.** Backups contain credentials and
  personal data; the graph is a knowledge surface, not an object store.
- Encryption at rest is the operator's storage responsibility; the archive is
  encrypted before it leaves the host.
- Backups are off-host. A backup on the same disk as Postgres is not a backup.
- Retention: at least one daily and one weekly restore point, with the exact numbers
  set by the operator and written down.
- A backup job that fails must alert; silent failure is the common disaster.

### 3.3 Restore procedure

1. Provision a clean host with the same Wiki.js and Node versions.
2. Restore PostgreSQL; verify `SELECT count(*)` on pages and users against the
   backup manifest.
3. Restore `config.yml` and the asset directory with their original ownership.
4. Start Wiki.js; confirm login, page read, search and one asset render.
5. Restore bridge SQLite into `BRIDGE_DATA_DIR`.
6. Start the bridge in `mode: protected`; run `doctor`.
7. Verify: allowlisted page content hashes match the last exported revision's
   `contentHash`; `revisions` ids recompute; no outbox row is `inflight`.
8. Run one capture cycle. Expect zero new revisions for unchanged pages; any
   revision produced means the restored bridge state and the wiki disagree — stop
   and report, do not let it rewrite history.

### 3.4 Drill and objectives

The drill is performed before a pilot and after any schema migration:

- restore into a clean host from the newest backup;
- record wall-clock time from "start restore" to "bridge ready";
- compare a sample of pages by content hash and revision id;
- confirm the bridge does not duplicate revisions for unchanged content;
- record the result, including failures, in the operator log.

| Metric | Target | Notes |
| --- | --- | --- |
| RPO (accepted wiki writes) | ≤ 24 h (operator-set) | Bounded by the Postgres backup interval |
| RTO (single host) | ≤ 60 min for a 1k-page wiki | Dominated by DB restore and Wiki.js start |
| Duplicate revisions after restore | 0 | Content hash + idempotency key |
| Restore drill success recorded | 1 per release | A drill that was not run is not a pass |

Residual risk to state plainly: everything written after the last backup is lost.
The graph may hold revisions newer than the restored wiki; they are **not** replayed
into the wiki in shared mode. They are reported, and a human decides whether to
propose the missing text.

## 4. Mode A — agent knowledge availability

The wiki keeps the accepted text; this recovery is about an **agent** losing access
to graph knowledge, not about the human wiki losing content.

### 4.1 What can be lost, and what cannot

- **Cannot be lost with SWM expiry:** the wiki's own pages. PostgreSQL is unaffected
  by the graph TTL.
- **Can be lost:** a revision body that exists only in SWM, when no bridge retained
  it and the TTL passed. The bridge retains every revision it verified, so a normal
  deployment has a local copy for as long as it keeps `revisions`.
- **Cannot be reconstructed:** a revision never captured by any bridge. It was never
  knowledge the system held.

### 4.2 Retrieval paths, in order

1. **Same node, local SWM** — an agent configured against the team's DKG node reads
   the revision directly. This is the normal Mode A path and requires no peer.
2. **Bridge store** — the bridge can serve the retained revision with
   `revisionId`/`contentHash` verification, even after SWM expiry.
3. **Peer node with verified delivery** — a coworker's DKG node may hold a copy after
   the bridge sent a manifest and received an ACK/pull. Only this verified state is
   reported as `peer-delivered`.
4. **Rehydration** — the bridge re-shares a retained revision into SWM under the same
   `revisionId`, preserving `authorIdentity` and `parentRevisionIds`, marked
   `wjd:rehydratedBy`. The reader sees `fidelity: restored`. **Implementation status:**
   P5 is not implemented in this build. Until it is, the MCP reader never reports
   `restored`: a revision verified by hash is `confirmed` for integrity, and a
   foreign origin alone is not rehydration evidence.

### 4.3 What not to claim

On a zero-chain graph a local `swm/share` can answer `201 swm-shared` while member
peers read nothing (`FEASIBILITY_REPORT.md` §3.1, §3.2). Therefore `local-shared` is
reported separately and is never presented as "agents everywhere can read it". A
coworker agent that cannot reach a verified copy is told so, with the reason
(`no-local-copy`, `peer-delivery-unverified`, `swm-expired`).

## 5. Outbox state machine (both modes)

```
pending ──claim──▶ inflight ──ok──▶ done
   ▲                  │
   │                  ├─ 503 + recoveryJobId ─▶ awaiting_recovery ──job ok──▶ done
   │                  ├─ retryable error ─────▶ pending (backoff)
   │                  └─ permanent error ─────▶ failed (operator)
   └──────────────────── manual requeue ──────────┘
```

Rules:

- Every attempt re-sends the same `idempotency_key`. A completed write is detected
  before sending (revision KA exists with the same `revisionId`).
- `awaiting_recovery` never resubmits a share that owns a recovery job. It polls
  the job and then verifies the KA state.
- `failed` requires operator action; it always carries the last error and a
  suggested command.

## 6. Mode C — federation recovery (optional, preserved)

The scenario: workspace A authored revisions, exported them to SWM, and has been
offline long enough that the node's SWM retention expired. Workspace C is new and
must obtain the history. A's Wiki.js database still holds the pages, but A may not
be reachable. Workspaces B and D still hold the full revisions in SQLite.

Order of attempts, each verified by `revisionId` + `contentHash`:

### 6.1 Inventory comparison

1. C broadcasts `workspace-inventory` (hashes and tips only) to known peers over
   `/api/chat`.
2. Each peer replies with its inventory plus `replica-ack` entries.
3. C computes the missing `(pageId, revisionId)` set and sends one
   `recovery-request` per page group.
4. If A is online, A re-shares from its `revisions` table — the normal case.

Messages are E2E encrypted and Ed25519-signed, so a peer cannot impersonate another
workspace's inventory without its key. The signature proves the sender; it does not
prove the inventory is complete, which is why the comparison is repeated and ACKs
are cross-checked.

### 6.2 Selective rehydration into SWM

A surviving peer re-shares a retained revision **as a Knowledge Asset under the
same `revisionId`**:

- `authorIdentity`, `revisionId`, `parentRevisionIds`, `path`, `locale`, `title`,
  `deleted` and `contentHash` are preserved byte for byte;
- only transport-level fields change (`originWorkspace` of the rehydration, a new
  `createdAt`, a `wjd:rehydratedBy` marker);
- the receiver verifies the recomputed `revisionId` against the claim, so a
  modified body is rejected even though the sender is different.

Honest limits, recorded in the envelope and surfaced to readers:

- Reconstruction is **integrity-verified** (`revisionId`, `contentHash`), not
  **origin-signed**: Knowledge Asset storage does not sign quad content, so a
  rehydrated revision proves "this content had this id", not "the original author
  wrote it". Shows as `fidelity: restored`.
- A peer that holds a *proposed* (divergent) revision rehydrates it as `proposed`
  too; rehydration never promotes a branch.

If no peer holds the revision and SWM has expired, the history is genuinely gone
from the network. The bridge reports `UNRECOVERABLE` naming the page and revision
rather than reconstructing from a page title or a partial body.

### 6.3 Chunked chat transport

The E2E-encrypted `/api/chat` channel is always available alongside per-node SWM
(`FEASIBILITY_REPORT.md` §3.1); it is not gated behind an operator flag, because on
a zero-chain graph the graph transport does not deliver to peers. It is used when a
peer cannot obtain a revision from its own SWM and no direct re-share is reachable:

- the retained body is split into fragments of 64 KiB raw (≈85 KiB base64) to stay
  well inside the confirmed 256 KiB chat body limit;
- each message is `{kind:"revision-fragment", revisionId, index, total, contentHash,
  fragment}`, E2E encrypted to that peer;
- the receiver reassembles, verifies `contentHash` and the recomputed `revisionId`,
  and only then stores the revision;
- the transport is audited once per revision (`recovery_via_chat`), never used for a
  page outside the allowlist, and carries no body outside the encrypted channel. It
  does not change the rule that bodies live in SWM, not in chat storage (ADR-0006).

The 24 h outbox means a chat fragment is best-effort; a fragment set incomplete
after 24 h is retried once, then reported as `RECOVERY_INCOMPLETE` with the missing
indices.

## 7. Failure playbook

| Symptom | Likely cause | Action |
| --- | --- | --- |
| `503` + `partial` + `recoveryJobId` | Share prerequisite unavailable | Record job, observe, verify SWM; do not resubmit |
| `SHARE_OWNER_CONFLICT` and the KA's `revisionId` matches | Another workspace exported the same revision | Treat as success; dedupe |
| `SHARE_OWNER_CONFLICT` with a different `revisionId` | KA name collision on `revIdShort` | Widen the short id; never overwrite |
| `KA_PROMOTE_RECOVERY_REQUIRED` | Unfinished bound obligation | Finish or observe the obligation |
| `OVERSIZED_RDF_LITERAL` | Chunk budget exceeded | Split further; assert budget before write |
| `404` on revision KA | Never written, or SWM expired | Re-export from local `revisions`; rehydrate from a peer if this workspace lacks it |
| Unknown parent id (Mode C) | Missed revision or a peer that has not shared | Retain, request recovery, do not apply |
| Chunk mismatch on read | Partial replication or tampering | Report `partial`; re-fetch; never splice |
| Wiki.js `423 pageEditLocked` | Page is locked against edits | `blocked_locked`; report; never unlock |
| Wiki.js path occupied by another `globalPageId` | Two pages mapped to one path | `path_conflict`; human resolves; never overwrite |
| Wiki.js 5xx | Outage | Keep outbox; poll with backoff |
| Wiki.js 404 for a tracked page | Deleted outside events | Emit tombstone after two consecutive 404s |
| SSE disconnect | Node restart or network | Reconnect with backoff; run one inbound scan to cover the gap |
| Chat send fails | Peer offline | Advisory only; retry next inventory cycle; no page body depends on it |
| Local share succeeds, no ACK | Zero-chain graph, peer unavailable | Report `local-shared`; do not claim delivery |
| PostgreSQL restore | Host loss | Mode B: restore DB, config, assets, bridge state; then verify hashes |

## 8. Verification, not assumption

Recovery is complete only when all of these hold (also the drill assertions):

1. Every revision in `revisions` recomputes to its own `revisionId`.
2. Every revision with `deleted = false` has a body whose hash equals `contentHash`.
3. Every applied page's local content hash equals `last_applied_rev_id`'s content
   hash, or the page is in a reported non-applied state (`blocked_locked`,
   `path_conflict`, `divergent`). Shared mode has no applied pages.
4. No outbox row is `inflight`.
5. Every `proposed` revision is reachable from a reported conflict, not orphaned.
6. No `page_state` row claims a revision absent from `revisions`.
7. Mode B: every restored page's hash matches the last exported revision, and a
   capture cycle produces zero new revisions for unchanged content.

## 9. Objectives

| Metric | Target | Notes |
| --- | --- | --- |
| RPO (captured edits) | 0 acknowledged edits | Acknowledged = webhook accepted, poll observed, or revision retained |
| RPO (wiki writes, Mode B) | operator-set, ≤ 24 h | Postgres backup interval |
| RTO (single host, warm cache) | < 10 min for 1k pages | Dominated by Wiki.js round-trips and DKG shares |
| RTO (full restore, Mode B) | < 60 min for 1k pages | DB restore + Wiki.js start + verification |
| Duplicate revisions after replay | 0 | Content addressing + idempotency key |
| Revisions lost when SWM expires | 0 while ≥1 replica or the author survives | The point of §6 |
| Late joiner import (1k pages) | < 30 min | Inventory + rehydration, bounded concurrency |

Pruning: `revisions` is append-only by default. An operator may prune a revision
only when (a) it is `accepted` or `superseded`, (b) at least one other replica has
ACKed it, and (c) the SWM retention window has passed. Pruning is never automatic.

## 10. Cache and retention lifecycle

- `revisions.body` is the durable copy. It is not a cache and is not pruned on a
  timer.
- `outbox` rows are pruned after `done` plus 7 days.
- `peer_message` rows are pruned after 30 days; `peer_ack` is kept while the page
  exists.
- Nothing is pruned while it is the only known copy of a revision this workspace
  has exported.
- Mode B backups follow the operator's retention, not this table; a backup is not
  pruned because a revision was.

## 11. Escalation to a human

The bridge stops and reports when:

- schema version is unknown,
- the DKG node's identity or graph membership changed unexpectedly,
- a permanent DKG error repeats after the retry budget,
- verification fails twice in a row for the same revision,
- a page enters `path_conflict` or `CROSS_GRAPH_MOVE_BLOCKED`,
- a recovery request cannot be satisfied by any peer,
- a restore produces content that disagrees with the restored bridge state.

Each stop writes one log line with `state=failed`, the global page id, the revision
id, and the next command to run. Silent retries are forbidden.
