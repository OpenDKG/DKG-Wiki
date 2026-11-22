# Test plan

Rule: no test reaches the public internet. Wiki.js and DKG are replaced by
fixtures and contract tests recorded from the pinned versions. The pilot
(Milestone F) is the only place real services talk to each other, and it runs on an
operator host, not in CI.

Three suites are named by mode. **Mode C tests are not deleted** when Mode A is the
default: they stay in CI as the federation regression suite behind `mode:
federated`.

## 1. Layers

| Layer | What it proves | Runs in |
| --- | --- | --- |
| Unit | JCS/revision ids, chunking, DAG decisions, echo suppression, policy, mode gating, proposal routing, state machines | CI, every push |
| Contract | Our clients speak the recorded shapes of `3.5.0` / `v10.0.27`, including `/_mcp` tool descriptions where used | CI |
| Integration | Bridge ↔ fake Wiki.js ↔ fake DKG, real SQLite; Mode A and Mode C configurations | CI |
| System | Real Wiki.js + DKG containers, seeded corpus, one bridge (Mode A) or two bridges (Mode C) | Nightly/manual |
| Drill | Mode C: kill at each step boundary, expire SWM, late join. Mode B: restore from backup on a clean host | Manual before release |
| Pilot | One authoritative wiki + coworker DKG nodes/agents; measure `local-shared` vs `peer-delivered` | Before release |
| Security | Refusal rules, log leakage, oversized input, hostile inbound revision, shared-mode no-write | CI + Milestone F |

## 2. Unit targets (with acceptance)

| Area | Cases |
| --- | --- |
| Quad builder | Deterministic predicate set; exact `wjd:Revision`/`wjd:presentation` fields; `…-p2` split round-trips every chunk; head fields (exists: `tests/unit/quads.test.ts`) |
| `chunker` | ASCII/emoji/NUL byte accounting; round-trip equality; never over budget; paragraph backoff; invalid budget (exists: `tests/unit/chunker.test.ts`) |
| JCS canonicalizer | Key ordering by UTF-16 code unit; no whitespace; UTF-8; stable across runs; emoji and control characters |
| Revision identity | Reordering `parentRevisionIds` changes the id; whitespace-only body change changes `contentHash`; a metadata-only rename changes `revisionId`; chunk budget change does **not** change `revisionId` |
| Global identity | `globalPageId` survives rename/move/restore; two sites never share one; `pageKey` derived only from `globalPageId` |
| DAG decisions | fast-forward, merge, content-equal sibling, divergent → `proposed`, unknown parent → gap; a merge missing a tip is refused (Mode C) |
| Echo suppression | applied-then-captured exports nothing; human no-op save exports nothing; unrelated edit exports once (Mode C) |
| Policy | prefix matching, normalisation, private default, deny list, cross-graph refusal |
| Mode gating | `mode` defaults to `shared`; `shared` + `inbound.mode: federated-apply` is refused; `shared` + `proposals-only` validates; `federated` + `federated-apply` validates; unknown mode/version rejected; a workspace cannot change mode without re-enrolment |
| Proposal routing | verified revision + allowlisted target → one `PUT .../suggestions/self`; replay → no second submission; content-equal → no suggestion; partial → not routed; proposals disabled → retained + reported; `423` → `blocked_locked` |
| Delivery states | `local-shared` set only on confirmed `swmShared: true`; `peer-delivered` requires ACK/pull; status output keeps them separate; empty `recovery.peers` reports `not-configured`, not failure |
| State machine | Legal transitions only; `awaiting_recovery` never emits a share; `proposed` never becomes `accepted` without a citing merge (Mode C) |
| Peer messages | inventory digest detects truncation; duplicate `messageId` is a no-op; ACK dedupe |
| Config credentials | `tokenEnv`/`webhookTokenEnv`/`dkg.tokenEnv` resolve per workspace; missing, empty, malformed and literal-plus-reference refs fail before HTTP; errors name the variable, not the value; literal legacy configs still load |
| Safe planning | `dryRun` defaults true; `config.dryRun || args.dryRun`; a flag never enables live; planning writes no DKG share, outbox drain, chat, head repair, Wiki.js apply or suggestion, while local scan/diff cursors remain permitted |

## 3. Contract fixtures

Recorded once from the pinned versions, committed as JSON, replayed in CI:

- `tests/fixtures/wikijs-3.5.0/page-get.json` — page response (P1, gate G4; no `versionId`)
- `tests/fixtures/wikijs-3.5.0/page-patch-200.json` — update response (`{ ok, message, page }`)
- `tests/fixtures/wikijs-3.5.0/page-patch-423.json` — `pageEditLocked`
- `tests/fixtures/wikijs-3.5.0/page-create-200.json`
- `tests/fixtures/wikijs-3.5.0/page-search.json` — `{ results, totalHits }`
- `tests/fixtures/wikijs-3.5.0/page-deleted.json` — recycle-bin entry with `pageId`, `icon`, `editor`, `deletedBy`
- `tests/fixtures/wikijs-3.5.0/suggestion-create.json` (P6, gate G3; `{ ok, submission: { id, updatedAt } }`)
- `tests/fixtures/wikijs-3.5.0/mcp-discover.json`, `mcp-pages.json`, `mcp-history.json`, `mcp-suggest-edit.json` — **Proposed**: recorded `/_mcp` tool metadata, to pin the names the docs use without copying AGPL code
- `tests/fixtures/dkg-10.0.27/ka-create.json`, `swm-share-503.json`, `ka-state.json`
- `tests/fixtures/dkg-10.0.27/oversized-literal-400.json`
- `tests/fixtures/dkg-10.0.27/sse-memory-graph-changed.txt`, `sse-project-synced.txt`
- `tests/fixtures/dkg-10.0.27/chat-body-limit-413.json`

Fixture rule: a fixture without the pinned revision in its filename or header is
rejected in review. If upstream changes a shape, the contract test fails before the
integration test does. `/_mcp` fixtures record **metadata and request/response
shapes**, never copied Wiki.js source or prompts.

## 4. Integration scenarios

### 4.1 Shared path (common)

1. **Happy outbound** — one page, one revision KA, head points at it.
2. **Replay** — the same webhook 100×; exactly one revision, no extra DKG writes.
3. **Missed webhook** — poll finds the edit; identical result.
4. **Rename** — path changes, `globalPageId` stable, new revision, history contiguous.
5. **Delete/restore** — tombstone then ordinary revision; history retained.
6. **Private/out-of-scope** — a page outside the allowlist is neither exported nor
   routed; a cross-graph move is refused.
7. **Partial chunks** — one chunk missing → `partial: true` with indices.
8. **Tampered revision** — altered body or parent list fails verification, is not
   stored as accepted or routed, and is reported.
9. **Non-member sender** — revision from an agent outside the graph is rejected.
10. **Token scope** — read-only token cannot apply or suggest; `manage:*` and
    `use:mcp` on the bridge are refused at boot.
11. **Concurrent builders** — two capture workers for one page serialise.

### 4.2 Mode A — Shared Wiki

12. **No inbound write** — a verified graph revision produced by another workspace is
    routed as a suggestion; the fake Wiki.js asserts it received **no `PATCH`** and no
    page create outside a delegated draft prefix.
13. **Proposal dedupe** — replaying the same revision scan yields one submission and
    one audit row; a second suggestion for the same body is not created.
14. **Approval trace** — simulate `submission:approve`; the next capture produces a
    revision attributed to the reviewer, and the audit row links `submissionId` to
    the resulting `revisionId`.
15. **Proposal refused** — `proposals.enabled=false` → retained, reported, no
    suggestion; `423` → `blocked_locked`; proposal over `maxBytes` → typed refusal.
16. **Unmatched proposal** — a revision for a page outside the allowlist or absent
    locally is retained and reported `UNMATCHED_PROPOSAL`/`out_of_scope`; nothing is
    created.
17. **Local-only deployment** — empty `recovery.peers`; export and read succeed;
    status shows `local-shared` with `peer-delivered: not-configured`.
18. **Delivery honesty** — local share succeeds, peer answers `503`; status shows
    `local-shared` and **not** `peer-delivered`; the revision remains readable on the
    local node and by the bridge.
19. **Config refusal** — a non-federated mode (`shared` or `protected`) +
    `inbound.mode: federated-apply` exits at startup with
    a message naming both fields.
20. **Mode isolation** — the same code with `mode: federated` still applies revisions
    and passes the Mode C suite; a shared workspace never enters the apply path.

### 4.3 Mode C — Federated Wiki (preserved regression)

21. **Inbound fast-forward** — a revision from the fake graph is `PATCH`ed, verified,
    `last_applied_rev_id` recorded.
22. **Inbound create** — a page unknown locally is created with `POST`.
23. **Loop prevention** — after an inbound apply, a webhook for that page produces
    zero outbound revisions; repeat 10× and assert `echo_suppressed_total == 10`.
24. **Divergence** — two children of one parent: both stored, one `proposed`, no
    page overwrite; a valid merge applies and supersedes both.
25. **Bad merge** — a merge missing a tip is refused with `MERGE_MISSING_TIP`; a
    normal page save while divergent exports nothing.
26. **Locked page** — `423` → `blocked_locked`, no retry storm, no unlock call.
27. **Path collision** — two global ids at one path → `path_conflict`, no overwrite.
28. **Share 503** — `awaiting_recovery`, no resubmission, resolves when job ends.
29. **Oversized page** — split path or typed error; never a truncated body.
30. **SSE reconnect** — drop the stream, edit, reconnect: one scan catches up.
31. **Inventory gap** — B's inventory shows a revision C lacks; C requests and
    receives it; both converge.
32. **Rehydration** — author offline, SWM expired, peer re-shares from `revisions`;
    `revisionId` and `contentHash` match; `fidelity: restored`.
33. **Chat coordination** — manifests (`revision-available`, ACK, inventory,
    recovery-request) contain no body; a body-bearing message is a ≤64 KiB
    encrypted fragment that verifies before storage.

### 4.4 Mode B — backup and restore

34. **Backup manifest** — every artefact has a checksum and timestamp; a missing
    checksum marks the backup invalid and the drill refuses to start.
35. **Restore order** — Postgres → config/assets → bridge SQLite → Wiki.js → bridge;
    a step out of order is detected by the drill harness.
36. **Restored state verifies** — page hashes match the last exported revision, every
    `revisionId` recomputes, no outbox row is `inflight`.
37. **No duplicates after restore** — one capture cycle over the corpus creates zero
    new revisions for unchanged pages.
38. **Stale graph, restored wiki** — a graph revision newer than the restored wiki is
    reported, not replayed; a human decision is required.
39. **Backup never in the graph** — the harness asserts no backup artefact, path or
    credential appears in any DKG request body or chat message.
40. **Corrupt backup** — a tampered dump fails its checksum and the drill aborts with
    the artefact name; it does not restore partially.

### 4.5 Service prerequisites — safe planning and credential references

41. **Default planning** — with no `dryRun` key and no `--dry-run`, a full `sync`
    through a workspace holding a pending outbox row, configured chat peers and a
    verified inbound revision writes nothing upstream: no share, outbox drain, chat,
    head repair, page apply or suggestion. Local workspace/scan/diff rows may change.
42. **Flag cannot increase authority** — `dryRun: false` plus `--dry-run` still plans;
    only `dryRun: false` with no planning flag performs the live path.
43. **Credential references** — `init` with `--token-env`/`--dkg-token-env` and the
    environment set writes references only and reloads with those variables. A legacy
    literal `--token`/`--dkg-token` is used for the one-time check but not persisted.
    Missing, empty, malformed or ambiguous references fail before HTTP, and neither
    output nor errors contain the sentinel value. Webhook references stay optional.
44. **Service startup polling** — `serve` with the default `dryRun: true` polls and
    reaches `/readyz` 200 with `plannerOnly: true`; `/healthz` is 200; a prepopulated
    pending outbox, chat peer and inbound revision cause no share, drain, head repair,
    apply or suggestion. `/status` reports counts only.
45. **Cadence and serialization** — two workspaces with different intervals run on
    their own cadence; cycle intervals never overlap; a burst of webhook triggers is
    coalesced into a bounded number of follow-up cycles, not one cycle per delivery.
46. **Webhook token boundaries** — two workspaces with distinct tokens: each token
    triggers only its workspace; a forged token is `401`; a valid token with another
    site id triggers nothing; `/webhook` is `404` when no token is configured.
47. **Live preflight** — with `dryRun: false`, a membership outage degrades readiness
    without a Wiki.js or DKG mutation; recovery returns 200 and exports; revoked
    membership degrades with `NOT_A_MEMBER` and stops live work. Doctor output is not
    used as authority.
48. **Content-free status/log** — body, title and credential sentinels never appear in
    `/status`, logs or ready responses; status distinguishes local-shared from
    peer-delivered without claiming delivery.
49. **Idempotent shutdown** — two `close()` calls share one shutdown; an issued share
    finishes; no further cycle or request starts; bind failure leaves no data
    directory or timer; a CLI child exits 0 on `SIGTERM` and its durable queue
    survives a restart.
50. **Planning cannot be bypassed** — `config.dryRun: true` plus live service options
    still plans; only explicit `dryRun: false` in both places runs the live path.

## 5. Fake upstream contract

The fake Wiki.js is a Fastify app implementing only the routes in
`docs/research/API_COMPATIBILITY.md`, with fixtures as responses and an assertion
that no other route is called. It must model `PATCH`-only updates and `423` on a
page flagged locked; a `POST` to the update path is a test failure. In shared mode
the harness additionally fails the test on **any** `PATCH`, and on any `POST /pages`
outside a delegated draft prefix.

The fake DKG records requests, can emit SSE frames, can return `503` with
`recoveryJobId`, `OVERSIZED_RDF_LITERAL`, a corrupted chunk, or a duplicate-owner
conflict, and can simulate SWM expiry by refusing to serve a KA it previously
accepted. It also models `swm/share` success **without** peer delivery, so status
tests can distinguish `local-shared` from `peer-delivered`.

Any test that calls an endpoint not on the list fails, which keeps scope honest.

## 6. Mode C recovery and late-joiner drill

Seed a corpus of 50 pages (mixed sizes, one > 1 MiB, one emoji-heavy, one deleted,
one renamed, one with two divergent branches). Run with `mode: federated`.

1. Full outbound capture from A; assert all invariants in `SYNC_PROTOCOL.md` §10.
2. For each of: before revision write, after revision before head, after head
   before `page_state` commit, during share — `SIGKILL` the process.
3. Restart; wait for `readyz`; assert 4/4 kill points converge with an empty
   `inflight` set.
4. Bring up B, let it import; assert identical revision sets.
5. Produce a divergent edit on B and on C; assert both are retained, one merge
   resolves them, and no revision is lost.
6. Take A offline; expire every revision from SWM; bring up C; assert C recovers
   the full history from B via rehydration and that every `revisionId` verifies.
7. Delete B's `revisions` too; assert C reports `UNRECOVERABLE` rather than
   inventing content.

Pass criterion: 4/4 kill points, 3/3 replication checks, 2/2 recovery outcomes.

## 7. Mode B backup and restore drill

1. Seed a Mode A wiki (50 pages, assets, two users and one page rule) and run one
   capture cycle.
2. Take a backup: Postgres dump, `config.yml`, assets, bridge SQLite, manifest with
   checksums.
3. Record the checksums and the pre-restore revision ids/tips.
4. Destroy the host (new container, empty volumes).
5. Follow `RECOVERY_PROTOCOL.md` §3.3 exactly; start Wiki.js and the bridge.
6. Compare: login works; page count matches; sample content hashes match; all
   revision ids recompute; no `inflight` rows.
7. Run one capture cycle; assert zero new revisions.
8. Repeat with one corrupt artefact and assert the drill aborts before restore.

Pass criterion: 8/8 steps, with the wall-clock RTO recorded.

## 8. Security tests

- Refusal rules 1–16 in `AUTHORIZATION_MODEL.md` §7.
- Log capture assertion: no occurrence of a body sentinel in any log line.
- Grep gate in CI: no `import-file`, `vm/publish`, `graphql`, or `manage:pages` in
  `src/`.
- Hostile inbound corpus: wrong `revisionId`, wrong `contentHash`, spliced chunks,
  reordered chunks, missing parent, foreign `pageId`, oversized literal.
- Fuzz the chunker with random Unicode, NUL, lone surrogates (rejected or
  normalised deterministically), 10 MiB inputs.
- Fuzz the JCS canonicalizer with key-order permutations and lone surrogates.
- Config fuzz: non-loopback DKG URL, short tokens, missing site id, empty namespace
  list, `manage:*` token, `use:mcp` on the bridge, shared + apply, malformed
  environment references, and literal-plus-reference ambiguity.
- Assert that coordination manifests contain no `wjd:body`-like content, and that
  any body-bearing chat message is chunked (≤64 KiB), E2E encrypted and audited
  (`FEASIBILITY_REPORT.md` §3.1).

## 9. Performance

Targets on a laptop-class host, 1k pages, average 8 KiB:

- Full outbound capture < 10 min with concurrency 4.
- Mode C inbound apply of 1k revisions < 15 min.
- Steady-state poll < 2 s overhead when nothing changed.
- Memory < 256 MiB RSS.
- Outbox drain after a 10-minute DKG outage < 5 min.
- Late joiner import of 1k pages from a warm peer < 30 min, including rehydration
  round-trips.
- Mode B restore < 60 min for 1k pages, measured in the drill.

## 10. CI gates

`pnpm check:forbidden` → `pnpm typecheck` → `pnpm test` → `pnpm build` on every
push, plus:

- no lifecycle scripts in `package.json`,
- `license` is `Apache-2.0`, `engines.node` is `>=22.13.0`,
- forbidden-API grep,
- lockfile frozen.

Nightly adds the system suite and the Mode C regression suite; release adds the
Mode B drill, the security suite and the pilot.

## 11. Milestone exit criteria

| Milestone | Proven by |
| --- | --- |
| A | Mode config validation (shared/federated, proposals-only/federated-apply), doc audit complete, existing suites still green |
| B | Scenarios 1–11 and 12, 17, 19–20: export, proposals, no inbound write, local-only deployment |
| C | Scenario 13–18 plus refusal rules 3–5: proposal dedupe, approval trace, unmatched/disabled proposals |
| D | CLI wizard and `serve` runtime tested against fakes; Compose smoke test and clean-host install guide are still **Proposed** |
| E | Mode B drill §7, 8/8, RTO recorded, backup manifest checksum test |
| F | Security suite §8, performance §9, pilot with verified delivery accounting |
| G | Mode C suite scenarios 21–33 unchanged and green |
| P1–P4 (historical) | Full-scan fixtures, happy outbound + replay, inbound fast-forward + loop prevention, divergence + merge + ACK/inventory. All **Implemented** and **tested with mocks**; apply path now Mode C only. |
| P5–P7 (historical) | Not built. Recovery/rehydration is Mode C (Milestone G); MCP and hardening are Milestones B/C/F. |

## 17. Shared-mode and security test requirements

This section is normative for the Mode A implementation. Section numbers 12–16 are
reserved for the install, MCP-contract, backup-automation, pilot and release suites
so references in issues do not shift.

| ID | Requirement | Test |
| --- | --- | --- |
| S1 | In `mode: shared`, the bridge issues no `PATCH` and no page create outside a delegated draft prefix, on any path (webhook, poll, SSE, CLI, MCP). | Fake Wiki.js route assertion; process-level test for each trigger |
| S2 | A non-federated mode (`shared` or `protected`) + `inbound.mode: federated-apply` is refused at startup, with both field names in the message. | Config unit test + CLI exit-code test |
| S3 | No surface can approve a suggestion, publish a draft, or clear an edit lock. | Source grep + MCP tool inventory + refusal test |
| S4 | The bridge MCP binds loopback only and refuses a forwarded non-loopback request. | Integration test with spoofed `X-Forwarded-For` |
| S5 | Every proposal, note and status response is wrapped as untrusted data; no page content appears in an error message or tool description. | Envelope schema test + log capture |
| S6 | One open suggestion per `(pageId, revisionId)`; replay creates no duplicate and no duplicate audit row. | Integration scenario 13 |
| S7 | The bridge token is least-privilege; `manage:*` and `use:mcp` are refused; the token never appears in logs, audit, MCP or status. | Config refusal tests + sentinel scan |
| S8 | A partial or unverified revision is never routed as a suggestion. | Hostile inbound corpus, Mode A variant |
| S9 | `local-shared` and `peer-delivered` are separate states in storage and output; a local share with no ACK is never shown as delivered. | Status contract test; fake DKG with no peer |
| S10 | A Mode B backup contains no DKG credential and is never written to the graph or chat. | Request-body scan during backup drill |
| S11 | Proposal text that contains prompt-injection instructions is stored and displayed as data, and does not alter tool descriptions or server behaviour. | Golden corpus with injection strings; assert unchanged descriptions |
| S12 | A restore whose bridge state disagrees with the wiki stops and reports rather than exporting compensating revisions. | Mode B drill step 7 variant with a stale `revisions` row |
| S13 | Planning is the default and cannot be weakened by a flag; with default config a pending outbox, chat peer, head repair or verified inbound revision produces no upstream write, only local bookkeeping. | Integration test 41–42; fake route assertions |
| S14 | `init` and config loading never write or echo a resolved credential; references are env names, validated before HTTP, and literal-plus-reference is refused. | Unit config tests; init output/file sentinel scan |
