# Recovery protocol

Goal: after any single failure — process crash, DKG node restart, Wiki.js outage,
lost webhook, failed share — the bridge converges to "graph matches wiki" with no
duplicates and no silent gaps, using only state it can verify.

## 1. Durable state

Everything needed to resume is in SQLite: `page_state`, `outbox`, `revision_cache`,
`sync_cursor`, `dkg_job`. Nothing needed for recovery is held only in memory. The
DKG node is never assumed to remember a request the bridge did not record.

## 2. Startup sequence

1. Open SQLite, verify `schema_meta.version`, refuse to run on an unknown version.
2. `GET /api/status` (or the KA endpoint) on the DKG node — reachable? If not, log
   and stay in `degraded`; do not exit (webhooks still queue).
3. Recover `inflight` outbox rows to `pending` (the process died mid-attempt;
   idempotency keys make replay safe).
4. For rows with `recovery_job_id`, move to `awaiting_recovery` and observe.
5. Drain `pending`, then run a poll pass.
6. `readyz` goes green only after one successful capture or a verified no-op.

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
  before sending (revision KA exists + chunk count matches).
- `awaiting_recovery` never resubmits a share that owns a recovery job. It polls the
  job (`dkg ka share-job <id>` / the node's share-job endpoints) and then verifies
  the KA state.
- `failed` requires operator action; it is always accompanied by the last error and
  a suggested command.

## 4. Failure playbook

| Symptom | Likely cause | Action |
| --- | --- | --- |
| `503` + `partial: true` + `recoveryJobId` | Share prerequisite unavailable | Record job, observe, verify SWM pointer; do not resubmit |
| `SHARE_OWNER_CONFLICT` | A share for this KA is already owned | Follow the returned recovery state |
| `KA_PROMOTE_RECOVERY_REQUIRED` on write | Unfinished bound obligation | Finish or observe the obligation first |
| `409 PUBLISH_INTENT_STALE` | VM publish only; not in MVP | N/A |
| `OVERSIZED_RDF_LITERAL` | Chunk budget exceeded | Split further; assert budget before write |
| `404` on revision KA | Lost/never-written revision | Re-enqueue from cache or REST |
| Head missing, revision present | Crash between steps | Recreate head from `page_state` |
| Chunk mismatch on read | Partial replication | Report partial; rewrite revision as new `rev` |
| Wiki.js 5xx | Outage | Keep outbox; poll with backoff |
| Wiki.js 404 for a tracked page | Deleted outside events | Emit tombstone after two consecutive 404s |

## 5. Verification, not assumption

Recovery is complete only when these checks pass (also the drill assertions):

1. `GET /api/knowledge-assets/wj-head-<key>` resolves and its `current` IRI exists.
2. The current revision's `chunkCount` equals the number of chunk subjects.
3. Each chunk's `sha256` matches its body; concatenation matches the cached body
   for that revision.
4. `page_state.source_sha256` equals the head's envelope `sourceSha256`.
5. No outbox row is `inflight`.

The drill (`docs/TEST_PLAN.md` §6) runs this against a seeded corpus after killing
the process at each step boundary.

## 6. Objectives

| Metric | Target | Notes |
| --- | --- | --- |
| RPO (captured edits) | 0 acknowledged edits | Acknowledged = webhook accepted or poll observed |
| RTO (single host, warm cache) | < 10 min for 1k pages | Dominated by DKG share round-trips |
| Duplicate revisions after replay | 0 | Enforced by idempotency key |
| Orphaned revision KAs | 0 | Head is written last; unreferenced revisions are pruned by policy |

Pruning: revisions that were never referenced by a head and whose outbox row is
`done` may be discarded (`wm/discard` on an unshared draft) — never a shared
revision. History is retained by default.

## 7. Cache lifecycle

`revision_cache` exists so replay does not require Wiki.js to be up. It is pruned:

- after the outbox row is `done` **and** the head verifies, and
- to a maximum age (default 14 days) and size (default 512 MiB).

Pruning never removes the body of a revision whose outbox row is not `done`.

## 8. Escalation to a human

The bridge stops and reports when:

- schema version is unknown,
- the DKG node's identity or graph membership changed unexpectedly,
- a permanent DKG error repeats after the retry budget,
- verification fails twice in a row for the same revision.

Each stop writes one log line with `state=failed`, the page key, and the next
command to run. Silent retries are forbidden.
