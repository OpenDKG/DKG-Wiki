# Roadmap

The product is a **shared team wiki with an agent-readable memory**, not a
federation of wikis. Milestones **A–G** below are the plan. The earlier P0–P7 phase
record is kept, unchanged in meaning, at the end of this file: it is the history of
the federation code that now becomes optional **Mode C**.

Status vocabulary: `Implemented`, `Tested with mocks`, `Verified against live
upstream`, `Proposed`, `Deferred`, `Blocked`.

## Milestone A — Repo audit and architecture migration

**Objective:** make the repository plainly a Shared Wiki product, without losing the
federation work.

- Audit every doc, ADR and test for "several wikis / no authority" assumptions;
  separate what is Mode A from what is Mode C.
- Add `mode: 'shared' | 'protected' | 'federated'` to configuration, defaulting to `shared`.
- Add `inbound.mode: proposals-only | federated-apply`; non-federated modes (`shared`, `protected`) refuse `federated-apply`.
- Keep the P0–P4 code paths intact and reachable only through `mode: federated`.
- Preserve the historical PoC evidence and label it by claim, not by aspiration.

**Exit:** `pnpm check:forbidden && pnpm typecheck && pnpm test` green; a Mode A
config validates and a Mode C config still validates; no doc still calls federation
the default. **Status: Proposed** (this document set is the planning half; code lands
in Milestone B).

## Milestone B — Shared Wiki MVP (Mode A)

**Objective:** one Wiki.js, one bridge, one DKG node, working end to end.

- Wiki.js → DKG export of allowlisted, published pages as verified revisions.
- No inbound `PATCH` in shared mode: the inbound direction is proposals and routing
  only (`inbound.mode: proposals-only`).
- Native Wiki.js `/_mcp` remains the wiki CRUD surface for agents (Pathway A); the
  bridge MCP exposes only DKG-native workflows (Pathway B): search, read, history,
  citations, notes, recovery status.
- Agent suggestions via `PUT .../suggestions/self`; approval tracked by
  `submissionId`; next capture exports the reviewer's write.
- CLI wizard (`init`, `doctor`, `sync`) usable by one operator on one host.

**Exit:** a fresh install captures a seeded corpus, an agent reads it with citations,
proposes an edit, a human approves, and the approved text appears as a new revision
— all on fake upstreams in CI and once on a live pair. **Status: Proposed**; parts
of the export path are **Implemented** and **Tested with mocks**.

## Milestone C — Agent-to-wiki proposals and approval tracking

**Objective:** make agent contribution safe and observable.

- `wiki_propose_edit` → Wiki.js suggestion, with rationale and target revision.
- `wiki_get_pending_proposals` → submission state, never an approve call.
- `wiki_add_source` → bridge-owned note/citation KA, no page mutation.
- `wiki_create_draft` → unpublished page in a delegated prefix only.
- Audit row per submission: `submissionId`, page, agent principal, outcome.
- Reject the pattern "agent writes page directly"; no publish or approve tool.

**Exit:** proposal → approval → capture is traceable by `submissionId`; an approval
that never happens produces no revision; refusal rules in
`docs/protocols/AUTHORIZATION_MODEL.md` §7 pass. **Status: Proposed.**

## Milestone D — One-command install

**Objective:** an operator with Docker can be running in one command.

- `dkg-integrations` at `d4e575a2` does **not** ship the automated `service`
  installer, so we do not promise it. Ship what we control:
  - an npm/CLI wizard (`wikijs-dkg init`) that writes config, validates tokens and
    loopback DKG reachability, and prints the next command;
  - a Docker Compose bundle for Wiki.js + Postgres + bridge (+ documented DKG node
    attach), with health checks and a `.env` template;
  - a registry entry/naming convention compatible with `dkg-integrations`.
- No lifecycle install scripts, no copyleft dependency.

**Exit:** a clean host reaches `readyz` by following one page; CI runs the CLI
wizard against fakes; Compose is smoke-tested. **Status: Proposed.**

## Milestone E — Protected Shared Wiki (Mode B)

**Objective:** survive losing the host. Enabled by `mode: protected`.

- Back up PostgreSQL (Wiki.js content, users, page rules), Wiki.js config
  (`config.yml`, keys, uploads config), assets directory, and the bridge SQLite
  state — separately and with checksums.
- Verified restore drill: restore into a clean host, start Wiki.js and the bridge,
  compare page hashes and revision ids, run one capture cycle.
- Document RPO/RTO and what is *not* covered (DKG SWM contents, agent caches).
- Encryption at rest is the operator's storage responsibility; never put a backup in
  the graph.

**Exit:** restore drill passes from scratch; a restored wiki serves identical page
content and the bridge resumes without duplicate revisions. **Status: Proposed.**

## Milestone F — Production hardening and 3-node Shared Wiki pilot

**Objective:** run Mode A for a real team, and prove the multi-node story only where
it works.

- Security suite: refusal rules, log leakage, hostile inbound, oversized input.
- Retention and disk-growth checks; outbox and SQLite maintenance.
- Three-node pilot: one authoritative Wiki.js+bridge, two coworker DKG nodes with
  agents. Measure `local-shared` vs `peer-delivered` explicitly; do not claim
  cross-node SWM delivery without an ACK (`FEASIBILITY_REPORT.md` §3.2).
- Tagged `0.1.0` image and deployment guide.

**Exit:** pilot operator signs off; known gaps listed in release notes; a coworker
agent either reads through a verified path or is told it cannot. **Status:
Proposed.**

## Milestone G — Federated Wiki (Mode C, optional)

**Objective:** keep the federation capability available and honest, without making
it the product.

- Preserved P4/P5 work: revision DAG, divergence retention, deterministic merge that
  cites every tip, inventory comparison, selective rehydration, late-joiner recovery.
- Enable only with `mode: federated` and an explicit operator decision.
- Federation tests remain in CI as Mode C regression tests.
- No automatic page overwrite in either mode; Mode C applies only verified revisions
  to its own wiki, under its own policy.

**Exit:** the preserved federation suite passes unchanged; a two-wiki demo still
works; docs state that this path is optional and deferred. **Status: Deferred**
(P4 parts **Implemented**, **Tested with mocks**; P5 rehydration **Proposed**).

## Milestone H — Collaborative DKG Workspace & Turn-Key Team Onboarding

**Objective:** use Wiki.js under `/dkg/<graphSlug>/<subgraph>/...` as the readable,
non-expiring collaboration UI and archive over DKG Working Memory (drafts), Shared
Working Memory (active plans, handoffs, decisions, orchestration boards), and make
team setup + teammate onboarding turn-key (ADR-0015).

- **H1 — Collaborative mode, `/dkg` mount policy & subgraph client:** `mode: collaborative`
  with `inbound.mode: dkg-mount`, `DkgClient` subgraph list/create and WM/SWM scoped
  queries, `/dkg` mount path classification and dual draft promotion rules.
  **Status: Implemented**, **Tested with mocks**.
- **H2 — Structured RDF ↔ Markdown renderers:** deterministic bidirectional adapters for
  `wjd:DevPlan`, session handoffs (`urn:dkg:coding:SessionHandoff`,
  `urn:opendkg:handoff:*`, `urn:tracabot:SessionArtifact`, `urn:pharmasoins:session:*`),
  read-only orchestration `_board` (`code-queue#Task|Result|Review`), and generic KA
  fallback. **Status: Implemented**, **Tested with mocks**.
- **H3 — Bidirectional WM ↔ Wiki.js Drafts & promotion:** sync WM drafts to
  `/dkg/<graph>/<subgraph>/drafts/`, push Wiki.js draft edits back to WM, and promote
  to SWM on publish or move out of `drafts/`. **Status: Implemented**, **Tested with mocks**.
- **H4 — Non-expiring SWM archive & active-only re-hydration:** retain SWM pages
  permanently in Wiki.js (`archived-in-wiki` when SWM TTL expires), auto-refresh active
  plans + last *N* handoffs, and provide `wiki_rehydrate_to_swm`. **Status: Implemented**, **Tested with mocks**.
- **H5 — Turn-key team onboarding (`setup` / `join`) & real-graph pilot:** one-flow
  setup for Wiki.js + DKG Edge Node + Context Graph + `/dkg` mount, teammate `join`
  wizard (edge node + graph + shared Wiki.js + active-context re-hydration + agent MCP
  config), and E2E mock verification. **Status: Implemented**, **Tested with mocks** (live multi-node pilot **Proposed**).

## Historical phase record (federation path, preserved)

These phases built the code that is now Mode C. They are kept for traceability; the
milestones above govern new work.

### P0 — Foundation

Scaffold, CI, research, architecture, protocols, ADRs, issue backlog, PoC harness.
Exit: `pnpm typecheck`, `pnpm test`, `pnpm build` green; gates G1–G7 answered where
the PoC can answer them; planning docs reviewed. **Status: Implemented; gates
recorded in `docs/research/FEASIBILITY_REPORT.md` §3.**

### P1 — Connection and read-only path

Workspace registration, PAT auth, site-scoped REST reads, global `urn:uuid` page
identity, JCS revision document and hashes, cursor persistence, allowlist and
private-by-default policy. Exit: a full scan produces one revision-ready record per
allowlisted page and survives restart. **Status: Implemented, tested with mocks.**

### P2 — DKG write path (Wiki.js → DKG)

Chunker wired to the envelope, N3 quads, KA create → `wm/finalize` → `swm/share`,
content-addressed KA names, advisory head KA, idempotency and dry-run. Exit:
revision visible with matching hashes; replay writes nothing. **Status:
Implemented, tested with mocks; local-share semantics verified against live
upstream, cross-node delivery not.**

### P3 — Inbound DKG → Wiki.js and loop prevention

SSE subscriber and poll backstop, verifier (schema, `revisionId`, chunk hashes,
`contentHash`, parents, membership, allowlist), durable retention before apply,
fast-forward `PATCH`/create with `423` and `path_conflict` handling,
read-after-write, echo suppression. Exit: an edit elsewhere appears within one
trigger interval with no echo. **Status: Implemented, tested with mocks; Mode C
only.**

### P4 — Concurrency, revision DAG and replica ACKs

Parents on every revision, acceptance sets, divergence retained as `proposed`,
deterministic merge requiring every tip, body-free replica ACKs and inventories over
`/api/chat`, gap detection. Exit: concurrent edits are both readable and merge with
no lost branch. **Status: Implemented, tested with mocks; Mode C only.**

### P5 — Recovery and late joiners (not built)

Durable retention past SWM TTL, inventory → recovery request → selective
rehydration, chunked encrypted chat fallback, `UNRECOVERABLE`/`RETENTION_RISK`.
**Status: Proposed (Mode C, Deferred).**

### P6 — Agent MCP surface (not built as specified)

The twelve §21 tools with untrusted-data envelopes. In the revised plan, wiki CRUD
stays with native Wiki.js `/_mcp`; the bridge MCP keeps the DKG-native subset.
**Status: Proposed (Milestones B and C).**

### P7 — Hardening, three-node demo and pilot (not built)

Threat-model tests, fuzzing, licence gate, three-node demo, `0.1.0`. **Status:
Proposed (Milestones D and F).**

## Explicitly deferred

- Real-time character-level CRDT co-editing (whole-page revisions with an explicit
  merge are the contract).
- VM/on-chain publishing (ADR-0006).
- Wiki.js 2.x (ADR-0002) and GraphQL (ADR-0003).
- Block-level sync and per-block conflict handling.
- Storage-module integration (ADR-0001).
- Blob externalization of bodies (under the 3 MiB envelope cap).
- Horizontal scale-out of one workspace (one bridge owns one `(site, graph)` pair).
- Automatic publishing of agent output; there is no publish tool, in any mode.
