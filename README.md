# wikijs-dkg

**One wiki for your team. Shared intelligence for your agents. Powered by your own
DKG Nodes.**

`wikijs-dkg` connects a **Wiki.js 3.x** wiki to an **OriginTrail DKG V10** node. The
wiki stays the place humans write. The Context Graph becomes the durable, queryable
memory that agents read and contribute to — without a second copy of the wiki, a
hosted service, or a vendor account.

Status labels used in this repository:

| Label | Meaning |
| --- | --- |
| **Implemented** | Code exists in `src/` and is exercised by tests |
| **Tested with mocks** | Proven against the recorded fixtures and fake Wiki.js/DKG, not a live pair |
| **Verified against live upstream** | Observed on the pinned upstream revisions, with evidence in `docs/research/` |
| **Proposed** | Designed and scheduled, not built |
| **Deferred** | Deliberately out of the current milestone |
| **Blocked** | Depends on an upstream behaviour that is unverified or unavailable |

## Three modes

| Mode | Name | What it means | Status |
| --- | --- | --- | --- |
| **A** | **Shared Wiki** (default) | One authoritative Wiki.js + Postgres, one bridge, one DKG node. Humans edit the wiki; the bridge exports accepted pages into the team's Context Graph for agents to read. Agents contribute back as proposals only. | **Implemented**, **tested with mocks** (mode switch + export); bridge agent surface **Implemented**, **tested with mocks** |
| **B** | **Protected Shared Wiki** | Mode A plus backup and verified restore of Postgres, Wiki.js config, assets and bridge SQLite. | `backup create|verify` + runbook **Implemented**, **tested with mocks**; live restore drill **Proposed** |
| **C** | **Federated Wiki** | Several independent Wiki.js installations replicate revisions through one graph, with a revision DAG, divergence and merges. Existing code and tests are preserved here. | **Implemented**, **tested with mocks**; optional and **deferred** |
| **H** | **Collaborative DKG Workspace** | `mode: collaborative` + `inbound.mode: dkg-mount` (ADR-0015): mounts Context Graphs & Subgraphs under `/dkg/<graphSlug>/` for bidirectional WM drafts, SWM plans/handoffs/boards, non-expiring SWM archival, active-only re-hydration, and turn-key `setup` / `join` onboarding. | **Implemented**, **tested with mocks** (live multi-node pilot **Proposed**) |

Mode C is not deleted. It is isolated behind `mode: federated` and kept as a
regression suite, because the revision DAG, verification and loop prevention are
useful the day two teams actually want to share one graph. Default deployments never
run it.

## Status

- **P0–P4 federation path**: config validation, JCS revision envelopes and chunking,
  SQLite store and outbox, RDF quad builder with oversized-KA splitting, typed
  Wiki.js/DKG clients, webhook ingest, outbound capture, inbound verification and
  apply, echo suppression, revision DAG decisions, and body-free ACK/inventory
  coordination over `/api/chat`. **Implemented** and **tested with mocks** (300+
  tests over recorded `3.5.0` / `v10.0.27` fixtures, including the Mode A
  isolation, proposal-routing, MCP, service-runtime and backup suites).
- **Bridge MCP surface (B3/C)**: twelve loopback-only tools over stdio or
  `127.0.0.1`/`::1` HTTP, every result framed as untrusted data and every call
  gated by current DKG membership. Read tools use the named accepted head,
  chunk-verified `fidelity`, verified-revision search, proposals, proposal status,
  delegated-prefix drafts, bridge-owned `wjd:Note` KAs and recovery requests.
  Approval webhooks are unverified claims: the bridge records
  `approval-claimed`/`rejection-claimed` and never infers a verified approval or a
  `resultingRevisionId` from matching content or timing. **Implemented** and
  **tested with mocks**, including membership revocation/outage, the loopback/proxy
  refusal, refusal rules 3–6, 8, 12 and 16, and the propose → claim → capture trace.
- **Service runtime & Docker packaging (Milestone D)**: `serve` runs one loopback-only
  Mode A process with serialized polling, bounded/coalesced webhook triggers,
  content-free `/healthz`, `/readyz` and `/status`, and idempotent shutdown. Multi-stage
  `Dockerfile`, `docker-compose.yml` (bridge-only default), optional
  `docker-compose.new-wiki.yml`, and `.env.example` are **Implemented** and
  **Verified against live upstream** on a disposable single-node stack
  (`ghcr.io/requarks/wiki:3.5.0`, `postgres:18-alpine`, `poc/dkg:10.0.27`: `doctor`,
  `sync --dry-run`, live `serve` revision + head KA export to SWM, idempotent re-poll,
  and graceful `SIGTERM` exit `0`); multi-node pilot delivery remains **Proposed**.
- **Mode B backup & verify (Milestone E1/E4)**: `backup create|verify` snapshots bridge
  SQLite via `VACUUM INTO`, checksums optional Postgres/config/asset artefacts into
  `manifest.json`, and verifies digests + SQLite integrity without touching DKG.
  **Implemented**, **tested with mocks**, and smoke-verified against a live
  `pg_dump -Fc` + container SQLite snapshot; full clean-host PostgreSQL + Wiki.js
  restore drill remains **Proposed**.
- **P5–P7**: Mode C rehydration, hardening and the 3-node pilot are **Proposed**.
- **Mode A isolation**: `mode: shared` is the default and
  `inbound.mode: proposals-only` is enforced — a verified remote revision is retained
  and reported as `SHARED_MODE_PROPOSAL_REQUIRED`, never written to a page. The
  configuration, guard and CLI surface are **Implemented** and **tested with mocks**;
  a non-federated mode (`shared` or `protected`) with `inbound.mode:
  federated-apply` is refused at startup.
- **Pending for Mode A**: inbound proposal routing into Wiki.js suggestions is
  **Implemented** and **tested with mocks**; native `/_mcp` remains the documented
  Pathway A. Multi-node pilot rollout and clean-host restore drill remain **Proposed**.
- **Live upstream evidence**: Wiki.js `3.5.0` (63/63 PoC checks) and DKG `v10.0.27`
  (zero-chain SWM findings) are **Verified against live upstream** and preserved
  unchanged in `docs/research/FEASIBILITY_REPORT.md`.

See `ROADMAP.md` for Milestones A–G and `docs/BACKLOG.md` for the item-level plan.

## Pinned baselines

| Upstream | Verified revision | Supported |
| --- | --- | --- |
| Wiki.js | `3.5.0` = `860f83ac861fc14db3778e404dd6eafefeb4c502` | `>=3.2.0` (read), `>=3.5.0` (suggestions, apply) |
| OriginTrail DKG | `v10.0.27` = `c97d978f0b70d7c6a3fe7b9cbf0f8afc106a7ca6` | `>=10.0.23` |
| dkg-integrations | `main` = `d4e575a2e5d5861d319beb03811dd726249bd9fe` | reference only; `service` of the docker/binary kind is not automated at that pin |

Wiki.js 2.x (`v2.5.315`), GraphQL, and the retired DKG `/api/assertion/*` surface
are unsupported. Evidence and verification method: `docs/research/UPSTREAM_RESEARCH.md`.

## Shape of Mode A

```
 humans ──▶ Wiki.js 3.x (authoritative) ──webhook (hint)──▶ bridge
                 ▲   │                                      │
                 │   └── REST re-read + hash verify ◀────────┘
                 │                                          │
     suggestions │                              revision KA (SWM, local)
     (never a    │                                          │
      PATCH)     │                                          ▼
                 └────────────── DKG node ── Shared Context Graph
                                                  ▲
                                                  │ read / query
                                    coworker DKG nodes & agents
```

- **Wiki.js is authoritative for accepted text.** The bridge never `PATCH`es a page
  in shared mode. A proposal from an agent or a peer becomes a Wiki.js edit
  suggestion; a human approves it.
- **The graph is the agent-facing memory.** Accepted pages become immutable,
  content-addressed revisions in SWM, queryable by agents with graph membership.
- **Local share is not remote delivery.** On a zero-chain graph a `swm/share` can
  succeed locally while peers read nothing (`FEASIBILITY_REPORT.md` §3.1, §3.2). The
  bridge tracks `local-shared` and `peer-delivered` as separate states, and coworker
  agent access is only claimed where delivery is verified.
- **Private by default.** Unmapped namespaces and private pages never leave their
  wiki. VM (on-chain) publishing is out of scope. Unencrypted `wm/import-file` is
  never used for page bodies.
- **Agents propose, humans approve.** Contributions are Wiki.js suggestions,
  comments/annotations, or drafts in a delegated prefix. There is no publish tool and
  no silent auto-publish.

## Shape of Mode C (preserved, optional)

```
 Wiki.js A ── bridge A ─┐
 Wiki.js B ── bridge B ─┼──▶ one Context Graph (SWM) ◀── revision DAG
 Wiki.js C ── bridge C ─┘
```

No site is authoritative. Every edit is a revision with `parentRevisionIds`;
divergent branches are retained as `proposed` and resolved by an explicit merge that
cites every tip. Loop prevention is content-based. Recovery rehydrates a retained
revision from a peer after SWM expires. Full detail: `docs/protocols/SYNC_PROTOCOL.md`
§Modes.

## Repository layout

```
src/config/     Zod multi-workspace configuration
src/domain/     revision envelopes, DAG decisions, namespace policy
src/storage/    SQLite bridge state (one database per workspace)
src/adapters/   typed Wiki.js 3.x and DKG V10 HTTP clients
src/sync/       capture, webhook, inbound verify/apply, echo, DAG, chat
src/cli/        doctor, init, workspace list/status, sync, serve
src/service/    loopback service lifecycle, scheduling and content-free status
tests/unit/     Vitest suites; no network
tests/contract/ recorded fixture replays
tests/integration/ fake Wiki.js + DKG over real SQLite
docs/research/  upstream evidence and feasibility
docs/architecture/  system, data model, threat model
docs/protocols/  sync, recovery, authorization
docs/adr/       14 decision records
docs/BACKLOG.md Milestones A–G and issue plan
```

## Configuration and credentials

Start from `wikijs-dkg.config.example.json`, or let `init` write a validated
configuration:

```bash
export WIKIJS_TOKEN=...   # Wiki.js service-account PAT
export DKG_TOKEN=...      # local DKG node token
node dist/cli/index.js init --wikijs-url https://wiki.example.org \
  --site-id 0f8fad5b-d9cb-469f-a165-70867728950e \
  --token-env WIKIJS_TOKEN --dkg-token-env DKG_TOKEN \
  --context-graph team-wiki --namespace /docs
```

- Config files name credentials by environment variable (`tokenEnv`,
  `webhookTokenEnv`, `dkg.tokenEnv`); the values are resolved at load time and are
  never written by `init`, logged or returned. `--token`/`--dkg-token` are accepted
  for a one-time `init` check only, and the written file still points at
  `WIKIJS_TOKEN`/`DKG_TOKEN`, which must be exported on later commands.
- Literal `token` fields remain loadable for existing deployments, but environment
  references are the documented form. Do not mix a literal and its reference.
- The webhook reference is optional; polling-only deployments can omit it.
- `dryRun` defaults to `true`. Planning reports what would change and suppresses
  upstream writes, including an existing pending outbox, chat, head repair and
  inbound apply/proposal. It does still update local bridge metadata in SQLite
  (workspace registration, scan and dry-run diff cursors). A live run requires
  `dryRun: false` in the configuration; `--dry-run` can only add planning.
- `serve` is the long-lived loopback service. It starts in planning unless
  `dryRun: false` is explicit, polls each workspace on its configured interval, and
  accepts bounded webhook hints only when a webhook token is configured. `pnpm start`
  runs the built `serve` command; `mcp` remains a separate command. Health endpoints
  and current shutdown limits are in `docs/INSTALL.md`.

## Docker and Mode B backup

```bash
cp .env.example .env                 # replace placeholders; never commit .env
install -d -m 0700 -o 10001 -g 10001 ./data
# set "dataDir": "/data" in wikijs-dkg.config.json
docker compose up -d --build         # bridge only; add -f docker-compose.yml -f docker-compose.new-wiki.yml for Wiki.js + Postgres
node dist/cli/index.js backup create --config ./wikijs-dkg.config.json --out ./backups/2026-11-22
node dist/cli/index.js backup verify --manifest ./backups/2026-11-22/manifest.json
```

`docker compose down` keeps `./data`; `down --volumes` destroys the `docker-compose.new-wiki.yml`
Postgres/Wiki.js volumes. Restore order, RPO/RTO and non-goals:
`docs/RUNBOOK_BACKUP.md`. Full install, upgrade and uninstall steps:
`docs/INSTALL.md`.

## Development

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm check:forbidden
pnpm typecheck
pnpm test
pnpm build
node dist/cli/index.js doctor --config ./wikijs-dkg.config.json
```

Node `>=22.13.0`, pnpm `10.32.1`. `package.json` has no `preinstall`/`install`/
`postinstall` scripts; CI fails if one appears.

## Documentation map

| Question | Document |
| --- | --- |
| What upstream actually does | `docs/research/UPSTREAM_RESEARCH.md` |
| Which endpoints and versions | `docs/research/API_COMPATIBILITY.md` |
| Why this design | `docs/adr/`, `docs/research/FEASIBILITY_REPORT.md` |
| How data is laid out | `docs/architecture/DATA_MODEL.md` |
| How replication and recovery work | `docs/protocols/` |
| What can go wrong | `docs/architecture/THREAT_MODEL.md` |
| How it is proven | `docs/TEST_PLAN.md` |
| How to run the bridge service | `docs/INSTALL.md` |
| How to onboard a collaborative team | `docs/TEAM_ONBOARDING.md` |
| How to back up and restore | `docs/RUNBOOK_BACKUP.md` |
| What is next, item by item | `docs/BACKLOG.md` |
| How agents drive it | `AGENTS.md`, `SKILL.md` |

## Licence

Apache-2.0 (`LICENSE`). Third-party attribution and the MIT notice for reused
Obsidian plugin patterns: `THIRD_PARTY_NOTICES.md`.
