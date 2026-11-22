# ADR-0005: One revision = one envelope KA with ordered chunk literals

- Status: Accepted
- Date: 2026-11-21

## Context

DKG rejects any single serialized RDF literal above 60,000 Java MUTF-8 bytes
(Blazegraph's ~64 KB string limit; confirmed in `docs/use-dkg/large-content.md` and
`packages/core/src/rdf-literal-size.ts`). Wiki pages are whole-page Markdown and
regularly exceed that. Upstream's documented remedy is chunking with a stable id,
an integer part index, and a total count, measured on the serialized literal.

Three shapes were possible:

1. One KA per chunk, linked by a manifest KA.
2. One KA per revision, containing the envelope plus all chunks.
3. External blob store plus pointer triples.

## Decision

Option 2, with a head KA per page:

- `wj-rev-<pageKey>-r<n>` holds `wjd:Revision` metadata, a canonical JSON
  `wjd:envelope`, and `wjd:Chunk` subjects with ordered `wjd:body` literals.
- `wj-head-<pageKey>` points at the current revision.
- Chunk budget 48 KiB serialized (configurable up to 60,000), 3 MiB per KA — split
  across numbered KAs beyond that (planned, P2).

## Rationale

- **Atomic visibility.** A revision is one KA, so a reader either sees all chunks or
  none; no manifest that can be read while chunks are missing.
- **Fewer lifecycle operations** than one-KA-per-chunk (each KA costs a create, a
  seal, and a share).
- **Bounded cost.** 3 MiB covers realistic documentation pages by a wide margin; the
  split path exists for outliers without making 99% of pages pay for it.
- **Verifiable.** Each chunk carries `index`, `total`, `sha256`; the envelope repeats
  `chunkCount`. Concatenation is checked, not assumed.

## Consequences

- A very large page needs a multi-KA envelope; until that ships, the write fails with
  a typed error rather than truncating.
- Revision KAs are immutable; a correction is a new revision, never a patch. This
  keeps hashes meaningful.
- Readers must handle chunked reassembly; the MCP layer does it once.

## Alternatives

| Alternative | Rejected because |
| --- | --- |
| One KA per chunk | 3–10× lifecycle operations; manifest can be read mid-write |
| External blob + pointer | Adds storage, credential, and availability problems; hash pointer alone loses queryability |
| Shrink pages | Not our decision; content is user-authored |
