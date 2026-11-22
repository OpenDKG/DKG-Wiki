# Feasibility report

Verdict: **GO**, with three gated unknowns and one scope exclusion (VM publishing).
Evidence base: `docs/research/UPSTREAM_RESEARCH.md` at the pinned commits.

## 1. Is the integration possible at all?

Yes. Both sides expose stable HTTP surfaces and neither requires code changes:

- Wiki.js `3.5.0` serves a documented REST API at `/_api`, site-scoped, with PAT
  auth and webhooks that fire on page lifecycle events. Confirmed in source.
- DKG `v10.0.27` exposes the Knowledge Asset lifecycle (`create`, `wm/write`,
  `wm/finalize`, `swm/share`) and an agent surface (`/api/chat`, `/api/messages`).
  Confirmed in source.

No fork, no plugin, no database coupling. The bridge is a Node process that a wiki
operator can run next to their instance.

## 2. The four technical risks that decide the design

### R1 — Single-literal size ceiling (60,000 bytes) vs wiki pages

A page is one Markdown string, often larger than one DKG literal. Mitigation:
client-side deterministic chunking with index/total/sha256 per part and a manifest
literal. Verified pattern in `docs/use-dkg/large-content.md`. The chunker exists
and is tested; risk is **managed**, uncovered only for pathological pages (>3 MiB
envelope budget), which are split across multiple KAs by design.

### R2 — Webhooks are unauthenticated and unordered

No HMAC at `3.5.0`, no ordering, retries can duplicate. Mitigation: webhooks are
hints; content always comes from an authenticated REST read; dedupe on
`(pageId, versionId, sourceSha256)`. Risk is **eliminated** for correctness (worst
case is redundant reads), **accepted** for work amplification.

### R3 — Durable share failures

`swm/share` can return `503` with `recoveryJobId` and requires observation, not
retry. Mitigation: outbox state machine that follows the node's recovery
objectives (`docs/protocols/RECOVERY_PROTOCOL.md`), and never resubmits a share
that owns a recovery job. Risk is **managed**; the exact `10.0.23` behaviour is
unverified (gate G2).

### R4 — Confidentiality of private wiki content

Bodies must not land on unencrypted surfaces. Mitigation: SWM-only, private
Context Graph, bodies as chunk literals only, pointers in chat, no VM publish.
Risk is **managed, with a residual**: correctness depends on the node's
member-key encryption for private graphs, which we rely on but do not implement.
Gate G1 below.

## 3. Gates before further implementation

| Gate | Question | Needed by | Fallback if it fails |
| --- | --- | --- | --- |
| G1 | Do private Context Graph SWM shares stay unreadable to non-members, including via chat and `GET /api/knowledge-assets/:name`? | P2 | Restrict to single-member graphs; document limitation |
| G2 | Does `10.0.23` implement the same durable-share contract (`recoveryJobId`)? | P2 | Raise the floor to `10.0.27` |
| G3 | Do approvals/suggestions routes and fields exist unchanged at `3.2.x`? | P5 | Gate write-back to `>=3.5.0`; read path unaffected |
| G4 | Does `GET /sites/:siteId/pages/:pageIdOrHash` expose `versionId` and `updatedAt` as expected? | P1 | Use history endpoint; record actual schema as a fixture |

## 4. Effort

Rough, one experienced engineer, excluding review:

| Phase | Estimate |
| --- | --- |
| P1 read path | 3–4 days |
| P2 DKG write path | 4–5 days |
| P3 ingest + reconcile | 3–4 days |
| P4 agent retrieval (MCP) | 3 days |
| P5 write-back | 3 days |
| P6 recovery/observability | 3 days |
| P7 hardening/release | 3 days |

Critical path is P1 → P2 → P3; P4 can start once P2 lands fixtures.

## 5. Alternatives rejected

| Alternative | Why rejected |
| --- | --- |
| Wiki.js storage module | AGPL coupling, wrong abstraction level, no access to DKG lifecycle, breaks on minor upgrades (ADR-0001) |
| Direct Postgres access | Bypasses permissions, recycle bin, and search rules; unsupported (ADR-0003) |
| GraphQL | Removed in 3.x (ADR-0003) |
| `wm/import-file` for Markdown | Unencrypted bulk import surface (ADR-0004) |
| Full two-way sync | Conflict resolution without a shared clock or CRDT; not needed for the value delivered |
| Fork Wiki.js to embed DKG | Maintenance burden scales with upstream; AGPL obligations broaden |

## 6. What "done" means for the MVP

An operator can point the bridge at a Wiki.js 3.x site and a DKG node, and then:
edits appear as verifiable revisions in a private Context Graph; an agent can
answer questions with citations; an agent can propose a page change that a human
approves; and an outage of either side converges without duplicates or data loss.
That is testable end to end with the plan in `docs/TEST_PLAN.md`.
