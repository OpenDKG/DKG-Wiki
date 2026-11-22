# Upstream research

Method: every claim below was checked against a pinned commit, by reading the
repository tree and source at that commit (GitHub API), not from blog posts or
model memory. Anything not verifiable that way is marked **UNVERIFIED**.

Checked on 2026-11-21.

## 1. Wiki.js

Pinned: tag `3.5.0` → commit `860f83ac861fc14db3778e404dd6eafefeb4c502`
(released 2026-11-20). Licence: AGPL-3.0.

### Confirmed facts

| Fact | Evidence at the pinned commit |
| --- | --- |
| 3.x is a rewrite: `backend/` (Fastify, TypeScript) and `frontend/` (Vite), not the 2.x `server/` tree | tree listing of `3.5.0` |
| REST API is mounted at `/_api` | `backend/index.ts` registers `./api/index.ts` with `prefix: '/_api'` |
| API routes are **site-scoped** | `backend/api/pages.ts`: `/sites/:siteId/pages`, `/sites/:siteId/pages/:pageIdOrHash`, `/sites/:siteId/pages/search` |
| OpenAPI 3.1 document served by Swagger at `/_api` | `backend/index.ts` (`fastifySwagger`, `routePrefix: '/_api'`) |
| Personal access tokens exist, are created from a session only, and are accepted **only** on `/_api` and `/_mcp` | `backend/api/personalTokens.ts`; `backend/index.ts` rejects a PAT outside those prefixes |
| PAT scopes are coarse strings, e.g. `pages:read`, `pages`, `approvals`, `use:mcp`, `manage:system` | route `opts.scope` in `backend/api/pages.ts`, `approvals.ts`, `personalTokens.ts` |
| Webhook events are a fixed list: `page:create`, `page:edit`, `page:rename`, `page:delete`, `asset:*`, `comment:*`, `submission:*`, `user:*` | `HOOK_EVENTS` in `backend/models/hooks.ts` |
| Webhook delivery body is `{ event, sentAt, instance, data }` | `hooks.deliver()` in `backend/models/hooks.ts` |
| Webhook delivery offers **no HMAC/signature**, only an optional static `authHeader` | `Hooks` interface (`authHeader`) and `postJson` call in the same file |
| Delivery failures are retried by the scheduler; delivery runs in a worker thread with a 15 s timeout | `backend/tasks/workers/dispatch-webhook.ts`, `DELIVERY_TIMEOUT` |
| Edit suggestions / approval workflow exists as API surface | `backend/api/approvals.ts`: `/sites/:siteId/approvals/submissions`, `.../suggestions/self` |
| An MCP server ships in 3.x | `backend/api/mcp.ts`, `backend/mcp/**`, `/_mcp` prefix |
| Admin can enable/disable the API and MCP separately | `WIKI.config.api.isEnabled`, `models/mcp.isEnabled()` used by `personalTokens.ts` |
| Recycle bin / restore is API-visible | `/sites/:siteId/pages/deleted`, `.../pages/:pageId/restore` |

### Consequences for this bridge

- The site id is a required first-class parameter everywhere. The bridge config
  therefore requires `WIKIJS_SITE_ID`.
- Webhooks cannot be authenticated cryptographically at `3.5.0`. They are treated
  as change hints only (ADR-0007), which removes the need to trust them.
- 3.x ships its own MCP server. The bridge's MCP server is complementary: it
  exposes DKG-backed memory, not the wiki's own CRUD surface. See ADR-0008.
- AGPL-3.0 means no code may be copied into this Apache-2.0 project; HTTP-only
  integration avoids derivative-work ambiguity (ADR-0001, ADR-0010).

### UNVERIFIED at the pinned commit

- Minimum supported patch (`>=3.2.0`) is an operator decision. The endpoints used
  here were verified at `3.5.0`; `/suggestions/self` in particular must be
  re-checked against `3.2.x` before claiming it as an MVP floor (P1 task).
- Exact response schema for `GET /sites/:siteId/pages/:pageIdOrHash` (fields such
  as `versionId`, `updatedAt`, `contentType`) — read the route schema in P1 and
  record it as a fixture.

## 2. OriginTrail DKG V10

Pinned: tag `v10.0.27` → commit `c97d978f0b70d7c6a3fe7b9cbf0f8afc106a7ca6`.
Licence: Apache-2.0. Backward-compatible floor claimed: `>=10.0.23`.

### Confirmed facts

| Fact | Evidence at the pinned commit |
| --- | --- |
| Knowledge Assets follow a git-like lifecycle with explicit layers | `packages/cli/src/daemon/routes/knowledge-assets.ts` header comment (OT-RFC-43 §10.5) |
| Routes: `POST /api/knowledge-assets`, `GET .../:name`, `GET .../:name/{wm,swm,vm}`, `POST .../:name/wm/{write,finalize,discard,pull-from}`, `POST .../:name/swm/share`, `POST .../:name/vm/{publish,publish-async}` | same file, route table in the header |
| The old direct publish route `POST /api/knowledge-assets/publish` returns 404 `DIRECT_PUBLISH_ROUTE_REMOVED` | same file |
| A single RDF literal must stay at or below **60,000 Java modified UTF-8 bytes** (Blazegraph ~64 KB string limit); exceeding it returns HTTP 400 with `OVERSIZED_RDF_LITERAL` | `packages/core/src/rdf-literal-size.ts` (`DKG_RDF_LITERAL_SAFE_MUTF8_BYTES = 60_000`, `JAVA_WRITE_UTF_MAX_BYTES = 65_535`), `docs/use-dkg/large-content.md` |
| The documented remedy is chunking with a stable id, integer part index, and total count, or externalizing with a hash pointer | `docs/use-dkg/large-content.md` |
| Sizes are measured on the **serialized** literal, including quotes, escaping, datatype/language suffix | same doc |
| `swm/share` is synchronous by default and durable: failures return `503` with `partial`, `failedPhase: swm-share`, `recoveryJobId`, `recoveryStatusUrl` | `docs/use-dkg/knowledge-asset-lifecycle.md` |
| Durable share failures are classified (`PROMOTE_RETRYABLE_FAILURE`, `SHARE_OWNER_CONFLICT`, `KA_PROMOTE_RECOVERY_REQUIRED`) and must not be resubmitted blindly | same doc |
| Private Context Graph shares are encrypted to the graph's current members; membership is read from chain + local metadata before admission | same doc (`PROMOTE_RETRYABLE_FAILURE` section) |
| Finalize/seal is idempotent per version; a newer confirmed version rejects a stale publish intent with `409 PUBLISH_INTENT_STALE` | same doc |
| Agent-to-agent chat: `POST /api/chat` with `{ to, text, contextGraphId? }` (aliases `peerId`/`message`), 30 s timeout, returns `messageId`; inbox read via `GET /api/messages` with `peer`, `since`, `sinceId`, `direction`, `order` | `packages/cli/src/daemon/routes/agent-chat.ts` |
| Agent endpoints include `/api/agent/register`, `/api/agent/identity`, `/api/agents`, `/api/peer-info`, `/api/agent/:address/encryption-keys` | same file |
| Graph/skill surface: `/api/skills`, `/api/invoke-skill` | same file |

### Consequences

- Chunk budget 48 KiB in `src/config.ts` is conservative against the 60,000-byte
  serialized ceiling — deliberately, because escaping expands text.
- The bridge must implement the durable-share recovery contract, not retry loops
  (ADR-0004, `docs/protocols/RECOVERY_PROTOCOL.md`).
- `snapshot-sync` is absent in `10.0.23` and not required by this design, so the
  floor is safe for the features used here.

### UNVERIFIED at the pinned commit

- **Chat payload confidentiality.** `/api/chat` exists and is ACL-checked
  (`packages/cli/src/daemon/chat-acl.ts`), but encryption of stored chat turns is
  not established by the files read. The design therefore forbids Markdown bodies
  in chat messages and carries pointers/hashes only. Confirm in P3 before relying
  on chat for anything sensitive.
- **HTTP authentication mode** of the daemon (`token` vs node-local policies) is
  deployment-dependent; the bridge assumes loopback-only access.
- The 3 MiB per-Knowledge-Asset envelope cap in the design is a **project budget**,
  not an upstream constant that was located. It is enforced client-side.

## 3. DKG integrations registry

Pinned: `OriginTrail/dkg-integrations@main` → `d4e575a2e5d5861d319beb03811dd726249bd9fe`.
Licence: Apache-2.0.

Confirmed: it is a registry of integration packages with per-integration docs and
naming conventions. It is used here as a layout/naming reference only; no code is
copied. Adopting its conventions keeps the bridge discoverable from the ecosystem.

## 4. Obsidian plugins

See `docs/research/OBSIDIAN_PLUGIN_ANALYSIS.md` for detail.

- `jakepel03/obsidian-dkg-plugin@0.3.0` (`eafbb431…`, MIT `LICENSE` verified):
  reusable client/routing patterns.
- `Zigoljube/Obsidian-OriginTrail-Shared-Memory@a28e411…`: **no `LICENSE` file**,
  excluded entirely.
