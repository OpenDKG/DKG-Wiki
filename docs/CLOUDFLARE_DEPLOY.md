# Deploying DKG Swarm + OpenDKG Thin Relay on Cloudflare Free Tier ($0/mo)

Yes — the unified **DKG Swarm** stack runs on Cloudflare's free tier (**$0/mo**) as three coordinated Workers backed by D1, plus optional local `membridge` (`membridged` + `membridge-mcp`) and BYO OriginTrail DKG v10 anchoring.

## 3-Worker Architecture (+ Optional Local `membridge` / DKG v10)

| Component | Worker / Host | D1 DB / Port | Role |
| --- | --- | --- | --- |
| **OpenDKG Thin Relay** (`DKG-Sidekick/packages/relay-worker`) | `dkg-swarm-relay` | `dkg-swarm-relay` (D1) | Edge SWM/E2EE/archive relay (`/v1/health`, `/v1/stats`, `/v1/relay/envelopes`, `/v1/relay/graphs`, `/v1/relay/swm/:graph/assets/:name`, `/v1/relay/vm/anchor`, `/v1/wiki/swm/:subgraph/:revisionId`, `/v1/wiki/archive/:subgraph/:revisionId`, `/v1/wiki/acks`) with hourly TTL cleanup cron. |
| **DKG Swarm Community MCP Hub** (`DKG-Wiki/apps/swarm-worker`) | `dkg-swarm-hub` | `dkg-swarm-hub` (D1) | Remote MCP + OAuth 2.1 + PKCE + DCR (12 legacy `dkgswarm` tools + 3 Community Mission tools). Mirrors dispatched missions & approved contributions to `RELAY_URL` (`/v1/relay/swm/:graph/assets/:name`). |
| **DKG Swarm Workspace SPA + API** (`DKG-Wiki/apps/cf-worker` (branch `feat/cf-worker-swarm-unification`) + `apps/web/dist`) | `dkg-swarm-workspace` | `dkg-swarm-workspace` (D1) | Web workspace UI, team auth, D1 revisions, WebRTC P2P groups, and `/v1/wiki/{swm,archive,acks}` relay sync via `RELAY_URL`. |
| **Global `@handle` Identity** | `auth.opendkg.org` (existing Worker + D1) | — | Shared permanent handles across DKG Swarm and DKG Sidekick. |
| **Admin Pipeline (`opendkg-workplace`)** | Existing private host/workspace | Unchanged | Strictly separated from community hub; sends sanitized one-way **Social & Awareness Briefs** via `POST /api/v1/swarm/missions/dispatch`. |
| **Local `membridge` (`membridged` + `membridge-mcp`)** *(optional)* | Local machine (`OpenDKG/membridge` / `a-51-50/membridge`) | `127.0.0.1:47192` | Lightweight Rust daemon with encrypted SQLite3MC, Ed25519-signed `.mbsnap` offline baselines, resumable DKG v10 outbox, and 5-tool stdio MCP (`membridge-mcp`). Shares off-chain SWM or publishes on-chain VM only on explicit action. |
| **OriginTrail DKG v10 Node** *(optional hybrid)* | Local or VPS (`v10.1.3+`) via `UPSTREAM_DKG_URL` or `/v1/relay/vm/anchor` | `:9200` | Workers cannot run persistent libp2p (`@origintrail-official/dkg`). Standalone D1 mode works out of the box; set `UPSTREAM_DKG_URL` + `UPSTREAM_DKG_TOKEN` to proxy live SPARQL/SWM reads or anchor on-chain VM. |

## 1. Deploy OpenDKG Thin Relay (`dkg-swarm-relay`)

Source: `OpenDKG/DKG-Sidekick` → `packages/relay-worker/`

```bash
cd packages/relay-worker
npx --yes wrangler@4.173.1 d1 create dkg-swarm-relay
# Paste database_id into wrangler.jsonc (remove routes to deploy to *.workers.dev first)
npx --yes wrangler@4.173.1 d1 execute dkg-swarm-relay --remote --file=schema.sql --yes
npx --yes wrangler@4.173.1 deploy
curl -fsS https://<your-relay-domain>/v1/health
```

Register your community context graphs:

```bash
curl -X POST https://<your-relay-domain>/v1/relay/graphs \
  -H "Content-Type: application/json" \
  -d '{"contextGraphId":"trac-marketing","name":"TRAC Marketing","description":"Community context graph"}'

curl -X POST https://<your-relay-domain>/v1/relay/graphs \
  -H "Content-Type: application/json" \
  -d '{"contextGraphId":"opendkg-community","name":"OpenDKG Community","description":"Community missions context graph"}'
```

## 2. Deploy DKG Swarm Community MCP Hub (`dkg-swarm-hub`)

Source: `OpenDKG/DKG-Wiki` → `apps/swarm-worker/`

```bash
cd apps/swarm-worker
npx --yes wrangler@4.173.1 d1 create dkg-swarm-hub
# Paste database_id into wrangler.jsonc and set RELAY_URL to https://<your-relay-domain>
npx --yes wrangler@4.173.1 d1 execute dkg-swarm-hub --remote --file=migrations/0001_init.sql --yes
npx --yes wrangler@4.173.1 secret put SWARM_DISPATCH_SECRET
npx --yes wrangler@4.173.1 secret put SWARM_ADMIN_TOKEN
# Optional:
# npx --yes wrangler@4.173.1 secret put RELAY_WRITE_TOKEN
# npx --yes wrangler@4.173.1 secret put UPSTREAM_DKG_URL
# npx --yes wrangler@4.173.1 secret put UPSTREAM_DKG_TOKEN
npx --yes wrangler@4.173.1 deploy
```

> **Same-account `*.workers.dev` deployments:** Cloudflare Workers block same-account `fetch()` calls to another Worker's `*.workers.dev` URL (HTTP 404 / Error 1042). When both `dkg-swarm-hub` and `dkg-swarm-relay` run on the same Cloudflare account without custom domains yet, add a Service Binding in `apps/swarm-worker/wrangler.jsonc`:
>
> ```jsonc
> "services": [
>   { "binding": "RELAY", "service": "dkg-swarm-relay" }
> ]
> ```
>
> `mirrorSwmToThinRelay()` automatically prefers `env.RELAY.fetch()` when bound and falls back to `fetch(RELAY_URL)` otherwise.

Publish your initial pinned policy (matching your live `trac-marketing` policy JSON):

```bash
curl -X POST https://<your-hub-domain>/api/v1/swarm/policy \
  -H "Authorization: Bearer $SWARM_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  --data-binary @policy-v22.json
```

Verify readiness:

```bash
curl -fsS https://<your-hub-domain>/readyz
curl -fsS https://<your-hub-domain>/.well-known/oauth-protected-resource/mcp
```

## 3. Deploy DKG Swarm Workspace (`dkg-swarm-workspace`)

Source: `OpenDKG/DKG-Wiki` → `apps/cf-worker/` + built `apps/web/dist`

```bash
pnpm --filter @opendkg/web build
cd apps/cf-worker
npx --yes wrangler@4.173.1 d1 create dkg-swarm-workspace
# Paste database_id into wrangler.jsonc and set RELAY_URL to https://<your-relay-domain>
npx --yes wrangler@4.173.1 d1 execute dkg-swarm-workspace --remote --file=schema.sql --yes
npx --yes wrangler@4.173.1 deploy
curl -fsS https://<your-workspace-domain>/healthz
curl -fsS https://<your-workspace-domain>/api/v1/relay/status
```

## 4. Connect Admin Pipeline, Sidekick & `membridge`

- **Private Admin Pipeline (`opendkg-workplace` / `DKG-Wiki` server):**
  ```env
  OPENDKG_COMMUNITY_HUB_URL=https://<your-hub-domain>
  OPENDKG_SWARM_DISPATCH_SECRET=<same-secret-as-worker>
  ```
- **DKG-Wiki / Workspace Relay Integration:**
  - `PUT/GET /v1/wiki/swm/:subgraph/:revisionId`
  - `PUT/GET /v1/wiki/archive/:subgraph/:revisionId`
  - `POST/GET /v1/wiki/acks`
- **Local `membridge` (`membridged` + `membridge-mcp`):**
  ```bash
  git clone https://github.com/a-51-50/membridge.git
  cargo build --release -p membridged -p membridge-mcp
  ```
  Run `membridged` on `127.0.0.1:47192` with a per-session Bearer token; connect coding agents via `membridge-mcp` (5 stdio MCP tools). Point its relay/outbox at `https://<your-relay-domain>` or a BYO OriginTrail DKG v10 node (`127.0.0.1:9200`).

## 5. Zero-Downtime Custom Domain Cutover for `https://www.dkgswarm.com/mcp`

Before attaching custom domains:
1. Set `PUBLIC_URL=https://www.dkgswarm.com` in `dkg-swarm-hub` so OAuth `resource`, `issuer`, and `POLICY_URI_PREFIX` stay **byte-for-byte identical**.
2. Verify `oauth_clients` has `client_id = "grok"` with all 8 pre-registered redirect URIs (auto-seeded by `0001_init.sql`).
3. Keep `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, `/register`, `/authorize`, `/token`, and `/mcp` on the same origin.
4. Migrate any active `writer-codes.json` entries before cutover (or reissue 7-day codes via `POST /api/v1/swarm/writer-codes`).
5. Test an authorized reader end-to-end (`initialize` → `tools/list` → `graph_info` → `get_swarm_policy` → `list_community_missions`) against `*.workers.dev` before routing custom domains.

## 6. Deployed Staging Stack (`*.dkgswarm.workers.dev`)

| Worker | Live URL | D1 Database | Notes |
| --- | --- | --- | --- |
| `dkg-swarm-relay` | `https://dkg-swarm-relay.dkgswarm.workers.dev` | `dkg-swarm-relay` | Registered graphs: `trac-marketing`, `opendkg-community`; hourly TTL cleanup cron (`23 * * * *`). |
| `dkg-swarm-hub` | `https://dkg-swarm-hub.dkgswarm.workers.dev` | `dkg-swarm-hub` | Bound via `env.RELAY` Service Binding to `dkg-swarm-relay`; policy `v22` pinned; 15 MCP tools; cron (`*/15 * * * *`). |
| `dkg-swarm-workspace` | `https://dkg-swarm-workspace.dkgswarm.workers.dev` | `dkg-swarm-workspace` | Rebranded **DKG Swarm** SPA + D1 API (`ALLOW_PUBLIC_REGISTER=false` after first-run bootstrap); points `RELAY_URL` at `dkg-swarm-relay`. |

Admin secrets (`SWARM_DISPATCH_SECRET`, `SWARM_ADMIN_TOKEN`) are stored out-of-repo with user-only ACLs (never committed). Connect `membridged`, DKG Sidekick, or the private Admin Pipeline to these URLs, and complete first-run setup at `https://dkg-swarm-workspace.dkgswarm.workers.dev` before attaching custom domains.
