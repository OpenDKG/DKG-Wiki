# 10 — DEPLOYMENT AND OPERATIONS

- **Issue:** [#37](https://github.com/OpenDKG/DKG-Wiki/issues/37) · Wave 3
- **Status:** Draft for review.

---

## 1. Three modes, one image

| Mode | Processes | Database | DKG | Files | Cost |
| --- | --- | --- | --- | --- | --- |
| **Local** | `api` (serves the built SPA) | SQLite file | local edge node | local directory | none |
| **Self-hosted** | `api`, reverse proxy, PostgreSQL, DKG node | PostgreSQL | shared node | S3-compatible or volume | a server |
| **Hybrid** (R2) | Local instances + central relay | SQLite locally, PostgreSQL centrally | edge nodes + relay | local + central | a server |

The same container runs all three. Mode is configuration. A fork in behaviour is a bug.

---

## 2. Local

```
opendkg init      # chooses data dir, creates SQLite, writes config, starts DKG check
opendkg start     # API + web on 127.0.0.1:3929, worker in-process
opendkg doctor    # verifies database, migrations, DKG reachability, disk space
opendkg export    # one archive with database, uploads and manifest
```

| Path | Default |
| --- | --- |
| Data | `%LOCALAPPDATA%\OpenDKG` (Windows), `~/.local/share/opendkg` (Linux/macOS) |
| Database | `<data>/opendkg.db` (WAL enabled) |
| Uploads | `<data>/files/` |
| Logs | `<data>/logs/opendkg-YYYY-MM-DD.jsonl` |
| Port | 3929 |

Local binds to loopback only. There is no remote access mode in R1 — a user who needs it should use Self-hosted.

---

## 3. Self-hosted

```yaml
api:        image opendkg/workspace:0.1
            env: DATABASE_URL, DKG_URL, DKG_TOKEN, SESSION_KEY, STORAGE_*
            healthcheck: /readyz
postgres:   16, volume, daily backup job
proxy:      TLS termination, HSTS, request size limit
dkg:        edge node, own volume, own token
```

Requirements: 2 vCPU, 4 GB RAM, 20 GB disk for a five-person team. Add 100 MB per 1 000 pages and 5 MB per 1 000 chat messages.

---

## 4. Configuration

| Variable | Required | Notes |
| --- | --- | --- |
| `DATABASE_URL` | self-hosted | `sqlite:<path>` accepted in Local |
| `DKG_URL` | yes | loopback or private network; never public in R1 |
| `DKG_TOKEN` | yes | node token, write-only capability |
| `SESSION_KEY` | yes | 32 bytes, generated at init, never reused across environments |
| `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY_PATH`, `GITHUB_WEBHOOK_SECRET` | optional | GitHub integration |
| `STORAGE_KIND`, `STORAGE_PATH` / `S3_*` | yes | files |
| `PORT`, `HOST` | no | defaults 3929, 127.0.0.1 |

Invalid configuration fails at startup with the variable name and the reason. The app never starts in a half-configured state.

---

## 5. Migrations and upgrades

- Migrations are forward-only, numbered, and shipped in the image.
- Startup runs migrations only when `MIGRATE_ON_START=true` (default in Local, explicit in Self-hosted).
- Before any migration: automatic backup of the database file (Local) or a `pg_dump` checkpoint (Self-hosted), retained for seven days.
- A failed migration leaves the service unready and the backup intact; it does not partially apply (each migration is transactional where the dialect allows).
- Rollback is restore-from-backup plus the previous image tag. Schema downgrades are not supported.

**Upgrade sequence:** backup → pull image → stop → start with migration → `/readyz` → smoke check (`/healthz`, one node read). Documented as a runbook, tested on every release.

---

## 6. Backup and restore

| Mode | What | How | Verified by |
| --- | --- | --- | --- |
| Local | database, uploads, manifest | `opendkg export` (zip, encrypted) | import into a temp dir and compare node + revision hashes |
| Self-hosted | `pg_dump`, uploads bucket, manifest | nightly cron, off-site copy | monthly restore drill |

Retention: 7 daily, 4 weekly, 3 monthly. A backup that has never been restored is not a backup.

**Restore:** stop → restore database and uploads → `opendkg doctor --deep` (hash chain + revision spot check) → start. The deep check is the acceptance criterion, not "the service started".

---

## 7. Health, logs and metrics

- `/healthz` — process only.
- `/readyz` — database, migrations, DKG reachability, storage writability. Returns 503 with a reason code, never content.
- Logs: JSON lines, request id, principal, workspace, duration; redaction applied (`09` §7).
- Metrics (Prometheus-compatible in Self-hosted): request rate/latency, outbox depth and age, delivery state counts, job failures, DB pool, disk.

Alerts worth having on day one: outbox age > 10 min, `FAILED_RETRY` > 1 % of published revisions, `/readyz` failing for 2 minutes, disk > 85 %.

---

## 8. Local → Self-hosted migration (zero data loss)

1. `opendkg export` on the local instance (quiesced: stop the service).
2. Provision PostgreSQL and the new instance with an empty schema.
3. `opendkg import <archive>`: streams nodes, links, revisions, events and uploads; preserves ids, versions and event chain.
4. `opendkg doctor --deep` on the target compares counts and the chain head.
5. Switch the team's URL; the local instance remains read-only for a week as a fallback.

Ids are preserved, so links from GitHub, agents and bookmarks keep working. The only thing that changes is the base URL.

**Hybrid (R2)** reuses the same archive format with incremental bundles; the migration tool is the sync tool.

---

## 9. Runbooks

| Runbook | When |
| --- | --- |
| Service will not start | configuration error, failed migration, locked database |
| Deliveries failing | DKG node down, peer unreachable, 413 bug |
| Restore a deleted node | soft delete, revision restore, backup restore |
| Rotate an agent token | leak, departure, expiry policy |
| Replace a DKG node | new node, re-publish from archive, verify fidelity |
| Disk full | prune logs, prune snapshots, move uploads |

Each runbook states the symptom, the check, the action and the rollback. No runbook says "restart and hope".

---

## 10. Release checklist

1. CI green on the release commit.
2. Migration tested from the previous release's schema.
3. Backup + restore drill on a copy.
4. `/readyz` and the core loop exercised against a real DKG node.
5. Security suite from `09` §12 passing.
6. Changelog and upgrade notes written.
7. Rollback image tagged and documented.

---

## 11. Open questions

1. **SQLite in Self-hosted** — supported for a two-person team or refused outright? Refusing keeps one code path honest; allowing it lowers the entry cost.
2. **Windows service packaging** — Local is CLI-first; does the team need an installer in R1?
3. **Object storage in Local** — filesystem only, or optional S3 for a NAS?
4. **Migration window** — `opendkg import` is offline by design; measure a 50k-node import before promising a duration.
