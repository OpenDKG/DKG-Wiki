# ADR-0004: Knowledge Asset lifecycle, not `wm/import-file`

- Status: Accepted
- Date: 2026-11-21

## Context

The DKG node offers several ways to get content into a graph. The convenient one is
`POST /api/knowledge-assets/:name/wm/import-file`, which accepts a file and lets the
node extract content. The explicit one is the Knowledge Asset lifecycle: create a
KA, write quads to the working-memory draft, seal it, then share it to Shared
Working Memory.

The reference Obsidian plugin (`jakepel03/obsidian-dkg-plugin@0.3.0`) uses
`wm/import-file`. That is a confirmed fact, and not a recommendation.

## Decision

Use only the explicit lifecycle, with quads we build ourselves:

```
POST /api/knowledge-assets                      { name, quads, finalize: true }
POST /api/knowledge-assets/:name/wm/write       (when incremental)
POST /api/knowledge-assets/:name/wm/finalize
POST /api/knowledge-assets/:name/swm/share
```

Never `wm/import-file` for page bodies; never `vm/publish` in MVP (ADR-0006).

The same lifecycle is used in both directions and for recovery: the inbound side
reads a revision KA by name/`swm` and verifies its content; a peer that rehydrates
an expired revision re-creates the KA under the same name and shares it again.
There is no second ingress path, so the determinism and privacy arguments below
hold for everything the graph ever holds.

## Rationale

- **Determinism.** We choose the exact triples, chunk boundaries, and hashes.
  Extraction heuristics vary by node version and make verification impossible.
- **Privacy.** The import path is a bulk, unencrypted ingress; the lifecycle path
  ends in `swm/share`, which the node encrypts to Context Graph members for a
  private graph. Private Markdown must not touch the unencrypted surface.
- **Recoverability.** Explicit layers mean the outbox can ask "is the SWM pointer
  advanced?" instead of guessing what an import produced.
- **Size control.** Importing a 500 KB page invites `OVERSIZED_RDF_LITERAL` with no
  chance to split first; our chunker enforces the 48 KiB budget before sending.

## Consequences

- More requests per revision (create + write + finalize + share), mitigated by the
  atomic `create` with `quads` and `finalize: true`.
- We own the RDF mapping and must keep it stable (ADR-0005).
- Failures surface as lifecycle errors with recovery jobs we must observe
  (`docs/protocols/RECOVERY_PROTOCOL.md`).
- A duplicate export (same content-addressed name) is a no-op or an owner conflict
  on an identical revision, not a second copy.

## Alternatives

| Alternative | Rejected because |
| --- | --- |
| `wm/import-file` | Unencrypted, non-deterministic extraction, no chunk control |
| Node-side "large content" blob store | Confirmed as roadmap only, not available in `v10.0.27` |
| External object store + pointer | Unnecessary: the 3 MiB envelope budget covers realistic pages; adds a system to operate |
