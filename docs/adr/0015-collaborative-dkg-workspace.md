# ADR-0015: Collaborative DKG Workspace under `/dkg` (WM drafts, SWM orchestration, non-expiring Wiki.js archive & team onboarding)

- Status: Accepted
- Date: 2026-11-23
- Relates to ADR-0006 (SWM only), ADR-0011 (Mode A default), ADR-0012 (agent proposals and native MCP reuse), ADR-0013 (Mode B backup/restore), ADR-0014 (one-command install and local share vs peer delivery)

## Context

Teams using OriginTrail DKG V10 for multi-member and multi-agent software development already organize work into Context Graphs and Subgraphs (`axiom`, `dkgswarm`, `tracabot`, `sessions`, etc.), draft plans/handoffs in **Working Memory (WM)**, and coordinate live tasks and reviews in **Shared Working Memory (SWM)**. Two practical gaps limit daily team collaboration:

1. **Readability and durability.** Raw RDF triples in DKG are machine-native, not an ergonomic workspace for humans reviewing development plans, handoffs, or task boards. Furthermore, SWM is TTL-bounded and expires (`docs/research/UPSTREAM_RESEARCH.md`), whereas a team's Wiki.js 3.x + PostgreSQL instance does not expire and preserves full human-readable revision history.
2. **Zero-chain cross-developer visibility and onboarding.** On zero-chain graphs at DKG `10.0.27`/`10.0.23`, `swm/share` writes locally and does not gossip across peers (`docs/research/FEASIBILITY_REPORT.md` §3.1). Meanwhile, spinning up a shared workflow for a new project or onboarding a new teammate requires wiring Wiki.js, a DKG Edge Node, Context Graph membership, subgraphs, and MCP configuration.

Mode A (`shared` / `proposals-only`) keeps Wiki.js as a one-way publisher out to DKG and forbids inbound page writes. That protects human-authored documentation outside the graph mount, but it prevents projecting DKG Context Graphs, WM drafts, SWM plans/handoffs, and orchestration boards into a browsable, non-expiring Wiki.js folder hierarchy.

## Decision

1. **Introduce `mode: collaborative` with `inbound.mode: dkg-mount` as an explicit, isolated deployment boundary.**
   - `mode: collaborative` is the only mode permitted to use `inbound.mode: dkg-mount`.
   - Mode A (`shared`) and Mode B (`protected`) remain untouched and continue to refuse both `federated-apply` and `dkg-mount`. `collaborative` refuses `federated-apply`.
   - All existing authorization guardrails remain mandatory: `manage:*` (including `manage:pages`) and `use:mcp` tokens are refused at startup and before writes; `423` edit-locked pages are never unlocked (`blocked_locked`); `vm/publish` is never called; no secrets, bearer tokens, or raw private transcripts are ever exported.
   - `dkg-mount` writes **only** inside the workspace's configured `/dkg/<graphSlug>` mount tree. Pages outside `/dkg/<graphSlug>` are never modified by the mount projector.

2. **Mount DKG Context Graphs and Subgraphs deterministically under `/dkg`.**
   Every configured Context Graph mounts to `/dkg/<graphSlug>` (default root `/dkg`), exposing:
   - `/dkg/<graphSlug>/_index` — graph overview, mounted subgraphs, and sync/SWM status.
   - `/dkg/<graphSlug>/<subgraph>/drafts/<slug>` — **WM drafts** (`publishState: 'draft'`), synced bidirectionally with DKG Working Memory.
   - `/dkg/<graphSlug>/<subgraph>/plans/<slug>` — **SWM development plans**, collaborative Markdown ↔ SWM Knowledge Assets.
   - `/dkg/<graphSlug>/<subgraph>/handoffs/<slug>` — **SWM session handoffs**, collaborative Markdown ↔ SWM Knowledge Assets.
   - `/dkg/<graphSlug>/<subgraph>/decisions/<slug>` — **SWM team decisions / ADRs**, collaborative Markdown ↔ SWM Knowledge Assets.
   - `/dkg/<graphSlug>/<subgraph>/orchestration/<slug>` — **Read-only SWM orchestration board** (`_board` and work/task/review summaries projected from DKG; never written back into the queue from Wiki.js edits).

3. **Dual promotion trigger from Working Memory (WM) to Shared Working Memory (SWM).**
   A draft under `drafts/` stays private in WM (`finalize: false, alsoShareSwm: false`) until a human promotes it by **either**:
   - publishing the draft in Wiki.js (`draft` → `published` inside `drafts/`), **or**
   - moving the page out of `drafts/` into `plans/`, `handoffs/`, or `decisions/`.
   Moves into `orchestration/` or outside the mount never trigger SWM promotion.

4. **Wiki.js is the non-expiring archive; auto-refresh targets active work only.**
   - Every SWM Knowledge Asset in a mounted subgraph is projected into Wiki.js and tracked in bridge state. When SWM TTL expires and the KA disappears from DKG SWM queries, the Wiki.js page is **never deleted**; its status transitions to `archived-in-wiki` while preserving full Markdown and Wiki.js version history.
   - Auto-refresh / re-hydration (`swmRefresh.activeOnly: true` by default) re-hydrates **only active plans** and the **last `N` handoffs** (default `10`) before SWM expiry (`refreshBeforeTtlDays: 7` default). Completed or historical items remain archived in Wiki.js unless explicitly re-hydrated on demand (`wiki_rehydrate_to_swm`).

5. **Turn-key multi-team setup and teammate onboarding (Milestone H5).**
   - **Project setup (`wikijs-dkg setup`):** After standard Wiki.js installation, the connector guides/bootstraps connecting or provisioning a DKG Edge Node, creating or attaching the project's Context Graph + subgraphs, and mounting them under `/dkg`.
   - **Teammate join (`wikijs-dkg join`):** A new team member or coding agent connects to their DKG Edge Node + the project Context Graph + the team's shared Wiki.js, immediately re-hydrating active plans and recent handoffs into local SWM so humans and AI agents collaborate with full project context right away (alongside GitHub), even on zero-chain DKG graphs.

## Rationale

- **Explicit mode separation protects Mode A/B.** Rather than weakening `proposals-only` inside `shared`/`protected`, `collaborative` + `dkg-mount` isolates Wiki.js mount projection to `/dkg/<graphSlug>` and keeps existing Mode A/B/C contracts intact.
- **Subgraph-per-folder mirrors how teams already work on DKG.** `0x6c6ad1453153ea0dc5e0c86524e1756aa279C1Ad/opendkg` already organizes projects into subgraphs (`axiom`, `dkgswarm`, `repnet`, `tracabot`, `tracaplot`). Mounting them under `/dkg/<graphSlug>/<subgraph>/` gives humans familiar folder navigation without inventing a custom DKG web UI.
- **Active-only SWM re-hydration bounds node footprint.** Keeping only active plans and recent handoffs hot in SWM avoids bloating DKG nodes while guaranteeing nothing is ever lost when SWM expires.
- **Solves zero-chain multi-dev collaboration today.** Because Wiki.js + Postgres persists independently of chain-backed gossip, a second developer's bridge can re-hydrate active Context Graph state into their own DKG Edge Node without waiting on chain registration.

## Consequences

- `BRIDGE_MODES` gains `'collaborative'` and `INBOUND_MODES` gains `'dkg-mount'`; startup validation refuses `dkg-mount` outside `collaborative`, refuses `federated-apply` inside `collaborative`, requires every workspace under `dkg-mount` to declare a valid `mount` under `/dkg`, and rejects overlapping mount roots.
- `DkgClient` gains `listSubGraphs` (`GET /api/sub-graph/list`), `createSubGraph` (`POST /api/sub-graph/create`), and `subGraphName` / `assertionName` / `includeSharedMemory` query support (`POST /api/query`).
- Subsequent increments (H2–H5) implement structured RDF ↔ Markdown renderers, bidirectional WM draft sync, SWM archival + active-only re-hydration, and `setup`/`join` onboarding commands.
