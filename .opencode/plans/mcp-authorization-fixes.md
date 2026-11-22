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
