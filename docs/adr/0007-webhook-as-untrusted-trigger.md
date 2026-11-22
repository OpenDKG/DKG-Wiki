# ADR-0007: Webhooks are untrusted triggers; capture is idempotent

- Status: Accepted
- Date: 2026-11-21

## Context

At Wiki.js `3.5.0`, a webhook delivery is:

- body `{ event, sentAt, instance, data }`,
- optionally accompanied by a static `Authorization` header the operator configures,
- **not signed**: there is no HMAC, no timestamp, no delivery id,
- unordered, and retried by the scheduler on failure.

Any design that trusts the payload inherits three problems: forged content, replayed
content, and out-of-order content.

## Decision

1. Validate the configured header in constant time; reject otherwise.
2. **Discard the body.** Persist only `{siteId, pageId, cause}` derived from the
   route, never from the payload.
3. Re-read the page over authenticated REST.
4. Deduplicate with `idempotency_key = sha256(siteId|pageId|wikiVersionId|sourceSha256|v)`,
   enforced by a UNIQUE constraint.
5. Treat polling as the backstop; a lost webhook costs at most one poll interval.

## Rationale

- Removes the need for a signature upstream does not provide.
- Makes ordering irrelevant: the latest authoritative read wins regardless of which
  hint arrived first.
- Replay, retry, and crash recovery become the same operation.
- The worst a leaked header enables is redundant reads, not writes.

## Consequences

- One REST read per accepted delivery (coalesced per page), which is the dominant
  cost of capture. Acceptable: reads are cheap relative to DKG shares.
- A malicious actor with the header can amplify work; mitigated by coalescing, the
  outbox cap, and rate limiting.
- `includeContent: true` on the webhook is pointless for us; documentation says to
  leave it off.

## Alternatives

| Alternative | Rejected because |
| --- | --- |
| Trust webhook content | No signature exists; forgery and staleness are unfixable |
| Ask upstream for HMAC | Not available in target versions; cannot block MVP on it |
| Poll only | Higher latency and load; webhooks still useful as hints |
