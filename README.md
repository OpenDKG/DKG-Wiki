# wikijs-dkg

Decentralized, persistent, agent-native knowledge workspaces bridging **Wiki.js 3.x**
and **OriginTrail DKG V10**, with **revision-based bidirectional replication**
between independent installations.

A wiki stays the place humans write. A DKG Context Graph becomes the durable,
queryable, replicated memory that agents read and (with approval) contribute to.
Several wikis can share one graph: an edit in Wiki.js A reaches B and C without any
site being "the authoritative one". The bridge is an external service: it speaks
Wiki.js REST and webhooks, and the DKG node's Knowledge Asset lifecycle. It is not a
Wiki.js storage module, not a fork, and not a database integration.

Status: **P2 Wiki.js → DKG write path implemented**: config validation, revision
envelopes, SQLite store and outbox, RDF quad builder with oversized-KA splitting,
typed Wiki.js/DKG clients, advisory head repair, webhook ingest, and the
`wikijs-dkg` CLI (`doctor`, `init`, `workspace list`, `sync [--dry-run]`).
See `ROADMAP.md`.

## Pinned baselines

| Upstream | Verified revision | Supported |
| --- | --- | --- |
| Wiki.js | `3.5.0` = `860f83ac861fc14db3778e404dd6eafefeb4c502` | `>=3.2.0` (read), `>=3.5.0` (apply) |
| OriginTrail DKG | `v10.0.27` = `c97d978f0b70d7c6a3fe7b9cbf0f8afc106a7ca6` | `>=10.0.23` |
| dkg-integrations | `main` = `d4e575a2e5d5861d319beb03811dd726249bd9fe` | reference only |

Wiki.js 2.x (`v2.5.315`), GraphQL, and the retired DKG `/api/assertion/*` surface
are unsupported. Evidence and verification method: `docs/research/UPSTREAM_RESEARCH.md`.

## Shape of the system

```
Wiki.js A ──webhook (hint)──▶ capture ─▶ canonicalizer ─▶ SQLite
   ▲                                                     │
   │ REST: PATCH (apply)                                  ▼
   │                                          revision KA (SWM, sender-key encrypted)
   │                                                     │
   └──── inbound applier ◀── verify ◀── SSE + SPARQL poll┘
                                                         │
                                       /api/chat: ACKs, inventories, recovery
```

- **Two directions, one record.** A page edit becomes an immutable revision with a
  content-addressed `revisionId` and `parentRevisionIds`. Other installations apply
  it, or keep it as a `proposed` branch when it diverges.
- **Global identity.** `pageId = urn:uuid:…` is minted once and is independent of
  `siteId`, `wikiPageId` and `path`, so renames and moves do not fork history and
  the same page is recognisable across installations.
- **Bodies are chunked.** One revision becomes one envelope plus N Markdown chunks,
  each serialized literal under the DKG safe ceiling (60,000 Java MUTF-8 bytes; the
  bridge budgets 48 KiB). `docs/architecture/DATA_MODEL.md`.
- **Private by default.** Unmapped namespaces and private pages never leave their
  wiki. Content goes into SWM Knowledge Assets sealed to the graph's members. VM
  (on-chain) publishing is out of MVP scope. Unencrypted `wm/import-file` is never
  used for page bodies. Cross-graph moves are blocked as disclosure events.
- **No silent overwrite.** Concurrent edits are both retained; a merge must cite
  every tip. There is no last-writer-wins and no CRDT in the MVP.
- **Durability outlives SWM.** Revisions are kept in local SQLite past the graph's
  TTL, so a late joiner can recover history from a peer after SWM expires.
- **Agents propose, humans approve.** Agent-authored changes use Wiki.js edit
  suggestions (`/suggestions/self`); drafts are the only direct write.
  `docs/protocols/AUTHORIZATION_MODEL.md`.

## Repository layout

```
src/config/     Zod multi-workspace configuration
src/domain/     revision envelopes, DAG decisions, namespace policy
src/storage/    SQLite bridge state (one database per workspace)
src/adapters/   typed Wiki.js 3.x and DKG V10 HTTP clients
src/cli/        doctor, init, workspace list, sync [--dry-run]
tests/unit/     Vitest suites; no network
tests/contract/ recorded fixture replays
tests/integration/ fake Wiki.js + DKG over real SQLite
docs/research/  upstream evidence and feasibility
docs/architecture/  system, data model, threat model
docs/protocols/  sync, recovery, authorization
docs/adr/       10 decision records
```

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
| How agents drive it | `AGENTS.md`, `SKILL.md` |

## Licence

Apache-2.0 (`LICENSE`). Third-party attribution and the MIT notice for reused
Obsidian plugin patterns: `THIRD_PARTY_NOTICES.md`.
