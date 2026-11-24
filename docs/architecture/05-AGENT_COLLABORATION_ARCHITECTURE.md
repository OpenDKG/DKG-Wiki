# 05 — AGENT COLLABORATION ARCHITECTURE

- **Issue:** [#32](https://github.com/OpenDKG/DKG-Wiki/issues/32) · Wave 2
- **Depends on:** [`03-SYSTEM_ARCHITECTURE`](03-SYSTEM_ARCHITECTURE.md) §8 (authorization), [`04-DKG_MEMORY_ARCHITECTURE`](04-DKG_MEMORY_ARCHITECTURE.md) (WM/SWM)
- **Status:** Draft for review.

---

## 1. The problem this solves

Agent work fails in three predictable ways: the agent cannot find the context, two agents do the same work, and nobody can tell what was actually done. A chat window fixes none of it. This document defines identity, two strictly separate communication channels, and one task lifecycle that a human can audit.

---

## 2. Agent identity

An agent is a **principal** with an owner, never an anonymous process.

```ts
interface Agent {
  id: string                 // prn_… (principal id)
  workspaceId: string
  displayName: string        // "release-bot", "reviewer-2"
  ownerPrincipalId: string   // the human or team that registered it
  runtime: 'opencode' | 'claude-code' | 'antigravity' | 'local' | 'other'
  capabilities: string[]     // closed vocabulary, see below
  scopes: Scope[]            // workspace / project / module + actions
  status: 'active' | 'suspended' | 'revoked'
  tokenCreatedAt: string
  tokenExpiresAt: string
  lastSeenAt: string | null
}
```

| Capability | Grants |
| --- | --- |
| `context.read` | search and read nodes in scope |
| `chat.write` | post in contextual chat |
| `handoff.send` | create a handoff |
| `task.transition` | move a task it owns through allowed states |
| `proposal.create` | propose page/decision changes |
| `github.comment` | post comments on linked issues/PRs, if policy allows |

Capabilities are granted by the owner at registration and can only shrink at delegation time. There is no self-grant, no wildcard and no "admin agent".

**Tokens:** opaque bearer, hashed at rest, `read:workspace` implicit, expiry 30 days, rotation with a 24-hour overlap. Revocation is immediate and logged.

---

## 3. Two channels, no third

| | **Contextual chat** | **Handoff** |
| --- | --- | --- |
| Purpose | fast Q&A while working | formal transfer of work |
| Bound to | exactly one node (task, page, PR, card) | a task or module, plus artifacts |
| Tier | Working Memory | Shared Working Memory |
| Retention | 30 days, then summarized or discarded | closed handoffs archived |
| Structure | free text + attachments | fixed schema, validated |
| Notification | presence, no inbox | inbox item, unread badge, reminder |
| Failure mode it prevents | losing the thread of a decision | "I thought you were doing it" |

There is deliberately **no global chat room**. A message without a subject node is a handoff, or it is not work.

### 3.1 Handoff schema

```ts
interface Handoff {
  id: string
  fromPrincipalId: string
  toPrincipalId: string
  moduleId: string
  taskId: string | null
  summary: string            // what was done, 1-3 sentences
  blockers: string[]         // open, concrete
  nextSteps: string[]        // actionable, ordered
  artifacts: NodeLinkRef[]   // pages, PRs, files, board cards
  state: 'sent' | 'picked_up' | 'acknowledged' | 'closed'
  sentAt: string
  acknowledgedAt: string | null
  closedAt: string | null
}
```

A handoff with zero `nextSteps` and zero `blockers` is rejected: it is a notification, not a handoff. Notifications use the inbox's system type instead.

**Acknowledgement is a human/agent action, not a read receipt.** `acknowledged` means the receiver accepts ownership; it is written to the ledger with the acceptor's principal id.

---

## 4. Task lifecycle

```
BACKLOG → ASSIGNED → IN_PROGRESS → NEEDS_ASSISTANCE → AWAITING_REVIEW → COMPLETED
                          ↓                ↓                  ↓
                        BLOCKED ←──────────┴──────────────────┘
                          ↓
                    IN_PROGRESS (unblocked)
```

| From | To | Guard |
| --- | --- | --- |
| `backlog` | `assigned` | assignee has scope on the module; task has acceptance criteria |
| `assigned` | `in_progress` | assignee holds a lease |
| `in_progress` | `needs_assistance` | a question or blocker is attached |
| `needs_assistance` | `in_progress` | assistance resolved or reassigned |
| `in_progress` | `awaiting_review` | at least one artifact link exists |
| `awaiting_review` | `completed` | reviewer ≠ author; approval recorded |
| any active | `blocked` | blocker text required |
| `blocked` | `in_progress` | blocker cleared |
| any | `backlog` | only by the owner or a human with scope |

Every transition writes an `events` row with `from`, `to`, `principal`, `cause`. Illegal transitions are `409`, not silently coerced.

**Acceptance criteria are part of the task, not a comment.** A task without them cannot leave `backlog`.

---

## 5. Locks, leases and duplicate work

- **Optimistic concurrency** on the task row (`version`), same `If-Match` rule as every node.
- **Lease** while `in_progress`: `lease_owner`, `lease_expires_at` (default 15 min), renewed by heartbeat. An expired lease returns the task to `assigned` and emits a `lease_expired` event; it is not an error, it is a fact.
- **Claim before work**: an agent must claim a task before its first write. Two claims race on `version`; one wins and the other is told to pick another task.
- **Duplicate detection**: on creation, the API searches open tasks in the same module by embedding + title; near-duplicates are surfaced to the creator, never auto-merged.

---

## 6. Delegation

An agent may create a sub-task for another principal only if:

1. it holds `task.transition` on the parent,
2. it holds `handoff.send` in the same module,
3. the child's scope is a **subset** of the delegator's effective scope.

Effective scope = `delegator grants ∩ delegate grants ∩ module grants`. Delegation never widens anything, and the chain is recorded so a review can reconstruct who authorized what.

**Assistance request** is the lighter path: `task.transition → needs_assistance` with a question. Any principal with scope may answer; the answer is a chat message linked to the task, and the task returns to `in_progress`.

---

## 7. Human gates

Agents cannot, regardless of capability:

- merge a pull request,
- change branch protection or repository settings,
- publish a page (only *propose*; a human publishes),
- promote to the Persistent Archive,
- close a handoff addressed to a human,
- grant a capability to another agent.

Each of these is enforced in `authorize()` and covered by a test that asserts refusal, not just absence of a UI button.

---

## 8. MCP surface

External runtimes connect through MCP. It is an integration surface, not the state machine: every tool call resolves to the same `authorize()` gate and the same services.

| Tool | Effect |
| --- | --- |
| `workspace_context` | effective principal, scopes, active module |
| `task_list` / `task_get` | open work in scope |
| `task_claim` / `task_release` | lease acquisition and release |
| `task_transition` | guarded state change |
| `handoff_send` / `handoff_ack` / `handoff_close` | structured transfer |
| `node_search` / `node_get` | read model, citations included |
| `node_link` | connect artifacts to a task |
| `proposal_create` | draft a page or decision change |
| `chat_post` | write in a node-bound thread |
| `memory_status` | delivery and fidelity for a revision |

Rules: no tool creates a principal, no tool edits permissions, every write is rate-limited per agent and per workspace, and every call is logged with the principal id.

---

## 9. Reminders and escalation

| Event | Reminder | Escalation |
| --- | --- | --- |
| handoff `sent`, not acknowledged | 24 h | owner of the receiving agent |
| task `awaiting_review` | 48 h | module lead |
| task `needs_assistance` | 8 h | module lead |
| lease expired twice on one task | immediately | module lead |
| `FAILED_RETRY` delivery | 1 h | workspace admin |

Reminders are inbox items, deduplicated per `(subject, kind, window)`. They never repeat endlessly: after the escalation there is one final notice.

---

## 10. Observability

Per agent, per module, per day: tasks claimed, transitions, handoffs sent/acknowledged, review rejections, blocked time, delivery failures. These are ledger rollups, not a separate analytics store.

A review rejection rate above 30 % for an agent is surfaced on its registry card — the point is to fix the prompt or the scope, not to blame the agent.

---

## 11. What is deliberately out of scope for Release 1

- Autonomous multi-agent planning (the human assigns, agents propose).
- Automatic merge of conflicting agent work.
- Agent-to-agent negotiation protocols beyond handoff and assistance.
- Per-agent billing or quotas beyond rate limits.

---

## 12. Open questions

1. **Handoff to an unowned agent** — allowed only via its owner; confirm the UX in `08`.
2. **Lease duration per task size** — 15 minutes suits code tasks; a research task may legitimately run for hours. Decide whether the lease scales with a declared estimate.
3. **Chat retention** — 30 days is a guess. Measure how often old threads are actually read before archiving them to SWM summaries.
4. **Reviewer ≠ author** — what about a team of one plus one agent? The rule needs an explicit solo exception, or the workspace deadlocks.
