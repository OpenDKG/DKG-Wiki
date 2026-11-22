# Running the bridge service

Status: **Implemented**, **tested with mocks**. No container image, packaged
installer or production deployment is claimed by this increment.

## Prerequisites

- Node `>=22.13.0`, pnpm `10.32.1`.
- Wiki.js `>=3.2.0` (suggestions and drafts need `>=3.5.0`) with a service-account
  PAT. The token must not hold `manage:*` or `use:mcp`.
- A DKG V10 node on loopback (`http://127.0.0.1:9200` by default) where the bridge
  agent is a current member of every configured Context Graph.
- A writable private data directory for SQLite.

## Build and configure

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
```

A webhook token is optional. Polling works without one; when present, each token
authorizes only the workspaces it is configured for.

## Start the service

```bash
node dist/cli/index.js serve --config ./wikijs-dkg.config.json
# or the package entry point
pnpm start
```

The service binds `127.0.0.1` by default. `--host 127.0.0.1` and `--host ::1` are the
only accepted addresses; there is no LAN or wildcard bind. Use `--port <n>` (default
`3928`) and `--dry-run` to add planning. `config.dryRun || --dry-run` is
authoritative: with the default `dryRun: true`, the service plans and never shares,
drains, repairs heads, applies pages or submits proposals.

`mcp` is a separate command for the agent surface; `serve` does not proxy it.

## Endpoints

| Endpoint | Meaning |
| --- | --- |
| `GET /healthz` | Liveness only; `200` while the process runs. |
| `GET /readyz` | `200` after a successful permitted cycle; `503` while starting, degraded or stopping. In planning it says `plannerOnly: true`. |
| `GET /status` | Content-free counts and states: effective dry-run, cycle timing/counters, per-workspace outbox/delivery/proposal counts. No page text, titles, paths or upstream error text. |
| `POST /webhook` | Wiki.js lifecycle hint. Disabled (`404`) when no webhook token is configured. The body is discarded; the cycle re-reads authenticated content. |

## Shutdown

`SIGINT`/`SIGTERM` stops new HTTP acceptance, cancels the next timer and webhook
wakeup, and lets a running cycle finish the work item or request already issued. The
service then stops at the next workspace/outbox/inbound item boundary and closes its
SQLite handles. A second `close`/signal is a no-op.

Limits: an upstream request already in flight is not aborted, so shutdown waits for
that request or the HTTP client timeout. A hard `SIGKILL`, container stop timeout or
power loss can leave an outbox row `inflight`; the next start resets rows without a
recovery job. There is no exactly-once promise and no automatic retry of a mutation
whose outcome is unknown.
