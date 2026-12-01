<p align="center">
  <img src="docs/assets/logo.jpg" width="92" alt="OpenDKG Workspace logo" />
</p>

<h1 align="center">OpenDKG Workspace (DKG-Wiki)</h1>

<p align="center">
  <strong>A lightweight, collaborative human-and-AI workspace where small teams and their agents share verifiable project memory.</strong>
</p>

<p align="center">
  <a href="https://opendkg.org/wiki/">Website (opendkg.org/wiki)</a> ·
  <a href="#one-shot-install">One-Shot Install</a> ·
  <a href="#docker-compose">Docker Compose</a> ·
  <a href="docs/LICENSING.md">GPL-3.0-or-later</a>
</p>

<p align="center">
  <img src="docs/assets/banner.jpg" width="100%" alt="OpenDKG Workspace banner" />
</p>

---

## One-Shot Install

Requires **Node.js >= 22.13**, **git**, and **pnpm** (auto-enabled via Corepack). Runs locally on **Windows, macOS, and Linux** with SQLite and zero paid cloud dependencies.

**Linux / macOS:**

```bash
curl -fsSL https://raw.githubusercontent.com/OpenDKG/DKG-Wiki/main/scripts/install.sh | bash
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/OpenDKG/DKG-Wiki/main/scripts/install.ps1 | iex
```

Each installer clones `OpenDKG/DKG-Wiki`, installs dependencies, builds the API + Web UI, initializes a local SQLite workspace (`./opendkg.db`), prints your one-time `opd_...` **Access Token**, and starts the workspace at **<http://127.0.0.1:3929>**. *(Prefer inspecting commands first? See [Quick Start](#quick-start) or [Docker Compose](#docker-compose) below.)*

> This is a **new product**. The repository previously shipped `wikijs-dkg`, a Wiki.js ↔ OriginTrail DKG bridge. That bridge has been **removed** — it is not the product and will not be implemented. Its code and history remain in git for reference only. The workspace is specified in `docs/architecture/` and implemented in `apps/` and `packages/`; the phase status is below.

---

## Status

| Phase | What it delivers | State |
| --- | --- | --- |
| **Wave 1 — Repository audit** | `02-EXISTING_REPOSITORY_AUDIT.md` | Merged & Closed ([#29](https://github.com/OpenDKG/DKG-Wiki/issues/29)) |
| **Wave 2 — Core protocols & data contracts** | Architecture specs `03`, `04`, `05`, `09` | Merged & Closed ([#30](https://github.com/OpenDKG/DKG-Wiki/issues/30)–[#33](https://github.com/OpenDKG/DKG-Wiki/issues/33)) |
| **Wave 3 — Experience, integrations & roadmap** | Specs `01`, `06`, `07`, `08`, `10`, `11`, `12` | Merged & Closed ([#34](https://github.com/OpenDKG/DKG-Wiki/issues/34)–[#37](https://github.com/OpenDKG/DKG-Wiki/issues/37)) |
| **Founder sign-off gate** | 13 architecture answers, authorization recorded `2026-11-24` (`docs/architecture/00-FOUNDER-SIGN-OFF.md`) | Approved & Closed ([#38](https://github.com/OpenDKG/DKG-Wiki/issues/38)) |
| **Repository foundation** | `pnpm` workspace, entity model, core primitives, dual-dialect SQLite/PostgreSQL stores, audit chain, outbox worker, keyword search, node API | Merged & Closed ([#39](https://github.com/OpenDKG/DKG-Wiki/issues/39)) |
| **Memory engine** | `packages/dkg-memory`: WM/SWM/archive, `HttpDkgV10Adapter`, signed Ed25519 ACK, delivery states, rehydration, `pnpm smoke:dkg` runner | Implemented & mock-verified; live `DKG_URL` smoke runner ready ([#40](https://github.com/OpenDKG/DKG-Wiki/issues/40)) |
| **Identity & authorization** | Bearer sessions, roles, module-scoped grants, `authorize()`, workspaces/projects/modules, members, invitations, Cross-Team Module Radar | Merged & Closed ([#41](https://github.com/OpenDKG/DKG-Wiki/issues/41), [#106](https://github.com/OpenDKG/DKG-Wiki/issues/106)) |
| **Knowledge base & Smart Notes** | TipTap block Markdown editor, slash commands, `[[entity]]` backlinks & key rename sync, inline annotations, human-gated proposals, Pinned/Others drag-reorder, `NoteEnrichmentWorker`, 4-tier sort | Merged & CI-verified (SQLite + PostgreSQL) ([#42](https://github.com/OpenDKG/DKG-Wiki/issues/42), [#108](https://github.com/OpenDKG/DKG-Wiki/issues/108), [#110](https://github.com/OpenDKG/DKG-Wiki/issues/110)) |
| **AI Notebook, LLM providers & ToS guardrails** | `/notebook/:id` three-pane SourcesDrawer, chunked citations (`[1]`), grounded chat, Studio generators, pluggable Ollama/OpenAI/Anthropic/Gemini providers, `llm_egress_policy`, encrypted BYOK | Merged & Closed ([#51](https://github.com/OpenDKG/DKG-Wiki/issues/51), [#107](https://github.com/OpenDKG/DKG-Wiki/issues/107), [#122](https://github.com/OpenDKG/DKG-Wiki/issues/122)) |
| **Agent hub** | Agent registry + live heartbeat/presence, node-bound WS chat, handoff inbox with guaranteed SWM promotion, task state machine, leases, subtask delegation, 11 MCP tools | Merged & CI-verified (SQLite + PostgreSQL) ([#43](https://github.com/OpenDKG/DKG-Wiki/issues/43)) |
| **GitHub integration** | Multi-repo mapping, HMAC webhooks, reconciler + ETag 304 cache + rate-limit budget, untrusted details envelope, agent assignment, decision capture, capability policy | Implemented & mock-verified ([#44](https://github.com/OpenDKG/DKG-Wiki/issues/44)) |
| **Activity ledger** | Signed event chain + verify endpoint/UI, principal/module heatmap, structured diffs, single-node & grouped rollback (`node.reverted`) | Merged & CI-verified (SQLite + PostgreSQL) ([#45](https://github.com/OpenDKG/DKG-Wiki/issues/45)) |
| **Dark-first 3-panel Web UI & Visual DKG Graph** | React 19 UI (`Cmd/Ctrl+K`, Wiki, Notes, Notebook, Board, Inbox, GitHub, Ledger, Settings), provenance inspector, interactive `@xyflow/react` Knowledge Graph & live WS sync telemetry | Merged & Closed ([#46](https://github.com/OpenDKG/DKG-Wiki/issues/46), [#111](https://github.com/OpenDKG/DKG-Wiki/issues/111), [#112](https://github.com/OpenDKG/DKG-Wiki/issues/112)) |
| **Packaging, CLI & E2E** | `opendkg init / setup / join / serve / doctor / export / import / migrate / service`, Dockerfile + Compose, `pnpm drill:restore`, Playwright E2E CI | Merged & CI-verified (SQLite + PostgreSQL + Playwright Chromium) ([#47](https://github.com/OpenDKG/DKG-Wiki/issues/47), [#137](https://github.com/OpenDKG/DKG-Wiki/pull/137)) |
| **Release 2 — Whiteboard, federation, rich docs** | Yjs infinite whiteboard, Smart Cards & PNG/SVG/PDF export ([#48](https://github.com/OpenDKG/DKG-Wiki/issues/48), [#108](https://github.com/OpenDKG/DKG-Wiki/issues/108)), hardened hybrid P2P/relay federation ([#49](https://github.com/OpenDKG/DKG-Wiki/issues/49), [#105](https://github.com/OpenDKG/DKG-Wiki/issues/105)), PDF/Office extractors & `pgvector` ([#50](https://github.com/OpenDKG/DKG-Wiki/issues/50), [#109](https://github.com/OpenDKG/DKG-Wiki/issues/109)) | Merged & Closed ([#48](https://github.com/OpenDKG/DKG-Wiki/issues/48)–[#50](https://github.com/OpenDKG/DKG-Wiki/issues/50), [#105](https://github.com/OpenDKG/DKG-Wiki/issues/105), [#109](https://github.com/OpenDKG/DKG-Wiki/issues/109)) |

The gate is deliberate: schemas, memory contracts and permission boundaries are specified and reviewed before any production code is written.

---

## Quick Start

Requirements: **Node.js >= 22.13** and **pnpm 11.21.0** (enable it with `corepack enable`) on **Windows (PowerShell), macOS, or Linux**. No paid infrastructure is needed for local mode.

### Local SQLite

```bash
git clone https://github.com/OpenDKG/DKG-Wiki.git && cd DKG-Wiki
corepack enable
pnpm install
pnpm build
pnpm exec tsx apps/cli/src/main.ts setup --workspace "My team" --slug my-team --admin "Your Name" --project "Core" --module "Workspace"
pnpm exec tsx apps/cli/src/main.ts serve
```

1. `init` creates the SQLite database (`./opendkg.db` by default), the first workspace and an admin principal, then prints a JSON result. Copy the `token` value: it is the one-time bearer token and only its hash is stored.
2. `serve` starts the API and the built Web UI on <http://127.0.0.1:3929>.
3. Open that URL, paste the token into the **Access Token** field of the sign-in screen, and continue into the workspace.

Pass `--database` (or `DATABASE_URL`) to `init` and `serve` to use another SQLite file or a `postgres://` URL. `init` refuses to run against an already-initialised database; use `pnpm exec tsx apps/cli/src/main.ts doctor` to inspect it instead.

For UI development, run `pnpm dev:api` and `pnpm dev:web` in two terminals; Vite serves <http://127.0.0.1:5173> and proxies `/api`, `/healthz` and `/readyz` to the API on port 3929.

### Docker Compose

```bash
POSTGRES_PASSWORD=change-me docker compose up -d postgres
docker compose run --rm api tsx apps/cli/src/main.ts init
docker compose up -d
```

The `run` step prints the same one-time token; copy it before the container is removed. The stack then serves the API and Web UI on <http://127.0.0.1:3929>. Set `DKG_URL`/`DKG_API_KEY` in the environment only when you want shared DKG memory; local mode runs with SQLite/PostgreSQL alone. The optional `dkg-edge` service starts with `docker compose --profile dkg up -d`.

---

## The problem

A team of two to five people plus their coding agents already has the knowledge — scattered across a wiki, a dozen documents, GitHub issues, pull requests, whiteboards, and chat threads. Agents cannot see it, humans cannot see what the agents did, and nothing is provable afterwards.

Existing tools solve one slice each: wikis store documents but have no operational memory; issue trackers store tasks but no knowledge; agent frameworks orchestrate but forget; DKG stores verifiable knowledge but exposes RDF instead of a workspace.

**OpenDKG Workspace is the single place where humans and agents read the same project memory, do the work, and leave a verifiable trace.**

---

## The core loop

```mermaid
flowchart LR
  A["Idea or GitHub issue"] --> B["Agent reads module context from SWM"]
  B --> C["Multi-agent investigation and delegation"]
  C --> D["Structured handoff in the inbox"]
  D --> E["One-click human review and approval"]
  E --> F["Promoted to persistent archive and ledger"]
```

Everything else in the product exists to make that loop fast, safe and auditable.

---

## Principles

1. **Invisible DKG.** Daily use looks like Linear or Notion: pages, cards, tasks, boards. No RDF, UAL or Web3 vocabulary. A power user can open a **Provenance & Node Sync Inspector** on demand to see UALs, signatures, peer acknowledgements and SWM TTL state.
2. **One entity model.** A page, a note, a task, a whiteboard card, a GitHub issue, an uploaded file and a handoff are all *nodes* with the same envelope (`id`, `workspace_id`, `project_id`, `module_id`, `type`, `status`, `dkg_ref`). Anything can link to anything and be dragged onto a canvas.
3. **Deterministic memory tiers.** Working Memory (private drafts), Shared Working Memory (team state, TTL-bounded) and a Persistent Archive (durable, full history). The archive is **relational storage plus DKG provenance**, never SWM TTL alone.
4. **Humans hold the gate.** Agents propose; humans approve. No silent publishing, no branch-rule changes, no PR merges, no promotion to the archive without an explicit policy or a human click.
5. **Zero-privilege escalation.** A delegated task never widens permissions. Effective rights are always the intersection of the delegating principal and the executing agent.
6. **Embed and extend.** Block editor, canvas, CRDT sync, ORM, MCP and GitHub access come from maintained open source (MIT/Apache-2.0), not from bespoke engines.

---

## What the workspace contains

| # | Subsystem | Scope | Release |
| --- | --- | --- | --- |
| 1 | **Workspaces, teams & modules** | Multi-workspace / project / module hierarchy, RBAC, team invitations, human and agent identities, Cross-Team Module Radar (SWM module summaries that trigger downstream reminders when an interface changes) | R1 |
| 2 | **Dual-layer DKG memory** | One `MemoryService` over WM, SWM and the Persistent Archive; signed ACK replication with explicit delivery states (`LOCAL_ONLY` → `QUEUED_FOR_PEER` → `DELIVERED_ACKED` → `FAILED_RETRY`); encrypted transport, offline queue, deterministic re-publish | R1 (hybrid sync R2) |
| 3 | **Knowledge base** | Block-based editing, page tree, backlinks, inline comments, agent **diff proposals** with accept / reject / request-revision, human approval before anything enters the archive | R1 |
| 4 | **AI Notebook & Smart Notes** | `/notebook/:id` three-pane NotebookLM pattern: selected sources on the left, grounded chat with `[1]`-style chunk citations plus a block editor in the centre, Studio generators (briefing, spec, timeline, mind map) and *promote note to source* on the right; Keep-style card grid; classic wiki tree; background note enrichment; four-tier sorting (pin/fractional order → relevance → recency → facets) | R1 |
| 5 | **Agent hub** | Agent registry, capability tags and memory scopes; **two channels**: contextual chat bound to a task, page or PR (WM), and a structured handoff/reminder inbox (SWM); task state machine, ownership locks, sub-delegation, assistance requests, conflict resolution | R1 |
| 6 | **GitHub integration** | Multi-repo GitHub App, webhooks, issues/PRs/reviews/commits in one view, links between GitHub threads and workspace conversations, granular scopes (`read_issue`, `post_comment`, `modify_labels_state`, `open_pr`, `merge_pr`) each gated by policy | R1 |
| 7 | **Contribution ledger** | Immutable signed event log, contribution heatmap per human, agent or module, knowledge commit log (*who / when / diff / why*), one-click rollback of pages and boards | R1 |
| 8 | **Interface** | Dark-first three-panel layout, collapsible sidebar, distraction-free centre, on-demand right drawer (chat, handoff thread, history, provenance), `Cmd/Ctrl+K` palette, presence | R1 |
| 9 | **Whiteboard** | Infinite canvas, sticky notes, connectors, mind maps, module diagrams, multi-user cursors, undo/redo, version history, PNG/SVG/PDF export, **DKG Smart Nodes** (live module, document, task, issue and knowledge-asset cards) | R2 |
| 10 | **Documents** | PDF, DOCX, XLSX, PPTX, Markdown, CSV, JSON and images; previews, full-text and semantic search, versioning, permissions; agent extraction into staging proposals that a human approves | R2 |

---

## Architecture

```mermaid
flowchart TB
  UI["React web app<br/>notebook + cards + wiki tree + board + whiteboard"]
  API["API and realtime layer<br/>Fastify or Hono + Zod + WebSockets"]
  SVC["Domain services<br/>entity, memory, agents, approvals, GitHub, ledger"]
  MEM["MemoryService<br/>WM / SWM / Archive + signed ACK"]
  DB[("SQLite (local)<br/>PostgreSQL (self-hosted)<br/>FTS5 · tsvector · pgvector")]
  DKG["OriginTrail DKG V10 Edge Node<br/>context graphs, provenance"]
  GH["GitHub App<br/>webhooks + Octokit"]
  MCP["MCP surface<br/>external agent access"]

  UI --> API --> SVC
  SVC --> MEM
  SVC --> GH
  SVC --> DB
  MEM --> DKG
  MEM --> DB
  SVC --> MCP
```

**Hard constraints:**

- The Persistent Archive survives SWM expiry and node loss: relational store is the operational index and history, DKG supplies signing, provenance and verified sharing.
- On zero-chain graphs, a successful `swm/share` does **not** imply peer delivery. Delivery is only trusted after a signed acknowledgement.
- MCP is the external integration surface. It is never the internal state machine or permission engine.

---

## Target repository layout

```
opendkg-workspace/
  apps/
    api/          HTTP + WebSocket API, auth, policy evaluation
    web/          React UI: notebook, cards, wiki tree, board, whiteboard
    cli/          opendkg init / setup / serve / join / doctor / export / import / migrate / service
  packages/
    shared/       Unified Entity types, Zod contracts, error model
    core/         canonical JCS, chunking, revision envelopes, logging
    db/           Drizzle schemas, migrations, search indexes (dual dialect)
    dkg-memory/   WM/SWM/Archive, signed ACK replication, recovery
    mcp/          MCP tools for external agents
    bridge/       legacy Wiki.js connector (isolated, optional)
  docs/
    architecture/ 01–12 specifications
    protocols/    sync, recovery, authorization
    adr/          decision log
    legacy/       superseded bridge documentation
```

Local mode must run with **zero paid infrastructure**: local SQLite, local DKG Edge Node, local filesystem.

---

## Stack

| Layer | Choice | Why |
| --- | --- | --- |
| Language | TypeScript `strict`, Node ≥ 22.13 | One language across UI, API, DB, MCP and DKG adapters |
| Monorepo | pnpm workspaces | Shared types without publishing packages |
| API | Fastify or Hono (decided in ADR), Zod, WebSockets | Schema-validated APIs, low-latency chat and presence |
| Data | Drizzle ORM, SQLite + FTS5 (local), PostgreSQL + `tsvector`/`pgvector` (self-hosted) | Same schema on both deployments; hybrid search |
| Memory | OriginTrail DKG V10, RFC 8785 JCS, signed ACK | Verifiable provenance without mandatory on-chain fees |
| Agents | `@modelcontextprotocol/sdk` | Standard surface for external coding agents |
| UI | React 19, Vite, Tailwind, Radix/shadcn | Fast, dark-first, three-panel workspace |
| Editing | BlockNote or TipTap (R1), Excalidraw or tldraw + Yjs (R2) | Mature open-source editors and CRDT sync |
| GitHub | `@octokit/app`, `@octokit/webhooks` | Installation auth, HMAC-verified webhooks |
| Testing | Vitest, Playwright | Unit, contract, dual-dialect DB and end-to-end core-loop checks |

Every choice is recorded with alternatives and trade-offs in `12-ARCHITECTURE_DECISIONS.md`.

---

## Deployment

| Mode | Setup | Persistence | Identity |
| --- | --- | --- | --- |
| **Local** | One developer, offline-first | Local SQLite + local DKG Edge Node + local files | OS/token auth, no cloud cost |
| **Self-hosted** | Small team on a shared server | PostgreSQL + DKG node + object storage | RBAC, passkeys/OAuth, WebSockets |
| **Hybrid** (R2) | Distributed team and local agents | Local SQLite/edge nodes + central Postgres/relay | Encrypted peer sync, signed ACK, migration CLI |

Migration Local → Self-hosted → Hybrid must preserve documents, revision history, agent identities and provenance. Tooling is specified in `10-DEPLOYMENT_AND_OPERATIONS.md`.

---

## Build order

Work follows the issue order; each wave must land before the next starts.

1. **Wave 1 — audit.** Inventory the existing repository, separate live-verified code from mocked tests, and list what is kept, refactored or deleted. `02-EXISTING_REPOSITORY_AUDIT.md`.
2. **Wave 2 — contracts.** Unified entity model and package boundaries (`03`), memory engine and ACK protocol (`04`), agent collaboration and task lifecycle (`05`), security and threat model (`09`).
3. **Wave 3 — experience.** Product vision (`01`), whiteboard (`06`), GitHub (`07`), UI/UX (`08`), deployment (`10`), roadmap (`11`), ADR log (`12`).
4. **Gate.** The 13 founder questions answered from evidence, then explicit authorization ([#38](https://github.com/OpenDKG/DKG-Wiki/issues/38)).
5. **Release 1.** Monorepo and data layer, memory engine, teams and modules, knowledge base and notebook, agent hub, GitHub, ledger, UI, packaging.
6. **Release 2.** Whiteboard, hybrid federation, document pipeline.

The twelve specifications will live in `docs/architecture/`:

`01-PRODUCT_VISION` · `02-EXISTING_REPOSITORY_AUDIT` · `03-SYSTEM_ARCHITECTURE` · `04-DKG_MEMORY_ARCHITECTURE` · `05-AGENT_COLLABORATION_ARCHITECTURE` · `06-WHITEBOARD_ARCHITECTURE` · `07-GITHUB_INTEGRATION` · `08-UI_UX_SPECIFICATION` · `09-SECURITY_AND_THREAT_MODEL` · `10-DEPLOYMENT_AND_OPERATIONS` · `11-IMPLEMENTATION_ROADMAP` · `12-ARCHITECTURE_DECISIONS`

---

## Repository state

The `wikijs-dkg` v0.1.0 bridge (44 source files, 68 test files, 15 ADRs and all bridge documentation) was deleted because it belongs to the previous product and will not be carried into this one.

Nothing is lost: the full history is in git (`08425b9` and earlier), including the DKG V10 `10.0.27` and Wiki.js `3.5.0` wire fixtures, the canonical JSON and revision-envelope code, and the SQLite outbox. Treat it as reference, not as a dependency.

The tree is now being rebuilt from the specifications:

```
apps/api            Node API + outbox worker + WS bus, bearer-token sessions and authorize()
apps/cli            opendkg init / setup / join / serve / doctor / export / import / migrate / service
packages/shared     Unified Entity types, principals, links, delivery states
packages/core       RFC 8785 canonical JSON, content hashing, MUTF-8 chunking, UUIDv7
packages/db         Drizzle schema for SQLite and PostgreSQL, node/identity/memory stores, audit, FTS
packages/dkg-memory MemoryService: WM/SWM/archive, HttpDkgV10Adapter, Ed25519 ACK, delivery states, rehydration
packages/identity   Roles, effective-rank intersection, authorize(), token hashing
packages/agents     Task state machine guards and handoff validation rules
packages/github     Webhook signature, event projection, reconciler, rate-limit budget, capability policy
packages/mcp        MCP server and HTTP client for external coding agents
docs/architecture   00-12 specifications, including the founder sign-off
```

Every request carries `Authorization: Bearer <token>`; tokens are stored as SHA-256 hashes and resolve to a principal. `opendkg init` creates the first workspace and prints the only plaintext copy of the first token; see [Quick Start](#quick-start).

---

## Contributing

Read the wave you are working in before opening a pull request. A change that adds code outside the approved wave is rejected regardless of quality.

- One issue per pull request, linked by number.
- Status words: `Idea`, `Proposed`, `Approved`, `In progress`, `In review`, `Merged`, `Verified`, `Deferred`, `Superseded`. *Merged* is not *runtime verified*.
- Cite the source for factual claims about upstream behavior. Mark unknowns as **TBD with an owner**.
- Do not describe a mocked test as production-ready.

## License

Licensed under **GPL-3.0-or-later** (see `LICENSE`, `NOTICE` and `docs/LICENSING.md`). Earlier versions were released under Apache-2.0 and stay available under it.
