# DKG Swarm (formerly OpenDKG Workspace / DKG-Wiki) — DKG v10 Integration Design Brief

**Integration:** DKG Swarm (`OpenDKG/dkgswarm`, unified from `DKG-Wiki` and legacy `OpenDKG/dkgswarm-legacy`)
**Website:** [https://opendkg.org/dkgswarm/](https://opendkg.org/dkgswarm/)
**Maintainer:** [@a-51-50](https://github.com/a-51-50) (`51-50`) — committed to at least 6 months of active maintenance and cross-platform support across Linux, macOS, and Windows  
**License:** `GPL-3.0-or-later` ([`LICENSE`](LICENSE))  
**Requires DKG Node:** OriginTrail DKG Edge Node `>= 10.1.2` (`--role edge --store oxigraph`)  
**Memory Layers (Round 1 Scope):** Working Memory (`WM`) and Shared Working Memory (`SWM`)  
**Public Interfaces Used:** Local HTTP API (`http-api` over `127.0.0.1` or operator-configured DKG node URL)  

---

## 1. Problem & Target User

Small engineering teams and solo builders working alongside multiple AI coding agents (**Claude Code**, **Cursor**, **OpenCode**, **OpenClaw**, **Hermes**, and generic MCP clients) hit three recurring knowledge gaps:

1. **Fragmented project memory:** Wiki pages, quick notes, architecture diagrams, PDFs, GitHub discussions, and AI agent outputs live in separate silos. Agents start every session from scratch, and humans cannot easily review or audit what agents changed.
2. **Unsafe autonomous writes:** Giving AI agents direct write access to canonical team documentation without a human approval gate risks silent hallucinations and unattributed edits.
3. **Lack of verifiable provenance:** Traditional wikis and local Markdown folders store text without cryptographic provenance, signed acknowledgements, or structured graph linkages.

**DKG Swarm** (formerly OpenDKG Workspace / `DKG-Wiki`) solves this as a **local-first and Cloudflare-ready collaborative human-and-AI workspace + community swarm hub**: humans write and collaborate in a rich TipTap wiki, AI Notebook, and Yjs whiteboard; companion tools (**DKG Sidekick**) and coding agents (via the built-in **30-tool Workspace MCP server** and **15-tool Community Swarm MCP hub**) submit structured drafts and handoffs into **Working Memory (`WM`)** and **Shared Working Memory (`SWM`)**; and humans review diffs before promoting knowledge into canonical workspace pages and OriginTrail DKG v10 Context Graphs.

---

## 2. Architecture & DKG v10 Interface Discipline

OpenDKG Workspace communicates with OriginTrail DKG v10 **exclusively through public HTTP interfaces** (`HttpDkgV10Adapter` in `packages/dkg-memory/src/http-adapter.ts` and `GraphComputerClient` in `packages/dkg-memory/src/graph-computer.ts`):

- **Zero internal coupling:** Does not import `@origintrail-official/dkg-*` internals or modify DKG node source code.
- **Self-contained MCP servers:** `packages/mcp` exposes 30 workspace tools to coding agents over stdio and Streamable HTTP `/mcp`, talking strictly to the DKG Swarm API (`127.0.0.1:3929`), which in turn bridges to the local DKG v10 Edge Node over `http-api`. `packages/swarm` + `apps/swarm-worker` expose the 15-tool Community Swarm MCP hub (12 legacy `dkgswarm` tools + 3 mission tools). Neither requires `@origintrail-official/dkg-mcp` installed alongside it.
- **Dual storage & cross-platform:** Runs locally on **Windows, macOS, and Linux** with zero-config SQLite (`./opendkg.db`) via one-shot installers (`scripts/install.sh`, `scripts/install.ps1`) and browser **First-Run Setup**, or self-hosted for teams via Docker Compose (`PostgreSQL + pgvector` + optional `dkg-edge` profile).

```text
+-----------------------------------------------------------------------+
| Humans (Browser UI: TipTap Wiki, AI Notebook, Yjs Whiteboard, Graph)  |
| Companion: DKG Sidekick  |  Agents: Claude Code / Cursor / OpenCode   |
+---------------------+-----------------------------+-------------------+
                      | HTTP + WebSocket (:3929)    | stdio MCP (11 tools)
                      v                             v
+-----------------------------------------------------------------------+
| OpenDKG Workspace API & MemoryService (apps/api + packages/dkg-memory)|
|  - Fail-closed opd_ Bearer auth & RBAC                                |
|  - Human-in-the-loop proposal & handoff approval gate                 |
|  - Ed25519 signed ACK ledger & privacy redaction pipeline             |
+----------------------------------+------------------------------------+
                                   | Local HTTP API (v10-edge)
                                   v
+-----------------------------------------------------------------------+
| Local OriginTrail DKG v10.1.2+ Edge Node                              |
|  - Context Graph (WM -> SWM)                                          |
|  - Oxigraph Store + Knowledge Assets + Graph Computer Analytics       |
+-----------------------------------------------------------------------+
```

---

## 3. Memory Layers & DKG v10 Primitives Used

| DKG v10 Primitive / Layer | How OpenDKG Workspace Uses It | Endpoints / Operations |
| --- | --- | --- |
| `ContextGraph` | Workspace / module-scoped Context Graph (`opendkg-workspace-memory` or module slug, `accessPolicy: 1` private by default) | `GET /api/context-graph/exists`, `POST /api/context-graph/create` |
| `KnowledgeAsset` & `Assertion` | Deterministic MUTF-8 chunked RDF N-Quads serialized from workspace node revisions (`packages/dkg-memory/src/rdf.ts`) | `POST /api/knowledge-assets`, `POST .../wm/write`, `POST .../wm/finalize`, `GET .../wm/quads` |
| **Working Memory (`WM`)** | Private local drafts, AI Notebook synthesis, and agent scratchpads | `HttpDkgV10Adapter.putWorking`, `HttpDkgV10Adapter.fetch` |
| **Shared Working Memory (`SWM`)** | Human-approved team knowledge, agent handoffs, and Cross-Team Module Radar summaries shared into bound Context Graphs with Ed25519 delivery ACKs | `HttpDkgV10Adapter.shareToSwm` (`POST /api/knowledge-assets/{name}/swm/share`, `entities: "all", skipSeal: false`) |
| `Entity` & `Curator` | Unified entity envelope (`page`, `note`, `task`, `whiteboard`, `document`, `handoff`) with human curator approval before promotion | Provenance Inspector & interactive `@xyflow/react` Visual DKG Graph |

### Privacy-by-Default & Redaction Pipeline

Before any revision leaves the local process in `v10-edge` mode (`redactSensitiveContent` in `packages/dkg-memory/src/http-adapter.ts`):
- Windows (`C:\Users\<name>\...`) and Unix (`/Users/<name>/...`, `/home/<name>/...`) home paths are scrubbed to `<USER_HOME>`.
- `Bearer <token>`, `opd_*`, `sk-*`, `ghp_*`, `AIza*` credentials are scrubbed to `<REDACTED_TOKEN>`.
- PEM private key blocks (`-----BEGIN ...-----`) are scrubbed to `<REDACTED_PEM>`.
- **Round 1 Scope Guard:** `v10-edge` mode blocks on-chain Verifiable Memory (`vm/publish`) writes by default (`allowVmArchive: false`).

---

## 4. Promotion Path to Verifiable Memory & Context Oracles (Round 2)

In Round 1, OpenDKG Workspace operates strictly within **WM** and **SWM** (zero on-chain writes):

1. **Drafting & Investigation in WM:** Humans and MCP agents capture notes, documents, and AI Notebook findings in local Working Memory (`WM`), optionally fed from **DKG Sidekick** capture pills.
2. **Human-Gated Promotion to SWM:** Agents submit structured diff proposals or handoffs; a human curator reviews provenance, citations, and diffs in the Inbox before approving promotion into **Shared Working Memory (`SWM`)** with Ed25519 signed ACKs.
3. **Verifiable Memory & Context Oracles (Round 2):** Curated, multi-agent-verified canonical wiki pages, architectural decisions (ADRs), and module interface contracts graduate from SWM to on-chain **Verifiable Memory (`VM`)** via `vm/publish` with permanent UAL anchors (`kaUal`, `contentHash`, `merkleRoot`) so downstream Context Oracles and external agents can verify provenance without trusting a centralized wiki server.

---

## 5. Security Notes, Verification & Maintenance Commitment

- **Fail-closed authentication:** Every API request requires `Authorization: Bearer opd_...` (stored only as SHA-256 hash). First-run browser bootstrap (`POST /api/v1/bootstrap/init`) permanently locks with `409 Conflict` as soon as the first workspace exists.
- **No hidden egress or telemetry:** Local SQLite mode makes zero external network requests. Optional AI Notebook providers (BYOK/Ollama), GitHub App webhooks, and DKG V10 sync are strictly operator-configured and opt-in.
- **Automated CI verification:** GitHub Actions CI runs `pnpm lint`, `pnpm typecheck`, full SQLite & PostgreSQL unit/integration suites (including `packages/dkg-memory/test/http-adapter.test.ts` covering `v10-edge` WM/SWM routes, privacy redaction, and Round 1 VM guard), and Playwright Chromium E2E tests.
- **Maintenance Commitment:** Maintainer [@a-51-50](https://github.com/a-51-50) commits to maintaining compatibility with OriginTrail DKG v10 releases across Linux, macOS, and Windows for at least 6 months following registry acceptance.
