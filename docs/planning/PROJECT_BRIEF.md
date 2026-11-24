> **Historical input.** This is the founder's original brief, kept for traceability. It is **not** the current specification: the live plan is the README plus issues #29–#51, and this document predates the AI Notebook layer. Where they disagree, the issues win. The "no production code" line below was superseded by founder authorization on 2026-11-24.

# OPEN DKG WORKSPACE — Architecture Research & Pre-Development Handoff

- **Project:** OpenDKG Workspace
- **Repository:** https://github.com/OpenDKG/DKG-Wiki (formerly `OpenDKG/DKG-Wiki.js`)
- **Organization:** OpenDKG
- **Current Phase:** Product Discovery, Architecture Research & Technical Specification
- **Implementation Status:** **NOT AUTHORIZED YET** (Zero production code, scaffolding, or repository rewrites permitted)

---

## 0. Execution Discipline (Mandatory 3-Wave Workflow)

Do **not** generate all 12 deliverables in a single rushed pass. Execute this research in three strict, sequential waves so that every architectural decision is grounded in verified repository facts:

1. **Wave 1 — Repository Audit Only (`02 — EXISTING_REPOSITORY_AUDIT.md`):**
   Inspect the existing codebase, tests, and documentation first. Produce a strict capability inventory separating live-verified code from mocked tests. Do not design new schemas until the audit is complete.
2. **Wave 2 — Core Protocols & Data Contracts (`03`, `04`, `05`, `09`):**
   Define the Unified Entity Model, Dual-Layer DKG Memory Engine (WM / SWM / Persistent Archive + ACK replication), Dual-Channel Agent & Human Communication (Contextual Chat vs. Handoff Inbox), Contribution Ledger, and Security/Permission boundaries.
3. **Wave 3 — Experience, Integrations & Staged Roadmap (`01`, `06`, `07`, `08`, `10`, `11`, `12`):**
   Specify the seamless UI/UX, Excalidraw/tldraw visual workspace, GitHub App integration, deployment migration paths, and a realistic two-release implementation roadmap.

---

## 1. Mission & Product Vision

Evolve the existing `OpenDKG/DKG-Wiki.js` project into a **modern, lightweight, collaborative human-and-AI workspace**. This must **not** be treated as a simple Wiki.js skin or another static documentation site.

The platform must serve as a unified environment where:
- **Small teams (2–5 humans + their AI agents)** can collaborate effortlessly day-to-day, while scaling cleanly to **multiple parallel teams** working across different modules.
- **Humans** create, edit, organize, visually map, and approve project knowledge.
- **AI agents** access shared project memory, collaborate with humans and other agents, execute tasks, and submit structured handoffs.
- **Communication is clean and structured**, strictly separating fast contextual chat from formal task handoffs and reminders ("agent/human mail").
- **GitHub repositories, issues, PRs, commits, and discussions** connect directly to project modules, documents, whiteboards, and knowledge assets.
- **Visual whiteboards, mind maps, and module architecture diagrams** act as live navigation hubs connected to underlying documents, tasks, and DKG nodes.
- **Every human and agent action is recorded** in an automatic, GitHub-style Contribution & Activity Ledger with full version history and rollback.
- **OriginTrail DKG (WM, SWM, Context Graphs) + Persistent Archive** power the underlying knowledge and provenance layer without exposing technical DKG complexity to everyday users.

### Core Product Principles
1. **The "Killer Core Loop":** Idea/Issue created → Agent pulls relevant context from SWM → Multi-agent investigation & delegation → Structured Handoff delivered to human/agent Inbox → 1-click human review/approval → Promoted from ephemeral SWM into the Persistent Archive.
2. **Invisible DKG (Progressive Disclosure):** Everyday users see a fast, intuitive, Linear/Notion-grade workspace (Projects, Modules, Docs, Tasks, Agents, Boards) with zero Web3/RDF jargon. Advanced users can open a contextual **Graph & Provenance Inspector** to inspect UALs, signatures, node sync acknowledgements, and SWM TTL status.
3. **Unified Entity ("Node") Model:** Every workspace object (page, task, whiteboard card, GitHub issue, file) shares a common core envelope (`id`, `module_id`, `type`, `status`, `dkg_ref`) so any item can be dragged onto a whiteboard, referenced in chat, attached to a handoff, or linked to DKG memory uniformly.
4. **Open-Source Leverage ("Embed & Extend"):** Reuse battle-tested open-source libraries (BlockNote/TipTap, Excalidraw/tldraw, Yjs, Drizzle ORM, Official MCP SDK, Octokit) rather than building complex UI engines from scratch.

---

## 2. Existing Repository Audit — Mandatory First Step

Before proposing any new architecture, perform a complete, file-by-file audit of `https://github.com/OpenDKG/DKG-Wiki.js`.

### Required Inspection Targets
- `README.md` and `ROADMAP.md`
- `docs/BACKLOG.md` and `docs/TEAM_ONBOARDING.md`
- `docs/architecture/`, `docs/protocols/`, `docs/adr/`, `docs/research/`
- `AGENTS.md` and `SKILL.md`
- Existing source code, database schemas, MCP interfaces, DKG client wrappers, and test suites (unit, integration, e2e).

Pay particular attention to **Milestone H — Collaborative DKG Workspace** and existing work covering:
- Wiki.js 3.x integration & DKG-backed wiki mounting
- OriginTrail DKG V10 (WM, SWM, Context Graphs, subgraphs)
- Structured development plans & session handoffs
- Orchestration boards & MCP interfaces
- Team onboarding and join workflows
- Local SQLite persistence, revision tracking, and recovery

### Audit Rules & Capability Inventory
Do **not** recreate functionality that already exists, and do **not** confuse passing mocked tests with production readiness. Classify every discovered capability into:
1. **Implemented in source code** (with exact file paths)
2. **Tested with mocks only** (flagging unverified upstream assumptions)
3. **Verified against live upstream services** (DKG node, GitHub, etc., citing test/log evidence)
4. **Proposed in docs/ADRs but not implemented**
5. **Directly reusable as-is**
6. **Requires refactoring** (explaining why and what breaks)
7. **Must be built from scratch**

---

## 3. Modular Product Architecture Requirements

Research and specify a cohesive, modular architecture covering all nine subsystems below:

### A. Workspace, Teams & Module-Based Organization
- Support **multiple independent workspaces**, **multiple teams**, and **multiple projects** per workspace.
- Introduce **Functional Modules** within a project (e.g., *Core API*, *UI Canvas*, *Agent Runtime*) so small pairs of humans + agents can work in focused, clutter-free spaces while multi-team organizations can coordinate across modules.
- **Cross-Team Module Radar:** Each module maintains a lightweight, shareable **Module Status Summary** in SWM (completed interfaces, active blockers, spec changes). Agents across teams can read authorized module summaries and automatically trigger handoff reminders when upstream changes affect dependent modules.
- Support team invitations, human identities, agent identities, role-based access control (RBAC), project/module access policies, and private vs. shared resources.
- Enable seamless migration from **Local (single-user)** → **Self-Hosted (team)** → **Hybrid (multi-node)** without data loss.

### B. DKG Knowledge & Dual-Layer Memory Engine
Use OriginTrail DKG V10 capabilities and existing OpenDKG components wherever possible, structured around three clear memory tiers:

1. **Working Memory (WM):**
   - Individual user/agent drafts, active session scratchpads, contextual chat threads, and unpublished agent working context.
2. **Shared Working Memory (SWM):**
   - Team plans, active tasks, structured handoffs & reminders, architectural decisions, module status summaries, and cross-agent coordination state.
3. **Persistent Archive (Dual-Layer Durability):**
   - Long-term knowledge retention, full revision history, approved documentation, recovery after SWM TTL expiration, and cryptographic provenance.
   - **Critical Constraint:** The Persistent Archive must **not** depend exclusively on SWM TTL. Pair local/shared relational storage (SQLite / PostgreSQL) as the durable operational index and full-history store with DKG Edge Nodes for cryptographic signing, provenance proofs, and verifiable sharing.

#### Critical DKG v10.0.27 Zero-Chain Replication Requirements
Existing feasibility research establishes that a successful local `swm/share` call does **not** automatically guarantee cross-node delivery on the tested DKG v10.0.27 zero-chain configuration. Therefore, the architecture MUST:
- Implement **verified peer acknowledgements (signed ACK protocol)** for cross-node SWM deliveries.
- Explicitly track and surface **Delivery State** (`LOCAL_ONLY` → `QUEUED_FOR_PEER` → `DELIVERED_ACKED` → `FAILED_RETRY`).
- Provide encrypted transport, offline queueing, and deterministic recovery/re-publish from the Persistent Archive.
- Never assume graph membership automatically implies data replication.
- Preserve existing per-node SWM and recovery mechanisms without requiring VM/on-chain publishing.
- Expose a **Unified Memory API (`MemoryService`)** used consistently by all application modules.

### C. Knowledge Base
Retain the strongest Wiki.js concepts while upgrading the editing and collaboration experience:
- Modern block-based rich-text & Markdown editing (evaluate **BlockNote** / **TipTap**).
- Hierarchical page tree, bidirectional page linking, backlinks, and inline comments/annotations.
- **Agent-Generated Proposals:** Agents never overwrite human docs silently; they submit structured diff proposals (*Accept / Reject / Request Revision* inline blocks).
- Human approval workflows before promoting draft knowledge into the shared Persistent Archive.
- Direct links from documents to modules, tasks, agents, whiteboard nodes, GitHub objects, and DKG Knowledge Assets.

### D. Agent Hub & Dual-Channel Collaboration
Design a deterministic multi-agent orchestration system that works across heterogeneous LLM providers and runtimes (e.g., OpenCode, Antigravity, Claude Code, local models):

1. **Agent Identity & Registry:**
   - Unique cryptographic/system ID, role, capability tags, project/module permissions, assigned tasks, execution status, and authorized memory scopes.
2. **Dual-Channel Communication (Strict Separation):**
   - **Channel 1 — Contextual Real-Time Chat (WM-backed):** Fast, lightweight messaging attached directly to a specific task, document, PR, or whiteboard node for rapid human-agent and agent-agent Q&A. No chaotic global chat room.
   - **Channel 2 — Structured Handoff & Reminder Inbox ("Mail", SWM-backed):** Asynchronous, formal handoffs, progress summaries, and reminders between humans and agents. Every handoff includes: *From/To identity, Module/Task link, Summary of completed work, Open blockers, Next actionable steps, Attached artifacts (docs/PRs/diffs), and ACK/Pickup status*.
3. **Orchestration & Task Lifecycle:**
   - Explicit task state machine (`BACKLOG` → `ASSIGNED` → `IN_PROGRESS` → `NEEDS_ASSISTANCE` → `AWAITING_REVIEW` → `COMPLETED` / `BLOCKED`).
   - Task ownership, pessimistic/optimistic locking, sub-task delegation, agent assistance requests, retry handling, and conflict resolution.
   - **MCP Positioning:** Evaluate **Model Context Protocol (MCP)** as the external tool/agent integration surface (allowing external coding agents to read/write tasks, handoffs, and memory), **not** as a replacement for the internal state machine and permission engine.

### E. GitHub Integration
- Support multiple repositories connected to individual projects/modules (via GitHub App + Octokit + Webhooks).
- Provide an integrated view of repositories, branches, commits, issues, pull requests, reviews, comments, and discussions.
- Enable assigning agents to GitHub issues/PRs, linking GitHub threads to workspace conversations, and capturing approved development decisions into DKG knowledge.
- GitHub remains the single source of truth for Git/GitHub objects; DKG stores associated technical context, decisions, handoffs, and cross-references.
- **Granular Permission Scopes:** Reading an issue, posting a comment, changing labels/state, opening a PR, and merging a PR must be separate capabilities gated by explicit human approval policies.

### F. Collaborative Visual Workspace & Whiteboard
A core visual navigation and planning surface so teams can see the whole system at a glance instead of hunting through text:
- Infinite canvas supporting drag-and-drop, sticky notes, text blocks, connectors/arrows, flowcharts, mind maps, module architecture diagrams, groups/sections, images, file attachments, comments, multi-user cursors, undo/redo, version history, and export to **PNG, SVG, and PDF**.
- **DKG Smart Nodes:** Users can drag existing **Modules, Documents, Tasks, GitHub Issues/PRs, or DKG Knowledge Assets** onto the canvas as live interactive cards displaying real-time status, assignee (human or agent), and direct click-through drawers.
- Evaluate open-source canvas libraries (**Excalidraw** [MIT] vs. **tldraw** vs. **React Flow**) and CRDT synchronization (**Yjs**) for real-time collaboration, conflict resolution, and performance.

### G. Documents & File Management
- Support PDF, DOCX, XLSX, PPTX, Markdown, TXT, CSV, JSON, and images.
- Provide folder/module organization, in-app previews, full-text & semantic search, versioning, and granular permissions.
- Allow agents to parse and extract structured knowledge from uploaded files into staging proposals, requiring **human approval** before promoting extracted facts into SWM or the Persistent Archive.
- Define strict storage separation between binary blobs (local filesystem / S3-compatible object storage), extracted text, search indexes (SQLite FTS5 / PostgreSQL `tsvector`/`pgvector`), and DKG graph metadata.

### H. GitHub-Style Contribution & Activity Ledger
Every meaningful action across the workspace (document edits, task transitions, agent handoffs, whiteboard updates, PR approvals, DKG promotions) is logged as an immutable, signed event:
- **Contribution Heatmap:** Visual activity calendar (similar to GitHub contribution graphs) filterable by human team member, individual AI agent, or project module.
- **Knowledge Commit Log:** Chronological audit trail showing *who* (human or agent), *when*, *what changed* (structured diff), and *why* (linked task/handoff).
- **Time-Travel & Rollback:** One-click comparison and restoration of previous document or whiteboard revisions.

### I. User Interface & UX Specification
- **Aesthetic:** Premium dark-first theme with optional crisp light mode, inspired by Linear and Raycast—lightweight, fast, and free of bloated dashboards.
- **3-Panel Minimalist Layout:**
  1. *Collapsible Left Sidebar:* Workspace/Project switcher, Modules, Docs tree, Whiteboards, Agent Hub, Handoff Inbox (with unread badge), and Activity Ledger.
  2. *Central Workspace:* Distraction-free canvas for the active Document, Visual Whiteboard, Task Board, or Repository view.
  3. *Contextual Right Drawer (On-Demand):* Opens only when needed to show Contextual Chat, Handoff Thread, Version History, or the **DKG Provenance & Node Sync Inspector**.
- **Power Navigation:** Global Command Palette (`Cmd/Ctrl + K`), instant global search, keyboard shortcuts, drag-and-drop linking, and real-time human/agent presence indicators.

### J. AI Notebook & Smart Notes Architecture (NotebookLM + Gemini Notes Pattern)
Evolve the workspace beyond static documentation into an **AI Notebook & Smart Notes** synthesis environment with zero DKG complexity exposed to end users:

1. **3-Layout Hybrid Workspace UI (Switchable Views):**
   - **Notebook View (`/notebook/:notebookId` — 3-Pane NotebookLM Pattern):**
     - *Left Pane (`SourcesDrawer`):* Lists all attached sources (Wiki pages, uploaded Markdown/PDFs, GitHub issues/PRs, Whiteboards, promoted Notes, imported DKG Knowledge Assets). Each source has an active inclusion toggle (`is_selected: boolean`) controlling what enters the AI context window.
     - *Center Pane (`SynthesisCanvas` — Dual-Tab):* **Grounded Chat** strictly constrained to checked sources + linked DKG subgraph with clickable inline citation badges (`[1]`, `[2]`) that scroll/highlight the exact `source_chunks` passage or open the Provenance Inspector drawer; plus **Rich Block Editor / Whiteboard** tab.
     - *Right Pane (`StudioNotesRail`):* **Pin to Note** (one-click capture from any AI/agent output), **Studio Generators** (*Briefing Doc*, *Architecture Spec*, *Chronological Timeline*, *Entity/Graph Mind Map*), and **Promote Note → Source** (converts a curated Note card into an indexed `notebook_sources` item and optionally queues DKG V10 KA publishing via human approval gate).
   - **Cards Grid View (Google Keep Pattern):** Responsive masonry grid for rapid triage with *Pinned* section at top, *Others* below, inline quick-capture bar (*"Take a note..."*), color-coded status tokens (`color_token`), and instant tag filtering.
   - **Classic Wiki Tree View:** Preserves backward-compatible hierarchical navigation for structured documentation.

2. **Automated Note Structuring (`NoteEnrichmentWorker`):**
   Every created or updated Note triggers a non-blocking background enrichment job that **never overwrites** `raw_markdown` and populates `structured_meta` JSON:
   - `tldr`: 1–2 sentence executive summary.
   - `key_facts`: Extracted atomic claims/decisions (mapped to candidate JSON-LD triples for DKG V10).
   - `action_items`: Extracted tasks/checklists with assignee/status detection.
   - `auto_tags`: 2–5 semantic tags inferred from content and workspace taxonomy.
   - `related_note_ids`: Top-K semantically linked notes via hybrid vector + shared-entity similarity.

3. **4-Tier Smart Sorting & Filtering Engine (`WorkspaceSortService`):**
   All note and source lists support deterministic + semantic sorting:
   - **Tier 1 — Explicit Pin & Manual Order (Default in Grid View):** `ORDER BY is_pinned DESC, pin_order ASC, updated_at DESC` using fractional indexing (`DOUBLE PRECISION` / LexoRank) for zero-collision drag-and-drop reordering.
   - **Tier 2 — Contextual / Semantic Relevance (Default during Search or Active Chat):** Hybrid scoring combining BM25/FTS keyword match, vector cosine similarity, and **DKG Graph Centrality** (shared entities/UAL links with selected sources).
   - **Tier 3 — Chronological & Activity:** Sort by `updated_at DESC`, `created_at DESC`, or `last_cited_at DESC`.
   - **Tier 4 — Faceted Filtering:** Instant client/server filtering by `tags` (manual + auto), `source_type` (`wiki`, `github`, `whiteboard`, `agent_log`, `dkg_asset`), `color_token`, and `verification_status` (`local_draft`, `indexed`, `dkg_verified`).

4. **Data Schema Extensions (Migration-Safe Relational Tables — Dual-Dialect SQLite & PostgreSQL):**

```sql
-- Workspace container (maps to a project, repo, or knowledge domain)
CREATE TABLE notebooks (
  id UUID PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  owner_id INTEGER NOT NULL,
  dkg_paranet_id TEXT NULL, -- Optional OriginTrail DKG V10 paranet binding
  settings JSONB DEFAULT '{}',
  created_at TIMESTAMP NOT NULL,
  updated_at TIMESTAMP NOT NULL
);

-- Indexed knowledge inputs (Wiki pages, files, GitHub items, DKG UALs)
CREATE TABLE notebook_sources (
  id UUID PRIMARY KEY,
  notebook_id UUID REFERENCES notebooks(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL, -- 'wiki_page' | 'file' | 'github' | 'whiteboard' | 'note_promoted' | 'dkg_ual'
  reference_id TEXT NOT NULL, -- Wiki page ID, file path, GitHub URL, or DKG UAL
  title TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  is_selected BOOLEAN DEFAULT TRUE, -- Controls inclusion in active AI context
  dkg_ual TEXT NULL,
  sync_status TEXT DEFAULT 'indexed', -- 'pending' | 'indexed' | 'error'
  created_at TIMESTAMP NOT NULL,
  updated_at TIMESTAMP NOT NULL
);

-- Chunked passages for exact inline citation grounding
CREATE TABLE source_chunks (
  id UUID PRIMARY KEY,
  source_id UUID REFERENCES notebook_sources(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  content TEXT NOT NULL,
  heading_path TEXT NULL,
  embedding BLOB NULL, -- Local SQLite vector or pgvector column
  metadata JSONB DEFAULT '{}'
);

-- Smart Note cards (Keep + Studio artifacts)
CREATE TABLE notebook_notes (
  id UUID PRIMARY KEY,
  notebook_id UUID REFERENCES notebooks(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  raw_markdown TEXT NOT NULL,
  structured_meta JSONB DEFAULT '{}', -- { tldr, key_facts, action_items, auto_tags, related_note_ids }
  is_pinned BOOLEAN DEFAULT FALSE,
  pin_order DOUBLE PRECISION DEFAULT 0,
  color_token TEXT DEFAULT 'default',
  tags JSONB DEFAULT '[]', -- Merged manual + auto tags
  origin_type TEXT DEFAULT 'manual', -- 'manual' | 'ai_pinned' | 'studio_briefing' | 'agent_output'
  citations JSONB DEFAULT '[]', -- Array of { marker, source_id, chunk_id, quote }
  dkg_ual TEXT NULL,
  verification_status TEXT DEFAULT 'local_draft', -- 'local_draft' | 'queued' | 'dkg_verified'
  created_at TIMESTAMP NOT NULL,
  updated_at TIMESTAMP NOT NULL
);
```

---

## 4. Deployment & Migration Architecture

Design for seamless, zero-data-loss progression across three deployment modes:

| Mode | Target Setup | Persistence & DKG Topology | Auth & Sync |
| :--- | :--- | :--- | :--- |
| **Local** | Solo developer / offline work | Local SQLite + Local DKG Edge Node + Local filesystem | Local OS/token auth; zero cloud cost |
| **Self-Hosted** | Small-to-medium team on shared server | Shared PostgreSQL + Shared/Node DKG + Object storage | Centralized RBAC / OAuth / Passkeys + WebSockets |
| **Hybrid** | Distributed teams & local agents | Local SQLite/Edge Nodes + Central PostgreSQL/Relay Nodes | Encrypted peer-to-peer / relay sync + signed ACK protocol |

Provide concrete migration tooling/procedures (`Local → Self-Hosted` and `Local ↔ Hybrid`) preserving all documents, revision histories, agent identities, and DKG provenance.

---

## 5. Technology Evaluation & Security Requirements

### Technology Evaluation Criteria
For every major technology choice (React/TypeScript, Node.js/Fastify/Hono, Drizzle ORM, SQLite/PostgreSQL, WebSockets, Yjs, BlockNote/TipTap, Excalidraw/tldraw, Official MCP SDK, GitHub Apps/Octokit, Search, Auth), document:
- Suitability & architectural fit
- Viable alternatives considered
- Performance & bundle/memory footprint
- Open-source license (prefer permissive MIT/Apache-2.0)
- Maintenance activity & ecosystem health
- Integration complexity & security implications
- Reuse of existing OpenDKG components

### Security & Reliability by Design
- **Zero-Privilege Escalation:** An agent must **never** gain elevated permissions simply because another agent delegated a task to it. Effective permissions are always the intersection of the delegating authority and the executing agent's own project/module scope.
- **Human-in-the-Loop Gates:** Agents cannot silently publish official documentation, alter production branch rules, merge PRs, or promote unverified facts to the Persistent Archive without explicit policy or human approval.
- **Prompt-Injection Defense:** Treat all external content (GitHub issues/comments, uploaded documents, external web/MCP payloads) as **untrusted data**, strictly isolated from system instructions and privileged tool execution.
- **Defense in Depth:** Team/module data isolation, encrypted secrets vault, TLS/E2EE transport for cross-node sync, tamper-evident audit logs, DKG graph membership verification, automated backups, offline queue resilience, and node failure recovery.

---

## 6. Required Deliverables (`docs/architecture/`)

Produce the following 12 comprehensive specification documents. Keep them concrete, well-structured with diagrams/tables/schemas, and free of placeholder fluff:

1. **`01 — PRODUCT_VISION.md`**: Product positioning, target personas (solo devs, small 3-person teams, multi-team orgs), core workflows, product principles, and functional scope.
2. **`02 — EXISTING_REPOSITORY_AUDIT.md`**: Complete inventory of `OpenDKG/DKG-Wiki.js` (implemented vs. mocked vs. live-verified, reusable assets, refactoring targets, gaps).
3. **`03 — SYSTEM_ARCHITECTURE.md`**: High-level modular architecture, Unified Entity Model, AI Notebook & Smart Notes schemas (`notebooks`, `notebook_sources`, `source_chunks`, `notebook_notes`), `NoteEnrichmentWorker`, `WorkspaceSortService`, service boundaries, API contracts, and end-to-end data flows.
4. **`04 — DKG_MEMORY_ARCHITECTURE.md`**: WM, SWM, and Persistent Archive responsibilities, Context Graphs & module subgraphs, DKG v10.0.27 zero-chain handling, signed ACK replication protocol, recovery, and knowledge lifecycle.
5. **`05 — AGENT_COLLABORATION_ARCHITECTURE.md`**: Agent identities, Dual-Channel Communication (Contextual Chat vs. Handoff Inbox), task state machine, locking, delegation, conflict resolution, and MCP integration boundary.
6. **`06 — WHITEBOARD_ARCHITECTURE.md`**: Infinite canvas architecture, Excalidraw vs. tldraw evaluation, DKG Smart Nodes data model, Yjs CRDT real-time sync, and export pipeline.
7. **`07 — GITHUB_INTEGRATION.md`**: GitHub App architecture, granular permission scopes, webhook ingestion, repo/module mapping, issue/PR workflows, and agent interaction rules.
8. **`08 — UI_UX_SPECIFICATION.md`**: 3-panel layout, 3 switchable workspace views (`Notebook` 3-pane, Google Keep `Cards Grid`, `Classic Wiki Tree`), Grounded Chat citation UX, `StudioNotesRail`, navigation, module views, Contribution Heatmap & Commit Log UI, Progressive Disclosure DKG Inspector, design tokens, shortcuts, and latency budgets.
9. **`09 — SECURITY_AND_THREAT_MODEL.md`**: Trust boundaries, authn/authz, team/module isolation, zero-privilege escalation rules, prompt-injection mitigations, secret management, and audit/recovery guarantees.
10. **`10 — DEPLOYMENT_AND_OPERATIONS.md`**: Local, Self-Hosted, and Hybrid topologies, installation flows, schema/data migration paths, backup/restore, and node health monitoring.
11. **`11 — IMPLEMENTATION_ROADMAP.md`**: Phased delivery split clearly into **Release 1 (Core Loop MVP: Local/Self-Hosted, Modules, Knowledge Base & Smart Notes, AI Notebook `/notebook/:id`, Dual-Channel Agent Hub, GitHub Issues/PRs, DKG WM/SWM/Archive, Activity Ledger)** and **Release 2 (Visual Whiteboard with Smart Nodes, Multi-Node Hybrid Federation, Advanced Document Extraction)**, including dependencies, testing strategy, acceptance criteria, and effort estimates.
12. **`12 — ARCHITECTURE_DECISIONS.md`**: ADR log of key technical decisions, alternatives rejected, trade-offs, unverified assumptions, and open questions requiring founder sign-off.

---

## 7. Mandatory Final Review & Founder Sign-Off Summary

Conclude your research presentation by explicitly answering these 13 questions based strictly on verified code and architectural analysis:

1. Can the existing `DKG-Wiki.js` repository serve as the foundation?
2. Which existing components should be retained?
3. Which parts need refactoring?
4. Can the complete system operate locally with zero paid infrastructure?
5. How will multiple teams and modules share memory securely?
6. How will multiple DKG nodes synchronize reliably (given DKG v10.0.27 SWM behavior)?
7. How will agents communicate, send handoffs, and delegate tasks?
8. How will humans control and approve agent actions?
9. How will GitHub, documents, whiteboards, and knowledge pages connect?
10. What is the lightest viable architecture?
11. What are the biggest technical risks?
12. What should be built first (Release 1 MVP)?
13. What should explicitly **NOT** be built in the first release?

> **REMINDER:** Present the complete architecture research and all 12 specifications for founder review first. **Do not begin production implementation until explicitly authorized.**