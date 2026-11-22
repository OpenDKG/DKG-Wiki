# Feasibility report

Verdict: **GO**, with a revised replication design. The 3-node PoC resolves the
Wiki.js gates and proves the bridge primitive, but it also shows that zero-chain
cross-node Sender-Key SWM is **not** a delivery channel on DKG `10.0.27`; P2–P5
must require peer ACKs over `/api/chat` and keep a per-node SWM + encrypted-chat
transport/recovery path. Evidence:
`/tmp/antigravity/poc-3node/RESULTS.md` (Wiki.js `3.5.0`, 63/63 checks) and
`/tmp/antigravity/poc-3node-swm/{RESULTS.md,SWM_FINDINGS.md}` (DKG `10.0.27`).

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

### R3 — Durable share failures, and success-looking local shares

`swm/share` can return `503` with `recoveryJobId` and requires observation, not
retry. The PoC adds a sharper failure: on a zero-chain multi-node graph the writer
gets `201 swm-shared` (mock) or `207 wm-sealed` (EVM read-only) while peers answer
`503` and read nothing. Mitigation: outbox state machine that follows the node's
recovery objectives, **peer acknowledgement as the success condition**, and never
treating a local share response as replication. Risk is **managed**; the exact
`10.0.23` behaviour remains unverified (gate G2).

### R4 — Confidentiality of private wiki content

Bodies must not land on unencrypted surfaces. Mitigation: SWM-only, private Context
Graph, bodies as chunk literals, no VM publish, body-free chat by default, explicit
namespace allowlist, private-by-default. The PoC confirms fail-closed reads: an
unapproved fourth agent gets zero bindings or a denial, and anonymous query gets
`401`. Risk is **managed, with a residual**: correctness depends on the node's
member-key encryption, and a revision already shared cannot be recalled from a peer
(R6).

### R5 — SWM expires; the author may be gone

SWM is TTL-bounded (30 days in the tested deployment; `ttlDays: 0` means never
expire on `10.0.27`). A later installation cannot catch up from the graph alone.
Mitigation: every verified revision is kept in full in local SQLite; peers rehydrate
a revision into their own node-local SWM, preserving `revisionId`,
`parentRevisionIds` and `authorIdentity`; the E2E-encrypted chunked `/api/chat`
fallback is a supported transport, not an emergency flag. Risk is **managed**, with
an honest limit: rehydration proves integrity, not authorship, because Knowledge
Asset storage does not sign quad content. Gate G6.

### R6 — Concurrent edits without a shared clock

Two installations can edit the same page. "Latest timestamp wins" would silently
lose one edit. Mitigation: `parentRevisionIds` plus a local acceptance set; divergent
branches are retained as `proposed` and reconciled by an explicit merge revision
that must cite every tip. Risk is **eliminated for data loss**; the remaining cost is
a human or agent decision, which is the correct place for it.

## 3. PoC evidence and gate resolution

Two disposable 3-node PoCs were run on 2026-11-21/22, isolated from production:

- Wiki.js `3.5.0` + DKG `10.0.27`: **63/63** Wiki.js checks across all three
  instances, DKG **13 PASS / 3 BLOCKED / 0 FAIL**, bridge primitive **6/6 PASS**
  (`/tmp/antigravity/poc-3node/RESULTS.md`).
- DKG `10.0.27` Sender-Key SWM: three runs — mock chain, read-only EVM RPC, and
  workarounds — with **zero** chain transactions, no `context-graph/register`, no
  `vm/publish` (`/tmp/antigravity/poc-3node-swm/{RESULTS.md,SWM_FINDINGS.md}`).

| Gate | Resolution | Evidence and consequence |
| --- | --- | --- |
| G1 | **Resolved for confidentiality; availability fails closed.** | Unapproved fourth agent reads `0` bindings or is denied; anonymous query is `401`; no row leaks. But approved members also get `503` in a zero-chain graph, so confidentiality holds while cross-node availability does not. P2 must not treat a local `swm/share` as delivery. |
| G2 | **Still open; P2 must close it.** | The PoC ran `10.0.27` only. The `10.0.23` durable-share contract is unverified; keep the recommended floor at `10.0.27` until checked. |
| G3 | **Resolved at `3.5.0`; `3.2.x` shape rechecked.** | `PUT .../suggestions/self` and `{ ok, submission: { id, updatedAt } }` exist at `3.5.0`; the `3.2.0` OpenAPI serves the same `PUT` route and envelope. Write-back still needs its own `3.2.x` run before claiming that floor. |
| G4 | **Resolved: `versionId` is not on `Page`.** | `GET .../pages/:pageId?withContent=true` returns `id`, `path`, `hash`, `title`, `description`, `icon`, `locale`, `editor`, `contentType`, `publishState`, `isBrowsable`, `isSearchable`, `isLocked`, `isEditLocked`, `tags`, `createdAt`, `updatedAt`, `content` — no `versionId`. A version id comes from history or the recycle bin. Fixtures record the exact shape. |
| G5 | **Resolved: no server-side Markdown render.** | Create without `render` stores `render: ""` and the reader sees a blank body; `POST .../render` only enqueues Puppeteer (202). `PATCH` with `content` only keeps the previous render. `423` is a write answer (`pageEditLocked`), never a `GET`. P3 must send sanitized HTML or drive the render queue. |
| G6 | **Resolved against cross-node SWM; recovery moves to chat.** | `ttlDays: 0` means never expire and writes stayed readable, but member peers never obtained the epoch: writer `201 swm-shared` / `207 wm-sealed`, peers `503`, `0` bindings. P5 rehydrates through per-node SWM plus encrypted `/api/chat`, not through graph gossip. |
| G7 | **Resolved: no per-page `isPrivate` at `3.5.0`.** | Privacy is namespace allowlist plus page rules. The bridge fails closed on `publishState !== 'published'` (including `undefined`), `isLocked`, and `isEditLocked`, and never expects a per-page boolean the API does not expose. |

### 3.1 Zero-chain `swm/share` does not replicate

This is the finding that changes P2–P5, so it is stated plainly:

| Run | B/C `subscribe` | A `KA + alsoShareSwm` | SWM rows on B/C |
| --- | --- | --- | --- |
| mock chain, `killSwitch: true` | `503 CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE` | `201 swm-shared` | `0` (`503` on read) |
| EVM read-only, unregistered CG | `503` (authority circuit) | `207 wm-sealed` + `swm-share` error | `0` (`503` on read) |
| workaround: profiles + self-join + local CG | `200` subscribed | `201 swm-shared`, A reads 3 bindings | `0` (receiver rejects package) |

Root causes are structural on `10.0.27`: a member accepts SWM only from a verified
finalized RFC-64 authority (`approved-private-replica` or an accepted owner policy);
the mock adapter cannot sign sync requests, and a read-only EVM node cannot build
the authority index. The writer's own success body is therefore **not** evidence
that a peer stored anything.

Consequences for the plan:

1. **Peer ACK is the only success condition for P2–P5.** A revision is replicated
   when the receiving workspace returns an ACK over `/api/chat` (or a direct pull),
   not when `swm/share` returns `201`/`207`.
2. **Per-node SWM is the default write target.** Each node writes and reads its own
   SWM; the graph is a coordination and discovery surface, not the delivery path.
3. **The E2E-encrypted `/api/chat` transport is always available**, chunked well
   below the 256 KiB body cap, with recovery for missed messages. It is not gated
   behind an operator flag that defaults off, because the graph transport it would
   replace does not work without a registered chain authority.
4. **A chain-registered CG may improve delivery later**, but it is not assumed: the
   bridge must work with per-node SWM + chat, and use graph replication only when a
   peer proves it received the revision. If chain-registered SWM delivery becomes
   unavailable, the same peer-ACK path falls back to per-node SWM plus encrypted
   `/api/chat` without operator intervention.

### 3.2 What the zero-chain SWM finding means for Mode A

The finding above was recorded for the federated design, but it decides the Shared
Wiki deployment too, so it is restated in Mode A terms:

- **Mode A does not depend on cross-node delivery.** The authoritative Wiki.js, the
  bridge and the team's DKG node run together. The bridge writes to its own node's
  SWM, and an agent configured against that node reads it directly. That path is
  local and works without a registered chain; it is the default Mode A deployment.
- **`swm/share` success is a local write, not replication.** The bridge stores
  `local-shared` (node confirmed `swmShared: true`) and `peer-delivered` (a peer ACK
  or a verified pull) as separate states. A coworker's DKG node is only claimed to
  hold the knowledge when the second state is true. On a zero-chain graph the normal
  result for a peer is "not delivered", and the UI/tooling must say so rather than
  implying the graph gossiped the revision.
- **Coworker agents need a verified path, not an assumption.** For a pilot, an agent
  either queries the team's node through the bridge/native surface, or its own node
  only after delivery is verified. The Milestone F pilot measures the split instead
  of reporting a single "synced" number.
- **A chain-registered Context Graph may improve delivery later.** If an operator
  registers the graph and peers accept the authority, `peer-delivered` can become the
  normal state. Mode A is designed to use that improvement when it is proven, and to
  work without it otherwise.

None of this weakens the confidentiality result (G1): a non-member still reads
nothing. It means availability is a separate, measurable claim — which is exactly
the distinction Mode A needs, because the wiki itself, not the graph, is the system
of record.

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
