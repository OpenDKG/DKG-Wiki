# Data model

Two representations of the same revision: an RDF envelope inside a DKG Knowledge
Asset, and a local SQLite index used for idempotency and recovery.

Nothing here is an upstream requirement except the 60,000-byte literal ceiling
(confirmed, `docs/research/UPSTREAM_RESEARCH.md`). Vocabulary, names, and budgets
are this project's decisions (ADR-0005).

## 1. Identity

```
pageKey  = sha256(siteId + "\u0000" + pageId).slice(0, 16)      # stable, opaque
rev      = monotonic capture counter for that page                # 1, 2, 3 …
revIri   = wjd:rev/<pageKey>/<rev>
chunkIri = wjd:chunk/<pageKey>/<rev>/<index>
headIri  = wjd:head/<pageKey>
```

- KA names: `wj-rev-<pageKey>-r<rev>` and `wj-head-<pageKey>` (one head KA per page).
- KA names are constants of the bridge; the IRI is what agents cite.
- A rename does not change `pageId`, so it produces a new revision of the same
  sequence with a new `path` — history follows the page, not the address
  (ADR-0005). A delete produces a tombstone revision.

## 2. Revision envelope (revision KA content)

```
@prefix wjd: <https://wikijs-dkg.opendkg.org/ns#> .

wjd:rev/1a2b3c4d5e6f7788/12
  a wjd:Revision ;
  wjd:envelopeVersion 1 ;
  wjd:siteId "0f8fad5b-d9cb-469f-a165-70867728950e" ;
  wjd:pageId "9b2f…" ;
  wjd:path "/docs/onboarding" ;
  wjd:locale "en" ;
  wjd:title "Onboarding" ;
  wjd:revision 12 ;
  wjd:wikiVersionId "c1d2…" ;
  wjd:updatedAt "2026-11-21T10:04:05.000Z"^^xsd:dateTime ;
  wjd:sourceSha256 "…" ;
  wjd:byteLength 84213 ;
  wjd:chunkCount 3 ;
  wjd:deleted false ;
  wjd:prev wjd:rev/1a2b3c4d5e6f7788/11 ;
  wjd:envelope "{\"v\":1,\"path\":\"/docs/onboarding\",…}" ;
  wjd:head wjd:head/1a2b3c4d5e6f7788 .
```

`wjd:envelope` is the same facts as a compact JSON literal so a consumer can parse
one literal instead of a graph. It is canonical: keys sorted, no insignificant
whitespace, UTF-8, no trailing newline. `sourceSha256` covers the Markdown body
plus those envelope fields, so metadata-only edits are still detectable.

Chunk triples (same KA):

```
wjd:chunk/1a2b3c4d5e6f7788/12/0
  a wjd:Chunk ;
  wjd:of wjd:rev/1a2b3c4d5e6f7788/12 ;
  wjd:index 0 ;
  wjd:total 3 ;
  wjd:sha256 "…" ;
  wjd:body "# Onboarding\n\n…" .
```

### Budgets

| Limit | Value | Source |
| --- | --- | --- |
| Serialized RDF literal ceiling | 60,000 Java MUTF-8 bytes | DKG `rdf-literal-size.ts`, confirmed |
| Bridge chunk budget | 48 KiB serialized (`chunkBudgetBytes`) | conservative, this project |
| Envelope + chunks per KA | 3 MiB (`maxKaBytes`) | this project |
| Chunk size measurement | escaped body + quotes + `^^xsd:string` | DKG `large-content.md` |

A page whose envelope can never fit is written as multiple revision KAs with a
suffix (`…-r12-p2`) and a manifest revision linking them. This path is planned, not
implemented; it is a P2 task with a test.

## 3. Head KA

```
wjd:head/1a2b3c4d5e6f7788
  a wjd:Head ;
  wjd:siteId "…" ; wjd:pageId "…" ;
  wjd:current wjd:rev/1a2b3c4d5e6f7788/12 ;
  wjd:currentRevision 12 ;
  wjd:wikiVersionId "c1d2…" ;
  wjd:updatedAt "…"^^xsd:dateTime ;
  wjd:deleted false .
```

Head updates are read-modify-write inside one KA: create `wj-head-<key>` on first
capture; afterwards `wm/pull-from` → `wm/write` (replace `wjd:current*`) →
`wm/finalize` → `swm/share`. A failed head update is not a data-loss event: the
revision KA is authoritative and the next cycle repairs the head.

## 4. Tombstones and restore

- Delete → revision with `wjd:deleted true`, no chunk triples, `sourceSha256` over
  the deleted marker, `wjd:prev` intact.
- Restore from the Wiki.js recycle bin → ordinary revision, `deleted false`.
- Readers treat the latest revision per page as current; a tombstone means "page
  no longer exists in the wiki", not "forget history".

## 5. SQLite schema (bridge-local)

```sql
CREATE TABLE schema_meta (version INTEGER NOT NULL);

CREATE TABLE page_state (
  site_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  path TEXT NOT NULL,
  locale TEXT NOT NULL,
  head_ka TEXT,
  current_rev INTEGER,
  wiki_version_id TEXT,
  source_sha256 TEXT,
  state TEXT NOT NULL,            -- pending | synced | tombstoned | error
  last_error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (site_id, page_id)
);

CREATE TABLE revision_cache (       -- bodies kept for replay without re-reading
  rev_iri TEXT PRIMARY KEY,
  page_key TEXT NOT NULL,
  rev INTEGER NOT NULL,
  body BLOB NOT NULL,             -- zlib-compressed Markdown
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  site_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  kind TEXT NOT NULL,             -- revision | head | tombstone | note
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL,            -- pending | inflight | awaiting_recovery | done | failed
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  recovery_job_id TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE dkg_job (
  job_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  ka_name TEXT,
  state TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE sync_cursor (
  id TEXT PRIMARY KEY,            -- e.g. "recent"
  value TEXT NOT NULL
);

CREATE TABLE webhook_delivery (
  id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL,
  event TEXT NOT NULL,
  site_id TEXT,
  page_id TEXT,
  remote_addr TEXT,
  accepted INTEGER NOT NULL
);
```

`idempotency_key = sha256(siteId|pageId|wikiVersionId|sourceSha256|envelopeVersion)`.
Any replay of the same key is a no-op, which is what makes webhook duplicates,
poll overlap, and crash retries safe.

## 6. What is deliberately absent

- No full page mirror on disk beyond `revision_cache` (bounded, pruned after the
  outbox drains past the revision).
- No tokens, no user emails, no personal data beyond `pageId` and optional author
  id if the wiki returns one (P1 decides; if present it is treated as personal data
  and excluded from envelopes by default).
- No VM/on-chain artefacts in MVP.
