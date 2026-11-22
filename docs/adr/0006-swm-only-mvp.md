# ADR-0006: SWM only in MVP; VM publishing is a separate grant

- Status: Accepted
- Date: 2026-11-21

## Context

DKG distinguishes:

- **WM** — local working draft, not replicated.
- **SWM** — Shared Working Memory, replicated to Context Graph members and, for a
  private graph, encrypted to those members.
- **VM** — Verifiable Memory, published on chain with a permanent, paid artefact.

VM publishing requires a funded publisher wallet, a chain, curator acknowledgement
in some graphs, and careful handling of `PUBLISH_INTENT_STALE`, held jobs, and
on-chain retries. It is irreversible in the sense that matters to users: content
becomes publicly verifiable.

## Decision

MVP writes revisions to SWM only. `vm/publish` is not called by the bridge. Adding
it requires:

1. An explicit per-Context-Graph operator authorization.
2. A publisher wallet and gas budget owned by the operator.
3. A separate opt-in component, not a flag inside the capture path.

## Rationale

- **Privacy first.** A wiki may contain internal or regulated content. Making
  capture automatically on-chain would be an irreversible leak vector.
- **Scope.** On-chain publishing adds wallet operations, cost, and a failure mode
  (held jobs, nonce management) unrelated to the value of agent memory.
- **Reversibility.** SWM can be unshared/discarded; chain publication cannot.

## Consequences

- No "verifiable memory" claim for MVP; the graph is durable and replicated, not
  chain-anchored.
- Operators who need provenance get it later through the separate publisher.
- The capture path stays simple: create → seal → share.

## Alternatives

| Alternative | Rejected because |
| --- | --- |
| Auto-publish everything | Irreversible exposure of private content |
| Publish hashes only | Provides anchoring but not content; still needs a wallet and consent model; deferred |
| Publish a selected namespace | Plausible later; needs the same consent and cost machinery, so it lands with the separate publisher |
