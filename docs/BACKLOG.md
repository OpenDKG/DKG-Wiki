# Backlog

Prioritized work for the Shared Wiki pivot. Milestones A–G are defined in
`ROADMAP.md`; the decisions are in `docs/adr/0011`–`0014`.

Status labels are the ones in `README.md`: **Implemented**, **Tested with mocks**,
**Verified against live upstream**, **Proposed**, **Deferred**, **Blocked**.

Ordering rule: A finishes the migration before B changes behaviour. Within a
milestone, an item that removes a wrong claim ships before one that adds a feature.

Each item has: Objective, Existing Code, Expected Changes, Dependencies, Acceptance
Criteria, Required Tests, Security Implications, Definition of Done.

---

## Milestone A — Repo audit and architecture migration

### A1 — Mode and inbound-mode configuration

**Objective:** make `mode: shared` the validated default and make `shared` +
`inbound.mode: federated-apply` impossible.

**Existing Code:** `src/config/index.ts` (Zod root schema), `src/cli/init.ts`,
`src/cli/doctor.ts`, `src/cli/workspace.ts`, `tests/unit/config.test.ts`.

**Expected Changes:**
- Add `mode: 'shared' | 'protected' | 'federated'` (default `shared`) and
  `inbound: { mode: 'proposals-only' | 'federated-apply', automaticPublishing: false }`
  (default `proposals-only`).
- Refuse at startup: non-federated mode + `federated-apply`; unknown mode;
  `automaticPublishing` other than `false`.
- `mode` is a root configuration field, not a per-workspace one: changing it means
  editing the configuration and restarting.
- `init --mode`, `doctor`, `workspace list` and `sync` print the active mode.

**Dependencies:** none.

**Acceptance Criteria:** a config without explicit mode fields validates as
`shared`/`proposals-only`; `shared` or `protected` + `federated-apply` is refused with
both field names; `federated` + `federated-apply` validates.

**Required Tests:** `tests/unit/mode-config.test.ts` (defaults, refusal, env
`BRIDGE_MODE`/`BRIDGE_INBOUND_MODE`); `tests/integration/cli.test.ts` for `init`
output; `tests/integration/shared-mode.test.ts` for the runtime guard.

**Status:** **Implemented**, **Tested with mocks** (2026-11-22).

**Security Implications:** this is the authorization boundary that prevents a shared
deployment from acquiring a page-write path. It must fail closed.

**Definition of Done:** merged, `pnpm check:forbidden && pnpm typecheck && pnpm test`
green, and `README`/`AUTHORIZATION_MODEL` show the exact fields.

### A2 — Isolate the apply path behind `mode: federated`

**Objective:** ensure no trigger can reach inbound apply in shared mode.

**Existing Code:** `src/sync/inbound.ts`, `src/sync/inbound-discovery.ts`,
`src/sync/echo.ts`, `src/cli/sync.ts`, `tests/integration/p3-inbound.test.ts`.

**Expected Changes:**
- Gate the single choke point `applyRetainedRevision` on
  `context.mode ?? config.mode`, which covers webhook drain, SSE scan, CLI and any
  future MCP caller.
- In shared/protected mode, retain the verified revision as `proposed` and return
  `action: 'skipped', code: 'SHARED_MODE_PROPOSAL_REQUIRED'`; no wiki write is
  attempted and no scope check runs.
- Keep the retained revision discoverable on later scans (stored-proposal replay
  returns the same code).

**Dependencies:** A1.

**Acceptance Criteria:** the fake Wiki.js records zero `PATCH`, `POST` and `DELETE`
requests for every shared-mode scenario; the same scenarios with `mode: federated`
still apply and pass the existing P3/P4 suites.

**Required Tests:** `tests/integration/shared-mode.test.ts` (retained, replayed,
federated contrast); P3/P4 suites configured with `mode: federated`.

**Status:** **Implemented**, **Tested with mocks** (2026-11-22).

**Security Implications:** a bypass here silently makes the wiki non-authoritative.
Treat as a security test, not a feature test.

**Definition of Done:** the shared path has a permanent no-`PATCH` assertion and the
Mode C suite still passes unchanged.

### A3 — Documentation and ADR audit with status labels

**Objective:** remove "several wikis / no authority" as the default claim and label
every component by evidence.

**Existing Code:** `README.md`, `ROADMAP.md`, `AGENTS.md`, `SKILL.md`,
`docs/architecture/*`, `docs/protocols/*`, `docs/TEST_PLAN.md`,
`docs/research/FEASIBILITY_REPORT.md`, ADRs 0001–0014.

**Expected Changes:**
- Mode A is the described default; Mode C is a separate, preserved section.
- Every capability carries one of the six status labels.
- Historical PoC results (`/tmp/antigravity/poc-3node*`, Wiki.js `3.5.0` 63/63, DKG
  `v10.0.27` zero-chain SWM) remain verbatim in their report, with a §3.2 bridge to
  Mode A.
- Cross-references (section numbers in `SYNC_PROTOCOL`/`RECOVERY_PROTOCOL`) resolve.

**Dependencies:** A1 wording (can be written first).

**Acceptance Criteria:** A new reader can tell what is built, what is mocked, what is
live-verified, what is proposed, what is deferred and what is blocked, without opening
`git log`.

**Required Tests:** link/section-reference check in review; no automated test beyond
the build.

**Security Implications:** docs that overstate delivery or write capability cause
operators to expose content. Accuracy is the control.

**Definition of Done:** this Pass 2 commit; review confirms no unlabelled claim.

### A4 — Packaging and sample configuration

**Objective:** stop the package metadata and samples from describing federation as
the product.

**Existing Code:** `package.json` (`description`), `README` dev section,
`.github/ISSUE_TEMPLATE/feature.yml` (phase dropdown), any sample config.

**Expected Changes:**
- Update `description` to the Shared Wiki positioning.
- Add a `wikijs-dkg.config.example.json`/policy sample with `mode: shared`.
- Replace the issue-template phase list with Milestones A–G plus "Mode C".

**Dependencies:** A1 for the sample fields.

**Acceptance Criteria:** a fresh `init` output validates; the issue template no longer
offers P1–P7 as current phases.

**Required Tests:** `pnpm typecheck` for schema import; `init` integration test.

**Security Implications:** a sample that omits a required safety field teaches an
unsafe install.

**Definition of Done:** merged with the example exercised by an integration test.

---

## Milestone B — Shared Wiki MVP (Mode A)

### B1 — Shared export path end to end

**Objective:** one Wiki.js, one bridge, one DKG node: an allowlisted page edit becomes
a verified revision with an honest delivery state.

**Existing Code:** `src/sync/capture.ts`, `src/sync/outbox.ts`,
`src/sync/webhook.ts`, `src/adapters/dkg/quads.ts`, `src/storage/store.ts`.

**Expected Changes:**
- Run the existing outbound path with `mode: shared`; no new capture logic.
- Record `local_shared` and `peer_delivered` as separate columns/states.
- `sync --dry-run` reports what would export and what delivery state is expected.

**Dependencies:** A1, A2.

**Acceptance Criteria:** a seeded corpus exports once; replay writes nothing; a page
outside the allowlist writes no KA; status shows `local-shared` with
`peer-delivered: not-configured` on a single node.

**Required Tests:** integration 1–11 in `TEST_PLAN` §4.1 plus 17 (local-only) and 18
(delivery honesty).

**Security Implications:** no body on an unencrypted surface; allowlist and private
default evaluated per capture.

**Definition of Done:** the Mode A happy path passes in CI against fakes and once on a
live pinned pair, with the live result recorded.

### B2 — Inbound revision → Wiki.js suggestion

**Objective:** a verified graph revision can propose a page change without writing
the page.

**Existing Code:** `src/adapters/wikijs/client.ts` (suggestion method),
`src/sync/inbound.ts` (verification and retention), `src/sync/chat.ts` (manifests).

**Expected Changes:**
- New `routeProposal(rev)`: allowlist check, target lookup, content-equal check,
  `PUT .../suggestions/self`, store `submission.id`.
- Dedupe on `(pageId, revisionId)`; rate limit per page; skip `partial` revisions.
- `423` → `blocked_locked`; unmatched target → `UNMATCHED_PROPOSAL`; proposals
  disabled → retained and reported.
- Include the verified revision body and a one-line rationale; never approve.

**Dependencies:** A1, A2, B1 (verified revision pipeline).

**Acceptance Criteria:** one suggestion per revision; replay creates none; approval
produces a capture attributed to the reviewer; no `PATCH` anywhere in the test.

**Required Tests:** integration 12–16, 19; unit tests for dedupe/content-equal/limits.

**Security Implications:** the proposal body is untrusted graph content; it must be
sent as content, not executed, and must respect `maxBytes`. No approval path.

**Definition of Done:** proposal → approval → revision trace is demonstrable with a
`submissionId` in `audit_log`.

### B3 — Bridge MCP read surface

**Objective:** agents can cite verified graph knowledge without a wiki CRUD proxy.

**Existing Code:** none for MCP; `src/storage/store.ts` holds revisions; no search
index yet.

**Expected Changes:**
- Add the bridge MCP server (loopback): `wiki_list_workspaces`,
  `wiki_get_sync_status`, `wiki_search`, `wiki_read_page`,
  `wiki_get_page_history`, `wiki_get_related_knowledge`.
- Untrusted-data envelope on every result; `fidelity` on reads; delivery states in
  status; no token, SQL, path or raw URL.
- A minimal local search over verified revisions (no external service).

**Dependencies:** B1; A1 for workspace/mode reporting.

**Acceptance Criteria:** an agent answers with `path` + `revisionId` + `contentHash`;
a non-member workspace is not listed; a `partial` revision is flagged, not quoted as
complete.

**Required Tests:** MCP contract tests; envelope schema; loopback refusal; search over
a seeded index; status never leaks bodies.

**Security Implications:** this is the main agent trust boundary. Bind loopback,
deny by default, and keep the envelope structural.

**Definition of Done:** read tools ship with the refusal tests and a documented
example that does not invent citations.

### B4 — Shared-mode CLI status and doctor

**Objective:** an operator can see export health and the difference between local
share and delivery without reading logs.

**Existing Code:** `src/cli/doctor.ts`, `src/cli/sync.ts`, `src/cli/workspace.ts`,
`src/sync/chat.ts` reports.

**Expected Changes:**
- `workspace status` shows mode, inbound mode, last export, outbox depth,
  `local-shared` count, `peer-delivered` count, and `not-configured` when no peers.
- `doctor` checks token scope, site id, DKG reachability, graph membership, and
  whether the configured mode can write.
- No bodies in output.

**Dependencies:** A1, B1.

**Acceptance Criteria:** a single-node install shows `local-shared` and does not show
an error for absent peers; a shared install shows "apply: disabled".

**Required Tests:** CLI snapshot/contract tests; status body-free assertion.

**Security Implications:** status is content-free; redact tokens and paths.

**Definition of Done:** an operator can answer "is my knowledge exported?" from one
command.

---

## Milestone C — Agent proposals and approval tracking

### C1 — `wiki_propose_edit` with rationale and target revision

**Objective:** one bridge tool that creates a Wiki.js suggestion and reports the
submission, never success.

**Existing Code:** `src/adapters/wikijs/client.ts` suggestion call (implemented);
no MCP tool.

**Expected Changes:**
- Tool input: `pageId`, `markdown`, `rationale`, optional `baseRevisionId`.
- Server-side allowlist/policy check; `maxBytes`; one open suggestion per page+base.
- Return `{ submissionId, status: 'proposed' }`; audit row.

**Dependencies:** B2, B3 (server + envelope).

**Acceptance Criteria:** the tool never claims the page changed; a refused policy
returns `403` with no upstream write; the audit row links agent, page and submission.

**Required Tests:** unit policy/limits; integration against fake Wiki.js; refusal
rules 3.

**Security Implications:** an agent could otherwise flood suggestions; rate limit and
dedupe are required.

**Definition of Done:** the suggested diff is visible in the wiki and traceable to the
tool call.

### C2 — Proposal status and approval trace

**Objective:** answer "what happened to my proposal?" without an approve capability.

**Existing Code:** `GET .../approvals/submissions/:id` client method (to add if not
present); `audit_log`.

**Expected Changes:**
- `wiki_get_pending_proposals` returns open proposals with state, timestamps and the
  resulting `revisionId` once captured.
- Approval handling: on `submission:approve`, capture normally; store the link
  `submissionId → revisionId`.
- Status is read-only; no approve/reject call exists in `src/`.

**Dependencies:** C1, B2.

**Acceptance Criteria:** approved proposal shows its resulting revision; rejected or
abandoned proposal produces no revision and is reported as such.

**Required Tests:** approval trace integration; source grep proving no approve route.

**Security Implications:** reading approvals needs `approvals` scope; never expose
another agent's proposal body outside the workspace policy.

**Definition of Done:** proposal history is queryable by a human and an agent.

### C3 — `wiki_add_source` bridge notes

**Objective:** durable observations (citations, decisions, gaps) without touching a
page.

**Existing Code:** DKG KA writer and chunker; no note kind.

**Expected Changes:**
- A note KA with page link, URL, note text, optional SHA-256; size budget and split.
- Read path via `wiki_get_related_knowledge`.
- Never counted as a page revision.

**Dependencies:** B3.

**Acceptance Criteria:** a note is retrievable and does not appear in page history;
an oversized note is split or refused deterministically.

**Required Tests:** quads/round-trip for the note kind; size limit; access check.

**Security Implications:** notes must obey the same allowlist and encryption rules as
revisions; they are not a bypass for private content.

**Definition of Done:** notes ship with a test that they cannot mutate a page.

### C4 — `wiki_create_draft` under a delegated prefix

**Objective:** the only direct write, narrow and unpublished.

**Existing Code:** `src/adapters/wikijs/client.ts` create; policy `write.*`.

**Expected Changes:**
- Enforce `write.enabled`, delegated prefix, approval-rule presence, path
  normalisation (no `..` escapes).
- `publishState: 'draft'`; no publish path.
- Audit and refusal codes.

**Dependencies:** A1, C1 (shared server).

**Acceptance Criteria:** refusal rules 4–5 pass; a draft is invisible to readers until
a human publishes it.

**Required Tests:** prefix escape, approval-rules missing, publish attempt (must not
exist).

**Security Implications:** the highest-risk tool; path normalisation and prefix checks
are mandatory, not cosmetic.

**Definition of Done:** the only write tool creates a draft and cannot do more.

### C5 — Agent audit trail

**Objective:** every proposal, draft and note is attributable.

**Existing Code:** `audit_log` in `src/storage/schema.ts`; Pino redaction.

**Expected Changes:**
- Add `mode`, `principal`, `submission_id`, `revision_id`, `outcome`, `error_code`
  to the audit row and structured log line.
- Retention default 90 days; no bodies or tokens.
- Expose counts only in status.

**Dependencies:** C1–C4.

**Acceptance Criteria:** each mutation is traceable end to end; a log sentinel scan
finds no body; audit survives restart.

**Required Tests:** audit unit/integration; log capture assertion.

**Security Implications:** audit must not become a second content store.

**Definition of Done:** an operator can answer "which agent changed what, and who
approved it?" from the audit table.

---

## Milestone D — One-command install

### D1 — CLI install wizard

**Status:** Init/doctor/credential references, the loopback `serve` runtime and the
Compose bundle are **Implemented** and **tested with mocks**. A clean-host pilot
remains **Proposed**.

**Objective:** `wikijs-dkg init` produces a working shared configuration and explains
failures.

**Existing Code:** `src/cli/init.ts`, `src/cli/doctor.ts`, `src/cli/serve.ts`,
`src/service/server.ts`, `src/config/index.ts`.

**Expected Changes:**
- Prompt with flags for Wiki.js URL/site id/token, DKG URL/graph, data dir, mode.
- Validate token scope (reject `manage:*`, `use:mcp`), site id, loopback DKG,
  membership; write config and policy samples.
- `serve` runs the configured workspaces on one serialized loop, with bounded
  webhook wakeups, content-free health/status and graceful shutdown.
- Print the exact next command; no lifecycle scripts.

**Dependencies:** A1, B4.

**Acceptance Criteria:** a clean host reaches `doctor` green by following the printed
steps; a wrong scope fails with the failing scope named.

**Required Tests:** integration with fakes; invalid token/site/DKG cases.

**Security Implications:** the wizard handles a token; never echo it, never persist it
outside the config file/env, never send it anywhere but the configured wiki.

**Definition of Done:** the wizard is the documented first step and is CI-tested.

### D2 — Docker Compose bundle

**Status:** `Dockerfile`, `.dockerignore`, `.env.example` and `docker-compose.yml`
are **Implemented**; image build, non-root runtime, `better-sqlite3` load and both
Compose config profiles are exercised locally. A clean-host `docker compose up`
against a live Wiki.js + DKG pair remains **Proposed** (Milestone F).

**Objective:** Wiki.js + PostgreSQL + bridge in one inspectable file.

**Existing Code:** `Dockerfile`, `.dockerignore`, `docker-compose.yml`,
`.env.example`, `.github/workflows/ci.yml`; `src/service/server.ts` health endpoints.

**Expected Changes:**
- `docker-compose.yml` with health checks, volumes, `.env.example`, documented DKG
  attach (node not silently installed).
- Non-root bridge user; read-only config where possible; no secrets in the image.

**Dependencies:** D1.

**Acceptance Criteria:** `docker compose up` reaches Wiki.js setup and bridge
`doctor` success against a local DKG; a restart preserves state.

**Required Tests:** smoke test in CI (compose config validation + startup script);
manual first-run checklist.

**Security Implications:** default ports bound to loopback; no default admin
password; volume permissions documented.

**Definition of Done:** the one-page install guide works from a clean host.

### D3 — Registry entry and ecosystem naming

**Status:** `dkg-integrations` compatibility wording in `README.md` and
`docs/INSTALL.md` is **Implemented** as documentation; no upstream registry entry is
shipped, and the automated `service` installer remains unavailable at the pinned
revision.

**Objective:** be discoverable without depending on an unshipped installer.

**Existing Code:** `THIRD_PARTY_NOTICES.md`, README pinned-baseline table.

**Expected Changes:**
- Add a `dkg-integrations`-compatible entry/name reference; state that the automated
  `service` installer is not shipped at `d4e575a2`.
- Link the Compose and CLI paths as the supported install.

**Dependencies:** D1, D2.

**Acceptance Criteria:** a reader is not told to run a command that does not exist.

**Required Tests:** doc review only; link check.

**Security Implications:** none beyond accurate instructions.

**Definition of Done:** registry text merged and cross-linked from README.

---

## Milestone E — Protected Shared Wiki (Mode B)

### E1 — Backup command and manifest

**Status:** `backup create|verify` (`src/sync/backup.ts`, `src/cli/backup.ts`) and
`Store.backupTo` are **Implemented** and **tested with mocks**; a live seeded-wiki
backup and full restore drill remain **Proposed** (E2/E4).

**Objective:** one command produces a checksummed backup of the four artefacts.

**Existing Code:** `src/sync/backup.ts`, `src/cli/backup.ts`, `Store.backupTo` in
`src/storage/store.ts`; `RECOVERY_PROTOCOL.md` §3.

**Expected Changes:**
- `wikijs-dkg backup` (or documented scripts) for Postgres dump, config, assets,
  SQLite; manifest with SHA-256, sizes, timestamps, versions.
- Refuse to write a backup into the graph; refuse an incomplete artefact set.
- Encrypt before off-host copy (operator key).

**Dependencies:** A1; operator-provided DB/config paths.

**Acceptance Criteria:** every artefact has a checksum; a missing artefact invalidates
the backup; no credential appears in the manifest.

**Required Tests:** manifest unit tests; tamper detection; request-body scan (no graph
write).

**Security Implications:** backups contain personal data and credentials; access
control and encryption are mandatory.

**Definition of Done:** a backup can be taken and validated on a seeded wiki.

### E2 — Restore command and drill harness

**Objective:** restore in the documented order and prove it.

**Existing Code:** none; `RECOVERY_PROTOCOL.md` §3.3.

**Expected Changes:**
- Restore Postgres → config/assets → bridge SQLite; verify checksums at each step.
- Start Wiki.js and bridge; compare page hashes and revision ids; run one capture.
- Abort on mismatch; report the artefact and step.
- Record RTO and result.

**Dependencies:** E1.

**Acceptance Criteria:** `TEST_PLAN` §7 passes 8/8; a corrupt artefact aborts before
restore; a capture cycle creates zero revisions for unchanged pages.

**Required Tests:** drill integration on a disposable host/container; corrupt-backup
case; stale-bridge-state case (S12).

**Security Implications:** a restore must not replay graph content into a newer wiki;
it must not log credentials.

**Definition of Done:** the drill is reproducible from the runbook and its result is
recorded for the release.

### E3 — Backup status and alerting

**Objective:** a broken backup is visible.

**Existing Code:** `src/cli/doctor.ts`; status planned in B4.

**Expected Changes:**
- `backup_age_seconds`, `last_backup_ok`, `restore_drill_last_success` in status.
- `doctor` fails when the newest backup is older than the configured RPO.

**Dependencies:** E1, E2, B4.

**Acceptance Criteria:** an absent or stale backup is a red check, not a warning in a
log nobody reads.

**Required Tests:** status contract; clock-injected staleness test.

**Security Implications:** status exposes timestamps only, never backup contents or
paths outside the operator's view.

**Definition of Done:** the operator sees backup health on the same screen as export
health.

### E4 — Mode B runbook

**Status:** `docs/RUNBOOK_BACKUP.md` is **Implemented** and cross-linked from the
backup CLI; an observed dry-run with an unfamiliar operator remains **Proposed**.

**Objective:** a non-author can restore the wiki.

**Existing Code:** `RECOVERY_PROTOCOL.md` §3.

**Expected Changes:**
- Step-by-step runbook with commands, expected output, and stop conditions.
- RPO/RTO filled in by the operator, not assumed.
- What is not covered: SWM contents, agent caches, in-flight proposals.

**Dependencies:** E2.

**Acceptance Criteria:** a person unfamiliar with the system completes the drill using
only the runbook.

**Required Tests:** dry-run with an observer; record every ambiguity found.

**Security Implications:** the runbook must not include real secrets or production
hostnames.

**Definition of Done:** runbook merged and exercised once.

---

## Milestone F — Production hardening and pilot

### F1 — Security suite completion

**Objective:** refusal rules and hostile input are tested, not asserted in prose.

**Existing Code:** `docs/TEST_PLAN.md` §8; `scripts/check-forbidden.mjs`; existing
security-adjacent unit tests.

**Expected Changes:**
- Implement the remaining refusal tests (1–16), log sentinel scan, config fuzz,
  hostile inbound corpus, chunker/JCS fuzz.
- Add shared-mode no-write and delivery-honesty tests (S1–S12).

**Dependencies:** B, C, E.

**Acceptance Criteria:** every rule has a named test; CI fails on regression.

**Required Tests:** the suite itself.

**Security Implications:** this is the evidence that the invariants hold under
pressure, not only on the happy path.

**Definition of Done:** security checklist signed off with test names linked.

### F2 — Retention, disk growth and performance

**Objective:** the bridge survives a year, not a demo.

**Existing Code:** store pruning helpers (partial); `TEST_PLAN` §9.

**Expected Changes:**
- Retention policy for `revisions`, `outbox`, `peer_message`, `audit_log`; disk
  growth estimate and a warning threshold.
- Measure capture/apply/restore against the targets; fix the slowest path.

**Dependencies:** B1, E1.

**Acceptance Criteria:** 1k pages within the stated targets; no unbounded table
growth; a pruned revision is still covered by a backup or another replica.

**Required Tests:** performance harness on a laptop-class host; retention unit tests.

**Security Implications:** pruning is a data-loss operation; require the documented
conditions.

**Definition of Done:** measured numbers replace estimates in the docs.

### F3 — 3-node Shared Wiki pilot with delivery accounting

**Objective:** prove the cooperative story without overstating it.

**Existing Code:** Mode A export; chat manifests; no pilot harness.

**Expected Changes:**
- One authoritative Wiki.js + bridge + DKG node; two coworker DKG nodes with agents.
- Measure: pages exported, `local-shared`, `peer-delivered`, agent reads that
  succeeded locally vs remotely, failures by reason.
- A written result: what worked, what did not, and what an operator must configure
  for cross-node access.

**Dependencies:** B1, B3, F1.

**Acceptance Criteria:** every claim about coworker access is backed by an ACK or a
verified pull; failures are reported, not hidden.

**Required Tests:** pilot script + result log (not CI).

**Security Implications:** coworker nodes are graph members; membership and
encryption are the boundary. No public graph.

**Definition of Done:** pilot report reviewed and linked from the release notes.

### F4 — 0.1.0 release

**Objective:** a tagged, documented, installable release.

**Existing Code:** package metadata; no image/release workflow yet.

**Expected Changes:**
- Version, image tag, changelog, known-gaps section, upgrade notes.
- CI release job that does not publish secrets; no lifecycle scripts.

**Dependencies:** D2, E2, F1, F3.

**Acceptance Criteria:** a clean host installs the tagged artefact and completes the
Mode A flow; known gaps are listed.

**Required Tests:** release workflow dry run; install from the tag.

**Security Implications:** signing/provenance and secret handling in CI.

**Definition of Done:** tag exists, release notes reviewed, install guide matches the
tag.

---

## Milestone G — Federated Wiki (Mode C, optional)

### G1 — Lock the Mode C regression suite

**Objective:** the preserved federation behaviour cannot rot silently.

**Existing Code:** `tests/integration/p3-inbound.test.ts`, `p4-dag-acks.test.ts`,
unit DAG/echo/chat tests.

**Expected Changes:**
- Run the federation suite with `mode: federated` explicitly in CI.
- Add a test that the same binary in `mode: shared` cannot execute those paths.
- Document that these tests are Mode C, not product defaults.

**Dependencies:** A1, A2.

**Acceptance Criteria:** Mode C suite green on every push; shared-mode refusal test
green.

**Required Tests:** CI configuration + the new mode assertion.

**Security Implications:** proves the apply path is not accidentally reachable.

**Definition of Done:** CI names the suite "Mode C regression" and a failure is not
mistaken for a core-product failure.

### G2 — Federation recovery (P5) — Deferred

**Objective:** late-joiner rehydration and chunked chat fallback, if Mode C is ever
promoted.

**Existing Code:** `src/storage/store.ts` (`revisions` durability),
`src/sync/chat.ts` (recovery request queue), no serving/rehydration.

**Expected Changes:**
- Serve `recovery-request` from retained revisions; inventory comparison loop.
- Rehydrate under the same `revisionId`, preserving identity, marked
  `wjd:rehydratedBy`; `fidelity: restored`.
- Chunked encrypted chat fallback; `UNRECOVERABLE`/`RECOVERY_INCOMPLETE`.

**Dependencies:** G1; Mode C remains enabled.

**Acceptance Criteria:** `TEST_PLAN` §6 drill passes; a modified body is rejected; a
rehydrated `proposed` stays `proposed`.

**Required Tests:** the drill and hostile rehydration cases.

**Security Implications:** integrity vs authorship must be stated; no invented
history.

**Definition of Done:** only when Mode C is promoted; until then the item stays
**Deferred**.

### G3 — Two-wiki federation demo

**Objective:** a reproducible demonstration that Mode C still works.

**Existing Code:** none in repo (PoC scripts live outside).

**Expected Changes:**
- A scripted two-wiki demo: edit, replicate, diverge, merge, late join.
- Result log with pinned versions.

**Dependencies:** G1.

**Acceptance Criteria:** the script runs from a clean checkout with documented
prerequisites; results match the assertions.

**Required Tests:** the demo itself, run before any Mode C claim.

**Security Implications:** demo uses disposable data; no production graph.

**Definition of Done:** demo linked from the Mode C section, labelled optional.

---

## Milestone H — Collaborative DKG Workspace & Turn-Key Team Onboarding

### H1 — Subgraph client, `collaborative` mode & `/dkg` mount policy

**Objective:** establish the DKG subgraph client surface, `mode: collaborative` +
`inbound.mode: dkg-mount` validation boundary, and `/dkg/<graphSlug>/<subgraph>/...`
path/promotion policy (ADR-0015).

**Existing Code:** `src/adapters/dkg/client.ts`, `src/config/index.ts`,
`src/domain/workspaces/policy.ts`.

**Expected Changes:**
- `DkgClient.listSubGraphs`, `DkgClient.createSubGraph`, and `subGraphName` /
  `assertionName` / `includeSharedMemory` on `querySparql`.
- `BRIDGE_MODES` adds `'collaborative'`, `INBOUND_MODES` adds `'dkg-mount'`, refusing
  cross-mode mismatches (`dkg-mount` outside `collaborative`, `federated-apply` inside
  `collaborative`) and overlapping mount roots.
- Pure mount path helpers (`src/domain/workspaces/mount.ts`) for `/dkg/<graphSlug>`,
  `_index`, `drafts`, `plans`, `handoffs`, `decisions`, `orchestration`, and dual draft
  promotion detection.

**Dependencies:** A1.

**Acceptance Criteria:** `DkgClient` contract tests pass; mode/mount config refusals and
mount classification/promotion unit tests pass; Mode A/B/C defaults and refusals remain
unchanged.

**Required Tests:** `tests/contract/dkg.test.ts`, `tests/unit/mount.test.ts`,
`tests/unit/mode-config.test.ts`.

**Status:** **Implemented**, **Tested with mocks** (non-SQLite unit/contract suites
verified locally; full SQLite suite pending Node 22/Linux/CI).

**Security Implications:** isolates mount writes strictly under `/dkg/<graphSlug>` and
keeps `shared`/`protected` no-write guarantees intact.

**Definition of Done:** ADR-0015, API compatibility notes, client, mount policy, config
validation, and unit/contract tests pass `check:forbidden`, `typecheck`, `build`, and
Vitest.

### H2 — Structured RDF ↔ Markdown renderers

**Objective:** render DKG KAs into clean, editable Markdown for humans and parse
Markdown plans/handoffs/decisions back to deterministic RDF quads.

**Existing Code:** `src/projection/markdown.ts`, `tests/unit/projection.test.ts`.
**Dependencies:** H1. **Status: Implemented**, **Tested with mocks**.

### H3 — Bidirectional WM ↔ Wiki.js Drafts & dual promotion trigger

**Objective:** project WM drafts to `/dkg/<graph>/<subgraph>/drafts/`, sync human edits
back to WM, and finalize/share to SWM on publish or move out of `drafts/`.

**Existing Code:** `src/sync/collaborative.ts`, `src/cli/sync.ts`,
`tests/integration/collaborative-e2e.test.ts`.
**Dependencies:** H1, H2. **Status: Implemented**, **Tested with mocks**.

### H4 — Non-expiring SWM archive & active-only re-hydration

**Objective:** retain SWM pages permanently in Wiki.js (`archived-in-wiki` after SWM
TTL expiry), auto-refresh active plans + last *N* handoffs, and expose
`wiki_rehydrate_to_swm`.

**Existing Code:** `src/sync/collaborative.ts`, `src/mcp/tools.ts`,
`tests/integration/collaborative-e2e.test.ts`.
**Dependencies:** H2, H3. **Status: Implemented**, **Tested with mocks**.

### H5 — Turn-key team onboarding (`setup` / `join`) & live OpenDKG pilot

**Objective:** provide `wikijs-dkg setup` (Wiki.js + DKG Edge Node + Context Graph +
`/dkg` mount) and `wikijs-dkg join` (connect teammate edge node + Context Graph +
shared Wiki.js + re-hydrate active context + emit MCP config), validated end to end.

**Existing Code:** `src/cli/onboard.ts`, `src/cli/index.ts`, `docs/TEAM_ONBOARDING.md`,
`tests/integration/collaborative-e2e.test.ts`.
**Dependencies:** H3, H4. **Status: Implemented**, **Tested with mocks** (live
multi-node OpenDKG pilot **Proposed**).

---

## GitHub issue plan

All 17 issues are currently open. This is the proposed disposition; comments should
quote the evidence, not just change state.

### Close as completed (P0–P4)

| Issue | Title | Disposition |
| --- | --- | --- |
| #2 | P1: Wiki.js REST client with PAT auth, PATCH apply and 423 handling | **Close.** Implemented in `src/adapters/wikijs/client.ts`; mocked contract/integration tests pass. Note: apply is now Mode C only. |
| #3 | P1: global page identity, JCS revision envelope and resumable scan | **Close.** Implemented; unit/integration coverage. |
| #4 | P2: DKG Knowledge Asset writer with dry-run | **Close.** Implemented with outbox/backoff/owner-conflict handling; tested with mocks. |
| #5 | P2: advisory per-workspace head KA | **Close.** Head repair implemented and tested. |
| #6 | P2: split revisions that exceed the per-KA envelope budget | **Close.** `…-p2` splitting implemented and round-trip tested. |
| #7 | P3: webhook ingest with header check, body discard and coalescing | **Close.** Implemented; body-discard asserted. |
| #8 | P3: outbound reconciler for delta poll, rename, delete, restore and repair | **Close.** Implemented; integration scenarios 1–5 pass. |
| #10 | P4: replica ACKs, workspace inventories and gap requests over `/api/chat` | **Close for the ACK/inventory/gap scope.** Serving a peer's `recovery-request` is P5 and tracked in #17. |
| #14 | P3: inbound DKG to Wiki.js sync with verification and read-after-write | **Close as completed for Mode C.** Relabel `mode: federated`; the shared default routes proposals instead (new issue). |
| #15 | P3: loop prevention and echo suppression | **Close.** Implemented and tested; Mode C only. |
| #16 | P4: revision DAG divergence and deterministic reconciliation | **Close.** Implemented and tested; Mode C only. |

### Close with a split (not fully done)

| Issue | Proposed action |
| --- | --- |
| #1 | **Close after recording resolutions.** G1, G3–G7 are resolved in `FEASIBILITY_REPORT.md` §3; G2 (DKG `10.0.23` durable-share contract) is still open. Open a new issue "G2: verify DKG 10.0.23 durable share contract" and link it before closing. |

### Keep open, re-label and re-scope

| Issue | Proposed action |
| --- | --- |
| #9 | **Re-label Milestone B/C.** Narrow to the bridge's DKG-native read tools; remove "local search index replaces wiki search" duplication — native `/_mcp` handles wiki search. Update to the six-tool read subset in `BACKLOG` B3. |
| #11 | **Re-label Milestone C.** Correct the route to `PUT .../suggestions/self` (the body currently says `POST`); remove any implication of a bridge-owned approval UI; add "no approve tool" acceptance. |
| #12 | **Re-label Milestone G (Mode C), Deferred.** Keep durable retention; remove "MVP" from the title; link ADR-0013 for the separate Mode B backup. |
| #13 | **Re-label Milestones D and F.** Split delivery across two milestones; the three-node demo becomes the Mode A pilot with delivery accounting, not a three-wiki federation demo. |
| #17 | **Re-label Milestone G, Deferred.** Correct `recovery.chatFallback: true` — chat is always enabled, not a flag; add the integrity-vs-authorship wording and the `local-shared`/`peer-delivered` distinction. |

### Proposed new issues

1. **Mode A: Shared Wiki default with `mode`/`inbound.mode` and no inbound apply**
   (Milestone A; refs ADR-0011).
2. **Mode A: route verified graph revisions to Wiki.js suggestions**
   (Milestone B; refs ADR-0012; replaces the inbound apply default).
3. **Mode A: bridge MCP read subset with untrusted envelopes** (Milestone B).
4. **Mode A: honest delivery status (`local-shared` vs `peer-delivered`)**
   (Milestone B; refs ADR-0014).
5. **Mode B: backup and verified restore of Postgres, config, assets, bridge SQLite**
   (Milestone E; refs ADR-0013).
6. **Mode D: CLI wizard + Docker Compose install; no dependency on an unshipped
   `service` installer** (Milestone D; refs ADR-0014).
7. **G2: verify the DKG `10.0.23` durable-share contract** (split from #1).
8. **Milestone F: Mode A pilot with coworker nodes and delivery accounting**
   (replaces the federation-only demo claim in #13).

### Labels

Recommended: `mode-a`, `mode-b`, `mode-c`, plus the existing `mvp`, `security`,
`wikijs`, `dkg`, `testing`, `docs`. A Mode C issue should not carry `mvp` unless the
milestone explicitly promotes it.

---

## Sequencing

Critical path: **A1 → A2 → B1 → B2 → C1 → C2 → E1 → E2 → F1 → F3 → F4**.
B3/B4 can run in parallel with B2 once B1 is stable. D1/D2 can start after A1 and
are independent of C. G1 must land with A2 so the preserved suite never becomes
untested. G2/G3 wait until Mode C is actually wanted; they are not on the 0.1 path.
