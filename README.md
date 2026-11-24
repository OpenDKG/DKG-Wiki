# DKG-Wiki (OpenDKG Workspace)

**A lightweight, collaborative human-and-AI knowledge workspace powered by OriginTrail DKG V10.**

> **Repository Evolution Notice:** Formerly `wikijs-dkg` (`DKG-Wiki.js`), **`OpenDKG/DKG-Wiki`** is evolving from a Wiki.js 3.x ↔ OriginTrail DKG V10 bridge into a unified, Linear/Raycast + NotebookLM/Gemini Notes-inspired workspace where small teams (2–5 humans + heterogeneous AI agents) and multi-module organizations collaborate seamlessly — with verifiable, cryptographic memory under the hood.

---

## Current Project Status

| Aspect | Status | Notes |
| --- | --- | --- |
| **Foundation (`v0.1.0` Bridge on `main`)** | **Implemented & Tested with Mocks** | Wiki.js 3.x ↔ DKG V10 bridge (`src/`): Modes A, B, C, H (`dkg-mount`), 12 loopback MCP tools, RFC 8785 JCS chunked envelopes, SQLite outbox, Docker Compose, 300+ tests, single-node live smoke test (`v10.0.27`). |
| **OpenDKG Workspace Architecture** | **Pre-Development Specification Phase** | Governed by a strict **3-Wave Research & Audit Gate** (`Wave 1` → `Wave 2` → `Wave 3` → **Founder Sign-Off Gate** [#38](https://github.com/OpenDKG/DKG-Wiki/issues/38)) before Release 1 workspace code begins. |
| **Release 1 (Core Loop MVP)** | **Planned** | [Milestone #4](https://github.com/OpenDKG/DKG-Wiki/milestone/4) ([#39](https://github.com/OpenDKG/DKG-Wiki/issues/39)–[#47](https://github.com/OpenDKG/DKG-Wiki/issues/47), [#51](https://github.com/OpenDKG/DKG-Wiki/issues/51)) |
| **Release 2 (Whiteboard, Hybrid & Rich Docs)** | **Planned** | [Milestone #5](https://github.com/OpenDKG/DKG-Wiki/milestone/5) ([#48](https://github.com/OpenDKG/DKG-Wiki/issues/48)–[#50](https://github.com/OpenDKG/DKG-Wiki/issues/50)) |

---

## Vision & Core Principles

1. **The "Killer Core Loop"**

```mermaid
flowchart LR
  A["Idea or GitHub Issue"] --> B["Agent pulls context from SWM"]
  B --> C["Multi-agent investigation & delegation"]
  C --> D["Structured Handoff in Inbox"]
  D --> E["1-Click Human Review & Approval"]
  E --> F["Promoted to Persistent Archive & Ledger"]
```

2. **Invisible DKG (Progressive Disclosure):** Daily users interact with clean cards, markdown blocks, source toggles, and one-click synthesis tools free of Web3/RDF/JSON-LD jargon. Power users and reviewers can open a contextual **DKG Provenance & Node Sync Inspector** on demand to inspect UALs, signatures, peer ACKs, and SWM TTL state.
3. **Unified Entity ("Node") Model:** Pages, Smart Notes, Notebook Sources, tasks, whiteboard cards, GitHub issues/PRs, uploaded files, and handoffs share one core model (`id`, `workspace_id`, `project_id`, `module_id`, `type`, `status`, `dkg_ref`), allowing seamless cross-linking across the entire workspace.
4. **Dual-Layer Durability (Never SWM-TTL-Only):** Operational state and full revision history live in durable relational storage (SQLite / PostgreSQL), paired with OriginTrail DKG V10 Edge Nodes for cryptographic signing, provenance proofs, and verified peer sharing via a **Signed ACK Protocol** (`LOCAL_ONLY` → `QUEUED_FOR_PEER` → `DELIVERED_ACKED` → `FAILED_RETRY`).
5. **Security & Human-in-the-Loop Gates:** Zero-privilege escalation across delegated tasks, prompt-injection isolation for all external payloads, and mandatory human approval before publishing official docs, merging PRs, or promoting knowledge to the Persistent Archive.

---

## AI Notebook & Smart Notes Architecture (NotebookLM + Gemini Notes Pattern)

Alongside hierarchical Wiki pages, `OpenDKG/DKG-Wiki` embeds a **3-Layout Hybrid Knowledge Workspace** (`#30`, `#34`, `#39`, `#42`, `#51`):

- **3 Switchable Layouts:**
  1. **Notebook View (`/notebook/:notebookId` — 3-Pane NotebookLM Pattern):**
     - *Left (`SourcesDrawer`):* Attached Wiki pages, files, GitHub issues/PRs, Whiteboards, and DKG UALs with active `is_selected` toggles controlling the AI context window.
     - *Center (`SynthesisCanvas`):* Dual-tab **Grounded Chat** (strictly constrained to selected sources + linked DKG subgraph with clickable `[1]`, `[2]` inline `source_chunks` citations) and **Rich Block Editor / Whiteboard**.
     - *Right (`StudioNotesRail`):* One-click **Pin to Note**, **Studio Generators** (*Briefing Doc*, *Architecture Spec*, *Chronological Timeline*, *Entity/Graph Mind Map*), and **Promote Note → Source**.
  2. **Cards Grid View (Google Keep Pattern):** Responsive masonry grid (*Pinned* / *Others*), inline quick-capture bar (*"Take a note..."*), color tokens, tag pills, and fractional LexoRank (`pin_order`) drag-and-drop.
  3. **Classic Wiki Tree View:** Backward-compatible hierarchical documentation navigation.
- **Automated Note Structuring (`NoteEnrichmentWorker`):** Non-blocking background enrichment that preserves `raw_markdown` and extracts `structured_meta` (`tldr`, `key_facts` mapped to candidate JSON-LD triples, `action_items`, `auto_tags`, `related_note_ids`).
- **4-Tier Smart Sorting & Filtering (`WorkspaceSortService`):**
  - *Tier 1:* Explicit Pin & Fractional Manual Order (`is_pinned DESC, pin_order ASC, updated_at DESC`)
  - *Tier 2:* Contextual / Semantic Relevance (BM25/FTS + Vector Cosine + **DKG Graph Centrality**)
  - *Tier 3:* Chronological & Activity (`updated_at`, `created_at`, `last_cited_at`)
  - *Tier 4:* Faceted Filtering (`tags`, `source_type`, `color_token`, `verification_status`)
- **Migration-Safe Schema Extensions:** `notebooks`, `notebook_sources`, `source_chunks` (SQLite vector BLOB / PostgreSQL `pgvector`), and `notebook_notes`.

---

## Architecture: 9 Core Subsystems

| # | Subsystem | Summary | Target Release |
| --- | --- | --- | --- |
| 1 | **Workspaces, Teams & Functional Modules** | Multi-workspace/project/module hierarchy, RBAC, and **Cross-Team Module Radar** (SWM summaries triggering downstream reminders on spec changes). | Release 1 |
| 2 | **Dual-Layer DKG Memory Engine** | Unified `MemoryService` across Working Memory (WM), Shared Working Memory (SWM), and relational Persistent Archive + Signed ACK replication. | Release 1 (Hybrid in R2) |
| 3 | **Knowledge Base, AI Notebook & Smart Notes** | Block editor, Classic Wiki Tree, Keep-style Cards Grid, `NoteEnrichmentWorker`, 4-Tier `WorkspaceSortService`, `/notebook/:id` Grounded Chat + Studio Generators, and **Agent Diff Proposals**. | Release 1 |
| 4 | **Agent Hub & Dual-Channel Collaboration** | Heterogeneous agent registry (OpenCode, Antigravity, Claude Code, local models); **Channel 1:** WM Contextual Chat; **Channel 2:** SWM Structured Handoff Inbox; Task State Machine + scoped MCP surface. | Release 1 |
| 5 | **GitHub Integration** | Multi-repo GitHub App + Octokit + Webhooks; synced views of repos/issues/PRs; granular scopes (`read_issue`, `post_comment`, `modify_labels_state`, `open_pr`, `merge_pr`) gated by human approval. | Release 1 |
| 6 | **Contribution & Activity Ledger** | Tamper-evident signed event log, contribution heatmap (by human, agent, or module), Knowledge Commit Log (*who / when / diff / why*), and 1-click rollback. | Release 1 |
| 7 | **Dark-First 3-Panel UI & Provenance Inspector** | Collapsible Left Sidebar, distraction-free Central Workspace, on-demand Right Contextual Drawer, `Cmd/Ctrl+K` Command Palette, presence indicators. | Release 1 |
| 8 | **Collaborative Infinite Whiteboard** | Excalidraw/tldraw + Yjs CRDT infinite canvas with flowcharts, multi-user cursors, PNG/SVG/PDF export, and live **DKG Smart Nodes**. | Release 2 |
| 9 | **Documents & File Management** | PDF/DOCX/XLSX/PPTX/CSV/JSON previews, Local FS/S3 blob separation, FTS5/`pgvector` search, and human-gated agent extraction proposals. | Release 2 |

---

## Programming Language & Technology Stack

`OpenDKG/DKG-Wiki` standardizes on a **strict TypeScript full-stack `pnpm` monorepo** (Node.js `>=22.13.0`), enabling direct reuse of the audited DKG/RDF/JCS/MCP/SQLite core in `src/` while keeping frontend, backend, schemas, and agent SDKs in a single type-safe language.

| Layer | Choice / Evaluation Target | Rationale |
| --- | --- | --- |
| **Language & Monorepo** | **TypeScript (`strict`) + `pnpm` workspaces** | End-to-end type safety across UI, API, DB, MCP, and DKG adapters; directly preserves existing `src/canonical/*`, `src/adapters/dkg/*`, and `src/mcp/*`. |
| **Backend API & Realtime** | **Fastify / Hono + Zod + WebSockets** | High-throughput Node.js HTTP + schema-validated APIs and low-latency Channel 1 chat/presence streams. |
| **Database & Search** | **Drizzle ORM (SQLite + FTS5/vector / PostgreSQL + `tsvector` & `pgvector`)** | Single schema layer supporting zero-cost Local SQLite and team Self-Hosted PostgreSQL with full-text, vector chunk grounding, and semantic indexing. |
| **DKG & Provenance** | **OriginTrail DKG V10 (`n3`, RFC 8785 JCS, Signed ACK)** | Cryptographic provenance, WM/SWM Context Graphs, and reliable zero-chain peer delivery without mandatory on-chain fees. |
| **Agent Protocol** | **Official `@modelcontextprotocol/sdk`** | Standard external integration surface for coding agents while keeping internal state machines & RBAC authoritative. |
| **Frontend UI** | **React 19 + Vite + Tailwind CSS + Radix UI / shadcn/ui** | Fast, dark-first Linear/Raycast-grade 3-panel + Notebook + Cards Grid UI with `Cmd/Ctrl+K` command palette. |
| **Rich Editor & Canvas** | **BlockNote / TipTap** (R1) · **Excalidraw (MIT) / tldraw + Yjs CRDT** (R2) | Battle-tested OSS components ("Embed & Extend") evaluated for Apache-2.0 license compatibility. |
| **GitHub Integration** | **`@octokit/app` + `@octokit/webhooks`** | First-class multi-repo installation auth, HMAC-verified webhooks, and fine-grained permission policies. |
| **Testing & QA** | **Vitest + Playwright** | Unit, contract, dual-dialect DB, and live end-to-end Killer Core Loop & Notebook synthesis verification. |

---

## Deployment Modes

| Mode | Target Setup | Persistence & DKG Topology | Auth & Sync |
| --- | --- | --- | --- |
| **Local** | Solo dev / offline-first | Local SQLite (FTS5 + local vector) + Local DKG Edge Node + Local FS | Local OS/token auth; **zero paid cloud dependencies** |
| **Self-Hosted** | Small-to-medium team | Shared PostgreSQL (`tsvector`/`pgvector`) + DKG Node + Object Storage | RBAC / Passkeys / OAuth + WebSockets |
| **Hybrid** *(Release 2)* | Distributed teams & local agents | Local SQLite/Edge Nodes + Central PostgreSQL/Relay | Encrypted P2P/Relay sync + Signed ACK + zero-data-loss migration CLI |

---

## Build Workflow & Roadmap (Milestones & Issues)

All work follows a strict sequential gate order so schemas and security boundaries are verified before production code is written:

1. **[Milestone 1 — Wave 1: Repository Audit](https://github.com/OpenDKG/DKG-Wiki/milestone/1)**
   - [#29](https://github.com/OpenDKG/DKG-Wiki/issues/29) Full Repository & Milestone H Audit (`02-EXISTING_REPOSITORY_AUDIT.md`) — 7-bucket classification of existing code, tests, and open follow-up [#28](https://github.com/OpenDKG/DKG-Wiki/issues/28).
2. **[Milestone 2 — Wave 2: Core Protocols & Data Contracts](https://github.com/OpenDKG/DKG-Wiki/milestone/2)**
   - [#30](https://github.com/OpenDKG/DKG-Wiki/issues/30) System Architecture, Unified Entity ("Node") Model, Notebook/Notes Schemas & Monorepo Layout
   - [#31](https://github.com/OpenDKG/DKG-Wiki/issues/31) Dual-Layer DKG Memory Engine & Signed ACK Replication Protocol
   - [#32](https://github.com/OpenDKG/DKG-Wiki/issues/32) Agent Hub, Dual-Channel Collaboration & Task State Machine Spec
   - [#33](https://github.com/OpenDKG/DKG-Wiki/issues/33) Security, Zero-Privilege Escalation & Threat Model Spec
3. **[Milestone 3 — Wave 3: Experience, Integrations & Founder Sign-Off](https://github.com/OpenDKG/DKG-Wiki/milestone/3)**
   - [#34](https://github.com/OpenDKG/DKG-Wiki/issues/34) Product Vision, 3-Panel Dark-First UI/UX, Notebook/Cards Grid Layouts & Invisible DKG Spec
   - [#35](https://github.com/OpenDKG/DKG-Wiki/issues/35) Collaborative Visual Whiteboard & DKG Smart Nodes Spec
   - [#36](https://github.com/OpenDKG/DKG-Wiki/issues/36) GitHub App Integration & Granular Permission Scopes Spec
   - [#37](https://github.com/OpenDKG/DKG-Wiki/issues/37) Deployment Modes, Zero-Data-Loss Migrations, Roadmap & ADRs
   - [#38](https://github.com/OpenDKG/DKG-Wiki/issues/38) **[GATE] Founder Sign-Off Review — 13 Architecture Questions (Authorization to Start Release 1 Code)**
4. **[Milestone 4 — Release 1: Core Loop MVP](https://github.com/OpenDKG/DKG-Wiki/milestone/4)**
   - [#39](https://github.com/OpenDKG/DKG-Wiki/issues/39) TypeScript `pnpm` Monorepo, Drizzle DB Layer (SQLite FTS5 + PostgreSQL/pgvector) & Unified Entity API
   - [#40](https://github.com/OpenDKG/DKG-Wiki/issues/40) Dual-Layer DKG Memory Engine (WM / SWM / Persistent Archive + Signed ACK)
   - [#41](https://github.com/OpenDKG/DKG-Wiki/issues/41) Workspaces, Teams, Functional Modules, RBAC & Cross-Team Module Radar
   - [#42](https://github.com/OpenDKG/DKG-Wiki/issues/42) Knowledge Base & Smart Notes (Block Editor, Cards Grid, `NoteEnrichmentWorker`, 4-Tier Sort & Approval Gates)
   - [#51](https://github.com/OpenDKG/DKG-Wiki/issues/51) AI Notebook Workspace (`/notebook/:id` — `SourcesDrawer`, Grounded Chat Citations & `StudioNotesRail`)
   - [#43](https://github.com/OpenDKG/DKG-Wiki/issues/43) Agent Hub, Dual-Channel Comms (WM Chat + SWM Handoff Inbox), Task Lifecycle & MCP Server
   - [#44](https://github.com/OpenDKG/DKG-Wiki/issues/44) GitHub App + Octokit + Webhooks Integration (Issues, PRs & Granular Scopes)
   - [#45](https://github.com/OpenDKG/DKG-Wiki/issues/45) GitHub-Style Contribution & Activity Ledger (Signed Event Log, Heatmap & Rollback)
   - [#46](https://github.com/OpenDKG/DKG-Wiki/issues/46) Dark-First 3-Panel Web UI, Hybrid Layouts, Command Palette (`Cmd/Ctrl+K`) & DKG Provenance Inspector
   - [#47](https://github.com/OpenDKG/DKG-Wiki/issues/47) Local & Self-Hosted Packaging (CLI Setup/Join, Docker Compose) & E2E Killer Core Loop & Notebook Verification
5. **[Milestone 5 — Release 2: Whiteboard, Hybrid Federation & Rich Docs](https://github.com/OpenDKG/DKG-Wiki/milestone/5)**
   - [#48](https://github.com/OpenDKG/DKG-Wiki/issues/48) Collaborative Infinite Whiteboard (Excalidraw/tldraw + Yjs CRDT) with DKG Smart Nodes & Export
   - [#49](https://github.com/OpenDKG/DKG-Wiki/issues/49) Multi-Node Hybrid Federation, Encrypted P2P/Relay Sync & Zero-Data-Loss Migration Tooling
   - [#50](https://github.com/OpenDKG/DKG-Wiki/issues/50) Documents & File Management Pipeline (PDF/Office Previews, Object Storage, Agent Extraction & Semantic Search)

---

## Existing `v0.1.0` Bridge Quick Start

The current `v0.1.0` Wiki.js 3.x ↔ OriginTrail DKG V10 bridge on `main` can be verified locally with Node.js `>=22.13.0` and `pnpm@10.32.1`:

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

For bridge installation, team onboarding, and backup operations, see:
- [Installation Guide](docs/INSTALL.md)
- [Team Onboarding](docs/TEAM_ONBOARDING.md)
- [Backup & Restore Runbook](docs/RUNBOOK_BACKUP.md)
- [Collaborative DKG Workspace ADR-0015](docs/adr/0015-collaborative-dkg-workspace.md)
- [Roadmap](ROADMAP.md) · [Agents Guide](AGENTS.md) · [Security Policy](SECURITY.md) · [Contributing](CONTRIBUTING.md)

## License

Licensed under the [Apache License 2.0](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for dependency notices.
