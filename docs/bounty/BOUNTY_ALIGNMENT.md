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
| Real integration with a production system | Wiki.js 3.x REST + webhooks, pinned and verified | Planned → P1/P3; interfaces documented now |
| Uses DKG V10 Knowledge Assets properly | Explicit KA lifecycle: create, `wm/write`, `wm/finalize`, `swm/share`; no retired routes | Designed (ADR-0004/0005); P2 implements |
| Respects protocol limits | 60,000-byte literal ceiling; 48 KiB client budget; chunker implemented and tested | Implemented (`src/canonical/chunker.ts`) |
| Encryption / privacy | SWM-only, private Context Graph, no unencrypted import, no bodies in chat | Designed (ADR-0006), enforced by gates |
| Recovery, not just a demo path | Outbox state machine, recovery-job observation, drill with 4 kill points | Designed; P6 implements |
| Agent-native access | MCP server with read + proposal tools; `AGENTS.md` and `SKILL.md` | Designed; P4/P5 implement |
| Tests | Unit, contract fixtures, integration with fake upstreams, drill | Unit exists; rest per `docs/TEST_PLAN.md` |
| Documentation | 4 research docs, 3 architecture, 3 protocols, 10 ADRs | Complete at this commit |
| Licence clarity | Apache-2.0, third-party notices, no copyleft | Complete |
| Upstream-compatible upgrade path | External bridge; no fork; pinned compatibility matrix | Complete (design) |

## 2. Differentiators worth a reviewer's attention

1. **Webhooks treated as untrusted hints.** Upstream has no signature; most
   integrations trust the payload. This one cannot be poisoned by it (ADR-0007).
2. **Exact byte accounting.** Chunking is measured in Java modified UTF-8 on the
   serialized literal, the same unit the node rejects on, with tests for NUL and
   supplementary characters.
3. **Durable share handling.** The design follows the node's recovery contract
   instead of blind retries, which is where naive integrations lose writes.
4. **Agent writes go through human approval.** The wiki's own suggestion workflow
   is the write path, so the graph never silently overrides a human.

## 3. What is not claimed

- No on-chain/VM publishing in MVP, so no verifiable-memory claim.
- No production deployment yet; no performance numbers yet.
- No claim that Wiki.js 2.x works.
- No claim of eligibility or payout.

## 4. Submission checklist (fill at submission time)

- [ ] Repository public, Apache-2.0, `LICENSE` and `THIRD_PARTY_NOTICES.md` present
- [ ] `README.md` states pinned upstream revisions
- [ ] End-to-end demo: edit a page → revision in graph → agent cites it
- [ ] Recovery drill log attached
- [ ] Known gaps listed (`ROADMAP.md` → deferred)
- [ ] Contact and maintainer commitment stated

## 5. Milestones a reviewer can follow

The 13 milestone issues mirror `ROADMAP.md`. Each closes with test evidence named
in `docs/TEST_PLAN.md`, so progress is checkable without reading the source.
