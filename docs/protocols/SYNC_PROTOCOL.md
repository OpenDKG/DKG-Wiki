# Sync protocol

One direction is authoritative: **Wiki.js is the source of truth for page content**.
The graph is a durable, queryable replica. Agent contributions re-enter Wiki.js
through the proposal path and become authoritative only after human approval.

## 1. Triggers

| Trigger | Meaning | Action |
| --- | --- | --- |
| Webhook `page:create`/`page:edit`/`page:rename` | Something changed | Enqueue `(siteId, pageId)` |
| Webhook `page:delete` | Page deleted | Enqueue tombstone capture |
| Poll timer (default 5 min) | Backstop for missed deliveries | Ask for pages changed since cursor |
| Manual `POST /sync` | Operator repair | Enqueue a full or page-scoped pass |
| Startup | Process restarted | Drain outbox, then poll |

Webhooks are hints, never content: the delivery body is discarded and the page is
re-read (ADR-0007). Duplicate triggers for the same page collapse into one queued
item.

## 2. Per-page algorithm

```
capture(siteId, pageId):
  page   := GET /_api/sites/{siteId}/pages/{pageId}          # authoritative
  if page.deleted:
      env := tombstone(page)
  else:
      env := canonicalize(page)                              # envelope + chunks
  key := sha256(siteId|pageId|env.wikiVersionId|env.sourceSha256|env.v)

  if exists page_state.source_sha256 == env.sourceSha256
     and page_state.state == synced:
      return                                                 # nothing to do

  outbox.put(key, env)            # UNIQUE idempotency key
  if page_state.exists:
      env.rev := page_state.current_rev + 1
  else:
      env.rev := 1
  cache.put(env.revIri, env.body)                            # for replay
  write_revision(env)                                        # §3
  write_head(env)                                            # §4
  page_state.update(env, state=synced)                       # one transaction
```

Revision assignment is local and monotonic. It is not `updatedAt`-derived, so
clock skew and wiki restores cannot reorder history.

## 3. Writing a revision KA

```
POST /api/knowledge-assets            { contextGraphId, name: "wj-rev-<key>-r<n>",
                                        quads: envelopeQuads, finalize: true }
POST /api/knowledge-assets/<name>/swm/share   { contextGraphId }
```

- `create` accepts `quads` and `finalize: true` atomically; if the node splits the
  steps, `wm/write` then `wm/finalize` is equivalent.
- Envelope quads and chunk quads go in the same KA, so a revision is one unit of
  replication.
- `swm/share` is the only write to Shared Working Memory and is encrypted to graph
  members by the node.
- MVP performs no `vm/publish` (ADR-0006).

### Ordering and visibility

Chunks are written before the head points at them, so a reader that follows the
head never observes a partial revision. Chunk `index`/`total` and `sha256` are in
the chunk subjects; the envelope repeats `chunkCount`.

## 4. Head update

```
GET  /api/knowledge-assets/wj-head-<key>          # 404 → create path
POST /api/knowledge-assets/<head>/wm/pull-from    { layer: "swm" }
POST /api/knowledge-assets/<head>/wm/write        { quads: headQuads }   # replace
POST /api/knowledge-assets/<head>/wm/finalize
POST /api/knowledge-assets/<head>/swm/share
```

If the head update fails after the revision is shared, the revision is still
correct; the next cycle retries only the head. Readers tolerate a lagging head and
detect it by comparing `wikiVersionId` with the revision they were given.

## 5. Rename, delete, restore

| Event | Representation |
| --- | --- |
| Rename | New revision, same `pageId`, new `path`, `sourceSha256` changes |
| Delete | Tombstone revision, `deleted true`, no chunks |
| Restore | Ordinary revision after the tombstone, `deleted false` |
| Move + edit in one save | One revision carrying both |

`pageKey` is derived from `siteId + pageId`, so a rename never creates a new page
history and never orphans chunks.

## 6. Cursor and reconciliation

```
poll():
  cursor := sync_cursor.get("recent")          # last seen updatedAt
  pages  := GET /_api/pages/recent?…           # U: exact parameters, P1
  for page in pages where page.updatedAt >= cursor:
      enqueue(page)                            # coalesced per page
  sync_cursor.set("recent", max(updatedAt) - 60s)   # overlap, dedupe handles it
```

The overlap window is deliberate: a missed boundary cannot skip a page, and the
idempotency key makes repeated captures free. Full passes run weekly or on demand.

Repair pass (used by recovery and by `POST /sync`):

1. For each `page_state` row, `GET /api/knowledge-assets/wj-rev-<key>-r<current>`.
2. Missing revision → re-enqueue the page (cache makes this cheap if the body is
   still local; otherwise a REST read).
3. Head disagrees with `page_state` → rewrite the head.
4. Envelope exists but chunk count mismatches → write a fresh revision, never patch
   in place.

## 7. Backpressure

- Outbox depth cap (default 5,000). Above it, webhook deliveries are acknowledged
  but not enqueued, and the poll timer takes over with a full pass.
- Per-page serialization: one in-flight capture per `(siteId,pageId)`.
- Global concurrency (default 4). DKG share is the slowest step; it is not
  parallelised per page beyond this cap.
- `Retry-After` and DKG `503` both feed exponential backoff with jitter, capped at
  15 minutes.

## 8. Invariants (asserted in tests)

1. A revision KA exists for every `page_state.current_rev`.
2. `page_state.source_sha256` matches the head's revision envelope.
3. No two outbox rows share an idempotency key.
4. Chunk `sha256` values reassemble to `sourceSha256`'s body.
5. Replaying any completed outbox row performs zero DKG writes.
6. Webhook loss is invisible after one poll interval.
7. A tombstone never removes earlier revisions.

## 9. Non-goals

- Two-way live editing or CRDT merge.
- Block-level sync (Wiki.js stores whole-page Markdown).
- Syncing assets/binaries (images) in 0.1 — they are linked by wiki URL.
- Syncing unpublished drafts to the graph unless explicitly configured.
