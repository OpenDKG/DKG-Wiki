# Containerized Mode A + Mode B Smoke Verification (2026-11-22)

Disposable single-node container verification run on `2026-11-22` against pinned upstream images using isolated high loopback ports (`127.0.0.1:13500`, `127.0.0.1:19200`, `127.0.0.1:13928`) and a disposable `postgres:18-alpine` database. All smoke containers, volumes, and temp directories were removed afterwards via `docker compose down -v`.

## Pinned images

- `ghcr.io/requarks/wiki:3.5.0` (`sha256`/id `36cad3b3bb8b`)
- `postgres:18-alpine` (`4ea77c7055de`)
- `poc/dkg:10.0.27` (`2a70669137cd`)
- `wikijs-dkg:service-test` built from repo `Dockerfile` (`node:22-alpine`, non-root UID/GID `10001`, `read_only: true`)

## Observed behaviours & fixes verified live

1. **Wiki.js `3.5.0` PAT compatibility:**
   - `GET /_api/json` rejects Personal Access Tokens (`403: This endpoint cannot be used with a personal access token.`) while serving the OpenAPI version (`3.5.0`) unauthenticated; `WikiJsClient.getApiVersion` retries `/_api/json` without `Authorization` on `403`.
   - Invalid tokens return HTTP `401` on `/_api/bootstrap`, mapped to `TOKEN_UNAUTHENTICATED`.
2. **DKG `v10.0.27` Knowledge Asset & Context Graph contract:**
   - `POST /api/knowledge-assets` and `POST .../wm/write` reject `{ value, datatype }` objects and require `{ subject, predicate, object: string }` N-Triples string terms; `POST /api/knowledge-assets` returns `status: "draft-open"` without `state`, and `POST .../wm/finalize` returns `assertionVersion: "1"` as a string.
   - `POST .../wm/pull-from` on an unseeded head KA answers `409 UNSEALED_PULL_FROM_BLOCKED`, handled by creating the head KA cleanly.
   - `GET /api/context-graph/:id/participants` returns `allowedAgents: []` for curator-owned/public CGs while `GET /api/context-graph/list` reports `callerInvolved: true`; `assertCurrentMembership` checks `callerInvolved === true` after `listParticipants` succeeds.
3. **End-to-end containerized lifecycle:**
   - `wikijs-dkg doctor --json`: 14/14 checks `ok` (Wiki.js `3.5.0`, SQLite `/data` `0700` / DB `0600`, DKG `10.0.27`, agent DID, subscribed CG member).
   - `wikijs-dkg sync --dry-run --json`: planned 1 page (`/docs/smoke-one`, 26 quads) with zero DKG writes.
   - `docker compose -f docker-compose.yml up` (`serve` in `mode: protected`, `dryRun: false`, `read_only: true`): exported revision and head KAs (`outboxPending: 0`, `localShared: 1`, `/readyz` `200`, `failedCycles: 0`), confirmed 26 quads in DKG `v10.0.27` SWM via `POST /api/query` (`view: "shared-working-memory"`), completed a second poll cycle with zero duplicate revisions, and exited `0` on `SIGTERM` (`docker compose stop`).
   - Mode B `backup create` + `backup verify` on live `pg_dump -Fc` + container SQLite (`VACUUM INTO`, `schemaVersion: 6`): `ok: true`, `artefactsVerified: 2`.

## Remaining unverified scope (Proposed, Milestone F)

- Multi-node peer ACK delivery and cross-node gossip/chat recovery across two live DKG nodes.
- Full clean-host PostgreSQL + Wiki.js + assets + bridge SQLite restore drill.
