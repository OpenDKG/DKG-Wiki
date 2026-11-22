# ADR-0007: Webhooks and SSE are untrusted triggers; capture is idempotent

- Status: Accepted
- Date: 2026-11-21 (revised: SSE added, echo suppression made explicit)

## Context

At Wiki.js `3.5.0`, a webhook delivery is:

- body `{ event, sentAt, instance, data }`,
- optionally accompanied by a static `Authorization` header the operator configures,
- **not signed**: there is no HMAC, no timestamp, no delivery id,
- unordered, and retried by the scheduler on failure.

On the DKG side, `GET /api/events` is a Server-Sent Events stream with a 30 s
heartbeat. `memory_graph_changed` carries `{contextGraphId, layers, operation,
source?, counts?, timestamp}` and `project_synced` signals a peer catch-up. Neither
names the Knowledge Asset that changed.

Any design that trusts either payload inherits three problems: forged content,
replayed content, and out-of-order content.

## Decision

1. Validate the configured webhook header in constant time; reject otherwise.
2. **Discard the webhook body.** Persist only `{siteId, pageId, cause}` derived from
   the route, never from the payload.
3. Treat an SSE event as a **scan trigger**, not a revision reference: enqueue an
   inbound scan for the named Context Graph and let the SPARQL read plus hash
   verification discover what changed.
4. Re-read the page over authenticated REST; re-read the revision from SWM and
   verify it.
5. Deduplicate with `idempotency_key = sha256(workspaceId|pageId|revisionId|kind)`,
   enforced by a UNIQUE constraint.
6. Treat polling as the backstop; a lost webhook or a dropped SSE costs at most one
   poll interval.
7. **Suppress the echo**: a capture whose content hash equals the revision just
   applied is a no-op, so an applied revision is never re-exported.

## Rationale

- Removes the need for a signature upstream does not provide.
- Makes ordering irrelevant: the latest verified read wins regardless of which hint
  arrived first.
- Replay, retry, SSE reconnect and crash recovery become the same operation.
- The worst a leaked webhook header enables is redundant reads, not writes.
- Content-addressed revision ids make the echo check cheap and exact, which is what
  keeps a replication loop from amplifying.

## Consequences

- One REST read per accepted delivery (coalesced per page), which is the dominant
  outbound cost. Acceptable: reads are cheap relative to DKG shares.
- A malicious actor with the header can amplify work; mitigated by coalescing, the
  outbox cap, and rate limiting.
- An SSE event storm (many changes) coalesces into one scan per graph per interval;
  otherwise the poller would be useless under load.
- `includeContent: true` on the webhook is pointless for us; documentation says to
  leave it off.

## Alternatives

| Alternative | Rejected because |
| --- | --- |
| Trust webhook content | No signature exists; forgery and staleness are unfixable |
| Trust an SSE event as "this KA changed" | The event does not carry a KA or a hash; verification would still be required |
| Ask upstream for HMAC | Not available in target versions; cannot block MVP on it |
| Poll only | Higher latency and load; hints still useful |
| Echo detection by timestamp or version | Fragile across restarts, version bumps, and reordering; content hash is exact |
