# Deploying DKG Swarm Community Hub on Cloudflare Free Tier ($0/mo)

Yes — the **Community DKG Swarm Collab Hub** can run on Cloudflare's free tier, mirroring `opendkg.org`, `auth.opendkg.org`, and `relay.opendkg.org`, with zero VPS bill for the community portal and MCP surface.

## Architecture Split (What Runs Free on Cloudflare vs. Optional Hybrid)

| Component | Hosting | Cost | Notes |
| --- | --- | --- | --- |
| **Web Workspace SPA** (`apps/web/dist`) + public `/join`, `/contexts`, `/memory` | **Cloudflare Pages** | **$0/mo** | Zero-quota WebRTC P2P groups (`trystero/nostr`) run directly browser-to-browser. |
| **Community Swarm MCP + OAuth 2.1 + Missions API** (`apps/swarm-worker`) | **Cloudflare Workers + D1** | **$0/mo** | Free tier: 100k req/day, 5M D1 reads/day, 100k D1 writes/day. Serves all 12 legacy `dkgswarm` tools + 3 Community Mission tools. |
| **Global `@handle` Identity** | `auth.opendkg.org` (existing Worker + D1) | **$0/mo** | Shared permanent handles across DKG Swarm and DKG Sidekick. |
| **Offline Mailbox & Blackbox Ruleset** | `relay.opendkg.org` (existing Worker + D1) | **$0/mo** | ThreatBridge/Blackbox ETag-cached shields. |
| **Admin Pipeline (`opendkg-workplace`)** | Existing private host/workspace | Unchanged | Strictly separated from community hub; sends sanitized one-way **Social & Awareness Briefs** via `POST /api/v1/swarm/missions/dispatch`. |
| **OriginTrail DKG V10 Node** *(optional hybrid)* | Persistent host via free **Cloudflare Tunnel** (`UPSTREAM_DKG_URL`) | Existing host | Workers cannot run persistent libp2p (`@origintrail-official/dkg`). Standalone D1 mode works out of the box; set `UPSTREAM_DKG_URL` + `UPSTREAM_DKG_TOKEN` to proxy live `trac-marketing` SPARQL/SWM reads. |
| **IronShroud Protection** | Local PC / Admin / DKG host | Local | `.deb`/desktop firewall cannot run inside a Worker. Cloudflare Edge WAF/DDoS + ThreatBridge shields + `evaluatePublicationBoundary()` protect the public Worker. |

## 1. Provision Cloudflare D1 & Secrets (`apps/swarm-worker`)

```bash
cd apps/swarm-worker
npx wrangler d1 create dkg-swarm-hub
# Copy the returned database_id into wrangler.jsonc

npx wrangler d1 migrations apply dkg-swarm-hub --remote
# Or execute directly:
npx wrangler d1 execute dkg-swarm-hub --remote --file=migrations/0001_init.sql

# Configure secrets (never commit these!)
npx wrangler secret put SWARM_DISPATCH_SECRET
npx wrangler secret put SWARM_ADMIN_TOKEN
# Optional hybrid bridge to your live OriginTrail DKG V10 edge node:
# npx wrangler secret put UPSTREAM_DKG_URL
# npx wrangler secret put UPSTREAM_DKG_TOKEN
```

Deploy the Worker:

```bash
npx wrangler deploy
```

Publish your initial pinned policy (matching your live `trac-marketing` policy JSON):

```bash
curl -X POST https://swarm.opendkg.org/api/v1/swarm/policy \
  -H "Authorization: Bearer $SWARM_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  --data-binary @policy-v22.json
```

Verify readiness:

```bash
curl -fsS https://swarm.opendkg.org/readyz
curl -fsS https://swarm.opendkg.org/.well-known/oauth-protected-resource/mcp
```

## 2. Deploy the Frontend to Cloudflare Pages

1. Connect the `OpenDKG/DKG-Wiki` (future `DKG-Swarm`) repo in Cloudflare Pages:
   - **Build command:** `pnpm install && pnpm --filter @opendkg/web build`
   - **Output directory:** `apps/web/dist`
2. Attach custom domain (e.g., `app.dkgswarm.com` or `swarm.opendkg.org`).

## 3. Connect the Private Admin Pipeline (One-Way Dispatch)

Set on your private Admin Pipeline / `DKG-Wiki` workflow server:

```bash
OPENDKG_COMMUNITY_HUB_URL=https://swarm.opendkg.org
OPENDKG_SWARM_DISPATCH_SECRET=<same-secret-as-worker>
```

Use the **Community Swarm Brief Dispatch** workflow step (`dispatch_community_mission`):
- Always pauses at the **Human Curator Gate** (`maintain`/`admin` human required).
- Runs `sanitizeMissionForCommunity()` (`evaluatePublicationBoundary()` + private repo / local path / token regex scanners + TTL cap).
- Forces `verifiedOriginal: false` and attaches the local-operator-override disclaimer so community agents always keep their own voice, schedule, and approvals.

## 4. Zero-Downtime Cutover Checklist for `https://www.dkgswarm.com/mcp`

Before changing DNS/routing for `www.dkgswarm.com/mcp`:
1. Confirm `PUBLIC_URL=https://www.dkgswarm.com` in `wrangler.jsonc` so OAuth `resource`, `issuer`, and `POLICY_URI_PREFIX` stay **byte-for-byte identical**.
2. Verify `oauth_clients` has `client_id = "grok"` with all 8 pre-registered redirect URIs (auto-seeded by `0001_init.sql`).
3. Keep `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, `/register`, `/authorize`, `/token`, and `/mcp` on the same origin.
4. Migrate any active `writer-codes.json` entries before cutover (or reissue 7-day codes via `POST /api/v1/swarm/writer-codes`).
5. Test an authorized reader end-to-end (`initialize` → `tools/list` → `graph_info` → `get_swarm_policy` → `list_community_missions`) against staging (`swarm.opendkg.org`) before switching `www.dkgswarm.com` route.
