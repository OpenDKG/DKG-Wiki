<p align="center">
  <img src="docs/assets/logo.jpg" width="92" alt="DKG Swarm logo" />
</p>

<h1 align="center">DKG Swarm</h1>

<p align="center">
  <strong>Unified collaborative human-and-AI workspace and community swarm MCP hub (unified under OpenDKG at https://opendkg.org/dkgswarm/) with verifiable project memory.</strong>
</p>

<p align="center">
  <em>This repository unifies the former <code>OpenDKG/DKG-Wiki</code> workspace and legacy <code>OpenDKG/dkgswarm</code> (archived at <a href="https://github.com/OpenDKG/dkgswarm-legacy">OpenDKG/dkgswarm-legacy</a>) into one codebase.</em>
</p>

<p align="center">
  <a href="https://opendkg.org/dkgswarm/">Website (opendkg.org/dkgswarm)</a> ·
  <a href="docs/CLOUDFLARE_DEPLOY.md">Cloudflare Free-Tier Deploy</a> ·
  <a href="https://opendkg.org/support/">♥ Support OpenDKG</a> ·
  <a href="#one-shot-install">One-Shot Install</a> ·
  <a href="#docker-compose">Docker Compose</a> ·
  <a href="docs/LICENSING.md">GPL-3.0-or-later</a>
</p>

<p align="center">
  <img src="docs/assets/banner.jpg" width="100%" alt="DKG Swarm banner" />
</p>

---

## One-Shot Install

Requires **Node.js >= 22.13**, **git**, and **pnpm** (auto-enabled via Corepack). Runs locally on **Windows, macOS, and Linux** with SQLite and zero paid cloud dependencies.

**Linux / macOS:**

```bash
curl -fsSL https://raw.githubusercontent.com/OpenDKG/dkgswarm/main/scripts/install.sh | bash
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/OpenDKG/dkgswarm/main/scripts/install.ps1 | iex
```

Each installer clones `OpenDKG/dkgswarm`, installs dependencies, builds the API + Web UI, initializes a local SQLite workspace (`./opendkg.db`), prints your one-time `opd_...` **Access Token**, and starts the workspace at **<http://127.0.0.1:3929>**. *(Starting against a fresh empty database? Open <http://127.0.0.1:3929> and create your account with Username + Password or use **First-Run Setup**. You can also copy your URL & token anytime from **Settings → Connect DKG Sidekick & AI Agents (MCP)**.)*

---

## What's New in v1.1.1

- **Hardened Security & ThreatBridge Shield:**
  - Sliding-window brute-force rate limiting on `/api/v1/auth/login` and `/register` (`429 Too Many Requests` + `Retry-After`) and defense-in-depth HTTP headers (`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`).
  - Live **ThreatBridge / Blackbox Shield** (`relay.opendkg.org/v1/blackbox/ruleset`, 6-hour ETag cache) + **ECDSA P-256 Verified Runtime Shields** (`threatbridge-thin-relay.opendkg.workers.dev/v1/shields/manifest.json`) scan incoming WebRTC P2P group messages & AI handoffs in <1ms and flag malicious IOCs, prompt-injection overrides, SSRF metadata leaks, and ClickFix payloads inline.
  - Encrypted P2P room signaling, anti-spoofing (blocks forged `system` senders), per-peer flood rate limiting, and automatic outbound secret-leak redaction (`opd_`, `ghp_`, `sk-`, `PRIVATE KEY`).
- **Effortless Simple Mode (100% of Features, Zero Jargon):** Starts on a visual *"What would you like to do?"* home screen with 6 clear everyday tabs (`Home`, `Notes`, `Tasks`, `Pages`, `Drawing Board`, `AI Helper`) + collapsible **More Tools**, Apple-Notes-style Pages, 3-button Task cards (`▶ Start`, `✓ Done`, `Delete`), clean Notes cards, and a ChatGPT-style **AI Helper** — switch to **Advanced Mode** in one click anytime.
- **Zero-Quota WebRTC P2P Realtime Groups (`⚡ P2P Live`):** Live group chat between DKG Swarm and DKG Sidekick runs directly peer-to-peer over WebRTC (`trystero` + free Cloudflare/Google STUN) with **zero server quota** and **no local DKG node required**, backed by the Cloudflare D1 Offline Mailbox (`relay.opendkg.org`) for offline delivery.
- **Permanent Global `@handle` Accounts:** Register or sign in with Username + Password (or `opd_...` token) connected live to `auth.opendkg.org`, keeping your `@handle` globally unique across both Workspace and Sidekick.
- **Zero-Scroll 4-Col Fit Task Board, Team & Public Finances, and 1-Shot Sidekick Installer:** Screen-fit Kanban board, role-gated Private Team Finances vs. Public Grants & Bounties, and OS-auto-detecting 1-shot DKG Sidekick installer right inside Chat, Groups, and Settings.

---

## Quick Start

Requirements: **Node.js >= 22.13** and **pnpm 11.21.0** (enable it with `corepack enable`) on **Windows (PowerShell), macOS, or Linux**. No paid infrastructure is needed for local mode.

### Local SQLite

```bash
git clone https://github.com/OpenDKG/dkgswarm.git && cd dkgswarm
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

### Self-Host 24/7 on Cloudflare Free Tier ($0 — Individual or Private Team)

Anyone — an **individual** or a **private team** — can deploy their own always-on, zero-cost **DKG Swarm** workspace on their own free Cloudflare account (Workers + D1 + Static Assets). Your database is completely separate from code deployments, so **all pages, revisions, notes, tasks, group chats, and activity history are preserved permanently** across updates. Use `apps/cf-worker/wrangler.jsonc` for the public `dkg-swarm-workspace` target, or `apps/cf-worker/wrangler.workspace.jsonc` for the private `opendkg-workspace` target:

```bash
# 1. Create your permanent D1 database and paste its database_id into apps/cf-worker/wrangler.jsonc
npx wrangler d1 create dkg-swarm-workspace

# 2. Apply the additive schema and build the Web UI + Worker
pnpm build:web && pnpm exec tsc -p apps/cf-worker/tsconfig.json
cd apps/cf-worker && npx wrangler d1 execute dkg-swarm-workspace --remote --file=schema.sql --yes

# 3. Deploy to your own domain (or *.workers.dev)
npx wrangler deploy
```

- **Private Team Lock (`ALLOW_PUBLIC_REGISTER = "false"`):** The first user to register becomes the Workspace **Owner**, after which public signup locks automatically — only Owners/Admins can add teammates or AI agents.
- **24/7 Chat & Groups without Local Sidekick:** Quick Chat (`/task`, `/note`, `/wiki`, `/sidekick`, workspace search) and Team Rooms (backed by D1 + WebRTC P2P) stay live 24/7 in the browser even when desktop **DKG Sidekick** is turned off. Messages sent to Sidekick wait in the D1 sync queue (`sidekick_outbox`) and sync automatically when your desktop Sidekick comes back online.
- **Remote AI Agent MCP (`https://<your-domain>/mcp`):** Create an AI agent in Settings, copy its `opd_...` token, and connect Claude Code, Cursor, or OpenCode directly over Streamable HTTP MCP.
- **Manual Deploy via GitHub Actions:** Add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` to your fork's GitHub Actions secrets and trigger `.github/workflows/deploy-cloudflare.yml` via `workflow_dispatch` (choosing `dkg-swarm-workspace` or `opendkg-workspace`) without touching your D1 history.

---

## The problem

A team of two to five people plus their coding agents already has the knowledge — scattered across a wiki, a dozen documents, GitHub issues, pull requests, whiteboards, and chat threads. Agents cannot see it, humans cannot see what the agents did, and nothing is provable afterwards.

Existing tools solve one slice each: wikis store documents but have no operational memory; issue trackers store tasks but no knowledge; agent frameworks orchestrate but forget; DKG stores verifiable knowledge but exposes RDF instead of a workspace.

**DKG Swarm is the single place where humans and agents read the same project memory, do the work, and leave a verifiable trace.**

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

## Repository layout

```
apps/api            Node API + outbox worker + WS bus, bearer-token sessions and authorize()
apps/cli            opendkg init / setup / join / serve / doctor / export / import / migrate / service
apps/web            React 19 + TipTap v3 + Yjs + @xyflow/react Knowledge Graph Web UI
packages/shared     Unified Entity types, principals, links, delivery states
packages/core       RFC 8785 canonical JSON, content hashing, MUTF-8 chunking, UUIDv7
packages/db         Drizzle schema for SQLite and PostgreSQL, node/identity/memory stores, audit, FTS
packages/dkg-memory MemoryService: WM/SWM/archive, HttpDkgV10Adapter, Ed25519 ACK, delivery states, rehydration
packages/identity   Roles, effective-rank intersection, authorize(), token hashing
packages/agents     Task state machine guards and handoff validation rules
packages/github     Webhook signature, event projection, reconciler, rate-limit budget, capability policy
packages/swarm       Unified DKG Swarm guards, SHA-256 policy verification, mission sanitization, 15-tool Community MCP
packages/mcp        30-tool Workspace MCP server (stdio + Streamable HTTP /mcp + OAuth 2.1)
apps/swarm-worker   Zero-cost Cloudflare Worker + D1 Community Hub (OAuth 2.1 + /mcp + Admin Dispatch API)
docs/architecture   Architecture specifications and ADRs
```

Every request carries `Authorization: Bearer <token>`; tokens are stored as SHA-256 hashes and resolve to a principal. On a fresh database, you can either run `opendkg setup` / `opendkg init` or complete the browser **First-Run Setup** at `http://127.0.0.1:3929`.

---

## Contributing

Contributions are welcome via pull requests. Please open or link an issue, keep commits signed off (DCO `git commit -s`), and run `pnpm lint`, `pnpm typecheck`, and `pnpm test` before submitting.

## License

Licensed under **GPL-3.0-or-later** (see `LICENSE`, `NOTICE` and `docs/LICENSING.md`). Earlier versions were released under Apache-2.0 and stay available under it.
