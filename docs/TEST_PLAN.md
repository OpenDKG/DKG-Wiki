# Test plan

Rule: no test reaches the public internet. Wiki.js and DKG are replaced by
fixtures and contract tests recorded from the pinned versions.

## 1. Layers

| Layer | What it proves | Runs in |
| --- | --- | --- |
| Unit | Pure logic: chunking, canonicalisation, idempotency keys, policy, state machine | CI, every push |
| Contract | Our client speaks the recorded shapes of `3.5.0` / `v10.0.27` | CI |
| Integration | Bridge ↔ fake Wiki.js ↔ fake DKG, real SQLite | CI |
| System | Real Wiki.js and DKG containers, seeded corpus | Nightly/manual |
| Drill | Kill at each step boundary, then verify convergence | Manual before release |
| Security | Refusal rules, log leakage, oversized input | CI + P7 |

## 2. Unit targets (with acceptance)

| Area | Cases |
| --- | --- |
| `chunker` | ASCII/emoji/NUL byte accounting; round-trip equality; never over budget; paragraph backoff; invalid budget (exists today: `tests/unit/chunker.test.ts`) |
| Canonicalizer | Deterministic JSON (key order, whitespace); metadata-only edit changes `sourceSha256`; trailing-newline normalisation |
| Identity | `pageKey` stability across rename; different site/page never collides |
| Idempotency key | Same inputs → same key; any field change → different key |
| Policy | Prefix matching, normalisation, refusal when approvals missing |
| State machine | Legal transitions only; `awaiting_recovery` never emits a share |

## 3. Contract fixtures

Recorded once from the pinned versions, committed as JSON, replayed in CI:

- `fixtures/wikijs/page-get.json` — real response for a page (P1, gate G4)
- `fixtures/wikijs/page-search.json`
- `fixtures/wikijs/suggestion-create.json` (P5, gate G3)
- `fixtures/dkg/ka-create.json`, `ka-swm-share-503.json`, `ka-state.json`
- `fixtures/dkg/oversized-literal-400.json`

Fixture rule: a fixture without the pinned revision in its filename or header is
rejected in review. If upstream changes a shape, the contract test fails before the
integration test does.

## 4. Integration scenarios

1. **Happy path** — one page, one capture, one revision KA, head points at it.
2. **Replay** — the same webhook 100×; exactly one revision, no extra DKG writes.
3. **Missed webhook** — poll finds the edit; identical result.
4. **Rename** — path changes, `pageId` stable, history contiguous.
5. **Delete/restore** — tombstone then ordinary revision; history retained.
6. **Wiki.js outage** — capture fails, outbox retains, recovery converges.
7. **DKG outage** — writes fail, cache holds, recovery converges.
8. **Share 503** — `awaiting_recovery`, no resubmission, resolves when job ends.
9. **Oversized page** — split path or typed error; never a truncated body.
10. **Partial chunks** — one chunk missing → `partial: true` with indices.
11. **Token scope** — read-only token cannot propose; `manage:*` refused at boot.
12. **Concurrent builders** — two capture workers for one page serialise.

## 5. Fake upstream contract

The fake Wiki.js is a Fastify app implementing only the routes in
`docs/research/API_COMPATIBILITY.md`, with fixtures as responses and an assertion
that no other route is called. The fake DKG records requests and can be told to
return `503` with `recoveryJobId`, `OVERSIZED_RDF_LITERAL`, or a corrupted chunk.
Any test that calls an endpoint not on the list fails, which keeps scope honest.

## 6. Recovery drill

For a seeded corpus of 50 pages (mixed sizes, one > 1 MiB, one emoji-heavy, one
deleted, one renamed):

1. Run a full capture; assert all invariants in `SYNC_PROTOCOL.md` §8.
2. For each of: before revision write, after revision before head, after head
   before `page_state` commit, during share — `SIGKILL` the process.
3. Restart; wait for `readyz`.
4. Assert: zero duplicate revisions, zero missing heads, zero chunk mismatches,
   all outbox rows terminal.

Pass criterion: 4/4 kill points converge with an empty `inflight` set.

## 7. Security tests

- Refusal rules 1–7 in `AUTHORIZATION_MODEL.md` §6.
- Log capture assertion: no occurrence of a body sentinel in any log line.
- Grep gate in CI: no `import-file`, `vm/publish`, or `graphql` in `src/`.
- Fuzz the chunker with random Unicode, NUL, lone surrogates (rejected or
  normalised deterministically), 10 MiB inputs.
- Config fuzz: non-loopback DKG URL, short tokens, missing site id.

## 8. Performance

Targets on a laptop-class host, 1k pages, average 8 KiB:

- Full capture < 10 min with concurrency 4.
- Steady-state poll < 2 s overhead when nothing changed.
- Memory < 256 MiB RSS.
- Outbox drain after a 10-minute DKG outage < 5 min.

## 9. CI gates

`pnpm typecheck` → `pnpm test` → `pnpm build` on every push, plus:

- no lifecycle scripts in `package.json`,
- `license` is `Apache-2.0`, `engines.node` is `>=22.13.0`,
- forbidden-API grep,
- lockfile frozen.

Nightly adds the system suite; release adds the drill and the security suite.

## 10. Phase exit criteria

| Phase | Proven by |
| --- | --- |
| P1 | Full-scan test + fixtures for page get/search/history |
| P2 | Happy path + replay + dry-run quad diff |
| P3 | Missed webhook, rename, delete, two outages |
| P4 | MCP read tests with citation fields; partial detection |
| P5 | Proposal → approval → capture trace by `submissionId` |
| P6 | Drill 4/4; metrics exposed |
| P7 | Security suite + fuzz + licence gate |
