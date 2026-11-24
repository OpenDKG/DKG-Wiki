# 08 — UI/UX SPECIFICATION

- **Issue:** [#34](https://github.com/OpenDKG/DKG-Wiki/issues/34) · Wave 3
- **Status:** Draft for review.
- **Companion:** [`01-PRODUCT_VISION`](01-PRODUCT_VISION.md)

---

## 1. Principles

1. **Three panels, one job.** Navigation left, work centre, context right. The right panel opens only when there is context to show.
2. **Keyboard before mouse.** Every frequent action has a chord; the palette is a fallback, not a feature.
3. **Dark first, light not an afterthought.** Both are designed, neither is an inversion of the other.
4. **Progressive disclosure of complexity.** The default view never mentions DKG, hashes or peers. The inspector shows everything on demand.
5. **The record is visible.** Pending provenance, failed delivery and unacknowledged handoffs are normal UI states, not errors buried in logs.
6. **No dashboard.** A team of five does not need twelve charts. One module view, one inbox, one ledger.

---

## 2. Frame

```
┌──────────────────────────────────────────────────────────────────────────┐
│  ⌘K  workspace ▸ project ▸ module          search    presence   avatar   │
├──────────────┬───────────────────────────────────────┬───────────────────┤
│  Modules     │                                       │  Context drawer   │
│  ▸ Core API  │        Central work surface           │  chat · handoff   │
│  ▸ Web       │   page · notebook · board · ledger    │  history · DKG    │
│              │                                       │                   │
│  Notebooks   │                                       │                   │
│  Boards      │                                       │                   │
│  Inbox (3)   │                                       │                   │
│  Ledger      │                                       │                   │
└──────────────┴───────────────────────────────────────┴───────────────────┘
```

| Panel | Width | Behaviour |
| --- | --- | --- |
| Left | 260 px, collapsible to 56 px | remembers state per workspace |
| Centre | fluid, max 1100 px for text | the only panel that scrolls as a document |
| Right | 380 px, overlay under 1280 px | opens with a reason: a selection, a citation, an inbox item |

---

## 3. Routes

| Route | Surface |
| --- | --- |
| `/w/:workspace` | module overview: recent, open tasks, radar alerts |
| `/w/:workspace/m/:module` | module home: knowledge, tasks, handoffs, summary |
| `/p/:nodeKey` | page or decision, with outline, backlinks, comments |
| `/n/:notebookId` | notebook: sources · grounded chat · studio rail |
| `/notes` | card grid (pinned, others, capture bar) |
| `/board` | task board by status, grouped by module or assignee |
| `/inbox` | handoffs, reminders, review requests |
| `/ledger` | timeline and heatmap |
| `/settings` | members, agents, GitHub links, memory peers |

Deep links are stable: `nodeKey` survives renames of the title, and every notification links to the exact node and, where relevant, the exact revision.

---

## 4. Screens that must be excellent

### 4.1 Module home

Three bands, no more: **what changed** (recent revisions and decisions), **what is open** (tasks and handoffs with owners), **what needs you** (review requests, radar alerts). Each item is one line with an owner avatar and a timestamp.

### 4.2 Page view

Document centre, outline right-on-demand, backlinks below, comments inline. Toolbar carries: propose change, history, link, move, publish (human only). An agent proposal renders as an inline diff block with Accept / Reject / Request revision — never as a silent replacement.

### 4.3 Notebook (`/n/:id`)

- **Left — sources:** pages, files, issues, boards and DKG assets with an inclusion toggle. The toggle is the context window; it is visible, per-source, and never implicit.
- **Centre — two tabs:** *Grounded chat* with `[1]` citations that resolve to chunk previews, and *Editor* for the note being built. Switching tabs does not lose the draft.
- **Right — studio rail:** pin to note, generate (briefing, spec, timeline, mind map), promote note to source.
- Every answer shows its sources before its text on hover. An answer with unresolved citations is rendered as an error, not as prose.

### 4.4 Card grid

Masonry, pinned first, quick capture at the top. Cards show a colour token, tags and the last citation. Drag reorders with fractional ranks; the order is server-side and survives reload.

### 4.5 Board

Columns by status, swimlanes by module. A card shows owner, module, age and a blocked flag. Dragging is the same guarded transition as the API — an illegal drop is refused with a reason, not silently reverted.

### 4.6 Inbox

One list, three kinds: handoff, reminder, review request. Each row states sender, subject, and what is expected. Actions inline: acknowledge, open, close. An unacknowledged handoff older than 24 h is visually distinct — this is the product's most important nudge.

### 4.7 Ledger

Heatmap by day, filterable by human, agent or module. Below it, a chronological list: principal, action, node, diff summary, cause. Rollback is an action on a row, gated and confirmed with the diff shown.

### 4.8 Provenance inspector (right drawer)

Tabs: *Revision* (hashes, parent, author), *Delivery* (state, peers, acks with timestamps), *Fidelity* (confirmed/restored/partial), *Graph* (context graph, subgraph, UAL). Read-only. This is where "trust me" becomes evidence.

---

## 5. Design tokens

| Token group | Decision |
| --- | --- |
| Background | near-black `#0B0C0E`, elevated surfaces `#14161A`, `#1B1E24` |
| Text | primary `#E8EAED`, secondary `#9AA1AC`, disabled `#5C636E` |
| Accent | one hue for action (`#5B8DEF`), one for success (`#3FB950`), one for warning (`#D29922`), one for danger (`#F85149`) |
| Type | UI: Inter (or system stack); code: JetBrains Mono; scale 12/13/14/16/20/24/32 |
| Spacing | 4 px base; 8/12/16/24/32 rhythm |
| Radius | 6 px controls, 10 px cards, 14 px modals |
| Motion | 120 ms for state, 200 ms for panel, respect `prefers-reduced-motion` |
| Elevation | borders before shadows; a shadow is a last resort |

Light mode keeps the same semantic tokens with inverted values; contrast ratios are checked in both, not just in dark.

---

## 6. Interaction rules

- **Optimistic writes, honest provenance.** A save updates the UI immediately and marks the revision `pending` until a receipt exists. It never shows "verified" before `delivery()` says so.
- **Every destructive action is reversible** except token revocation; the confirm dialog states what will happen, not "are you sure".
- **Drag to link.** Dragging a card, task or issue onto a page creates a `references` link; the drop target shows the relation it will create.
- **No modal for reading.** Detail opens in the drawer; modals are only for creating and confirming.
- **Errors are sentences.** A failed action says what failed, what is unchanged, and the one next step.

---

## 7. Keyboard

| Chord | Action |
| --- | --- |
| `⌘/Ctrl K` | command palette |
| `G then M` | go to module |
| `G then I` | inbox |
| `G then L` | ledger |
| `C` | capture a note |
| `N` | new page in current module |
| `[` / `]` | back / forward in history |
| `?` | shortcut sheet |

The palette searches nodes, commands and people; results are grouped and keyboard-navigable, and it never loses focus on re-render.

---

## 8. States that are usually forgotten

| State | Design |
| --- | --- |
| Empty module | one sentence and one action, not an illustration |
| Loading | skeletons that match final layout; no spinners over content |
| Offline (Local) | banner with "changes are queued", retry visible |
| Delivery pending | small amber dot on the node; inspector explains |
| Delivery failed | red dot plus inbox item; retry button with attempt count |
| Partial fidelity | citation renders as "incomplete", quote disabled |
| Permission denied | explains which scope is missing, never a bare 403 |
| Rate limited | shows the wait, preserves the draft |

---

## 9. Latency budgets (p95)

| Action | Budget |
| --- | --- |
| Route transition | 150 ms |
| Node read | 200 ms |
| Search results | 300 ms |
| Save + receipt | 400 ms (provenance continues in background) |
| Chat first token | 2 s |
| Board drag commit | 250 ms |

If a budget cannot be met, the UI must degrade explicitly (streaming, skeleton, or a queued state), never freeze.

---

## 10. Accessibility

- WCAG 2.2 AA in both themes; focus visible on every interactive element.
- The three panels are landmarks; the drawer traps focus and returns it on close.
- Status is never conveyed by colour alone (dot + label).
- Full keyboard path for the core loop: open task → read context → acknowledge handoff → approve.
- Reduced motion respected for every transition, including the board.

---

## 11. Responsive

| Width | Behaviour |
| --- | --- |
| ≥ 1440 | three panels |
| 1024–1439 | drawer overlays centre |
| 768–1023 | left collapses to icons, drawer full-height |
| < 768 | read and acknowledge only in R1; editing on mobile is R2 |

---

## 12. Anti-patterns (explicitly rejected)

- A global chat feed.
- A dashboard of vanity metrics.
- Hiding provenance behind a settings page.
- Infinite nesting of pages with no tree search.
- Colour-only priority.
- Auto-playing animations on the board.
- A "quick start" tour instead of a first-run checklist inside the module.

---

## 13. Open questions

1. Is Inter worth shipping, or is the system stack enough at this size?
2. Does the notebook deserve its own top-level route, or is it a tab inside a page?
3. Board vs list: does a five-person team need both in R1?
4. How much of the ledger heatmap is useful versus decorative? Measure weekly reads.
