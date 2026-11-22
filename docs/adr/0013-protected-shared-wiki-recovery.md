# ADR-0013: Protected Shared Wiki recovery is backup, not federation

- Status: Accepted
- Date: 2026-11-22
- Relates to ADR-0006 (SWM only) and ADR-0011 (Mode A default)

## Context

Three different things are called "recovery" in this project, and they protect
different data:

1. **SWM retention / rehydration** keeps a *revision* readable after the graph TTL.
   It is about the agent-facing knowledge copy.
2. **Mode C federation recovery** reconstructs a *revision history* from peers when
   the author is offline and SWM expired.
3. **Disaster recovery** restores the *wiki host* after a disk, database or host
   loss.

Only the third one restores users, page rules, approvals, comments and assets. A
graph re-share cannot do that. Conversely, a PostgreSQL restore cannot recreate a
revision no bridge retained. Treating any one as a substitute for another produces a
system that looks recoverable and is not.

A Shared Wiki is now the default, so the common failure is "the host died", not "a
peer missed a revision". Mode B must be a first-class, tested workflow.

## Decision

1. **Mode B backs up four artefacts, separately and with checksums** (`mode:
   protected`):
   - PostgreSQL (pages, revisions, users, groups, page rules, comments, approvals);
   - Wiki.js configuration (`config.yml` and referenced secrets/settings);
   - the assets/upload directory;
   - bridge SQLite (revisions, outbox, cursors, audit).
   A manifest records SHA-256 and timestamps; a backup without a valid manifest is
   treated as absent.
2. **The backup lives outside the graph.** Never in a Knowledge Asset, never in chat,
   never in the repository. Backups contain credentials and personal data.
3. **Restore is ordered and verified:** Postgres → config/assets → bridge SQLite →
   start Wiki.js → start bridge → compare page hashes and revision ids → one capture
   cycle. A capture cycle that produces revisions for unchanged pages is a failure,
   not a success.
4. **Graph content newer than the restored wiki is reported, not replayed.** In
   shared mode the wiki is authoritative; the bridge does not use old graph text to
   "fix" a restored wiki.
5. **A restore drill is required before a pilot and after a schema migration.** Its
   result, including failures and RTO, is recorded. A drill that was not run is not a
   pass.
6. **Objectives:** RPO ≤ 24 h for accepted wiki writes (operator-set), RTO ≤ 60 min
   for a 1k-page wiki, zero duplicate revisions after restore.

## Rationale

- **Different data, different mechanism.** Rehydration preserves a revision's hash;
  it cannot restore a user table. A `pg_dump` cannot preserve a DKG envelope. Naming
  them separately prevents a false sense of safety.
- **The wiki is the system of record in Mode A.** If Postgres is lost and only the
  graph survives, the team has lost its wiki, even if some Markdown is still
  readable. Backup is the only honest answer.
- **Checksums and a drill are cheap; a silent bad backup is expensive.** The most
  common disaster is a backup that was never restorable.
- **Not replaying old graph content avoids a second authority.** The restored wiki
  wins; a human may later propose text from the graph.
- **Scope control.** Backup tooling is a small, well-understood surface. Federation
  recovery is a large, optional one. Keeping them apart keeps Mode B shippable.

## Consequences

- The operator needs a backup target and an encryption key outside this system. The
  bridge cannot provide either.
- Mode B is not "high availability". It is restore-from-backup; downtime during
  restore is expected and measured.
- The bridge must expose backup age and last drill result in status, or operators
  will not notice a broken job.
- A backup contains personal data; access control and retention belong to the
  operator's policy, not to the graph's membership.
- Mode C recovery remains available but is documented as a separate, optional
  concern; it is not part of Mode B.

## Alternatives

| Alternative | Rejected because |
| --- | --- |
| Use SWM as the backup | TTL-bounded, no users/rules/assets, and not restorable as a database |
| Only `pg_dump` | Leaves config, assets and bridge state; restore starts but is incomplete |
| Only filesystem snapshot of the VM | Plausible operationally, but still needs a verified restore and a manifest; the four-artefact list keeps it honest |
| Replay graph revisions into a restored wiki | Creates a second authority and can overwrite newer human text |
| Backups in a Knowledge Asset | Credentials and personal data on a knowledge surface; unacceptable |
| No drill, "we have backups" | The failure mode this ADR exists to prevent |
