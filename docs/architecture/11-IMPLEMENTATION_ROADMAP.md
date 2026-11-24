# 11 — IMPLEMENTATION ROADMAP

- **Issue:** [#37](https://github.com/OpenDKG/DKG-Wiki/issues/37) · Wave 3
- **Status:** Draft for review.

---

## 1. Release 1 — Core Loop MVP

**Goal:** one team can run the loop end to end on their own machine or server: idea → agent context → handoff → review → archive, with the record intact.

### 1.1 Sequence

| Order | Issue | Deliverable | Depends on | Est. |
| --- | --- | --- | --- | --- |
| 1 | [#39](https://github.com/OpenDKG/DKG-Wiki/issues/39) | pnpm workspace *(done)*, Drizzle schemas, dual-dialect migrations, node/link/revision repositories, entity API | #30, #38 | 3 w |
| 2 | [#40](https://github.com/OpenDKG/DKG-Wiki/issues/40) | `MemoryService`, WM/SWM publish, signed ACK, delivery states, recovery | #39 | 3 w |
| 3 | [#41](https://github.com/OpenDKG/DKG-Wiki/issues/41) | Workspaces, projects, modules, principals, memberships, roles, `authorize()`, module radar | #39 | 2 w |
| 4 | [#42](https://github.com/OpenDKG/DKG-Wiki/issues/42) | Knowledge base: block editor, page tree, backlinks, proposals with approval gates, smart notes, 4-tier sort | #39, #41 | 3 w |
| 5 | [#51](https://github.com/OpenDKG/DKG-Wiki/issues/51) | Notebook: sources, chunks, grounded chat with citations, studio rail, note promotion | #42 | 3 w |
| 6 | [#43](https://github.com/OpenDKG/DKG-Wiki/issues/43) | Agent hub: registry, chat, handoffs, task lifecycle, leases, MCP server | #41 | 3 w |
| 7 | [#44](https://github.com/OpenDKG/DKG-Wiki/issues/44) | GitHub App, projections, webhooks, reconciler, capabilities | #41 | 2 w |
| 8 | [#45](https://github.com/OpenDKG/DKG-Wiki/issues/45) | Ledger: append-only events, hash chain, heatmap, commit log, rollback | #41 | 1.5 w |
| 9 | [#46](https://github.com/OpenDKG/DKG-Wiki/issues/46) | Web UI: three panels, page/notebook/board/inbox/ledger, palette, provenance inspector | #42–#45 | 4 w |
| 10 | [#47](https://github.com/OpenDKG/DKG-Wiki/issues/47) | Packaging: CLI setup/doctor/export/import, Docker Compose, E2E core loop and notebook verification | all | 2 w |

**Sequential total ≈ 26.5 person-weeks.** Items 2, 3 and 4 can overlap with 7 and 8 once #39 is stable; realistic wall-clock for one focused developer is 5–6 months, for two developers 3–4 months.

### 1.2 What "done" means

- The core loop is executable in a browser on a fresh install in under ten minutes.
- Every write has a revision, an event and a receipt.
- A delivery that never happened is visible as `FAILED_RETRY`, never as success.
- The security suite from `09` §12 passes.
- Export from Local and import into Self-hosted preserves every id and hash.

### 1.3 Deliberately deferred inside Release 1

- Whiteboard, federation, document pipeline (Release 2).
- Real-time collaborative text editing.
- Mobile editing.
- Email notifications.

---

## 2. Release 2 — Reach

| Order | Issue | Deliverable | Est. |
| --- | --- | --- | --- |
| 11 | [#48](https://github.com/OpenDKG/DKG-Wiki/issues/48) | Whiteboard with Yjs and smart nodes | 3 w |
| 12 | [#49](https://github.com/OpenDKG/DKG-Wiki/issues/49) | Hybrid federation, encrypted relay, incremental migration | 4 w |
| 13 | [#50](https://github.com/OpenDKG/DKG-Wiki/issues/50) | Documents: previews, object storage, extraction pipeline, semantic search | 3 w |

Release 2 starts only when Release 1's core loop has been used by a real team for two weeks. Building the canvas for a loop nobody runs is the most expensive mistake available here.

---

## 3. Testing strategy

| Layer | Scope | Tool |
| --- | --- | --- |
| Unit | canonical JSON, chunking, state machines, policy | Vitest |
| Contract | API request/response shapes, problem documents | Vitest + schema assertions |
| Repository | every query against SQLite **and** PostgreSQL | Vitest, two dialects |
| Integration | outbox → worker → memory → ACK with a fake node | Vitest + fake DKG |
| Live smoke | one real DKG node, publish → ack → verify | scripted, manual gate |
| E2E | core loop and notebook in a browser | Playwright |
| Security | `09` §12 | Vitest |

No feature is "done" on mocked tests alone if it touches delivery, permissions or provenance.

---

## 4. Release checklist (every release)

1. All acceptance criteria in the closed issues are demonstrably met.
2. Migrations run forward from the previous release, tested on a copy.
3. Backup/restore drill passed.
4. Live smoke against a real DKG node recorded with the version string.
5. Security suite green.
6. Upgrade notes and rollback instructions written.
7. Docs updated: no page describes a feature that is not in the release.

---

## 5. Risks to the schedule

| Risk | Impact | Mitigation |
| --- | --- | --- |
| DKG write latency or API drift | memory work slips | spike in week 1 of #40; adapter isolation |
| Notebook quality depends on chunking | citations feel wrong, trust drops | measure on a real corpus before #51 |
| UI is the longest single item | everything looks "almost done" for months | ship page + board + inbox first, notebook second |
| One developer, many surfaces | nothing finishes | finish the loop before the canvas |
| Gate #38 never answered | code drifts from the approved architecture | answer it before #40 |

---

## 6. Effort honesty

The estimates above assume one developer who knows the codebase, no design system built from scratch, and no upstream surprises. They are not commitments. They exist so that "we are nearly done" can be checked against a number.
