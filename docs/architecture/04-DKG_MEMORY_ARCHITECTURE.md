# 04 — DKG MEMORY ARCHITECTURE

- **Issue:** [#31](https://github.com/OpenDKG/DKG-Wiki/issues/31) · Wave 2
- **Depends on:** [`03-SYSTEM_ARCHITECTURE`](03-SYSTEM_ARCHITECTURE.md) §6 (the `MemoryService` boundary)
- **Status:** Draft for review.
- **Invariant this document exists to protect:** *a successful write is not a delivery, and a delivery is not a verification.*

---

## 1. Three tiers, three lifetimes

| Tier | Contents | Lifetime | Where it lives |
| --- | --- | --- | --- |
| **Working Memory (WM)** | private drafts, agent scratch context, a chat thread before it is shared, unpublished revisions | until promoted or discarded | DKG WM + `node_revisions` rows |
| **Shared Working Memory (SWM)** | team plans, tasks, handoffs, module summaries, approved drafts under review | **TTL-bounded** by the graph | DKG SWM Knowledge Assets |
| **Persistent Archive** | approved knowledge, full revision history, provenance proofs, recovery source | permanent | relational store (SQLite/PostgreSQL) + DKG archive assets |

The archive is **never** a projection of SWM. If every SWM asset expired at once, the workspace must still open, show history and re-publish. That is a hard requirement, not a design preference.

### 1.1 What lives in each tier, per node type

| Node type | WM | SWM | Archive |
| --- | --- | --- | --- |
| `page` | draft edits | page under review | published page + every revision |
| `note` | capture | pinned note shared to a module | promoted note |
| `task`, `handoff`, `message` | agent scratch | **primary home** | closed task summary only |
| `decision` | proposal | accepted decision | decision + superseding chain |
| `source`, `notebook` | ingestion staging | — | indexed text + manifest |
| `github_*` | — | mirrored state | linked decision context only |

GitHub remains the source of truth for GitHub objects. The workspace archives *why* they changed, never a second copy of the repository state.

---

## 2. Context graph and subgraph layout

```
Context Graph: opendkg-workspace/<workspace-slug>
  subgraph: module/<module-slug>        one per functional module
  subgraph: workspace/<workspace-slug>  plans, decisions, module radar summaries
  subgraph: agents/<agent-id>           agent-private working context (WM only)
```

Rules:

- A node belongs to exactly one subgraph, derived from its module. Cross-module references are links, not copies.
- Graph membership is an authorization fact (`identity`), not a delivery fact (`memory`). The two are stored separately and never inferred from each other.
- Subgraph names are slugs owned by the workspace; renaming is a migration, not a config change, because asset references embed them.

---

## 3. `MemoryService`

```ts
export interface NodeRevisionRef {
  nodeId: string
  revisionId: string          // sha256:<hex> of the canonical revision document
  contentHash: string         // sha256:<hex> of the body
  subgraph: string
  tier: 'wm' | 'swm' | 'archive'
}

export interface MemoryService {
  publish(ref: NodeRevisionRef): Promise<PublishReceipt>
  promote(ref: NodeRevisionRef): Promise<ArchiveReceipt>
  verify(ref: NodeRevisionRef): Promise<Verification>
  delivery(ref: NodeRevisionRef): Promise<DeliveryRecord>
  recover(ref: NodeRevisionRef): Promise<RecoveryResult>
}
```

`publish()` is allowed to return `LOCAL_ONLY` and succeed; callers must not read that as "the team has it". The only method that may report peer delivery is `delivery()`.

### 3.1 Receipts

```
memory_receipts(
  revision_id PK, node_id, tier, dkg_ref,
  local_state,      -- written | failed
  delivery_state,   -- LOCAL_ONLY | QUEUED_FOR_PEER | DELIVERED_ACKED | FAILED_RETRY
  attempts, next_attempt_at, last_error,
  created_at, updated_at
)
```

`revision_id` is the idempotency key. Re-publishing the same revision updates attempts, never creates a second asset.

---

## 4. Signed ACK replication

### 4.1 Why this exists

On the tested zero-chain configuration (DKG `10.0.27`), a successful `swm/share` writes **locally** and does not gossip to peers. The old project never tested this; the new one treats it as the primary reliability problem.

Therefore: **no code may render "shared" as "delivered" without an acknowledgement from the receiving peer.**

### 4.2 Envelope

```json
{
  "ackVersion": 1,
  "revisionId": "sha256:…",
  "contentHash": "sha256:…",
  "subgraph": "module/core-api",
  "peerId": "peer_01J…",
  "peerPublicKey": "ed25519:base64…",
  "manifestDigest": "sha256:…",
  "receivedAt": "2026-11-24T23:00:00Z",
  "signature": "base64…"
}
```

- Signature is Ed25519 over the RFC 8785 canonical JSON of the envelope **without** `signature`.
- Peer keys are pinned when the peer joins, recorded in `peers`, and rotated with an overlap window.
- A signature that does not verify is stored as `ack_invalid` and **never** advances delivery state.
- Duplicate acks are accepted idempotently and counted once per `(revision_id, peer_id)`.

### 4.3 Delivery state machine

```mermaid
stateDiagram-v2
  [*] --> LOCAL_ONLY: revision written
  LOCAL_ONLY --> QUEUED_FOR_PEER: swm/share accepted locally
  QUEUED_FOR_PEER --> DELIVERED_ACKED: valid ack from every peer in scope
  QUEUED_FOR_PEER --> FAILED_RETRY: attempts exhausted or 4xx contract error
  FAILED_RETRY --> QUEUED_FOR_PEER: manual or scheduled retry
  DELIVERED_ACKED --> [*]
```

- "Every peer in scope" means the current members of the subgraph at publication time, snapshotted into the receipt. A peer that joins later does not retroactively invalidate a delivery; it receives the revision on its next sync and its own ack is tracked separately.
- `FAILED_RETRY` is a terminal **visible** state: it appears in the UI, in `/readyz` detail and in the ledger. It is never a silent loop.

### 4.4 Retry policy

| Parameter | Value | Rationale |
| --- | --- | --- |
| Initial delay | 5 s | transient node restarts recover fast |
| Backoff | ×2 with ±20 % jitter | avoids synchronized retry storms |
| Cap | 1 h | a broken peer should not hammer |
| Max attempts | 12 (~5 h) | beyond that a human must look |
| Retry on | 408, 425, 429, 5xx, network, timeout | contract errors (400/413/422) fail immediately |

413 means the literal exceeded the node limit; the chunker already prevents that, so a 413 is a bug, not a retry candidate.

---

## 5. Fidelity

| Value | Meaning | What the UI may claim |
| --- | --- | --- |
| `confirmed` | current graph copy hashes to the recorded `contentHash` | "verified" |
| `restored` | hash matches, but the copy was rehydrated by a peer | "verified, restored by peer" — never attribute authorship |
| `partial` | some chunks are missing | "incomplete — cannot quote" |
| `missing` | nothing verifiable | "not available" |

Verification recomputes SHA-256 over the assembled chunks in index order and compares to the receipt. It never trusts the asset's own metadata field alone.

---

## 6. Promotion and the archive

`promote()` is only callable for a revision whose node is `approved` under policy (human click or an approved automation rule).

Order of operations, chosen so a crash cannot produce a false provenance claim:

1. Write `archive_manifest(revision_id, content_hash, node_id, state='PENDING')` in the same transaction as the approval event.
2. Write the archive asset to DKG.
3. Record `dkg_ref`, set manifest `CONFIRMED`, update the node's `dkg_ref`.
4. On failure: manifest stays `PENDING`, the recovery job retries; after the cap it becomes `FAILED` and the node shows *approved, not archived*.

A node may never display a `dkg_ref` that has no `CONFIRMED` manifest behind it.

---

## 7. Recovery

| Scenario | Recovery |
| --- | --- |
| SWM expired normally | archive retains everything; nothing to do |
| Peer lost a subgraph | peer requests re-publish; source reads archive and republishes the same `revision_id` |
| Source node lost its database | restore from backup, then `recover()` re-derives receipts from archive manifests |
| Acknowledged revision unreadable at peer | peer returns `partial`/`missing`; source re-publishes from archive, peer re-acks |
| Acknowledged revision never existed | verification fails closed; the receipt is marked `FAILED_RETRY` and surfaced as a security-relevant event |

Re-publish is always **content-identical**: the revision id does not change, so a retry can never fork history.

---

## 8. Conflicts

- Same `revision_id` with different content: impossible by construction (id is a hash). If observed, it is corruption — fail closed, alert, do not merge.
- Different revisions for the same node arriving from two peers: both are retained; the node's version pointer advances only through the normal write path with `If-Match`. There is no automatic merge in Release 1.
- Archive vs SWM disagreement: archive wins for content; SWM wins for nothing. The archive is the reference.

---

## 9. Quotas and backpressure

- One revision per write; chunking keeps each literal under the node's ceiling (60 000 MUTF-8 bytes).
- Publishing is bounded per workspace per minute; exceeding the bound queues rather than fails.
- The worker claims outbox rows with leases, so a second API instance cannot double-publish.

---

## 10. What `MemoryService` may not do

1. Publish a revision that was not approved under the node's policy.
2. Report `DELIVERED_ACKED` without a valid, stored signature.
3. Delete or rewrite an archive asset.
4. Hide a failure: every terminal failure is a row, an event and a UI state.
5. Infer delivery from graph membership, peer presence, or a successful local share.

---

## 11. Failure modes to test

| Test | Expected |
| --- | --- |
| share succeeds, peer never acks | stays `QUEUED_FOR_PEER`, then `FAILED_RETRY` |
| ack with bad signature | rejected, `ack_invalid` event, state unchanged |
| ack for a different `contentHash` | rejected as corruption |
| peer acks twice | counted once |
| SWM TTL expires after ack | archive still serves content, fidelity `confirmed` |
| crash between manifest and asset | `PENDING`, recovery completes or fails visibly |
| re-publish after `FAILED_RETRY` | same revision id, no duplicate asset |
| node limit exceeded (413) | immediate failure, no retry storm |

---

## 12. Open questions

1. **Peer key distribution** — pinning at join is enough for a trusted team, not for a public federation. Decide before Hybrid (R2).
2. **Ack transport** — DKG messages, a relay endpoint, or both? Needs a spike against `10.0.27` and `10.1.2` before `10`.
3. **TTL negotiation** — does a subgraph let us request a longer SWM TTL, or must we re-publish on a schedule? Measure on a real node.
4. **Large documents** — chunk-level acks vs whole-revision acks. Whole revision is simpler and chosen for R1; revisit if a 100-page document makes acks slow.
