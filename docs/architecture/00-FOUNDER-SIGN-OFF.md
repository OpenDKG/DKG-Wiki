# 00 — FOUNDER SIGN-OFF

- **Issue:** [#38](https://github.com/OpenDKG/DKG-Wiki/issues/38) · Gate
- **Status:** Answers delivered; authorization recorded 2026-11-24.
- **Basis:** [`02`](02-EXISTING_REPOSITORY_AUDIT.md) · [`03`](03-SYSTEM_ARCHITECTURE.md) · [`04`](04-DKG_MEMORY_ARCHITECTURE.md) · [`05`](05-AGENT_COLLABORATION_ARCHITECTURE.md) · [`06`](06-WHITEBOARD_ARCHITECTURE.md) · [`07`](07-GITHUB_INTEGRATION.md) · [`08`](08-UI_UX_SPECIFICATION.md) · [`09`](09-SECURITY_AND_THREAT_MODEL.md) · [`10`](10-DEPLOYMENT_AND_OPERATIONS.md) · [`11`](11-IMPLEMENTATION_ROADMAP.md) · [`12`](12-ARCHITECTURE_DECISIONS.md)

Every answer below is grounded in a document and, where it makes a claim about the old code, in the deleted tree at commit `08425b9`.

---

**1. Can the existing repository serve as the foundation?**
No. It was a single-purpose Wiki.js ↔ DKG bridge with no workspace, team, task, notebook or UI surface. Four primitives survive (canonical JSON, content hashing, MUTF-8 chunking, and the DKG wire knowledge in history). It was deleted rather than adapted. → `02` §8.

**2. What is kept, what is refactored, what is new?**
Kept: those four primitives, now in `packages/core`, plus the licence. New: everything else — entity model, database, API, memory engine, agents, notebook, GitHub, ledger, UI. Nothing is refactored from the old product because nothing of it is a product. → `02` §5.

**3. How does it run locally with zero paid infrastructure?**
SQLite (WAL), a local DKG edge node, the filesystem, one process on loopback. No cloud, no on-chain publishing, no hosted model required if a local model is used. → `10` §2, ADR-0015.

**4. How do teams and modules share memory securely?**
Workspace → project → module scoping on every repository call, roles per level, deny wins, and a single `authorize()` gate. Module summaries in SWM provide awareness without granting access. → `03` §8, `09` §5–§6.

**5. How is DKG v10 SWM delivery made reliable on zero-chain graphs?**
Delivery is never inferred from a successful share. A signed Ed25519 acknowledgement from each peer in scope is required for `DELIVERED_ACKED`; otherwise the state is `QUEUED_FOR_PEER` or a visible `FAILED_RETRY`, with bounded, jittered retries and re-publish from the archive. → `04` §4.

**6. How do agents collaborate and delegate?**
Two channels only: contextual chat bound to a node (WM) and a validated handoff (SWM). One task state machine with guards, leases and claims. Delegation is a scope intersection, recorded in the ledger. → `05` §3–§6.

**7. How are humans protected from agent actions?**
Publish, merge, archive, grant-capability and close-a-human-handoff are unreachable by agents and enforced in `authorize()`, not in the UI. Every write carries the acting principal and an optional cause. → `05` §7, `09` §4–§5.

**8. How do pages, tasks, boards, GitHub objects and files connect?**
One node envelope for every object, plus an explicit `node_link` graph with a closed relation set. Smart cards, backlinks and the ledger are all queries over that graph. → `03` §2.

**9. Why is a TypeScript monorepo the lightest viable stack?**
One language across API, UI, database, MCP and DKG adapters; one schema via Drizzle on both dialects; the old bridge's reusable code was already TypeScript. Fewer runtimes means fewer deploy shapes for a small team. → `03` §1, ADR-0007.

**10. What is the thinnest Release 1 that proves the product?**
The core loop: module → task → agent context → handoff → review → archive, with the ledger and honest delivery state, on Local and Self-hosted. No canvas, no federation, no document pipeline. → `11` §1.

**11. What are the biggest risks?**
Unverified DKG delivery behaviour upstream, notebook citation quality depending on chunking, the UI being the longest item, and building Release 2 before the loop is used. → `11` §5, `04` §12.

**12. What must be built first?**
Repository foundation (#39), then memory (#40) and identity (#41), then knowledge (#42) and notebook (#51), then agents (#43), GitHub (#44), ledger (#45), UI (#46), packaging (#47). → `11` §1.1.

**13. What must explicitly not be built in Release 1?**
Whiteboard, hybrid federation, document pipeline, real-time collaborative editing, mobile editing, email notifications, public sharing, on-chain publishing, and any second source of truth for GitHub. → `01` §5, `11` §1.3.

---

## Authorization

| Date | What | Who |
| --- | --- | --- |
| 2026-11-24 | Founder instructed that the repository reset and Release 1 build should proceed ("kreni … i lokalno i na githubu", "radi bez prekida") | Founder |

The gate is therefore satisfied by instruction, not by silence. The answers above are the record; the instruction is the authorization. Any later change to ADR-0001 … ADR-0017 requires a new ADR, not a new gate.
