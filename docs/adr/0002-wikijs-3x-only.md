# ADR-0002: Support Wiki.js 3.x only

- Status: Accepted
- Date: 2026-11-21

## Context

Wiki.js 2.x (`v2.5.315` @ `1161ddc6…`) and 3.x are different applications:
different process model, different REST surface, GraphQL in 2.x versus REST in 3.x,
no site scoping in 2.x, no personal access tokens in the same form.

Supporting both would mean two clients, two auth models, two test matrices, and a
compatibility layer that cannot be exercised without running both versions.

## Decision

Target **Wiki.js `>=3.2.0`**, verified against `3.5.0`. Refuse to start against a
2.x instance with an explicit message.

Version handling inside the 3.x line:

- Read path: `>=3.2.0`.
- Write-back (suggestions/approvals): gate on verification at `3.2.x`; if the
  routes differ, require `>=3.5.0` for write-back and keep the read path at `3.2.0`.

## Consequences

- One REST client, one auth model, one set of fixtures.
- 2.x operators are unsupported until a separate adapter is written; the
  `SourceAdapter` interface leaves room for that without touching the DKG writer.
- The minimum-version claim must be re-verified per phase, not assumed (gates G3/G4
  in `docs/research/FEASIBILITY_REPORT.md`).

## Alternatives

| Alternative | Rejected because |
| --- | --- |
| Support 2.x too | Doubles the surface for a version upstream no longer develops |
| 3.x latest only | Excludes operators on recent-but-not-latest 3.x for no technical reason |
