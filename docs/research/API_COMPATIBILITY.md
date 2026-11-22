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

| Purpose | Endpoint | Status |
| --- | --- | --- |
| Read one page | `GET /_api/sites/:siteId/pages/:pageIdOrHash` | C (path); U (response fields) |
| Search | `GET /_api/sites/:siteId/pages/search?query=…` | C (path); U (parameters) |
| Page history | `GET /_api/sites/:siteId/pages/:pageId/history` | C (path) |
| One version | `GET /_api/sites/:siteId/pages/:pageId/history/:versionId` | C (path) |
| Recently updated | `GET /_api/pages/recent` | C (path) |
| Deleted pages | `GET /_api/sites/:siteId/pages/deleted` | C (path) |
| Restore | `POST /_api/sites/:siteId/pages/:pageId/restore` | C (path) |
| Edit suggestion | `POST /_api/sites/:siteId/pages/:pageId/suggestions/self` | C (path at 3.5.0); U at 3.2.x |
| Submission status | `GET /_api/sites/:siteId/approvals/submissions/:submissionId` | C |
| Create page | `POST /_api/sites/:siteId/pages` | C (path) |
| Update page | `POST /_api/sites/:siteId/pages/:pageId` | C (path) |

Version floor implications:

- `3.2.0`–`3.4.x`: site scoping is present in 3.x from the start, but the
  approvals routes and their exact fields must be verified before the write-back
  phase claims support. If they differ, write-back is gated to `>=3.5.0` and the
  read path keeps `>=3.2.0`.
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
| Create KA + open WM draft (optionally with quads, finalize, share) | `POST /api/knowledge-assets` | C |
| KA state | `GET /api/knowledge-assets/:name` | C |
| Per-layer state | `GET /api/knowledge-assets/:name/{wm,swm,vm}` | C |
| Append quads to draft | `POST /api/knowledge-assets/:name/wm/write` | C |
| Seal draft | `POST /api/knowledge-assets/:name/wm/finalize` | C |
| Discard draft | `POST /api/knowledge-assets/:name/wm/discard` | C |
| Seed draft from SWM/VM | `POST /api/knowledge-assets/:name/wm/pull-from` | C |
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

### Agent surface

| Purpose | Endpoint | Status |
| --- | --- | --- |
| Send chat | `POST /api/chat` `{ to, text, contextGraphId? }` | C; encryption of stored turns U |
| Read messages | `GET /api/messages?peer=&since=&sinceId=&direction=&order=` | C |
| Identity | `GET /api/agent/identity` | C |
| Peers | `GET /api/agents` | C |
| Memory turn (WM only) | `POST /api/memory/turn` | C |
| Memory search | `POST /api/memory/search` | C |

Bridge use: pointers, acknowledgements, and recovery notices only. No page bodies.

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
