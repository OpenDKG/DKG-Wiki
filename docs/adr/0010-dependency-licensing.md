# ADR-0010: Apache-2.0 project licence and dependency rules

- Status: Accepted
- Date: 2026-11-21

## Context

The bridge integrates with AGPL-3.0 software (Wiki.js), Apache-2.0 software (DKG),
and can reuse MIT-licensed patterns (an Obsidian plugin). The licence of this
project determines who can deploy it and how it composes with upstream.

## Decision

1. `wikijs-dkg` is **Apache-2.0**.
2. **No copyleft dependency** is added to the runtime tree.
3. Upstream code is **not copied**: Wiki.js is called over HTTP only, so AGPL
   obligations do not extend to this repository.
4. Reused MIT patterns are attributed in `THIRD_PARTY_NOTICES.md` with the exact
   revision and the full MIT text.
5. Repositories without a licence are not reused at all.
6. **No install lifecycle scripts** in `package.json`; CI fails if one appears.
7. CI asserts `license` and `engines.node` to prevent accidental drift.

## Rationale

- Apache-2.0 with an explicit patent grant is the ecosystem norm for DKG tooling and
  is compatible with the Apache-2.0 DKG node and integrations registry.
- AGPL is the one licence that could relicense this work if code were copied or
  linked. HTTP-only integration keeps the boundary defensible.
- MIT attribution is cheap and settles provenance questions permanently.
- Lifecycle scripts are the most common npm supply-chain vector; banning them
  removes a class of risk from every deployment.

## Consequences

- Some convenient packages are excluded (any GPL/AGPL/SSPL runtime dependency).
- A dependency review is required per pull request; `THIRD_PARTY_NOTICES.md` is part
  of the change, not a follow-up.
- `better-sqlite3`'s build step is allow-listed at the pnpm level rather than via an
  install script in this package, which keeps the "no lifecycle scripts" invariant.

## Verification

- `THIRD_PARTY_NOTICES.md` records: Wiki.js `860f83ac…` AGPL-3.0 (HTTP only), DKG
  `c97d978f…` Apache-2.0, dkg-integrations `d4e575a2…` Apache-2.0, obsidian plugin
  `eafbb431…` MIT, and the excluded unlicensed repository.
- CI workflow `.github/workflows/ci.yml` enforces items 6 and 7.

## Alternatives

| Alternative | Rejected because |
| --- | --- |
| AGPL-3.0 | Would deter the commercial and internal deployments this targets, for no benefit |
| MIT | No patent grant; weaker for a protocol bridge |
| Dual licence | Adds process without a current need |
