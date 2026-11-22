# Bounty alignment

Purpose: state plainly what this project delivers against a DKG-ecosystem integration
bounty, what evidence exists, and what is claimed without proof.

**Status of program terms: UNVERIFIED.** OriginTrail sets bounty scope, eligibility,
and payout terms; nothing here asserts eligibility. This document maps deliverables
to the criteria an integration bounty normally asks for, so a reviewer can check
them quickly. Confirm current terms with OriginTrail before submitting.

## 1. Typical criteria and our evidence

| Criterion | Deliverable in this repo | Status |
| --- | --- | --- |
| Real integration with a production system | Wiki.js 3.x REST + webhooks + SSE on the DKG side, pinned and verified | Planned → Milestones A/B; interfaces documented now |
| Uses DKG V10 Knowledge Assets properly | Explicit KA lifecycle: create, `wm/write`, `wm/finalize`, `swm/share`; no retired routes; content-addressed revision KAs | Designed (ADR-0004/0005); Milestone B implements |
| Respects protocol limits | 60,000-byte literal ceiling; 48 KiB client budget; 256 KiB chat body; 24 h chat outbox; chunker implemented and tested | Implemented (`src/canonical/chunker.ts`) |
| Encryption / privacy | SWM-only, private Context Graph, no unencrypted import, no bodies in chat by default, private-by-default namespaces, cross-graph moves blocked | Designed (ADR-0006), enforced by gates |
| Recovery, not just a demo path | Local durable revisions, outbox state machine, recovery-job observation, post-TTL rehydration, late-joiner inventory, drill with kill points | Designed; Mode C (Milestone G, deferred) |
| Concurrency handled honestly | Revision DAG, no last-writer-wins, divergent branches retained, explicit merge citing every tip | Designed (ADR-0005); Mode C (Milestone G, deferred) |
| Agent-native access | Native Wiki.js `/_mcp` reuse for wiki CRUD, plus focused bridge MCP tools with untrusted-data envelopes; `AGENTS.md` and `SKILL.md` | Designed (ADR-0012); Milestones B/C implement |
| Tests | Unit, contract fixtures, integration with fake upstreams, hostile-inbound corpus, drill, three-node demo | Unit exists; rest per `docs/TEST_PLAN.md` |
| Documentation | 4 research docs, 3 architecture, 3 protocols, 14 ADRs; confirmed facts separated from proposals | Complete at this commit |
| Licence clarity | Apache-2.0, third-party notices, no copyleft | Complete |
| Upstream-compatible upgrade path | External bridge; no fork; pinned compatibility matrix | Complete (design) |

## 2. Differentiators worth a reviewer's attention

1. **One authoritative wiki, with honest federation when needed.** In the default
   Mode A, humans write in one Wiki.js and agents read verified revisions from the
   Context Graph, contributing only proposals. Optional Mode C preserves
   bidirectional replication between independent wikis through the same graph, with
   a global `urn:uuid` page id so renames and moves do not fork history
   (ADR-0011).
2. **Concurrency is surfaced, not papered over.** Concurrent edits both survive as a
   revision DAG; a merge must cite every tip. There is no silent last-writer-wins.
3. **Honest durability.** SWM is treated as TTL-bounded; local SQLite is the backup
   and peers can rehydrate a revision after expiry, with the integrity/authorship
   distinction stated instead of blurred.
4. **Webhooks and SSE treated as untrusted hints.** Upstream has neither a webhook
   signature nor a revision-specific event; this bridge verifies every byte it
   applies (ADR-0007).
5. **Exact byte accounting.** Chunking is measured in Java modified UTF-8 on the
   serialized literal, the same unit the node rejects on, with tests for NUL and
   supplementary characters.
6. **Durable share handling.** The design follows the node's recovery contract
   instead of blind retries, which is where naive integrations lose writes.
7. **Agent writes go through human approval.** The wiki's own suggestion workflow is
   the write path, and tool output is framed as untrusted data.

## 3. What is not claimed

- No on-chain/VM publishing in MVP, so no verifiable-memory claim.
- No character-level CRDT co-editing.
- No production deployment yet; no performance numbers yet.
- No authorship proof for rehydrated revisions: integrity is verified, origin is
  attributed but not signed by upstream storage.
- No claim that Wiki.js 2.x works.
- No claim of eligibility or payout.

## 4. Submission checklist (fill at submission time)

- [ ] Repository public, Apache-2.0, `LICENSE` and `THIRD_PARTY_NOTICES.md` present
- [ ] `README.md` states pinned upstream revisions
- [ ] End-to-end demo: edit on A → revision in graph → applied on B → agent cites it
- [ ] Conflict demo: concurrent edits on B and C retained, merged, nothing lost
- [ ] Recovery demo: late joiner recovers history after SWM expiry
- [ ] Recovery drill log attached
- [ ] Known gaps listed (`ROADMAP.md` → deferred, `THREAT_MODEL.md` §4)
- [ ] Contact and maintainer commitment stated

## 5. Milestones a reviewer can follow

The 17 milestone issues mirror `ROADMAP.md` Milestones A–G. Each closes with test
evidence named in `docs/TEST_PLAN.md` §10, so progress is checkable without reading
the source.
