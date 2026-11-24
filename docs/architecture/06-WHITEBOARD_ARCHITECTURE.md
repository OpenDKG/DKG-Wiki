# 06 — WHITEBOARD ARCHITECTURE

- **Issue:** [#35](https://github.com/OpenDKG/DKG-Wiki/issues/35) · Wave 3 · **Release 2**
- **Status:** Draft for review.

---

## 1. What the whiteboard is for

A page tree explains what exists. A canvas explains **how it fits together** and **what is moving**. The whiteboard is the navigation hub for people who think spatially: module boundaries, dependencies, a plan on sticky notes, an incident timeline.

It is not a drawing tool for its own sake. A card that does not resolve to a workspace node is a sticky note — allowed, but the product's value is in the cards that do.

---

## 2. Library decision

| Option | Licence | Fit | Cost |
| --- | --- | --- | --- |
| **Excalidraw** | MIT | hand-drawn feel, connectors, images, export to PNG/SVG, embeddable React component, custom element types | large bundle, scene model is theirs, PDF needs our own path |
| **tldraw** | custom (non-OSS for commercial use without licence) | excellent UX, first-class custom shapes | licensing risk for a product |
| **React Flow** | MIT | graph-first, auto-layout friendly | weak freehand, not a whiteboard feel |

**Decision: Excalidraw + Yjs**, with React Flow used later only for read-only generated architecture diagrams.

Rationale: MIT, mature, exportable, and its custom-element API is enough for live smart nodes. tldraw is technically better and commercially unacceptable for a permissively licensed product.

---

## 3. Data model

```ts
interface Whiteboard {           // node type: whiteboard
  id: string
  moduleId: string | null        // null = workspace-level board
  title: string
  sceneId: string                // Yjs document id, stable for the board's life
  snapshotRevision: number       // last persisted snapshot
}

interface SmartCard {            // node type: card
  id: string
  whiteboardId: string | null    // null when the card lives only inside a page
  elementId: string              // Excalidraw element id
  refNodeId: string | null       // the node it represents
  label: 'module' | 'document' | 'task' | 'issue' | 'pull_request' | 'decision' | 'asset'
  x: number; y: number; w: number; h: number
}
```

- The **Yjs document** holds geometry, text and element order. It is the collaborative truth.
- The **database** holds the board row, card rows (for linking and search) and periodic snapshots.
- A card's `refNodeId` is a normal `node_link` with relation `attached_to`; unlinking a card removes the link, not the node.

---

## 4. Smart nodes

A smart card renders live data: title, status, owner avatar, module colour, and a provenance dot where relevant.

| Card type | Live fields | Click |
| --- | --- | --- |
| module | open tasks, blockers, last summary | opens module home |
| document | status, last editor, updated | opens page |
| task | status, assignee, age | opens task in drawer |
| issue / PR | state, checks, review state | opens linked thread |
| decision | status, superseded-by | opens decision |
| knowledge asset | fidelity, delivery state | opens provenance inspector |

**Data flow:** the canvas subscribes to `node:<id>` WebSocket topics only for visible cards, batched by the client (one subscription per visible node id, deduplicated). A node change updates the card in place without touching the Yjs document — geometry and content are separate.

**Permission:** if the viewer loses read access to a referenced node, the card degrades to a grey placeholder labelled "not available" and keeps its position. It never disappears silently, because a missing box breaks the diagram's meaning.

---

## 5. Collaboration

- **CRDT:** Yjs document per board, transported over the existing WebSocket (`/api/v1/ws`, topic `whiteboard:<id>`).
- **Awareness:** cursors, selection and names via the Yjs awareness protocol; no persistence.
- **Persistence:** update log appended locally, snapshot every 200 updates or 60 s of idle, whichever first. Snapshots are the durable unit; the update log is bounded by the snapshot.
- **Undo:** Yjs `UndoManager` scoped to the local origin, so undo never removes a collaborator's work.
- **Offline:** edits continue locally; on reconnect the CRDT merges. A conflict is a merge, not a prompt.

---

## 6. Versioning and export

- **History:** each snapshot is a revision with author and time; restoring one creates a new snapshot (same rule as everywhere else: no destructive rewind).
- **Export:**
  - PNG / SVG via the library's export utilities, rendered client-side, uploaded as a `file` node.
  - PDF server-side by compositing page-sized SVGs; no headless browser in R1.
- Exports are linked to the board as `produced` links so the ledger records who exported what.

---

## 7. Performance budgets

| Case | Budget |
| --- | --- |
| Board open (500 elements) | 1.5 s to interactive |
| Element drag | 60 fps at 2 000 elements |
| Card live update | under 100 ms from event |
| Snapshot write | under 300 ms, off the interaction path |
| Export 2 000 elements | under 5 s |

Above 2 000 elements the board suggests splitting into frames or a second board. We do not virtualise a canvas that is already mostly empty space.

---

## 8. Permissions

| Action | Who |
| --- | --- |
| Open board | anyone with module read |
| Edit scene | module write |
| Add card referencing a node | that node must be readable; otherwise the action is refused with a reason |
| Delete card | author or module admin |
| Export | anyone with read; export is logged |
| Restore snapshot | module admin, logged, reversible |

A board is not a permissions bypass: linking an issue does not expose the issue, and a screenshot does not grant access.

---

## 9. Release 2 scope

**In:** infinite canvas, sticky notes, text, shapes, connectors, groups/frames, images, multi-user cursors, undo, snapshots, PNG/SVG/PDF export, smart cards for module/document/task/issue/PR/decision/asset.

**Out:** templates gallery, comments pinned to canvas positions (R3), freehand ink pressure, video embeds, public share links, embedding a board inside a page in R2 (read-only embed is R3).

---

## 10. Risks

| Risk | Mitigation |
| --- | --- |
| Bundle size dominates the app | lazy-load the whole canvas route; nothing loads on a page view |
| Smart cards become a second UI with its own bugs | one card component driven by node type, no bespoke cards |
| Permissions bypass through references | cards resolve through the API, never from cached payloads |
| Snapshot loss on crash | snapshot on idle and on visibility change, not only on a timer |
| Team stops using it after a week | boards must appear in module navigation and in search, not only in a "whiteboards" list |

---

## 11. Open questions

1. Does a whiteboard belong to a module or to the workspace? Both are allowed above; confirm with real usage.
2. Should a smart card be draggable into a page as an embed? Deferred to R3.
3. How many boards before the list needs folders? Measure, do not pre-build.
