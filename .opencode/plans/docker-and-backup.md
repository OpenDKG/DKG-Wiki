# Docker packaging and Mode B backup — Milestones D2–D3 & E

## Scope

Approved execution on `/root/wikijs-dkg` branch `feat/docker-and-backup` from `main` (`40f998c2`).
Implements:
1. Bridge-only multi-stage `Dockerfile`, `.dockerignore`, `.env.example`, `docker-compose.yml` (`bridge` default using host networking for loopback DKG), and optional `docker-compose.new-wiki.yml` (`ghcr.io/requarks/wiki:3.5.0` + `postgres:18-alpine`), plus updated `docs/INSTALL.md`, `README.md`, `docs/BACKLOG.md`, and `.github/workflows/ci.yml`.
2. Mode B backup & manifest verification (`src/sync/backup.ts`, `src/cli/backup.ts`, `Store.backupTo` via `VACUUM INTO`, `wikijs-dkg backup create|verify`, `docs/RUNBOOK_BACKUP.md`) + `tests/unit/backup.test.ts` and `tests/integration/backup.test.ts` (`TEST_PLAN.md` §4.4).

## Acceptance

- Container image builds cleanly with frozen lockfile, non-root user, working `better-sqlite3`, Node-native `/healthz` check, zero lifecycle install scripts.
- Base `docker-compose.yml` starts only the bridge (attaching to existing Wiki.js + DKG) and validates without `.env`/`POSTGRES_PASSWORD`; `docker-compose.new-wiki.yml` validates cleanly with `.env.example`.
- `wikijs-dkg backup create` produces a SHA-256 checksummed manifest + consistent SQLite snapshot (`VACUUM INTO`) without reading or exposing credentials or calling DKG/chat; `backup verify` fails closed on missing or tampered artefacts.
- All existing 293 tests plus new backup unit/integration tests pass.

## Proof commands

```sh
pnpm check:forbidden
pnpm typecheck
pnpm test
pnpm build
node dist/cli/index.js --help
docker build -t wikijs-dkg:service-test .
docker run --rm --network none --entrypoint node wikijs-dkg:service-test --input-type=module -e 'import Database from "better-sqlite3"; const db = new Database(":memory:"); console.log(db.prepare("select 1 as ok").get()); db.close()'
docker compose -f docker-compose.yml config --quiet
docker compose --env-file .env.example -f docker-compose.yml -f docker-compose.new-wiki.yml config --quiet
```
