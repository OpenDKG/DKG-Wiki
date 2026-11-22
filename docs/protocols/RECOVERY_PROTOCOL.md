# Recovery protocol

Goal: after any single failure — process crash, DKG node restart, Wiki.js outage,
lost webhook, lost SSE event, failed share, expired SWM, or a *new installation
joining late* — every workspace converges to a well-defined revision set, with no
duplicates, no silent gaps, and no invented content.

There are three distinct recoveries and they must not be conflated:

1. **Local recovery** — this workspace resumes its own outbox and applies.
2. **Gap recovery** — a revision exists in the graph but this workspace missed it.
3. **Late-joiner recovery** — the original author is offline and SWM has expired.

## 1. Durable state

Everything needed is in SQLite: `workspace`, `page_state`, `revisions`, `outbox`,
`peer_ack`, `peer_message`, `sync_cursor`, `dkg_job`, `audit_log`. Nothing needed
for recovery is held only in memory. The DKG node is never assumed to remember a
request the bridge did not record.

The `revisions` table is the durability guarantee, not SWM. SWM is TTL-bounded
(node policy; 30 days in the tested deployment). Once a revision is verified it is
kept locally **in full**, including Markdown, for as long as the workspace exists
and the operator's retention policy allows.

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

## 3. Outbox state machine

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

## 4. Failure playbook

| Symptom | Likely cause | Action |
| --- | --- | --- |
| `503` + `partial` + `recoveryJobId` | Share prerequisite unavailable | Record job, observe, verify SWM; do not resubmit |
| `SHARE_OWNER_CONFLICT` and the KA's `revisionId` matches | Another workspace exported the same revision | Treat as success; dedupe |
| `SHARE_OWNER_CONFLICT` with a different `revisionId` | KA name collision on `revIdShort` | Widen the short id; never overwrite |
| `KA_PROMOTE_RECOVERY_REQUIRED` | Unfinished bound obligation | Finish or observe the obligation |
| `OVERSIZED_RDF_LITERAL` | Chunk budget exceeded | Split further; assert budget before write |
| `404` on revision KA | Never written, or SWM expired | Re-export from local `revisions`; rehydrate from a peer if this workspace lacks it |
| Unknown parent id | Missed revision or a peer that has not shared | Retain, request recovery, do not apply |
| Chunk mismatch on read | Partial replication or tampering | Report `partial`; re-fetch; never splice |
| Wiki.js `423 pageEditLocked` | Page is locked against edits | `blocked_locked`; report; never unlock |
| Wiki.js path occupied by another `globalPageId` | Two pages mapped to one path | `path_conflict`; human resolves; never overwrite |
| Wiki.js 5xx | Outage | Keep outbox; poll with backoff |
| Wiki.js 404 for a tracked page | Deleted outside events | Emit tombstone after two consecutive 404s |
| SSE disconnect | Node restart or network | Reconnect with backoff; run one inbound scan to cover the gap |
| Chat send fails | Peer offline | Advisory only; retry next inventory cycle; no page body depends on it |

## 5. Late-joiner and post-TTL recovery

The scenario: workspace A authored revisions, exported them to SWM, and has been
offline long enough that the node's SWM retention expired. Workspace C is new and
must obtain the history. A's Wiki.js database still holds the pages, but A may not
be reachable. Workspaces B and D still hold the full revisions in SQLite.

Order of attempts, each verified by `revisionId` + `contentHash`:

### 5.1 Inventory comparison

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

### 5.2 Selective rehydration into SWM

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

### 5.3 Chunked chat transport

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

## 6. Verification, not assumption

Recovery is complete only when all of these hold (also the drill assertions):

1. Every revision in `revisions` recomputes to its own `revisionId`.
2. Every revision with `deleted = false` has a body whose hash equals `contentHash`.
3. Every applied page's local content hash equals `last_applied_rev_id`'s content
   hash, or the page is in a reported non-applied state (`blocked_locked`,
   `path_conflict`, `divergent`).
4. No outbox row is `inflight`.
5. Every `proposed` revision is reachable from a reported conflict, not orphaned.
6. No `page_state` row claims a revision absent from `revisions`.

## 7. Objectives

| Metric | Target | Notes |
| --- | --- | --- |
| RPO (captured edits) | 0 acknowledged edits | Acknowledged = webhook accepted, poll observed, or revision retained |
| RTO (single host, warm cache) | < 10 min for 1k pages | Dominated by Wiki.js PATCH round-trips and DKG shares |
| Duplicate revisions after replay | 0 | Content addressing + idempotency key |
| Revisions lost when SWM expires | 0 while ≥1 replica or the author survives | The point of §5 |
| Late joiner import (1k pages) | < 30 min | Inventory + rehydration, bounded concurrency |

Pruning: `revisions` is append-only by default. An operator may prune a revision
only when (a) it is `accepted` or `superseded`, (b) at least one other replica has
ACKed it, and (c) the SWM retention window has passed. Pruning is never automatic.

## 8. Cache and retention lifecycle

- `revisions.body` is the durable copy. It is not a cache and is not pruned on a
  timer.
- `outbox` rows are pruned after `done` plus 7 days.
- `peer_message` rows are pruned after 30 days; `peer_ack` is kept while the page
  exists.
- Nothing is pruned while it is the only known copy of a revision this workspace
  has exported.

## 9. Escalation to a human

The bridge stops and reports when:

- schema version is unknown,
- the DKG node's identity or graph membership changed unexpectedly,
- a permanent DKG error repeats after the retry budget,
- verification fails twice in a row for the same revision,
- a page enters `path_conflict` or `CROSS_GRAPH_MOVE_BLOCKED`,
- a recovery request cannot be satisfied by any peer.

Each stop writes one log line with `state=failed`, the global page id, the revision
id, and the next command to run. Silent retries are forbidden.
