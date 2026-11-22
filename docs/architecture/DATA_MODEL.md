# Data model

A revision is a **content-addressed, immutable record** shared through one DKG
Context Graph. In the default **Mode A** there is one authoritative Wiki.js
installation; the same record is used when optional **Mode C** federates several
(ADR-0011). Two representations exist: the RDF envelope inside a DKG Knowledge
Asset, and the local SQLite copy that must survive longer than the graph's memory
does.

Nothing here is an upstream requirement except the 60,000-byte literal ceiling and
the 256 KiB chat body cap (confirmed, `docs/research/UPSTREAM_RESEARCH.md`).
Vocabulary, identity, names and budgets are this project's decisions (ADR-0005,
ADR-0009).

## 1. Identity

```
globalPageId = "urn:uuid:<uuidv4>"        # immutable, assigned once, never derived
pageKey      = sha256(globalPageId)[0:16] # names KA names and IRIs only
workspaceShort = sha256(workspaceId)[0:8] # names the per-workspace head KA
revisionId   = "sha256:" + hex(sha256(JCS(revisionDocument)))
contentHash  = "sha256:" + hex(sha256(markdown utf-8 bytes))
```

- `workspaceShort` is derived only from this workspace's `workspaceId`; it never
  appears in a revision id and never changes when the workspace is renamed.
- `revisionId` and `contentHash` are lowercase hex. Any display shortening is
  presentation only.

- **`globalPageId` is independent of every local identifier.** It does not change
  when the page is renamed, moved between locales or namespaces, deleted, restored,
  or re-created on another wiki. It is not `siteId`, not `wikiPageId`, not the path.
- A local wiki page joins the network by being exported once: the bridge mints the
  `globalPageId` (UUIDv4, node `crypto.randomUUID`) and records the mapping. The
  same page on another installation always has a different local id; that is the
  point.
- A **rename is a new revision**, because `path` is part of the revision identity.
  History follows `globalPageId`; the address does not follow the page.
- `pageKey` exists only because KA names are opaque and bounded; it is derived from
  the global id, so it is identical for every installation that has the page.
- `revisionId` is **semantic**, not transport-derived: it covers what the revision
  means, not how it was chunked or when it was sent. The same meaning from the same
  author produces the same id, and therefore the same KA name — which is what makes
  a duplicate export harmless. Different authors with identical content converge by
  content hash instead (§4).

### Revision identity document (RFC 8785 JCS)

```json
{
  "authorIdentity": "did:dkg:agent:<address-or-id>",
  "contentHash": "sha256:…",
  "deleted": false,
  "locale": "en",
  "pageId": "urn:uuid:…",
  "parentRevisionIds": ["sha256:…"],
  "path": "/docs/onboarding",
  "schemaVersion": 2,
  "title": "Onboarding"
}
```

Rules, asserted by tests:

- Canonical JSON per RFC 8785 (JCS): keys sorted by UTF-16 code unit, no
  insignificant whitespace, UTF-8, no trailing newline.
- `revisionId = sha256(JCS(document))`. Excluded on purpose: `createdAt`, chunking
  parameters, chunk count, and `originWorkspace` — none of them change meaning, and
  including them would make retries and re-chunking produce new ids.
- `parentRevisionIds` is `[]` for a genesis revision, exactly one id for a
  fast-forward edit, and two or more only for an explicit **merge** revision.
- `authorIdentity` is the DKG agent identity of the exporter. It is an attribution
  claim, not a cryptographic proof: Knowledge Asset storage does not sign quad
  content (residual risk R5). Integrity is proven by `revisionId` + `contentHash`;
  membership is proven by the Context Graph.
- `deleted: true` with `contentHash` over the empty string is a tombstone.

### KA and IRI naming

```
KA    wj-rev-<pageKey>-<revIdShort>          immutable, content-addressed
KA    wj-rev-<pageKey>-<revIdShort>-p<N>     part N when one KA exceeds maxKaBytes
KA    wj-head-<pageKey>-<workspaceShort>     advisory, per workspace
IRI   wjd:rev/<pageKey>/<revIdShort>
IRI   wjd:chunk/<pageKey>/<revIdShort>/<index>
IRI   wjd:head/<pageKey>/<workspaceShort>
```

`revIdShort` is the first **16** hex characters of the digest by default. Before
write it is checked against the local `revisions.ka_name` values; on a genuine
collision (same KA name, different `revisionId`) it widens deterministically to
24, 32, 48, then 64 hex characters. A widened name covers every part of that
revision. `SHARE_OWNER_CONFLICT` whose KA carries the same `wjd:revisionId` is a
duplicate export, not a collision. The head is per workspace because **acceptance
is local** (§4); it is a cache, never the conflict resolver.

## 2. Revision envelope (revision KA content)

P2 writes exactly these predicates; P3 parses the same set. Every object is a
literal unless the table says IRI. Order below is the serialization order used by
the quad builder and the dry-run digest.

```
@prefix wjd: <https://wikijs-dkg.opendkg.org/ns#> .

wjd:rev/1a2b3c4d5e6f7788/9f3c2a1b4d5e6f70
  a wjd:Revision ;                                         # IRI object
  wjd:schemaVersion 2 ;                                    # xsd:integer, always 2
  wjd:revisionId "sha256:9f3c…" ;
  wjd:pageId "urn:uuid:5b0e…" ;
  wjd:parentRevisionId "sha256:7a11…" ;                    # 0..n, input order
  wjd:authorIdentity "did:dkg:agent:0xabc…" ;
  wjd:authorType "agent" ;                                 # human | agent | service
  wjd:originWorkspace "urn:uuid:…" ;                       # informational
  wjd:originNodeIdentity "12D3Koo…" ;                      # informational
  wjd:operation "update" ;                                 # create|update|rename|delete|restore|merge
  wjd:path "/docs/onboarding" ;
  wjd:locale "en" ;
  wjd:title "Onboarding" ;
  wjd:contentHash "sha256:4d2e…" ;
  wjd:byteLength 84213 ;                                   # xsd:integer, UTF-8 bytes
  wjd:chunkCount 3 ;                                       # xsd:integer
  wjd:deleted false ;                                      # xsd:boolean
  wjd:format "markdown" ;
  wjd:policyVersion 1 ;                                    # xsd:integer
  wjd:createdAt "2026-11-21T10:04:05.000Z"^^xsd:dateTime ;
  wjd:presentation "{\"description\":\"…\",\"links\":[],\"sources\":[],\"tags\":[]}" .
```

- `wjd:presentation` is **exactly** RFC 8785 JCS of
  `{description, links, sources, tags}` — keys in that canonical (sorted) order,
  no whitespace. It is the only place those fields appear, and it is not part of
  `revisionId`.
- `wjd:schemaVersion` is the literal integer `2` (`REVISION_SCHEMA_VERSION`).
- `wjd:deleted` is `true` iff `operation = "delete"`; a tombstone keeps
  `wjd:contentHash` over the empty string and has no chunk.
- `originWorkspace`, `originNodeIdentity` and `createdAt` are advisory provenance.
  A rehydrated copy preserves every other field byte for byte (ADR-0006,
  recovery §5).
- The envelope and its chunks live in one KA, so a revision is one unit of
  replication (ADR-0005). When split (§2.1), each part repeats the full envelope.

Chunk triples (same KA):

```
wjd:chunk/1a2b3c4d5e6f7788/9f3c2a1b4d5e6f70/0
  a wjd:Chunk ;
  wjd:of wjd:rev/1a2b3c4d5e6f7788/9f3c2a1b4d5e6f70 ;  # IRI object
  wjd:index 0 ;                                      # xsd:integer
  wjd:total 3 ;                                      # xsd:integer
  wjd:sha256 "…" ;                                   # lowercase hex, no prefix
  wjd:body "# Onboarding\n\n…" .
```

Reassembly is `chunks.sort(index).map(body).join('')`; the result must hash to
`contentHash`. `wjd:sha256` is the SHA-256 of that chunk's UTF-8 bytes as lowercase
hex (no `sha256:` prefix, unlike `contentHash`). A chunk whose `sha256` does not
match its body is corruption, not "close enough".

### 2.1 Oversized revisions

| Part | KA name | Contents |
| --- | --- | --- |
| 1 | `wj-rev-<pageKey>-<revIdShort>` | full envelope + `wjd:partName "<name>"` per later part + first chunk group |
| N ≥ 2 | `wj-rev-<pageKey>-<revIdShort>-p<N>` | full envelope + its chunk group |

- Split threshold is `maxKaBytes` (default 3 MiB) measured as the UTF-8 byte
  length of the JSON quad array the node receives, with headroom reserved for the
  manifest; part 1 is re-checked after its `wjd:partName` quads are appended and
  yields chunks to part 2 if the manifest pushes it over the limit.
- Chunk indices are global to the revision (`wjd:index` 0..n-1 across all parts);
  no body byte is truncated. P3 reads the base KA, follows every `wjd:partName`
  literal, and concatenates by `wjd:index`.
- A single part is the normal case and has no `wjd:partName` triples.

### Budgets

| Limit | Value | Source |
| --- | --- | --- |
| Serialized RDF literal ceiling | 60,000 Java MUTF-8 bytes | DKG `rdf-literal-size.ts`, confirmed |
| Bridge chunk budget | 48 KiB serialized (`chunkBudgetBytes`) | conservative, this project |
| Envelope + chunks per KA | 3 MiB (`maxKaBytes`) | this project |
| Chunk size measurement | escaped body + quotes + `^^xsd:string` | DKG `large-content.md` |
| Chat fragment | 64 KiB raw per message (≈85 KiB base64) | derived from the confirmed 256 KiB body cap |


## 3. Head KA (advisory)

```
wjd:head/1a2b3c4d5e6f7788/0a1b2c3d
  a wjd:Head ;
  wjd:pageId "urn:uuid:5b0e…" ;
  wjd:workspace "urn:uuid:…" ;
  wjd:acceptedHead "sha256:9f3c…" ;     # 0..n — the local acceptance set
  wjd:proposedTip "sha256:aa01…" ;      # 0..n — retained divergent branches
  wjd:updatedAt "…"^^xsd:dateTime ;
  wjd:generation 7 .                    # xsd:integer, monotonic per workspace
```

- The head IRI suffix is `workspaceShort = sha256(workspaceId)[0:8]`, so two
  workspaces never write the same head subject.
- `generation` increases by one on every successful head write for that
  `(workspace, page)`; a reader ignores a lower generation than one it already
  holds. There is no `selectedHead` yet: conflict resolution is a merge revision
  (§4), not a head flag.
- Written by the exporting/accepting workspace after the revision is shared, never
  before, so a reader following the head never sees a dangling pointer.
- WM writes append, so a head KA may retain older `wjd:acceptedHead`,
  `wjd:proposedTip`, `wjd:updatedAt` and `wjd:generation` literals. The greatest
  `generation` is the current snapshot marker; a head is always advisory and is
  never used to resolve a conflict.
- **Not authoritative.** Acceptance is per workspace, so two workspaces can
  legitimately disagree about the head. Readers reconstruct tips from `revisions`
  when the head is older than the newest revision they know, and must never resolve
  a conflict by "latest head wins".
- Head updates are read-modify-write inside one KA (`wm/pull-from` → `wm/write` →
  `wm/finalize` → `swm/share`). A failed head update is not data loss.

## 4. Concurrency model (revision DAG)

Each page is a DAG of revisions. The local acceptance state is the only place where
"what is current" is decided:

```
accepted        applied to this wiki (or content-equal to an applied revision)
proposed        verified and retained, not applied: it diverged from the tips
superseded      a later merge revision cites it as a parent and resolved it
```

Inbound decision table:

| Incoming | Condition | Action |
| --- | --- | --- |
| Fast-forward | `parents ⊇ acceptedTips` and `|tips| = 1` | Apply, tip becomes the new revision |
| Merge | `acceptedTips ⊂ parents` (every tip cited) | Apply, tips collapse to the merge revision |
| Content-equal sibling | same `parentRevisionIds` and same `contentHash` as a tip | Mark accepted, do not apply, no conflict |
| Divergent branch | parents do not include every accepted tip | Retain as `proposed`, do not apply, notify |
| Gap | an unknown parent id | Retain, request recovery for that id, do not apply |

- There is **no silent last-writer-wins** and no graph-side merge UI. Both
  divergent revisions stay readable.
- Reconciliation is deterministic and explicit: a resolver (human via the wiki, or
  an agent via MCP) produces a revision whose `parentRevisionIds` contain **every**
  current tip, sorted by revision id. The bridge refuses a merge that drops a tip —
  that is how a conflict would otherwise be silently lost.
- **An ordinary save is not a resolution.** While a page is divergent, outbound
  capture is suspended; the resolver must act explicitly, because the person editing
  the page can only see one branch.
- Ordering for display is `(parentRevisionIds, revisionId)`; never wall-clock.

## 5. Local SQLite schema (bridge-local)

One database per workspace. Bodies are retained here past SWM expiry; that is the
durability guarantee, not the graph (ADR-0009). `schema_meta.version` is `3`; a v2
store migrates in place by adding `revisions.operation` (default `update`), and any
other version is refused at startup.

```sql
CREATE TABLE schema_meta (version INTEGER NOT NULL);

CREATE TABLE workspace (
  workspace_id TEXT PRIMARY KEY,        -- urn:uuid:…
  site_id TEXT NOT NULL,
  context_graph_id TEXT NOT NULL,
  namespaces_json TEXT NOT NULL,        -- allowlist of path prefixes
  role TEXT NOT NULL,                   -- primary | replica
  created_at TEXT NOT NULL,
  UNIQUE (site_id, context_graph_id)
);

CREATE TABLE page_state (
  context_graph_id TEXT NOT NULL,
  global_page_id TEXT NOT NULL,
  wiki_site_id TEXT NOT NULL,
  wiki_page_id TEXT,                    -- null until the page exists locally
  path TEXT NOT NULL,
  locale TEXT NOT NULL,
  is_private_flag INTEGER NOT NULL DEFAULT 1,  -- 1 = never export (safe default)
  accepted_head_ids_json TEXT NOT NULL, -- 0..n revision ids
  last_applied_rev_id TEXT,             -- newest revision applied to this wiki
  last_exported_rev_id TEXT,            -- newest revision exported from this wiki
  wiki_version_id TEXT,
  state TEXT NOT NULL,                  -- pending | synced | divergent | blocked_locked
                                        -- | path_conflict | tombstoned | error
  last_error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (context_graph_id, global_page_id)
);
CREATE UNIQUE INDEX page_state_path ON page_state(wiki_site_id, path, locale);

CREATE TABLE revisions (
  revision_id TEXT PRIMARY KEY,         -- content-addressed, immutable
  global_page_id TEXT NOT NULL,
  parents_json TEXT NOT NULL,           -- [] | [id] | [id, id, …]
  author_identity TEXT NOT NULL,
  origin_workspace_id TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  path TEXT NOT NULL,
  locale TEXT NOT NULL,
  title TEXT NOT NULL,
  operation TEXT NOT NULL,              -- create | update | rename | delete | restore | merge
  deleted INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  body BLOB,                            -- zlib-encoded Markdown; NULL only for tombstones
  chunk_hashes_json TEXT NOT NULL,
  ka_name TEXT,
  acceptance TEXT NOT NULL,             -- accepted | proposed | superseded
  received_at TEXT NOT NULL,
  applied_at TEXT
);
CREATE INDEX revisions_page ON revisions(global_page_id, received_at);

CREATE TABLE peer_ack (
  peer_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  global_page_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  acked_at TEXT NOT NULL,
  PRIMARY KEY (peer_id, global_page_id, revision_id)
);

CREATE TABLE peer_message (             -- /api/chat dedupe + per-peer cursor
  message_id TEXT PRIMARY KEY,
  peer_id TEXT NOT NULL,
  kind TEXT NOT NULL,                   -- replica-ack | workspace-inventory | recovery-request
  received_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  handled INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE, -- sha256(workspaceId|pageId|revisionId|kind)
  context_graph_id TEXT NOT NULL,
  global_page_id TEXT NOT NULL,
  kind TEXT NOT NULL,                   -- revision | head | tombstone | ack | recovery
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL,                  -- pending | inflight | awaiting_recovery | done | failed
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
  id TEXT PRIMARY KEY,                  -- e.g. "inbound:cg-1", "outbound:recent"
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

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  principal TEXT NOT NULL,
  action TEXT NOT NULL,
  context_graph_id TEXT,
  target_context_graph_id TEXT,         -- CROSS_GRAPH_MOVE_BLOCKED destination
  global_page_id TEXT,
  revision_id TEXT,
  submission_id TEXT,                   -- approvals proposal, when one exists
  ka_name TEXT,                         -- Knowledge Asset this action targets
  idempotency_key TEXT,                 -- outbox key for a retried action
  outcome TEXT NOT NULL,
  error_code TEXT
);
```

Notes that matter:

- `page_state` is the required mapping
  `(contextGraphId, global_page_id) ↔ (wiki_site_id, wiki_page_id, path, locale,
  last_applied_rev_id, last_exported_rev_id)`.
- Two `global_page_id`s may never share one `(wiki_site_id, path, locale)`. A
  collision is a `path_conflict` requiring a human, not an overwrite; the unique
  index `page_state_path` enforces it and the scanner detects it before an upsert.
- `is_private_flag` defaults to **1**: a page whose privacy signal is unknown is
  not exported.
- `revisions` is append-only. A trigger allows an `UPDATE` only from
  `acceptance = 'proposed'` to `accepted` or `superseded`, with every identity and
  content column unchanged; a second trigger rejects `DELETE`.

## 6. Why not a single head or a mailbox

- **No global head.** "Current" is a workspace-local decision; a shared mutable head
  would be a last-writer-wins register in disguise.
- **No mailbox as the source of truth.** `/api/chat` is E2E encrypted and durable
  for only 24 h; it is a coordination channel, not storage (ADR-0006).
- **No CRDT.** Character-level convergence would need a shared editing session;
  revisions plus an explicit merge already give correct, auditable convergence for
  whole-page Markdown, which is what Wiki.js stores.

## 7. What is deliberately absent

- No full page mirror beyond `revisions` (which is the durable copy and is pruned
  only by operator policy, never automatically before SWM expiry plus a margin).
- No tokens, no user emails, no personal data beyond `authorIdentity` of the DKG
  agent. The local wiki user id is **not** exported.
- No VM/on-chain artefacts in MVP.
