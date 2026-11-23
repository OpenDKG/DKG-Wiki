# API compatibility

Two upstream APIs are in scope. Every row is marked **C** (confirmed by reading
the pinned source) or **U** (unverified; must be confirmed before it is relied on
in code).

Pins: Wiki.js `3.5.0` @ `860f83ac861fc14db3778e404dd6eafefeb4c502`; DKG `v10.0.27`
@ `c97d978f0b70d7c6a3fe7b9cbf0f8afc106a7ca6`.

## Wiki.js 3.x

### Authentication

| Item | Status | Detail |
| --- | --- | --- |
| Bearer PAT on `/_api` and `/_mcp` only | C | `backend/index.ts`: a PAT used elsewhere is rejected |
| PAT created from a session at `POST /_api/users/profile/tokens` | C | `backend/api/personalTokens.ts`; body `{ name, expiration, scopes }` |
| PAT is shown once; only a suffix is stored | C | same file |
| No PAT can manage tokens | C | `sessionOwner()` refuses token auth |
| Scopes are coarse strings | C | e.g. `pages:read`, `pages`, `approvals`, `use:mcp`, `manage:system` |
| API can be disabled instance-wide | C | `config.api.isEnabled`; profile reports it as `isApiEnabled` |

Bridge requirement: `pages:read`. Write-back adds `pages` + `approvals` on a
non-administrator service account.

### Endpoints used by the bridge

`C` = confirmed at the pinned commit; `U` = must be confirmed before code relies on it.

| Purpose | Endpoint | Status |
| --- | --- | --- |
| API version | `GET /_api/json` | C; OpenAPI 3.1 document, `info.version` (returns `403` to a PAT; read unauthenticated on `3.5.0`) |
| Read one page | `GET /_api/sites/:siteId/pages/:pageIdOrHash?withContent=true` | C; `Page` schema, no `versionId` field |
| Search | `GET /_api/sites/:siteId/pages/search?query=…` | C; response `{ results: [...], totalHits }`, not a bare array |
| Page history | `GET /_api/sites/:siteId/pages/:pageId/history` | C (path) |
| One version | `GET /_api/sites/:siteId/pages/:pageId/history/:versionId` | C (path) |
| Recently updated | `GET /_api/pages/recent` | C (path) |
| Deleted pages | `GET /_api/sites/:siteId/pages/deleted?locale=…` | C; items carry `versionId`, `pageId`, `path`, `locale`, `title`, `icon`, `editor`, `deletedAt`, `deletedBy` |
| Restore | `POST /_api/sites/:siteId/pages/:pageId/restore` | C (path) |
| Edit suggestion | `PUT /_api/sites/:siteId/pages/:pageId/suggestions/self` | C; body `{ content, guestName?, guestEmail? }`, response `{ ok, submission: { id, updatedAt } }` |
| Submission status | `GET /_api/sites/:siteId/approvals/submissions/:submissionId` | C |
| Create page | `POST /_api/sites/:siteId/pages` | C; body requires `path`, `title`, `editor`, `content`; `publishState` is `draft \| published \| scheduled` |
| Update page | `PATCH /_api/sites/:siteId/pages/:pageId` | C (`app.patch`, body is any subset of `PageInput`) |
| Lock/unlock page edits | `PUT /_api/sites/:siteId/pages/:pageId/edit-lock` | C; needs `manage:pages` — **not** granted to the bridge |
| Locked-page save | any save on a page with `isEditLocked` | C: HTTP `423`, code `pageEditLocked` (`backend/models/pages.ts:2491-2493`) |

Response shapes that matter, confirmed in `backend/api/schemas/page.ts` at the pin:

- `Page` has `id`, `path`, `hash`, `title`, `description`, `icon`, `locale`,
  `editor`, `contentType`, `publishState`, `isBrowsable`, `isSearchable`,
  `isLocked`, `isEditLocked`, `tags`, `createdAt`, `updatedAt`, and `content`
  only when requested. It has **no `versionId`**; a version id comes from the
  history or recycle-bin listing.
- `POST /pages` and `PATCH /pages/:pageId` answer `{ ok, message, page }`; any
  `versionId` is internal and is not part of the route response.
- `PUT …/suggestions/self` is a `PUT`, not a `POST`, and the submission identity
  is `submission.id`, not a top-level `submissionId`.
- `searchPages` validates the envelope: a bare array is an invalid response.
- `GET /_api/json` replaces any OpenAPI path used in earlier drafts; the API
  exposes its version there and nowhere else.

Version floor implications:

- `3.2.0`–`3.4.x`: site scoping is present in 3.x from the start, but the
  approvals routes, the `PATCH` update verb and the `423 pageEditLocked`
  behaviour must be re-verified at those tags before the inbound-apply and
  write-back phases claim support. If they differ, those phases are gated to
  `>=3.5.0` and the read path keeps `>=3.2.0`.
- 2.x is incompatible: different tree, REST under a different surface, GraphQL
  instead of REST for most operations, no PAT-sites model. Not supported.

### Webhooks

| Item | Status | Detail |
| --- | --- | --- |
| Config through admin/UI and `/_api/hooks` | C | `backend/api/hooks.ts` |
| Events | C | `page:create`, `page:edit`, `page:rename`, `page:delete`, plus asset/comment/submission/user events |
| Body | C | `{ event, sentAt, instance, data }` |
| Optional static auth header | C | `authHeader`, sent verbatim |
| Signature / HMAC | C: absent | no signing code in `models/hooks.ts` |
| Payload content toggle | C | `includeContent`, `includeMetadata` |
| Retry | C | scheduler retries failed deliveries; 15 s timeout |
| Ordering guarantee | C: none | independent jobs per webhook |

Design response: a delivery is an untrusted hint. The bridge discards the body and
re-reads the page, so ordering, replay, and body tampering cannot corrupt state
(ADR-0007).

## DKG V10

### Knowledge Asset lifecycle

| Purpose | Endpoint | Status |
| --- | --- | --- |
| Context graph subgraphs | `GET /api/sub-graph/list?contextGraphId=...` | C; answers `{ contextGraphId, subGraphs: [{ name, uri?, description?, createdBy?, createdAt?, entityCount, tripleCount }] }` |
| Create subgraph | `POST /api/sub-graph/create` `{ contextGraphId, subGraphName }` | C; answers `{ created, contextGraphId }` |
| SPARQL query | `POST /api/query` `{ sparql, contextGraphId, view?, subGraphName?, assertionName?, includeSharedMemory? }` | C; `view` is `working-memory \| shared-working-memory \| verifiable-memory` |
| Create KA + open WM draft (optionally with quads, finalize, share) | `POST /api/knowledge-assets` | C; `quads[].object` must be a string RDF term; answers `status: "draft-open"` (no `state` field) |
| KA state | `GET /api/knowledge-assets/:name` | C |
| Per-layer state | `GET /api/knowledge-assets/:name/{wm,swm,vm}` | C |
| Append quads to draft | `POST /api/knowledge-assets/:name/wm/write` | C; `quads[].object` must be a string RDF term |
| Seal draft | `POST /api/knowledge-assets/:name/wm/finalize` | C; `schemeVersion` and `assertionVersion` may be strings (`"1"`) or numbers |
| Discard draft | `POST /api/knowledge-assets/:name/wm/discard` | C |
| Seed draft from SWM/VM | `POST /api/knowledge-assets/:name/wm/pull-from` | C; answers `409 UNSEALED_PULL_FROM_BLOCKED` when no v2 seal exists yet |
| Advance SWM | `POST /api/knowledge-assets/:name/swm/share` | C |
| Publish to VM | `POST /api/knowledge-assets/:name/vm/publish` | C (not used in MVP) |
| Retired direct publish | `POST /api/knowledge-assets/publish` → 404 `DIRECT_PUBLISH_ROUTE_REMOVED` | C |
| Import artifact helpers | `POST /api/knowledge-assets/import-artifact/{resolve,read,read-markdown}` | C (not used: unencrypted import path) |

### Sizes and errors

- Serialized RDF literal ceiling: 60,000 Java MUTF-8 bytes; hard storage ~65,535.
- Violation: HTTP 400, code `OVERSIZED_RDF_LITERAL`, with `limitBytes`,
  `actualBytes`, and location when known.
- Share failures: `503` with `partial: true`, `failedPhase`, `recoveryJobId`,
  `recoveryStatusUrl`; codes `PROMOTE_RETRYABLE_FAILURE`, `SHARE_OWNER_CONFLICT`,
  `KA_PROMOTE_RECOVERY_REQUIRED`; async jobs: `dkg ka share-job <id>`.
- Stale publish intent: `409 PUBLISH_INTENT_STALE`.

### Memory layers and retention

- SWM is TTL-bounded; retention is node policy. Gossip replication is gated on a
  verified chain authority, so on a zero-chain graph it does not cross peers (next
  bullet). The tested deployment uses 30 days, and `ttlDays: 0` means "never
  expire" on `10.0.27`. A client that needs a revision to survive longer must keep
  its own copy — this bridge keeps every revision in local SQLite
  (`docs/architecture/DATA_MODEL.md` §5).
- **Cross-node Sender-Key SWM is not a usable transport without chain
  authority.** On `10.0.27` a zero-chain `swm/share` reports success on the
  writer (`201 swm-shared` on mock, `207 wm-sealed` on a read-only EVM RPC) while
  members answer `503 CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE` and read `0` bindings.
  The bridge therefore treats a local `swm/share` response as a **local write
  only**, requires peer ACKs over `/api/chat`, and keeps the per-node SWM +
  encrypted-chat recovery path available by default (ADR-0006,
  `docs/research/FEASIBILITY_REPORT.md` §3).
- `GET /api/events` is a **hint** stream: it names the Context Graph and the layer
  that changed, not the Knowledge Asset. Discovery of which revision changed is a
  SPARQL read plus hash verification (`docs/protocols/SYNC_PROTOCOL.md` §4).
- Correction to this document's earlier draft: page update is `PATCH`, not `POST`.
  `POST /_api/sites/:siteId/pages` creates a page and would answer `409`/duplicate
  semantics on an existing path.

### Agent surface

| Purpose | Endpoint | Status |
| --- | --- | --- |
| Send chat | `POST /api/chat` `{ to, text, contextGraphId? }` | C; payload E2E encrypted (XChaCha20-Poly1305) and Ed25519-signed |
| Read messages | `GET /api/messages?peer=&since=&sinceId=&direction=&order=` | C |
| Event stream | `GET /api/events` (`text/event-stream`) | C; `memory_graph_changed`, `project_synced`, `notification`, 30 s heartbeat |
| Identity | `GET /api/agent/identity` | C |
| Peers | `GET /api/agents` | C |
| Memory turn (WM only) | `POST /api/memory/turn` | C |
| Memory search | `POST /api/memory/search` | C |

Limits that shape the protocol (confirmed):

- a chat request body is capped at **256 KiB** (`SMALL_BODY_BYTES`), so any
  any body-carrying transport must chunk well below that;
- the durable outbox retries for **24 h** before dropping a message, so a queued
  chat is not a guaranteed delivery channel;
- chat is a signed peer-to-peer channel, **not** a broadcast: replica
  acknowledgements and inventory manifests are sent body-free, and body fragments
  travel only over the always-enabled E2E-encrypted chunked transport.

Bridge use: pointers, hashes, acknowledgements, inventories and recovery notices.
Page bodies travel in SWM Knowledge Assets; body-bearing chat is encrypted,
chunked (≤64 KiB), hash-verified and audited (ADR-0006, FEASIBILITY §3.1).

### Version floor `>=10.0.23`

Confirmed backward-compatible for the endpoints above except:

- `snapshot-sync` is absent in `10.0.23` and is not used by this design.
- Recovery-binding behaviour described in `docs/use-dkg/knowledge-asset-lifecycle.md`
  is written for the `10.0.27` line; check `10.0.23` release notes in P2 and lower
  the floor if the durable-share contract is missing.

## Compatibility matrix (bridge)

| Bridge | Wiki.js | DKG | Notes |
| --- | --- | --- | --- |
| 0.1.x (MVP) | 3.5.x (read `>=3.2.0` pending P1 check) | 10.0.27 | SWM only, no VM |
| 0.1.x | 2.x | any | Refused at startup with an explicit message |
| 0.2.x (planned) | 3.6+ | 10.1+ | Re-verify webhook and approvals schemas |
