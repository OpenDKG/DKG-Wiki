# Test plan

Rule: no test reaches the public internet. Wiki.js and DKG are replaced by
fixtures and contract tests recorded from the pinned versions. The P7 three-node
demo is the only place real services talk to each other, and it runs on the PoC
host, not in CI.

## 1. Layers

| Layer | What it proves | Runs in |
| --- | --- | --- |
| Unit | JCS/revision ids, chunking, DAG decisions, echo suppression, policy, state machines | CI, every push |
| Contract | Our clients speak the recorded shapes of `3.5.0` / `v10.0.27` | CI |
| Integration | Bridge ↔ fake Wiki.js ↔ fake DKG, real SQLite | CI |
| System | Real Wiki.js + DKG containers, seeded corpus, two bridges | Nightly/manual |
| Drill | Kill at each step boundary; expire SWM; late join | Manual before release |
| Demo | Three independent nodes, A/B/C replication | Before pilot |
| Security | Refusal rules, log leakage, oversized input, hostile inbound revision | CI + P7 |

## 2. Unit targets (with acceptance)

| Area | Cases |
| --- | --- |
| Quad builder | Deterministic predicate set; exact `wjd:Revision`/`wjd:presentation` fields; `…-p2` split round-trips every chunk; head fields (exists: `tests/unit/quads.test.ts`) |
| `chunker` | ASCII/emoji/NUL byte accounting; round-trip equality; never over budget; paragraph backoff; invalid budget (exists: `tests/unit/chunker.test.ts`) |
| JCS canonicalizer | Key ordering by UTF-16 code unit; no whitespace; UTF-8; stable across runs; emoji and control characters |
| Revision identity | Reordering `parentRevisionIds` changes the id; whitespace-only body change changes `contentHash`; a metadata-only rename changes `revisionId`; chunk budget change does **not** change `revisionId` |
| Global identity | `globalPageId` survives rename/move/restore; two sites never share one; `pageKey` derived only from `globalPageId` |
| DAG decisions | fast-forward, merge, content-equal sibling, divergent → `proposed`, unknown parent → gap; a merge missing a tip is refused |
| Echo suppression | applied-then-captured exports nothing; human no-op save exports nothing; unrelated edit exports once |
| Policy | prefix matching, normalisation, private default, deny list, cross-graph refusal |
| State machine | Legal transitions only; `awaiting_recovery` never emits a share; `proposed` never becomes `accepted` without a citing merge |
| Peer messages | inventory digest detects truncation; duplicate `messageId` is a no-op; ACK dedupe |

## 3. Contract fixtures

Recorded once from the pinned versions, committed as JSON, replayed in CI:

- `tests/fixtures/wikijs-3.5.0/page-get.json` — page response (P1, gate G4; no `versionId`)
- `tests/fixtures/wikijs-3.5.0/page-patch-200.json` — update response (`{ ok, message, page }`)
- `tests/fixtures/wikijs-3.5.0/page-patch-423.json` — `pageEditLocked`
- `tests/fixtures/wikijs-3.5.0/page-create-200.json`
- `tests/fixtures/wikijs-3.5.0/page-search.json` — `{ results, totalHits }`
- `tests/fixtures/wikijs-3.5.0/page-deleted.json` — recycle-bin entry with `pageId`, `icon`, `editor`, `deletedBy`
- `tests/fixtures/wikijs-3.5.0/suggestion-create.json` (P6, gate G3; `{ ok, submission: { id, updatedAt } }`)
- `tests/fixtures/dkg-10.0.27/ka-create.json`, `swm-share-503.json`, `ka-state.json`
- `tests/fixtures/dkg-10.0.27/oversized-literal-400.json`
- `tests/fixtures/dkg-10.0.27/sse-memory-graph-changed.txt`, `sse-project-synced.txt`
- `tests/fixtures/dkg-10.0.27/chat-body-limit-413.json`

Fixture rule: a fixture without the pinned revision in its filename or header is
rejected in review. If upstream changes a shape, the contract test fails before the
integration test does.

## 4. Integration scenarios

1. **Happy outbound** — one page, one revision KA, head points at it.
2. **Replay** — the same webhook 100×; exactly one revision, no extra DKG writes.
3. **Missed webhook** — poll finds the edit; identical result.
4. **Rename** — path changes, `globalPageId` stable, new revision, history contiguous.
5. **Delete/restore** — tombstone then ordinary revision; history retained.
6. **Inbound fast-forward** — a revision from the fake graph is `PATCH`ed, verified,
   `last_applied_rev_id` recorded.
7. **Inbound create** — a page unknown locally is created with `POST`.
8. **Loop prevention** — after an inbound apply, a webhook for that page produces
   zero outbound revisions; repeat 10× and assert `echo_suppressed_total == 10`.
9. **Divergence** — two children of one parent: both stored, one `proposed`, no
   page overwrite; a valid merge applies and supersedes both.
10. **Bad merge** — a merge missing a tip is refused with `MERGE_MISSING_TIP`; a normal page save while divergent exports nothing.
11. **Locked page** — `423` → `blocked_locked`, no retry storm, no unlock call.
12. **Path collision** — two global ids at one path → `path_conflict`, no overwrite.
13. **Share 503** — `awaiting_recovery`, no resubmission, resolves when job ends.
14. **Oversized page** — split path or typed error; never a truncated body.
15. **Partial chunks** — one chunk missing → `partial: true` with indices.
16. **Tampered revision** — altered body or parent list fails verification, is not
    stored as accepted, and is reported.
17. **Non-member sender** — revision from an agent outside the graph is rejected.
18. **Private/out-of-scope** — a page outside the allowlist is neither exported nor
    applied; a cross-graph move is refused.
19. **SSE reconnect** — drop the stream, edit, reconnect: one scan catches up.
20. **Inventory gap** — B's inventory shows a revision C lacks; C requests and
    receives it; both converge.
21. **Rehydration** — author offline, SWM expired, peer re-shares from `revisions`;
    `revisionId` and `contentHash` match; `fidelity: restored`.
22. **Chat coordination** — manifests (`revision-available`, ACK, inventory,
    recovery-request) contain no body; a body-bearing message is a ≤64 KiB
    encrypted fragment that verifies before storage.
23. **Token scope** — read-only token cannot apply; `manage:*` refused at boot.
24. **Concurrent builders** — two capture workers for one page serialise; two
    applies for one page serialise.

## 5. Fake upstream contract

The fake Wiki.js is a Fastify app implementing only the routes in
`docs/research/API_COMPATIBILITY.md`, with fixtures as responses and an assertion
that no other route is called. It must model `PATCH`-only updates and `423` on a
page flagged locked; a `POST` to the update path is a test failure.

The fake DKG records requests, can emit SSE frames, can return `503` with
`recoveryJobId`, `OVERSIZED_RDF_LITERAL`, a corrupted chunk, or a duplicate-owner
conflict, and can simulate SWM expiry by refusing to serve a KA it previously
accepted.

Any test that calls an endpoint not on the list fails, which keeps scope honest.

## 6. Recovery and late-joiner drill

Seed a corpus of 50 pages (mixed sizes, one > 1 MiB, one emoji-heavy, one deleted,
one renamed, one with two divergent branches).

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

## 7. Security tests

- Refusal rules 1–13 in `AUTHORIZATION_MODEL.md` §7.
- Log capture assertion: no occurrence of a body sentinel in any log line.
- Grep gate in CI: no `import-file`, `vm/publish`, `graphql`, or `manage:pages` in
  `src/`.
- Hostile inbound corpus: wrong `revisionId`, wrong `contentHash`, spliced chunks,
  reordered chunks, missing parent, foreign `pageId`, oversized literal.
- Fuzz the chunker with random Unicode, NUL, lone surrogates (rejected or
  normalised deterministically), 10 MiB inputs.
- Fuzz the JCS canonicalizer with key-order permutations and lone surrogates.
- Config fuzz: non-loopback DKG URL, short tokens, missing site id, empty namespace
  list, `manage:*` token.
- Assert that coordination manifests contain no `wjd:body`-like content, and that
  any body-bearing chat message is chunked (≤64 KiB), E2E encrypted and audited
  (`FEASIBILITY_REPORT.md` §3.1).

## 8. Performance

Targets on a laptop-class host, 1k pages, average 8 KiB:

- Full outbound capture < 10 min with concurrency 4.
- Inbound apply of 1k revisions < 15 min.
- Steady-state poll < 2 s overhead when nothing changed.
- Memory < 256 MiB RSS.
- Outbox drain after a 10-minute DKG outage < 5 min.
- Late joiner import of 1k pages from a warm peer < 30 min, including rehydration
  round-trips.

## 9. CI gates

`pnpm typecheck` → `pnpm test` → `pnpm build` on every push, plus:

- no lifecycle scripts in `package.json`,
- `license` is `Apache-2.0`, `engines.node` is `>=22.13.0`,
- forbidden-API grep,
- lockfile frozen.

Nightly adds the system suite; release adds the drill, the security suite and the
three-node demo.

## 10. Phase exit criteria

| Phase | Proven by |
| --- | --- |
| P1 | Full-scan test + fixtures for page get/search/history; global id assignment; allowlist enforcement |
| P2 | Happy outbound + replay + dry-run quad diff + head repair |
| P3 | Inbound fast-forward/create, loop prevention, `423`, `path_conflict`, SSE reconnect |
| P4 | Divergence retained, merge validation, ACK/inventory exchange, gap request |
| P5 | Post-TTL rehydration from a peer, chunked encrypted chat transport, drill 4/4, `UNRECOVERABLE` |
| P6 | Twelve §21 tools, untrusted envelopes, proposal → approval → capture trace |
| P7 | Security + fuzz + licence + perf, three-node demo, pilot sign-off |
