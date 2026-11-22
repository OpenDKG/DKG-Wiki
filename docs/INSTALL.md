# Installing and Running the Bridge Service

Status: **Implemented**, **tested with mocks** (CLI service, Docker image, Compose manifests, Mode B `backup create|verify`). Live cross-node delivery and clean-host pilot verification remain **Proposed** (Milestone F).

## Prerequisites

- **Host install:** Node `>=22.13.0`, pnpm `10.32.1`.
- **Docker install:** Docker Engine with Docker Compose v2.24 or newer (optional `env_file`).
- Wiki.js `>=3.2.0` (suggestions and drafts require `>=3.5.0`) with a dedicated service-account PAT (`manage:*` and `use:mcp` refused).
- A DKG V10 node on loopback (`http://127.0.0.1:9200` by default) where the bridge agent is an active member of the target Context Graph.
- Writable private data directory (`0700`) for SQLite.

## Option 1 — Docker Compose (Recommended for Self-Hosted Operators)

### Attach to existing Wiki.js + DKG node (Default)

The base `docker-compose.yml` starts **only the bridge** (`network_mode: host` on Linux so host-loopback DKG at `127.0.0.1:9200` stays reachable without relaxing loopback binding).

1. Copy `.env.example` to `.env` and replace all `replace-with-*` secrets.
2. Copy `wikijs-dkg.config.example.json` to `wikijs-dkg.config.json` (or generate via `wikijs-dkg init --data-dir /data` using `--token-env` / `--dkg-token-env`) and set `siteId`, `baseUrl`, `contextGraphId`, `namespaces`, and `"dataDir": "/data"`. Because `init` writes `0600` files and the config holds env var names rather than raw secrets, ensure UID `10001` can read it (`chown 10001:10001 wikijs-dkg.config.json` or `chmod 644 wikijs-dkg.config.json`).
3. Create the bind mount owned by the image's non-root user (UID/GID `10001`):
   ```bash
   install -d -m 0700 -o 10001 -g 10001 ./data
   ```
4. Validate configuration and start the bridge:
   ```bash
   docker compose --env-file .env -f docker-compose.yml config --quiet
   docker compose --env-file .env -f docker-compose.yml up -d --build
   ```
5. Check health and status (loopback only):
   ```bash
   curl -s http://127.0.0.1:3928/healthz
   curl -s http://127.0.0.1:3928/status
   ```

> **Note:** On Docker Desktop (macOS/Windows), Linux host networking is unavailable unless Docker Desktop host networking is explicitly enabled. Set `dryRun: false` in `wikijs-dkg.config.json` only after `doctor` and dry-run planning succeed.

### Optional: Start a disposable or new Wiki.js 3.5.0 + PostgreSQL 18 (`docker-compose.new-wiki.yml`)

```bash
docker compose --env-file .env -f docker-compose.yml -f docker-compose.new-wiki.yml up -d
```

- Wiki.js `3.5.0` listens on `127.0.0.1:${WIKIJS_PORT:-3000}` (`/wiki/data`, PostgreSQL `18-alpine` at `/var/lib/postgresql`).
- Complete Wiki.js initial setup in your browser, create a non-admin service account PAT, and set `siteId` and `WIKIJS_TOKEN` before enabling live sync.
- Because `wikijs` runs in the Compose bridge network while `bridge` uses host networking, configure the bridge in **polling mode** (omit `WIKIJS_WEBHOOK_TOKEN`) rather than widening `bridge` HTTP binds beyond loopback.

### Upgrade & Uninstall

- **Upgrade:** `git pull && docker compose up -d --build` (SQLite schema migrations run automatically on open; take a backup first).
- **Uninstall (preserving `./data` and Wiki.js state):**
  ```bash
  docker compose down
  ```
  `docker compose down --volumes` (or `-v`) is irreversible: it deletes the named `wiki-pg` and `wiki-data` volumes created by `docker-compose.new-wiki.yml`. It does not delete the bridge's `./data` bind mount; remove that directory only when you intend to destroy the bridge's SQLite history. Never stop or remove an existing Wiki.js or DKG Edge Node when uninstalling only the bridge.

## Option 2 — Direct Node / CLI Installation

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm build

export WIKIJS_TOKEN=...
export DKG_TOKEN=...
node dist/cli/index.js init --wikijs-url https://wiki.example.org \
  --site-id 0f8fad5b-d9cb-469f-a165-70867728950e \
  --token-env WIKIJS_TOKEN --dkg-token-env DKG_TOKEN \
  --context-graph team-wiki --namespace /docs
node dist/cli/index.js doctor --config ./wikijs-dkg.config.json
node dist/cli/index.js serve --config ./wikijs-dkg.config.json
```

A webhook token is optional. Polling works without one; when present, each token authorizes only the workspaces it is configured for.

## `dkg-integrations` Registry Compatibility

At `OriginTrail/dkg-integrations@d4e575a2`, automated `service` / `agent-plugin` registry installers are not yet shipped upstream. Until upstream supports automated service installs, use Docker Compose or the CLI setup above (`install.kind: "manual"` / CLI instructions).

## Service Endpoints & Shutdown

| Endpoint | Meaning |
| --- | --- |
| `GET /healthz` | Liveness only; `200` while running. |
| `GET /readyz` | `200` after all scheduled workspaces succeed; `503` while starting, degraded, or stopping. |
| `GET /status` | Content-free counts and states (effective dry-run, cycle counters, per-workspace outbox/delivery/proposal counts). |
| `POST /webhook` | Wiki.js lifecycle hint (`404` when no webhook token is configured). Body discarded; cycle re-reads REST. |

`SIGINT`/`SIGTERM` stops HTTP acceptance, cancels timers/wakeups, lets an already-issued request complete, stops at the next work-item boundary, and closes SQLite handles (`stop_grace_period: 30s`). Hard `SIGKILL` or power loss can leave `inflight` outbox rows, which recover on next start without automatic retry of unknown-outcome writes.
