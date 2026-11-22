# ADR-0005: One revision = one content-addressed envelope KA with ordered chunks

- Status: Accepted
- Date: 2026-11-21 (revised for multi-node replication)

## Context

DKG rejects any single serialized RDF literal above 60,000 Java MUTF-8 bytes
(Blazegraph's ~64 KB string limit; confirmed in `docs/use-dkg/large-content.md` and
`packages/core/src/rdf-literal-size.ts`). Wiki pages are whole-page Markdown and
regularly exceed that. Upstream's documented remedy is chunking with a stable id,
an integer part index, and a total count, measured on the serialized literal.

The first draft of this decision assumed one authoritative wiki and a per-site
counter (`rev = 1, 2, 3…`). That is wrong once several independent installations
exchange revisions: a counter identifies a revision only inside one installation,
and a rename would either fork history or reuse a number. The design needs an
identity that every node computes the same way and can verify.

Three shapes were possible:

1. One KA per chunk, linked by a manifest KA.
2. One KA per revision, containing the envelope plus all chunks.
3. External blob store plus pointer triples.

## Decision

Option 2, with **content-addressed revision identity** and an advisory head:

- `revisionId = sha256(JCS(revision document))`, where the document is the
  semantic fields only: `schemaVersion`, `pageId`, `parentRevisionIds`,
  `authorIdentity`, `path`, `locale`, `title`, `deleted`, `contentHash`
  (`docs/architecture/DATA_MODEL.md` §1). Transport fields — chunking, timestamps,
  origin workspace — are excluded, so retries and re-chunking do not mint new ids.
- `pageId` is an immutable `urn:uuid`, independent of `siteId`, `wikiPageId` and
  `path`. It is minted once on first export and carried in every revision.
- KA name `wj-rev-<pageKey>-<revIdShort>` is derived from the global id and the
  revision id; `pageKey = sha256(pageId)[0:16]` exists only because KA names are
  opaque and bounded.
- The head KA is **per workspace** and advisory: it lists the local accepted tips
  and proposed tips. It is never the conflict resolver.
- Chunk budget 48 KiB serialized (configurable up to 60,000), 3 MiB per KA; split
  across numbered KAs beyond that (planned, P2).
- `parentRevisionIds` makes revisions a DAG. A genesis revision has `[]`; an edit
  has one parent; a merge has every tip it resolves.

## Rationale

- **Atomic visibility.** A revision is one KA, so a reader either sees all chunks or
  none; no manifest that can be read while chunks are missing.
- **Verifiable across nodes.** Any peer recomputes `revisionId` from the content it
  received. A spliced body, a reordered parent list, or a re-chunked copy is
  detectable without trusting the sender.
- **Idempotent replication.** An export retry, or the same revision re-sent by the
  same author, produces the same revision id and the same KA name, so a duplicate is
  a no-op instead of a fork.
- **Explicit concurrency.** Parent links let the applier distinguish fast-forward
  from divergence. That is what replaces "one direction is authoritative".
- **Fewer lifecycle operations** than one-KA-per-chunk (each KA costs a create, a
  seal, and a share).
- **Bounded cost.** 3 MiB covers realistic documentation pages by a wide margin; the
  split path exists for outliers without making 99% of pages pay for it.

## Consequences

- A very large page needs a multi-KA envelope; until that ships, the write fails with
  a typed error rather than truncating.
- Revision KAs are immutable; a correction is a new revision, never a patch. This
  keeps hashes meaningful and makes rehydration possible.
- Readers must handle chunked reassembly and verify hashes; the MCP layer does it
  once and reports `fidelity`.
- `authorIdentity` is an attribution claim, not a signature over the quads
  (threat model R5). Integrity comes from `revisionId`; membership from the graph.
- A rename is a new revision (path is in the identity document). That is deliberate:
  the address changed, the page identity did not.

## Alternatives

| Alternative | Rejected because |
| --- | --- |
| One KA per chunk | 3–10× lifecycle operations; manifest can be read mid-write |
| External blob + pointer | Adds storage, credential, and availability problems; hash pointer alone loses queryability |
| Per-site monotonic counter | Not verifiable by a peer, reuses ids after a restore, forks on rename |
| Shrink pages | Not our decision; content is user-authored |
| Timestamp-ordered revisions | Clock skew and restores reorder history; no causal information |
