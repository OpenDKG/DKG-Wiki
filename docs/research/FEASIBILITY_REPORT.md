# Feasibility report

Verdict: **GO**, with four gated unknowns and one scope exclusion (VM publishing).
Evidence base: `docs/research/UPSTREAM_RESEARCH.md` at the pinned commits.

## 1. Is the integration possible at all?

Yes. Both sides expose stable HTTP surfaces and neither requires code changes:

- Wiki.js `3.5.0` serves a documented REST API at `/_api`, site-scoped, with PAT
  auth, `PATCH` updates, `423` for edit-locked pages, and webhooks that fire on page
  lifecycle events. Confirmed in source.
- DKG `v10.0.27` exposes the Knowledge Asset lifecycle (`create`, `wm/write`,
  `wm/finalize`, `swm/share`), an SSE stream (`GET /api/events`), and an agent
  surface (`/api/chat`, `/api/messages`) whose payloads are E2E encrypted and
  signed. Confirmed in source.

No fork, no plugin, no database coupling. The bridge is a Node process that an
operator runs next to their instance, and several such processes replicate through
one Context Graph.

## 2. The technical risks that decide the design

### R1 — Single-literal size ceiling (60,000 bytes) vs wiki pages

A page is one Markdown string, often larger than one DKG literal. Mitigation:
client-side deterministic chunking with index/total/sha256 per part and a content
hash over the whole body. Verified pattern in `docs/use-dkg/large-content.md`. The
chunker exists and is tested; risk is **managed**, uncovered only for pathological
pages (>3 MiB envelope budget), which are split across multiple KAs by design.

### R2 — Webhooks and SSE are unauthenticated or non-specific

A webhook has no HMAC at `3.5.0`; an SSE event names a graph and layer, not a
revision. Mitigation: both are hints. Content always comes from an authenticated
REST read or a hash-verified SWM read; revisions dedupe on a content-addressed
`revisionId`. Risk is **eliminated** for correctness (worst case is redundant
reads), **accepted** for work amplification.

### R3 — Durable share failures

`swm/share` can return `503` with `recoveryJobId` and requires observation, not
retry. Mitigation: outbox state machine that follows the node's recovery
objectives, and never resubmits a share that owns a recovery job. Risk is
**managed**; the exact `10.0.23` behaviour is unverified (gate G2).

### R4 — Confidentiality of private wiki content

Bodies must not land on unencrypted surfaces. Mitigation: SWM-only, private Context
Graph, bodies as chunk literals, no VM publish, body-free chat by default, explicit
namespace allowlist, private-by-default. Risk is **managed, with a residual**:
correctness depends on the node's member-key encryption, and a revision already
shared cannot be recalled from a peer (R6). Gate G1.

### R5 — SWM expires; the author may be gone

SWM is TTL-bounded (30 days in the tested deployment). A later installation cannot
catch up from the graph alone. Mitigation: every verified revision is kept in full
in local SQLite; peers can rehydrate a revision into SWM preserving `revisionId`,
`parentRevisionIds` and `authorIdentity`; a chunked encrypted chat fallback exists
behind an operator flag. Risk is **managed**, with an honest limit: rehydration
proves integrity, not authorship, because Knowledge Asset storage does not sign
quad content. Gate G6.

### R6 — Concurrent edits without a shared clock

Two installations can edit the same page. "Latest timestamp wins" would silently
lose one edit. Mitigation: `parentRevisionIds` plus a local acceptance set; divergent
branches are retained as `proposed` and reconciled by an explicit merge revision
that must cite every tip. Risk is **eliminated for data loss**; the remaining cost is
a human or agent decision, which is the correct place for it.

## 3. Gates before further implementation

| Gate | Question | Needed by | Fallback if it fails |
| --- | --- | --- | --- |
| G1 | Do private Context Graph SWM shares stay unreadable to non-members, including via chat and `GET /api/knowledge-assets/:name`? | P2 | Restrict to single-member graphs; document limitation |
| G2 | Does `10.0.23` implement the same durable-share contract (`recoveryJobId`)? | P2 | Raise the floor to `10.0.27` |
| G3 | Do approvals/suggestions routes and fields exist unchanged at `3.2.x`? | P6 | Gate write-back to `>=3.5.0`; read path unaffected |
| G4 | Does `GET /sites/:siteId/pages/:pageIdOrHash` expose `versionId`, `updatedAt`, `path`, `locale`, `contentType`? | P1 | Use history endpoint; record actual schema as a fixture |
| G5 | Does `PATCH .../pages/:pageId` produce a render that a reader can see without sending `render`, and is `423` returned before any write? | P3 | Send `render` derived locally, or gate apply to `>=3.5.0` |
| G6 | Does a re-shared KA keep the original content intact and readable by a fresh member, and how long does SWM actually retain it on the demo node? | P5 | Rehydrate via chunked chat only; shorten retention promises |
| G7 | Which per-page privacy signal can the bridge's token actually see at `3.5.0`, given there is no `isPrivate` field? | P1 | Rely on the namespace allowlist plus an explicit deny list; document that per-page privacy is operator-defined |

G5–G7 exist because the specification's assumptions and the pinned source differ in
ways that matter (update verb, page privacy flag). They are cheap to answer in the
PoC and expensive to discover in production.

## 4. Effort

Rough, one experienced engineer, excluding review:

| Phase | Estimate |
| --- | --- |
| P1 connection/read path | 4 days |
| P2 Wiki→DKG write path | 5 days |
| P3 DKG→Wiki + loop prevention | 6 days |
| P4 concurrency/DAG/ACKs | 5 days |
| P5 recovery/late joiner | 5 days |
| P6 agent MCP | 4 days |
| P7 hardening/3-node demo/pilot | 6 days |

Critical path is P1 → P2 → P3 → P4; P6 can start once P1's fixtures and P3's
verification exist. P5 depends on P4's parent tracking.

## 5. Alternatives rejected

| Alternative | Why rejected |
| --- | --- |
| Wiki.js storage module | AGPL coupling, wrong abstraction level, no access to DKG lifecycle, breaks on minor upgrades (ADR-0001) |
| Direct Postgres access | Bypasses permissions, recycle bin, and search rules; unsupported (ADR-0003) |
| GraphQL | Removed in 3.x (ADR-0003) |
| `wm/import-file` for Markdown | Unencrypted bulk import surface (ADR-0004) |
| **One-way capture only** | Delivers a read replica, not a knowledge workspace shared by several wikis; the specification requires bidirectional replication and the DAG makes it affordable |
| **Full two-way sync with last-writer-wins** | Silently discards concurrent work; a shared clock does not exist and timestamps are not causal |
| **Character-level CRDT in the MVP** | Needs a shared editing session Wiki.js does not provide; whole-page revisions plus an explicit merge cover the requirement |
| Fork Wiki.js to embed DKG | Maintenance burden scales with upstream; AGPL obligations broaden |

## 6. What "done" means for the MVP

An operator can point a bridge at a Wiki.js 3.x site and a DKG node, and then:

- edits appear as verifiable revisions in a private Context Graph;
- a second installation applies them and its own edits come back;
- concurrent edits are both retained and can be merged without loss;
- an agent can answer questions with citations, and propose a page change that a
  human approves;
- a late joiner recovers history after SWM expires, from a peer rather than from
  invention;
- an outage of either side converges without duplicates or data loss.

That is testable end to end with the plan in `docs/TEST_PLAN.md`, and demonstrated
with the three-node script in P7.
