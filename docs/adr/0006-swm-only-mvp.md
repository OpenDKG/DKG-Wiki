# ADR-0006: SWM is the replication surface; durability lives locally

- Status: Accepted
- Date: 2026-11-21 (revised for multi-node replication and SWM expiry)

## Context

DKG distinguishes:

- **WM** — local working draft, not replicated.
- **SWM** — Shared Working Memory, replicated to Context Graph members and, for a
  private graph, encrypted to those members. **TTL-bounded** (node policy; 30 days
  in the tested deployment).
- **VM** — Verifiable Memory, published on chain with a permanent, paid artefact.

VM publishing requires a funded publisher wallet, a chain, curator acknowledgement
in some graphs, and careful handling of `PUBLISH_INTENT_STALE`, held jobs, and
on-chain retries. It is irreversible in the sense that matters to users: content
becomes publicly verifiable.

The earlier draft treated SWM as durable storage and forbade page bodies in chat
unconditionally. Both are now wrong in different ways: SWM expires, and chat is
confirmed to be E2E encrypted and signed (XChaCha20-Poly1305 over X25519, Ed25519
signature) with a 256 KiB body cap and a 24 h outbox.

## Decision

1. **MVP writes revisions to SWM only.** `vm/publish` is not called by the bridge.
   Adding it requires:
   - an explicit per-Context-Graph operator authorization,
   - a publisher wallet and gas budget owned by the operator,
   - a separate opt-in component, not a flag inside the capture path.
2. **Durability is local, not in SWM.** Every verified revision is stored in full in
   the workspace's SQLite `revisions` table and survives SWM expiry. The graph is the
   replication bus and the queryable shared memory; it is not the backup.
3. **Recovery rehydrates into SWM.** When a revision is gone from SWM and the author
   is offline, a surviving peer re-creates the KA from its `revisions` row and shares
   it again, preserving `authorIdentity`, `revisionId` and `parentRevisionIds`, and
   marking `wjd:rehydratedBy`. Receivers verify the same hashes and label the result
   `fidelity: restored`.
4. **Chat carries coordination and, when needed, chunked revision transport —
   always enabled.** ACKs, inventories and manifests are body-free. Because a
   zero-chain graph does not replicate SWM across peers
   (`FEASIBILITY_REPORT.md` §3.1), the E2E-encrypted `/api/chat` channel is not an
   operator-gated fallback: it is available by default alongside per-node SWM. A
   body-bearing message is limited to graph members, E2E encrypted by upstream,
   split at 64 KiB, integrity-verified by the receiver and audited per revision.
   It never becomes an unencrypted surface or a substitute for local retention.

## Rationale

- **Privacy first.** A wiki may contain internal or regulated content. Making
  capture automatically on-chain would be an irreversible leak vector. The same
  logic applies to chat: encryption protects the wire and the two peers, not the
  peers' storage, backups or logs, so chat is transport and coordination, never
  durable storage.
- **Correctness under expiry.** A design that depends on SWM retention silently
  loses history after the TTL. Local retention plus hash-preserving rehydration is
  the only way a late joiner can catch up when the author is gone.
- **Scope.** On-chain publishing adds wallet operations, cost, and a failure mode
  (held jobs, nonce management) unrelated to the value of replicated memory.
- **Honesty.** Rehydration preserves integrity, not authorship: Knowledge Asset
  storage does not sign quad content, so the bridge says `restored` instead of
  implying the original author sent it.

## Consequences

- No "verifiable memory" claim for MVP; the graph is durable while retained and
  replicated, not chain-anchored.
- Operators who need provenance get it later through the separate publisher.
- Storage policy matters: a workspace must keep `revisions` at least as long as the
  history it promises to its peers, and pruning needs another replica's ACK.
- A body-carrying chat message is a documented, auditable part of the encrypted
  transport, not a second unencrypted channel and not the only copy: local
  `revisions` remains the durable record.
- `RETENTION_RISK` must be explained before enabling export: a page made private
  later cannot be un-shared from peers that already copied it.

## Alternatives

| Alternative | Rejected because |
| --- | --- |
| Auto-publish everything | Irreversible exposure of private content |
| Treat SWM as durable storage | Expires; history would vanish on a timer |
| Publish hashes only | Provides anchoring but not content; still needs a wallet and consent model; deferred |
| Publish a selected namespace | Plausible later; needs the same consent and cost machinery, so it lands with the separate publisher |
| Chat as the primary replication channel | 24 h outbox, 256 KiB bodies, per-peer rather than per-graph; not storage |
| No late-joiner recovery | Convenient to write, dishonest to promise replication |
