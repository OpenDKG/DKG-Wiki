# Mode B Backup & Restore Runbook

Follow `docs/protocols/RECOVERY_PROTOCOL.md` §3 for full policy rules.
Status: `backup create|verify` is **Implemented** and **Tested with mocks**; full live PostgreSQL + Wiki.js restore drill remains **Proposed** pending Milestone F pilot verification.

## 1. Create a Backup

Take a consistent PostgreSQL dump first (if using `docker-compose.new-wiki.yml` or self-hosted Postgres). With Compose, run the dump inside the database container so no port needs exposing:

```bash
docker compose exec -T postgres pg_dump -Fc -U wiki wiki > /tmp/wiki.pg.dump
```

For a host-installed database, the equivalent is `pg_dump -Fc -h 127.0.0.1 -U wiki wiki > /tmp/wiki.pg.dump`.

Then run the bridge backup command (uses SQLite `VACUUM INTO` and checksums every artefact into `manifest.json`; never contacts DKG or writes credentials):

```bash
node dist/cli/index.js backup create \
  --config ./wikijs-dkg.config.json \
  --out ./backups/2026-11-22 \
  --pg-dump /tmp/wiki.pg.dump \
  --wiki-config /path/to/wiki/config.yml \
  --assets-dir /path/to/wiki/data/uploads
```

Verify the backup immediately and encrypt it before copying off-host:

```bash
node dist/cli/index.js backup verify --manifest ./backups/2026-11-22/manifest.json
```

## 2. Restore Procedure (Clean Host)

1. Verify the backup manifest before touching any target volume:
   ```bash
   node dist/cli/index.js backup verify --manifest /path/to/backup/manifest.json
   ```
   **Stop immediately** if `backup verify` fails on any missing file, checksum mismatch, or SQLite integrity check.
2. Provision a clean host with matching Wiki.js (`>=3.5.0`), PostgreSQL (`>=17`), and Node (`>=22.13.0`) versions.
3. Restore PostgreSQL from `postgres/<dump>` (`pg_restore`) and confirm page and user counts match pre-backup expectations.
4. Restore `wiki-config/<file>` and `assets/` with original ownership/permissions.
5. Start Wiki.js and confirm human login, page read, search, and one attachment render.
6. Copy `sqlite/<workspace>.sqlite` into the `dataDir` configured in `wikijs-dkg.config.json` (`0700` dir, `0600` file).
7. Start the bridge in `mode: protected` (`dryRun: true` first for planning verification) and run `doctor`:
   ```bash
   node dist/cli/index.js doctor --config ./wikijs-dkg.config.json
   ```
8. Run one `sync --dry-run` (and then `sync` with `dryRun: false` once verified). Expect zero new revisions for unchanged pages. Any unexpected revision means the restored Wiki.js database and restored bridge SQLite disagree — stop and reconcile before exporting.

## 3. What This Runbook Does Not Cover

- DKG Shared Working Memory (SWM) contents or TTL expiry (SWM is not a host backup).
- Remote coworker agent caches.
- Unapproved in-flight Wiki.js suggestions if the Postgres dump predates them.
- Backup encryption keys (operator-managed off-host storage; never store backups or `.env` secrets inside DKG).

## 4. Operator RPO / RTO Record

| Metric | Target (operator-set) | Measured drill result |
| --- | --- | --- |
| RPO (accepted wiki writes) | `<= 24h` | TBD (record per drill) |
| RTO (clean host restore) | `<= 60m` | TBD (record per drill) |
| Post-restore duplicate revisions | `0` | TBD |
