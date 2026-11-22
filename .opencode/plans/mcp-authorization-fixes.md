# MCP authorization fixes (review of 617178e)

Scope: `feat/milestone-c-mcp`, HEAD `617178e942d04f97b0279f340e2059498c4951e8`.
Sole writer; no merge/push. Fix the nine independent-review findings without live
validation claims.

## Acceptance (one item per finding)

1. Central DKG membership gate for every MCP read/write, including list/status and
   `withWorkspace`/`withPageWorkspace`; fail closed on revoked member or participants
   outage with stable codes. MCP mutations and MCP startup refuse forbidden Wiki PAT
   scopes. No credential/URL/SQL in output.
2. `wiki_create_draft` with `write.requireApprovalRules=true` refuses `412` before any
   create when exact target path+locale coverage cannot be proven; no canSubmit probe
   used as proof. Document native Wiki.js MCP alternative.
3. Every MCP read/search/history/related/proposals path enforces `is_private_flag`
   and each revision's own path policy. Accepted head comes from
   `accepted_head_ids_json`, not newest timestamp. `includeProposed` is explicit and
   labelled; tombstones/removed terms/renames do not resurrect older text.
4. Every MCP callback runs through a sanitized boundary covering init/openStore,
   callback and cleanup. Errors are untrusted envelopes with stable codes; no raw
   messages, paths, SQL, URLs or secrets.
5. Approval webhook is a claim, not authority. Remove latest-accepted heuristic;
   store proposed content hash and only link a captured revision that matches that
   hash and cites the proposal base. Unverified outcomes stay claimed/unknown.
6. Foreign origin is not `restored`. P5 recovery evidence is not implemented; verified
   inbound stays `confirmed` for integrity and makes no origin-signed claim.
7. Proposal check + PUT + persist is serialized by shared page lock and durable
   SQLite claim in MCP and inbound routing; pending dedupe keys the actual Wiki page
   id; preflight reconciles an existing own suggestion instead of overwriting it.
8. Note KA name is derived from canonical JSON of note/url/cited hash/page identity.
   A 409 is success only after fetching and verifying identical note fields; true
   collision or unshared/partial KA is rejected.
9. Host authority parser rejects slash/backslash/query/fragment/userinfo/control/
   whitespace/malformed port; accepts only exact `localhost`, `127.0.0.1`, `::1`
   with an optional valid port.

## Affected callers/tests

- `src/mcp/tools.ts`, `src/mcp/server.ts`, `src/storage/{schema,store}.ts`
- `src/sync/{proposals,inbound,notes,webhook}.ts`, `src/adapters/dkg/quads.ts`,
  `src/adapters/wikijs/*` (scope helper)
- Tests: `tests/unit/{mcp,proposals,webhook,store,quads}.test.ts`,
  `tests/integration/mcp.test.ts`, `tests/helpers/fake-dkg.ts` (participant outage)
- Docs: `docs/protocols/AUTHORIZATION_MODEL.md`, `SECURITY.md`, `README.md`,
  `docs/protocols/RECOVERY_PROTOCOL.md` (implementation status)

## Proof commands

```
pnpm check:forbidden
pnpm typecheck
pnpm test
pnpm build
git status --short
```

## Review round 2 (CHANGES_REQUESTED on 03a7ed8)

1. Approval authenticity: remove content/base inference of approval. Keep webhook
   outcomes as claims only (`approval-claimed`/`rejection-claimed`), never
   `approved`/`approvalVerified=true` without an authenticated authoritative
   upstream outcome. Do not expose a capture as `resultingRevisionId` proof. Update
   docs/tests; regression: same body/base human edit before/after a forged or
   replayed hint is never verified approved.
2. Producer privacy invalidation: capture policy skips (locked, edit-locked, draft,
   missing content, private, namespace move, denied path) persist observed
   non-exportable state for known mappings before returning, with no body export and
   no accepted-head/global-id clobber. MCP reads/search/history/related/addSource/
   proposals fail closed while restricted; later eligible capture clears it. Audit
   `RETENTION_RISK` content-free for previously exported rows.
3. Proposal claims: remove clock-based stale takeover and blind release after an
   ambiguous PUT. Reserve indefinitely after uncertain write; operator reconciliation
   required. Release only when definitely no write happened or local
   submission+audit commit succeeded. Document no automatic retry/fencing.
4. Rejection-claimed is not authoritative rejection. Do not promote it or reopen a
   rejected row from it. Same-base retry remains unsupported/unverified until manual
   verified disposition; keep target occupied.
5. Unknown same-content own suggestion: refuse occupied target instead of adopting it
   and attributing rationale/base/principal.

Acceptance: real SDK/fake upstream + SQLite regressions for all five; existing
tests updated only where they encoded false guarantees.

Proof commands: same four commands above plus `git status --short`.

## Review round 3 (tight fixes on f70290b)

1. CLI scan prefilters must route a known mapping (immutable site+page id, owning
   context graph) through the shared capture restriction path for outside namespace,
   exclusions, other-workspace moves and blocked cross-graph moves. Dry-run must not
   write restriction state. Live sync without a webhook restricts the source mapping;
   MCP reads/mutations fail closed. No target-graph duplicate on a blocked move.
2. Capture echo early return must clear a restriction after full live eligibility and
   an applied-content hash match, without a revision/outbox/head change.
3. Regression gaps: fake upstream persists a suggestion then loses the response;
   reopen SQLite and prove the claim is durable, the second request sends no PUT and
   does not adopt the unknown suggestion. Inject persistence/audit failure after a
   successful PUT and prove the transaction rolls back the proposal row while the
   claim remains; retry is refused. Cover edit-lock, missing-content, cross-graph
   restriction and dry-run nonmutation.

Acceptance: all existing tests stay green; focused CLI/MCP/capture tests cover the
above with real SQLite and fake upstream.

## Final review (dry-run audit gating on 6e7d6f3)

- `capturePageObject` must write `CROSS_GRAPH_MOVE_BLOCKED` only in `enqueue` mode.
- The destination-workspace scan branch must write its cross-graph audit only in
  `enqueue` mode.
- Add direct-capture and two-workspace CLI dry-run regressions: audit counts, known
  mapping/page_state, revisions, outbox and echo/missing cursors unchanged; no
  DKG/Wiki mutation. Live mode still restricts the source and audits safely without
  creating a destination mapping.

Proof: `pnpm check:forbidden`, `pnpm typecheck`, `pnpm test`, `pnpm build`,
`git status --short`.
