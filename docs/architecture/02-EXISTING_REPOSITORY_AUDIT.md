# 02 — EXISTING REPOSITORY AUDIT

- **Repository:** `OpenDKG/DKG-Wiki`
- **Audited state:** `08425b9` (2026-11-24T21:16Z) — the last commit that contained the legacy tree
- **Current state:** `d6ee7fd` — the tree was reset to `README.md` only; every path below now exists **only in git history**
- **Issue:** [#29](https://github.com/OpenDKG/DKG-Wiki/issues/29) · Wave 1
- **Status:** Draft for review. No new code depends on it yet.

---

## 1. Why this document exists after the deletion

Wave 1 requires an inventory before design. The inventory was taken first, against `08425b9`; the reset to `README.md` was then done deliberately. This document therefore serves two purposes:

1. It records **what the repository actually contained**, so no later claim ("we already had X") is unverifiable.
2. It is a **mining map** for Release 1: which deleted files are worth extracting from git instead of rewriting.

It is not a case for restoring the old project. The old project is gone by decision.

---

## 2. Snapshot of the deleted tree (`08425b9`)

| Metric | Value |
| --- | --- |
| Tracked files | 172 |
| `src/` | 44 TypeScript files, ≈ 580 KB |
| `tests/` | 68 files (unit, integration, contract, fake upstreams, fixtures) |
| `docs/` | 32 files, including 15 ADRs, 3 architecture, 3 protocols, 5 research |
| Product identity | `wikijs-dkg` v0.1.0 — Wiki.js 3.x ↔ OriginTrail DKG V10 bridge |
| Stack | TypeScript strict, Node ≥ 22.13, pnpm 10.32.1, better-sqlite3, n3, Zod 4, `@modelcontextprotocol/sdk`, Pino, Vitest |
| Runtime modes | `shared` (default), `protected`, `federated`, `collaborative` |
| Inbound modes | `proposals-only` (default), `dkg-mount`, `federated-apply` |
| Live verification | one single-node smoke test against DKG `10.0.27` and Wiki.js `3.5.0` (`docs/research/SMOKE_TEST_2026-11-22.md`) |
| Cross-node verification | **none** — no test proved peer delivery |

### What it did

One authoritative Wiki.js + PostgreSQL, one Node bridge, one DKG node. Pages were exported as immutable, content-addressed revisions (`RFC 8785` JCS + chunking) into SWM Knowledge Assets; inbound was proposals-only except in `federated`; `collaborative` projected DKG WM/SWM into a writable `/dkg/<graphSlug>` mount. A loopback MCP surface exposed DKG-native read/contribute tools. SQLite outbox handled create → finalize → share with 503 recovery.

### What it did not have

No workspace or team model, no product HTTP API, no web UI, no RBAC beyond config scopes, no tasks or handoffs, no notebooks, no ledger, no GitHub integration, no whiteboard, no document pipeline. The workspace surface was **0 %**.

---

## 3. Capability inventory (7 buckets, as of `08425b9`)

| Capability | Bucket | Path in history |
| --- | --- | --- |
| Zod config, four modes, loopback-only DKG, refused admin scopes | Implemented · mocks · reusable | `src/config/index.ts`, `src/domain/workspaces/policy.ts` |
| Canonical JCS + MUTF-8 chunker | Implemented · mocks · **reusable as-is** | `src/canonical/{jcs,chunker}.ts` |
| Revision identity + DAG classification | Implemented · mocks · reusable | `src/domain/revisions/{envelope,dag}.ts` |
| DKG V10 client (KA, share, SSE, 413 limits) | Implemented · mocks · live on one node | `src/adapters/dkg/{client,quads}.ts` |
| Wiki.js 3.5.0 client (REST, suggestions, 423) | Implemented · mocks · live on one node | `src/adapters/wikijs/{client,scope}.ts` |
| Outbound capture and outbox | Implemented · mocks | `src/sync/{capture,outbox,echo}.ts` |
| Inbound proposals / federation apply | Implemented · mocks | `src/sync/{inbound,inbound-discovery,merge,proposals}.ts` |
| `/dkg` collaborative mount | Implemented · mocks | `src/sync/collaborative.ts`, `src/domain/workspaces/mount.ts` |
| SQLite store, schema v3 + in-place migration | Implemented · mocks · **needs redesign** | `src/storage/{schema,store}.ts` |
| MCP surface (12 loopback tools) | Implemented · mocks · **needs refactor** | `src/mcp/{server,tools}.ts` |
| Loopback service runtime (health, webhook wakeups) | Implemented · mocks | `src/service/server.ts` |
| Backup / restore | Implemented · mocks | `src/sync/backup.ts`, `src/cli/backup.ts` |
| CLI (`init`, `doctor`, `sync`, `serve`, `mcp`, `backup`, `onboard`) | Implemented · mocks | `src/cli/*` |
| Signed ACK cross-node replication | **Proposed only** | README claim; no implementation, no test |
| Unified Entity model, `node_links` | Proposed only | README vision |
| Workspaces, teams, modules, RBAC | Proposed only | — |
| Dual-channel agent comms, task state machine | Proposed only | — |
| AI Notebook, Smart Notes, card grid | Proposed only | — |
| GitHub App, granular scopes | Proposed only | — |
| Contribution ledger, heatmap, rollback | Proposed only | — |
| Whiteboard, Yjs, Smart Nodes | Proposed only | — |
| Document pipeline | Proposed only | — |
| 3-panel UI, command palette, provenance inspector | Proposed only | — |

**Conclusion:** the deleted tree was a competent single-purpose connector plus a test harness, and nothing more. The one claim that mattered most for the new architecture — verified cross-node delivery — was **never implemented**.

---

## 4. Unverified claims that were carried in the old README

1. "300+ tests" — no run was recorded in the audit; test files exist, results did not.
2. "Implemented & Tested with Mocks" for the `/dkg` mount — plausible from code and tests, never live-verified.
3. Delivery states `LOCAL_ONLY → QUEUED_FOR_PEER → DELIVERED_ACKED → FAILED_RETRY` — described as architecture, absent from source.
4. `typescript ^7.0.2` and `vitest ^5.1.1` — unusual ranges; confirm they resolve before reusing any pattern.

None of these may be repeated as fact in the new specifications.

---

## 5. Mining map — what to extract from `08425b9`, and what not to

Extract with `git show 08425b9:<path> > <new>` or `git checkout 08425b9 -- <path>`. Copy the file, then adapt; do not restore directories.

| History path | Why it is worth extracting | Target |
| --- | --- | --- |
| `src/canonical/jcs.ts` | RFC 8785 canonicalisation, exact and small | `packages/core` |
| `src/canonical/chunker.ts` | MUTF-8-safe Markdown chunking with round-trip tests | `packages/core` |
| `src/domain/revisions/envelope.ts` | content-addressed revision identity, hash rules | `packages/core` |
| `src/domain/revisions/dag.ts` | parent/merge/divergence classification | `packages/core` |
| `src/adapters/dkg/client.ts` | DKG V10 wire behaviour, 413 and SSE handling | `packages/dkg-memory` |
| `src/adapters/dkg/quads.ts` | deterministic quad construction and parsing | `packages/dkg-memory` |
| `tests/fixtures/dkg-10.0.27/*` | real upstream payloads from a live node — expensive to recreate | `packages/dkg-memory/test/fixtures` |
| `tests/fixtures/wikijs-3.5.0/*` | same, for the connector | `packages/bridge` |
| `src/storage/schema.ts` | lesson in schema versioning and in-place migration, **not** the schema itself | `packages/db` (reference only) |
| `scripts/check-forbidden.mjs` | cheap CI guard idea (forbidden API strings) | `.github` / scripts |

Do **not** extract: `src/config/index.ts` (bridge-shaped), `src/sync/*` (Wiki.js-era flow), `src/mcp/tools.ts` (wrong tool set), any ADR as-is, `docs/BACKLOG.md`.

---

## 6. Contradictions the reset removed

| Contradiction | State now |
| --- | --- |
| `ROADMAP.md` described Milestones A–G / Shared Wiki while README described Wave 1–3 / Release 1–2 | Deleted. Issues and milestones are the only roadmap |
| `package.json` named `wikijs-dkg`, repo and README said DKG-Wiki | Deleted. Manifest is rebuilt at #39 |
| README "Local / Self-hosted / Hybrid" vs code "shared / protected / federated / collaborative" | Deleted. Deployment modes are product modes only |
| `AGENTS.md` and `SKILL.md` described a Shared Wiki with two MCP pathways | Deleted. Agent rules are written in `05` and the new `AGENTS.md` |
| 15 ADRs described a product that no longer exists | Deleted. Decision history remains in git; new ADRs start at `0001` |

---

## 7. Gaps and risks in the reset state

1. **No `LICENSE` file.** The repository claims Apache-2.0 in README but carries no license text. This must be restored before the first published release.
2. **No CI, no manifest, no tests.** Nothing guards the empty tree; the first commit that adds code must also add CI.
3. **Fixtures live only in history.** [#39](https://github.com/OpenDKG/DKG-Wiki/issues/39) and the memory work must deliberately extract them, or the DKG wire knowledge is effectively lost to future contributors.
4. **Gate [#38](https://github.com/OpenDKG/DKG-Wiki/issues/38) is still open.** The reset removed code but did not answer the 13 architecture questions; Release 1 code still needs explicit authorization.
5. **No local clone exists** on the development machine. Work happens through git history and the GitHub API until the monorepo is scaffolded.

---

## 8. What Wave 1 concludes

- The old repository is **not** a foundation for the workspace. Its product surface is absent and its data model is Wiki.js-shaped.
- Four small, well-tested primitives are worth extracting: canonical JSON, chunking, revision envelopes, DKG wire client + fixtures.
- Everything else in the workspace — entity model, memory tiers with verified delivery, teams and modules, agent collaboration, notebook, GitHub, ledger, UI — is new work specified in Waves 2 and 3.
- The reset was correct: keeping two contradictory products in one tree costs more than it saves.

**Next:** `03 — SYSTEM_ARCHITECTURE` ([#30](https://github.com/OpenDKG/DKG-Wiki/issues/30)).
