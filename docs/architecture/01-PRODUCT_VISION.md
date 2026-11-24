# 01 — PRODUCT VISION

- **Issue:** [#34](https://github.com/OpenDKG/DKG-Wiki/issues/34) · Wave 3
- **Status:** Draft for review.
- **Companion:** [`08-UI_UX_SPECIFICATION`](08-UI_UX_SPECIFICATION.md)

---

## 1. Positioning

**A small team's shared memory that agents can read and humans can audit.**

Not a wiki with bots. Not an agent framework with a UI. The product is the place where a decision is made, recorded, delegated, reviewed and proven — with humans and agents in the same room and the same records.

The one-sentence test for any feature: *does it make the core loop faster or the record more trustworthy?* If neither, it does not ship.

---

## 2. Who it is for

### Persona A — the solo developer with agents (Local mode)

Runs three coding agents, has no team, cannot afford a control plane. Wants: one place where agent work is visible, context survives between sessions, and nothing leaves the machine. Buys on trust and zero cost, not on collaboration features.

### Persona B — a 3–5 person product team (Self-hosted)

Has a wiki nobody updates, issues in GitHub, decisions in chat. One person carries the context. Wants: module-scoped knowledge, handoffs that do not get lost, and a review trail that survives a team member leaving.

### Persona C — a multi-team organisation (Self-hosted, later Hybrid)

Several modules, each with its own humans and agents. Wants: module autonomy, cross-module awareness without cross-module noise, and an audit trail that satisfies someone outside the team.

**Primary target: Persona B.** A and C are served by the same architecture; they are not the design driver.

---

## 3. Jobs to be done

| Job | Today | With the workspace |
| --- | --- | --- |
| "Give the agent the right context" | paste files into a prompt | select sources in a notebook, cited answers |
| "Hand this to someone with the state" | long chat message, lost | structured handoff with artifacts, ack and reminder |
| "What did the agent actually do?" | trust the summary | ledger, diffs, causes, rollback |
| "Is this still true?" | ask a person | provenance inspector, revision, verification |
| "Don't let two agents duplicate work" | luck | claim, lease, duplicate detection |
| "Keep modules out of each other's way" | conventions | scoped memory, module radar |

---

## 4. Core workflows

### 4.1 The core loop (the product)

Idea or GitHub issue → agent pulls module context from SWM → investigation and delegation → structured handoff in the inbox → one-click human review → promotion to the archive and ledger.

Each step must be reachable in **two clicks or one command** from the module view. If the loop needs a tutorial, it is wrong.

### 4.2 Research in a notebook

Attach sources (pages, files, issues, whiteboards) → ask grounded questions with citations → pin an answer as a note → promote the note to a source or to a page draft. This is the NotebookLM pattern, kept honest by citations that resolve to stored chunks.

### 4.3 Module handover

An interface changes in module A → module summary in SWM updates → dependent modules receive a radar reminder with the changed contract → the owning agent proposes the adjustment. No global broadcast, no wiki archaeology.

### 4.4 Audit and rollback

Weekly: read the contribution ledger, spot an unexplained edit, open the revision, see the cause, revert with one click. A revert is a new revision, never a rewrite.

---

## 5. Scope

### Release 1 — Core Loop MVP

Local and self-hosted, modules and RBAC, knowledge base, notebook, agent hub with both channels, GitHub issues/PRs, memory tiers with verified delivery, ledger, dark-first UI.

### Release 2 — Reach

Infinite whiteboard with smart nodes, hybrid federation with encrypted sync, document pipeline with previews and extraction, mobile-friendly read views.

### Explicit non-goals

| Not building | Why |
| --- | --- |
| A general chat product | the value is context-bound work, not conversation |
| A CI/CD system | GitHub owns it; we read and link |
| A model host | we call providers and local models; we do not serve inference |
| A public knowledge marketplace | provenance is for the team, not for resale |
| On-chain publishing in R1 | zero-chain edge nodes are enough and free |
| Real-time collaborative text editing in R1 | deferred until the loop is proven |

---

## 6. What makes it defensible

1. **The record.** Anyone can add a chat box. Making the record verifiable, recoverable and attributable is the hard part, and it compounds with use.
2. **The seam between humans and agents.** Most tools serve one side. The handoff contract is the product.
3. **Local-first.** A team that cannot send its knowledge to a vendor can still have this.
4. **Honest provenance.** "Verified" means a hash was recomputed, not that a graph accepted a write.

None of these is a moat on day one. Together they are the reason a team does not switch back.

---

## 7. Success metrics

| Metric | Target after 90 days |
| --- | --- |
| Time from issue to first handoff | under 10 minutes |
| Handoffs acknowledged within 24 h | above 80 % |
| Review rejection rate per agent | below 30 % |
| `FAILED_RETRY` deliveries | below 1 % of published revisions |
| Pages with at least one backlink | above 60 % |
| Weekly active humans in a 5-person team | 4 |
| Time to restore a deleted page | under 1 minute |

A metric that cannot be derived from the ledger does not belong on this list.

---

## 8. Risks to the vision

| Risk | Early signal | Response |
| --- | --- | --- |
| Too many surfaces, shallow everywhere | users open the notebook and nothing else | cut features, not depth |
| Agents produce noise | review queue grows, rejections rise | tighten scopes and acceptance criteria |
| DKG complexity leaks | users ask what a UAL is | progressive disclosure is a bug report |
| Local mode is a toy | solo users leave for cloud tools | keep parity on the core loop |
| The gate never closes | specs pile up, no software | ship the loop, then deepen |

---

## 9. What the founder must decide

1. Is Persona B really the primary target, or is Local the wedge?
2. Is the notebook a first-class surface or a feature of the knowledge base?
3. Does Release 1 need GitHub at all, or is the loop provable with internal tasks first?
4. What is the licence and hosting stance for the hosted option, if any?
