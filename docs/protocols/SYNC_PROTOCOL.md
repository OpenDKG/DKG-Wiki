# Sync protocol

This document covers two modes. They share the outbound path, verification and the
policy boundary; they differ in **authority** and in what the inbound direction is
allowed to do.

| Mode | Authority | Inbound direction | Status |
| --- | --- | --- | --- |
| **A — Shared Wiki** (default) | One Wiki.js + Postgres | Proposals, comments, drafts only; **no page overwrite** | Export path **Implemented**, **Tested with mocks**; proposal routing **Proposed** |
| **C — Federated Wiki** (optional) | A revision DAG; no site authoritative | Verified fast-forward apply, divergence retained, explicit merge | **Implemented**, **Tested with mocks**; **Deferred** as a product mode |

```
Mode A
Wiki.js (authoritative) ──webhook (hint)──▶ bridge ──▶ SWM revision KA
        ▲                                    │
        └── suggestions / comments ◀─────────┘   (never PATCH)

Mode C
Wiki.js A  ⇄  bridge A  ⇄  DKG Context Graph (SWM)  ⇄  bridge B  ⇄  Wiki.js B
                                                       ⇄  bridge C  ⇄  Wiki.js C
```

Confirmed upstream behaviours this protocol is built on (pinned refs in
`docs/research/UPSTREAM_RESEARCH.md`): Wiki.js update is `PATCH`, locked pages
answer `423`; DKG exposes `GET /api/events` with `memory_graph_changed` and
`project_synced`; SWM is TTL-bounded; chat payloads are E2E encrypted but capped at
256 KiB with a 24 h outbox.

## 1. Triggers

| Side | Trigger | Meaning | Action |
| --- | --- | --- | --- |
| Local | Webhook `page:create/ edit/ rename/ delete` | Something changed | Enqueue `(siteId, pageId)` capture |
| Local | Poll timer (default 5 min) | Backstop | Read pages changed since cursor |
| Local | Startup | Restart | Drain outbox, then poll both sides |
| Remote | SSE `memory_graph_changed` (SWM) | The graph changed | Mode C: enqueue an inbound scan. Mode A: enqueue a proposal scan |
| Remote | SSE `project_synced` | A peer synchronised a project | Enqueue a scan with a wider overlap |
| Remote | Inbound poll timer (default 5 min) | Backstop for a dropped SSE | SPARQL scan since cursor |
| Remote | `recovery-request` over chat | A peer lacks revisions | Serve the request from `revisions` (Mode C) |
| Manual | `POST /sync` | Operator repair | Full outbound + inbound pass |

Local webhooks and remote SSE events are both **hints, never content**: the wiki
page is re-read over authenticated REST, and a revision is re-read from SWM and
hash-verified. Neither hint names what actually changed in a trustworthy way: a
webhook body is unsigned, and an SSE event names the Context Graph and layer, not
the Knowledge Asset.

## 2. Outbound: Wiki.js → DKG (both modes)

```
capture(siteId, wikiPageId):
  page := GET /_api/sites/{siteId}/pages/{wikiPageId}
  if page.isEditLocked: return                      # locked pages are local policy
  if page.isLocked: return                          # unknown privacy stays local
  if publishState != 'published': return            # drafts never export
  if not allowlisted(page.path, page.locale): return # unmapped namespace stays local

  content := page.content
  h       := contentHash(content)                   # sha256 over UTF-8 bytes

  ps := page_state[contextGraphId, globalPageId]    # mint globalPageId on first export
  if mode == federated and ps.state == divergent: return   # Mode C: resolve explicitly (§5)
  if unchanged(ps, page, h): return                 # same content, path, title, locale

  parents := ps.accepted_head_ids                   # what THIS workspace has accepted
  rev := buildRevision(globalPageId, parents, h, authorIdentity)

  outbox.put(rev)                                   # UNIQUE idempotency_key
  export(rev)                                       # §3
  ps.last_exported_rev_id := rev.id
  ps.accepted_head_ids := [rev.id]                  # local fast-forward
```

- `unchanged` compares `contentHash`, `deleted`, `path`, `locale` and `title` with
  the last exported revision. Parent movement does not re-export identical text: a
  long-lived page whose parent list changes must not mint a revision on every poll.
- **Tombstones.** A page in the recycle bin (`GET .../pages/deleted`) or a tracked
  page that answers `404` twice in a row becomes `deleted: true` with
  `contentHash("")` and `body: null`. Earlier revisions are never removed. A page
  that reappears after a tombstone exports with `operation: "restore"`.
- Every outbox row is keyed by
  `idempotency_key = sha256(workspaceId|pageId|revisionId|kind)` where `kind` is
  `revision`, `tombstone` or `head`. Replay of the same capture hits `UNIQUE` and
  writes nothing.
- Capture is serialised per `(contextGraphId, globalPageId)`; a webhook burst for
  one page produces at most one in-flight export. A per-scan cap
  (`maxScanPages`, default 5,000) and an outbox depth cap (`maxOutboxDepth`,
  default 5,000) bound work; above the cap a capture is skipped and the poller
  takes over.
- `createdAt` for a captured revision is the page's `updatedAt` (falling back to
  export time), so re-capturing an unchanged page is byte-for-byte repeatable.
- `sync --dry-run` plans without writing sync state: no `page_state` row and no
  miss counter changes. A page that has never been exported therefore has no minted
  `globalPageId` yet, so its planned ids are provisional until a live sync.
- Revision assignment is **not** monotonic-per-site and not clock-derived. It is
  content-addressed and parent-linked, so a clock skew or a restore cannot reorder
  history.
- Two workspaces editing from the same parent produce two children of that parent.
  That is divergence, and it is handled (§5), not overwritten.
- A page outside the allowlist is never exported, even if a webhook fires for it.
  The skip is recorded once per `(page, reason)` to avoid log spam.
- **A divergent page is not exported** while `mode = federated` and
  `state = divergent`. A human editing the page in the wiki sees one branch, not
  both; treating that save as a merge would silently claim a resolution the author
  never made. Capture is suspended, and resolution is an explicit action (§5). This
  state cannot occur in Mode A because no inbound branch is ever applied.
- **Suggestions do not export before approval.** A pending suggestion is not page
  content. The approval write is captured like any other human edit.

## 3. Writing a revision KA (both modes)

```
POST /api/knowledge-assets            { contextGraphId, name: "wj-rev-<pageKey>-<revIdShort>",
                                        quads: envelopeQuads + chunkQuads, finalize: false }
POST /api/knowledge-assets/<name>/wm/finalize { contextGraphId }
POST /api/knowledge-assets/<name>/swm/share   { contextGraphId }
```

- The envelope and its chunks are one KA (`create` → `finalize` → `share`) unless
  the payload exceeds `maxKaBytes`; then part KAs `…-p2`, `…-p3` follow and the base
  KA carries `wjd:partName` links (DATA_MODEL §2.1).
- Content addressing makes a duplicate export a **no-op**: retrying the same
  revision, or a peer re-sending it, yields the same KA name. An owner conflict on an
  identical `revisionId` is success, not failure (verified by comparing the id). A
  conflict with a *different* `revisionId` widens `revIdShort` from 16 to 24/32/48/64
  hex characters; it never overwrites the existing KA.
- Chunks are written before the head points at them, so a reader following the head
  never observes a partial revision.
- **Only `201 swm-shared` with `swmShared: true` counts as a local share.** A
  `207 wm-sealed` answer, or any share response that does not confirm
  `swmShared: true`, leaves this node's SWM unproven: the bridge raises a retryable
  `SWM_SHARE_PARTIAL` / `SWM_NOT_SHARED` error, follows `recoveryJobId` when one is
  present, and never marks the outbox row `done`.
- **A local share is not proof any peer received the KA.** On a zero-chain graph
  peers may answer `503 CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE` and read zero bindings
  (`FEASIBILITY_REPORT.md` §3.1, §3.2). Peer ACK is the only replication success
  condition (§8); the local response drives only outbox retry.
- After a successful local share, and when `recovery.peers` is non-empty, the bridge
  may send a body-free manifest over the always-enabled E2E-encrypted `/api/chat`:
  `{kind:"revision-available", contextGraphId, workspaceId, pageId, revisionId,
  kaName}`. Failure to send is advisory and never blocks the export.
- `swm/share` is the only write to Shared Working Memory and the node encrypts it
  to current graph members.
- No `vm/publish` in MVP (ADR-0006).

## 4. Inbound: graph → Wiki.js

### 4.0 Mode gate

The inbound behaviour is chosen by `inbound.mode`:

| Mode | Inbound behaviour |
| --- | --- |
| `shared` (default) | `proposals-only`: verify and retain graph content, then route it to a Wiki.js suggestion/comment/draft. Never call `PATCH`. |
| `federated` | `federated-apply`: verify, retain, then fast-forward `PATCH`/create under the DAG rules (§4.3, §5). |

A shared or protected workspace that is configured with `inbound.mode:
federated-apply` is refused at startup. A federated workspace may also choose
`proposals-only`; that is the safest way to run Mode C while a team is not ready for
inbound writes.

### 4.1 Discovery (Mode C; Mode A reuses the scan for proposals)

```
subscribe():
  GET /api/events                                  # text/event-stream, 30 s heartbeat
  on memory_graph_changed where contextGraphId == ours and layers includes "swm":
      enqueue inbound_scan(contextGraphId)
  on project_synced:
      enqueue inbound_scan(contextGraphId, overlap=10m)
  on disconnect: reconnect with backoff; enqueue one scan to cover the gap
```

The stream is a wake-up signal only. Discovery of *which* revision arrived is a
SPARQL read:

```
inbound_scan(cg):
  since := sync_cursor.get("inbound:" + cg) - 10m     # overlap absorbs clock skew
  rows  := SPARQL select ?ka ?revId ?page ?parent ?created
                 where { ?ka wjd:revisionId ?revId ; wjd:pageId ?page ;
                              wjd:createdAt ?created . optional {?ka wjd:parentRevisionId ?parent} }
                 filter (?created >= since)
  for row in rows: if unknown(row.revId): fetch_and_verify(row)
  sync_cursor.set("inbound:" + cg, max(created))
```

Both triggers converge on the same idempotent scan, so a missed SSE costs at most
one poll interval and a duplicated scan costs nothing.

### 4.2 Fetch and verify (both modes)

```
fetch_and_verify(row):
  ka    := GET /api/knowledge-assets/<name>/swm       # or the KA read route
  env   := parse(ka)
  check env.schemaVersion is known                     -> else retain, skip, report
  check recomputeRevisionId(env) == env.revisionId     -> else reject, report tampering
  check env.pageId is a urn:uuid                       -> else reject
  body  := concat(chunks ordered by index, verify each wjd:sha256)
  check contentHash(body) == env.contentHash           -> else reject, report corruption
  check chunkCount == number of chunk subjects         -> else reject, report partial
  check every parentRevisionId known locally           -> else retain + request recovery (Mode C)
  check ka author is an active member of cg            -> else reject as unauthorized sender
  check path is inside this workspace's allowlist      -> else skip (not an error)
  persist complete revision in `revisions` (durable)   # before any apply or routing
  decide(env)                                          # §4.3, §4.4 or §5
```

Order matters: **retain before apply**. A crash after retain leaves a revision that
can be applied on the next pass; a crash after apply but before retain would lose
the only durable copy on this side.

### 4.3 Apply (Mode C only; fast-forward)

```
apply(rev):
  if workspace.mode == shared: return route_as_proposal(rev)   # §4.4

  row := page_state[rev.pageId]
  if row is null:                                  # first time this page is seen here
      POST /_api/sites/{siteId}/pages             { path, locale, title, editor, content, render? }
  else:
      PATCH /_api/sites/{siteId}/pages/{wikiPageId} { content, title? }

  on 423 pageEditLocked: row.state = blocked_locked; stop; report; never unlock
  on 409/duplicate path with a different global pageId:
      row.state = path_conflict; stop; report; never overwrite

  page := GET /_api/sites/{siteId}/pages/{wikiPageId}   # read-after-write
  check contentHash(page.content) == rev.contentHash    -> else state=error, retry once
  row.wiki_page_id      := page.id
  row.wiki_version_id   := null       # Page has no versionId at 3.5.0; read history if needed
  row.last_applied_rev_id := rev.id
  row.accepted_head_ids := [rev.id]
  accept(rev)
  suppressEcho(rev, page)                               # §6
```

- The write is a **single page write**; there is no bulk endpoint in scope.
- `editor` is required on create. `render` is optional in the API, but the PoC
  shows that a create without `render` stores an empty body and the reader sees a
  blank page; a `PATCH` with `content` only keeps the previous render. The bridge
  therefore sends sanitized `render` when it writes content, or drives the render
  queue, rather than assuming the server renders Markdown.
- `423` is a policy answer. The bridge records `blocked_locked` and reports it;
  clearing an edit lock requires `manage:pages`, which the bridge refuses to hold.

### 4.4 Route as a proposal (Mode A)

```
route_as_proposal(rev):
  if not proposals.enabled: report PROPOSALS_DISABLED; retain only
  target := page_state[rev.pageId] or path lookup in allowlist
  if target is null: report UNMATCHED_PROPOSAL; retain only
  if content equals current page content: report NO_CHANGE; no suggestion
  PUT /_api/sites/{siteId}/pages/{wikiPageId}/suggestions/self
      { content: rev.body, guestName?: "DKG <workspaceId>" }
  audit(submission.id, pageId, revisionId)
  notify reviewers (webhook event `submission:create` already fires in the wiki)
```

- The bridge **never** approves the suggestion and never `PATCH`es the page.
- The suggestion body is the verified revision body. A partial revision is not
  routed; it is reported with the missing chunk indices.
- Rate limit one open suggestion per `(pageId, revisionId)`; a replayed scan must not
  create duplicates. The `submissionId` is stored for traceability.
- `423` on suggestion creation means the page is edit-locked; report
  `blocked_locked` and keep the revision retained.
- An approval is a human write. The approval event triggers a normal capture; the
  resulting revision is attributed to the reviewer.

## 5. Divergence and reconciliation (Mode C only)

| Condition | Result |
| --- | --- |
| Incoming parents include the single local tip | Fast-forward apply |
| Incoming parents include **every** local tip | Merge apply; tips collapse to it |
| Same parents + same `contentHash` as a local tip | Content-equal: accept, no write, no conflict |
| Incoming parents miss a local tip | Retain as `proposed`; do **not** apply |
| Unknown parent | Retain; request that revision; do not apply |
| Different `globalPageId` already at this path | `path_conflict`; human decides |

- Divergent revisions are **both retained**. Nothing is overwritten, and no
  "latest timestamp" rule is applied.
- The reconciliation workflow is explicit and deterministic. An agent or a human
  produces one revision whose `parentRevisionIds` contain every current tip,
  ordered by revision id, and whose content is the resolved text. The bridge
  validates that no tip is dropped; a merge that silently omits a branch is
  refused with `MERGE_MISSING_TIP`. Resolution is only ever triggered by an
  explicit action (a proposal that supplies the parents, or an operator
  "accept this branch" command) — never by an ordinary page save.
- Proposals surface through `wiki_get_pending_proposals` (MCP) and the wiki's own
  UI. A reconciliation never edits a page implicitly.
- Two simultaneous merges from the same tips are themselves siblings; the first to
  apply wins the tip, the second becomes `proposed` and must be re-based. This is
  ordinary DAG behaviour, not an error state.

## 6. Loop prevention (echo suppression; Mode C applies)

The dangerous case is a bridge applying a revision and its own write then looking
like a new local edit, forever amplifying revisions.

Without cryptographic authorship on wiki writes, content equality is the only
reliable signal:

```
suppressEcho(rev, page):
  echo[(siteId, pageId)] = { contentHash: rev.contentHash, wikiVersionId: null }

capture(...):
  if contentHash(page.content) == echo[(siteId,pageId)].contentHash: return no-op
  if contentHash(page.content) == contentHash(revisions[last_exported_rev_id]): return no-op
```

Properties:

- The check uses **content**, not timestamps or version counters, so it survives a
  Wiki.js version bump, a restart, and a webhook reordering.
- It is also safe for a human re-saving identical content: nothing new is
  represented, so nothing is exported. The capture is recorded as `noop` for audit.
- A human edit that changes content is exported normally, with `parents` = local
  accepted tip.
- A revision applied and then reverted locally produces a new revision whose parent
  is the reverted-to content's revision, which is still a well-formed DAG.
- Echo suppression is per `(siteId, pageId)` and cleared when `last_applied_rev_id`
  changes, so a stale hash cannot suppress an unrelated edit.

Invariant asserted in tests: **applying N revisions produces at most N further
outbound revisions, and zero when no human edits happened.** In Mode A the same
content check prevents re-export after an approved suggestion, but no inbound page
write exists to suppress.

## 7. Namespace allowlist and privacy (both modes)

- `namespaces` is an explicit prefix list (e.g. `/docs/`, `/handbook/`). Path
  matching is prefix-based after normalisation; no globs, no regex.
- Unmapped namespaces are **local-only**. Inbound revisions for them are skipped
  with `out_of_scope`, which is a normal outcome, not an error.
- A page whose privacy signal says private (or is unknown) is never exported. At
  Wiki.js `3.5.0` there is no `isPrivate` field; the bridge uses the page-rule ACL
  visible to its token plus an explicit deny list, and defaults to private. The PoC
  records which signal the operator can actually rely on.
- **Cross-Context-Graph moves are disclosure events.** Moving a page into a
  namespace mapped to a different Context Graph is refused unless the operator has
  explicitly authorised that page or prefix (`allowCrossGraphMove`). Without it the
  bridge stops exporting that page and reports `CROSS_GRAPH_MOVE_BLOCKED`; it never
  quietly publishes content to a wider audience.
- A page that becomes private *after* it was exported is reported as
  `RETENTION_RISK`: the bridge stops further export, but cannot guarantee deletion
  from peers that already hold the revision. Operators are told this before
  enabling export.

## 8. Replica acknowledgements and inventories

Revisions replicate through per-node SWM **and** the always-enabled encrypted
`/api/chat` transport (`FEASIBILITY_REPORT.md` §3.1); coordination also rides
`POST /api/chat`, which is E2E encrypted and signed (confirmed). Three coordination
kinds are body-free:

```json
{"kind":"replica-ack","workspaceId":"urn:uuid:…","pageId":"urn:uuid:…",
 "revisionId":"sha256:…","appliedAt":"2026-11-21T10:05:00Z"}

{"kind":"workspace-inventory","workspaceId":"urn:uuid:…","generatedAt":"…",
 "pages":[{"pageId":"urn:uuid:…","tips":["sha256:…"],"revisionCount":12}],
 "digest":"sha256:…"}

{"kind":"recovery-request","workspaceId":"urn:uuid:…",
 "want":[{"pageId":"urn:uuid:…","revisionIds":["sha256:…"]}]}
```

- ACKs are **advisory**. Their absence never blocks an export; it is reported by
  `wiki_get_sync_status` and retried on the next inventory cycle.
- A successful local share also emits the body-free `revision-available` manifest
  above when peers are configured. Peer ACKs, not the share response, confirm
  replication. `local-shared` and `peer-delivered` are separate stored states; Mode
  A surfaces both.
- Inventories are bounded by the confirmed 256 KiB chat body limit: a large
  workspace pages its inventory, and each page carries a `digest` over the
  canonical JSON so a receiver can detect truncation.
- Dedupe on `messageId` in `peer_message`; a duplicate is a no-op.
- In Mode A, an inventory exchange is optional: there may be no peers. A single
  node is a valid deployment and reports `peer-delivered: not-configured`.

Body-carrying chat messages exist only as the chunked transport in
`RECOVERY_PROTOCOL.md` §6.3: ≤64 KiB fragments, E2E encrypted by the node,
integrity-verified on receipt and audited once per revision.
- A missing revision found by comparing inventories becomes a `recovery-request`,
  never a re-share of an unrelated KA and never a silent gap.

## 9. Backpressure

- Outbox depth cap (default 5,000). Above it, webhook deliveries are acknowledged
  but not enqueued, and the poller takes over with a full pass.
- Per-page serialisation: one in-flight outbound capture and (Mode C) one in-flight
  inbound apply per `(contextGraphId, globalPageId)`.
- Global concurrency default 4. DKG share is the slowest step and is not
  parallelised per page beyond this cap.
- `Retry-After`, Wiki.js 5xx, DKG `503` and SSE disconnects all feed exponential
  backoff with jitter, capped at 15 minutes.
- A page in `blocked_locked` or `path_conflict` is retried on operator action or a
  slow timer (default 1 h), not in the hot loop.

## 10. Invariants (asserted in tests)

1. Every `revisionId` recomputes from its own JCS document.
2. Every revision's chunks reassemble to its `contentHash`.
3. No two rows in `page_state` share one `(wiki_site_id, path, locale)`.
4. `accepted_head_ids` never shrinks without a merge revision citing every tip.
5. Applying a revision and then capturing the page exports nothing (Mode C).
6. Replaying any completed outbox row performs zero DKG writes.
7. Webhook loss and SSE loss are both invisible after one poll interval.
8. A tombstone never removes earlier revisions.
9. A revision outside the allowlist is never applied, routed or exported.
10. A merge that drops a tip is refused.
11. **In `mode: shared` the bridge issues no `PATCH` and no page create outside a
    delegated draft prefix.** A proposal is a suggestion or a comment, never a page
    write.
12. **`local-shared` is never reported as `peer-delivered`.** The two states have
    separate columns and separate counters.

## 11. Non-goals

- Real-time character-level CRDT co-editing (out of MVP; whole-page revisions with
  an explicit merge are the contract where federation is used).
- Block-level sync (Wiki.js stores whole-page Markdown).
- Syncing assets/binaries in 0.1 — they are linked by wiki URL.
- Syncing unpublished drafts to the graph unless explicitly configured.
- Cross-Context-Graph replication without explicit operator authorisation.
- Automatic publishing of an agent's proposal, in any mode.
