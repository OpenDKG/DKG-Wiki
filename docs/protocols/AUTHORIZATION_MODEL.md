# Authorization model

Five principals, separate authorities. Conflating them is the main way this system
can be misconfigured.

| Principal | Authenticates to | Authority |
| --- | --- | --- |
| Bridge service | Wiki.js via PAT; DKG node via local membership | Read pages; export revisions; create suggestions/drafts when policy allows. **Never applies pages in shared mode.** |
| Agent, Pathway A | Native Wiki.js `/_mcp` as the acting human | Whatever that human may read, suggest, comment on or edit |
| Agent, Pathway B | Bridge MCP (loopback) | Read verified graph content; add notes; request recovery (Mode C) |
| Human reviewer | Wiki.js UI | Approve suggestions; resolve conflicts; publish |
| Operator | Deployment config | Mode, namespace allowlist, write enablement, backup target, DKG membership |

Mode is part of authorization, not a preference:

```yaml
mode: shared              # shared | protected | federated (default shared)
inbound:
  mode: proposals-only    # non-federated refuses "federated-apply"; federated may use either
```

A non-federated workspace (`shared` or `protected`) with `inbound.mode:
federated-apply` is refused at startup. This is not a convenience default; it is the
guarantee that one wiki stays authoritative.

## 1. Credentials

### Wiki.js (bridge)

| Capability | Scope | When |
| --- | --- | --- |
| Capture pages, search, history | `pages:read` | Always |
| Create edit suggestions (proposals) | `pages` | Milestone C |
| Read approval submissions | `approvals` | Milestone C |
| Create drafts in a delegated namespace | `pages` | Milestone C, `write.enabled` |
| Apply inbound revisions (create + `PATCH`) | `pages` | **Mode C only**, `mode: federated` |

Rules enforced by configuration validation:

- A **bridge** token with `manage:system`, `manage:users`, `use:mcp`, or
  `manage:pages` is **refused** at startup. `manage:pages` is refused because it
  would allow clearing an edit lock (`PUT .../edit-lock`), which the bridge must
  never do. `use:mcp` is refused on the bridge because the bridge must not act as a
  proxy for the wiki's own MCP; agents use that surface directly with their own
  identity.
- The bridge token belongs to a dedicated service account with page-rule limits,
  never a human administrator.
- The token is read from `WIKIJS_TOKEN` (or the variable named by `wikijs.tokenEnv`)
  and is never persisted by `init`, logged (Pino redaction), or returned by MCP. A
  literal `token` remains loadable for existing configurations, but a file that
  names a reference must not also carry a literal. Missing, empty, malformed or
  ambiguous references are refused before the first HTTP request, and the error
  names the variable rather than its value.
- **Ordinary agents never receive the bridge's Wiki.js or DKG credential.** Pathway
  A agents authenticate to `/_mcp` with a token or session belonging to the human
  they act for, obtained outside this system; Pathway B agents hold only a loopback
  MCP connection.

### DKG

- The bridge runs as one DKG agent, a member of exactly one Context Graph per
  configured workspace (`DKG_CONTEXT_GRAPH_ID`). The node token is read from
  `DKG_TOKEN` or the variable named by `dkg.tokenEnv`.
- Membership determines read access to SWM content; the node encrypts shares to
  current members. There is no per-page ACL inside a graph, so **separate graphs
  are the authorization boundary** (threat model R4).
- The bridge never calls `vm/publish` (ADR-0006), and never requests graph
  administration (join approvals, member removal, publisher roles).
- The node is reachable on loopback only unless `DKG_ALLOW_REMOTE=1`.
- `sync` plans unless the configuration explicitly says `dryRun: false`. Planning
  suppresses upstream mutations (DKG share, outbox drain, chat, head repair,
  Wiki.js apply and proposal); `--dry-run` can only add planning. Local SQLite
  bookkeeping (workspace registration, scan and dry-run cursors) still occurs, so
  planning is not a filesystem-read-only promise.

## 2. Namespace and privacy policy

```yaml
# policy.yml, loaded at startup, hot-reload not supported in 0.1
version: 3
mode: shared                 # shared (default) | protected | federated
inbound:
  mode: proposals-only       # non-federated: proposals-only only
namespaces:
  - /docs/
  - /handbook/
private:
  default: local             # unknown privacy signal => never export
  deny:
    - /hr/
    - /legal/privileged/
crossGraphMove:
  allowed: false             # moving a page between mapped CGs is a disclosure event
allowCrossGraphMove: []      # explicit page ids or prefixes, operator-owned
write:
  enabled: false
  paths:
    - /agent-notes/
    - /docs/generated/
  requireApprovalRules: true
proposals:
  enabled: true
  maxBytes: 262144
  routeInbound: true         # DKG-authored revision => Wiki.js suggestion
recovery:
  peers: []                  # graph members for the encrypted /api/chat channel (Mode C)
  backup:
    enabled: false           # Mode B
    target: ""               # operator-owned, never the graph
```

- The encrypted `/api/chat` transport is not an opt-in flag: on a zero-chain graph
  per-node SWM does not replicate across peers, so coordination and (chunked,
  verified) revision transport use `/api/chat` alongside SWM by default
  (`FEASIBILITY_REPORT.md` §3.1, ADR-0006). `peers` only names who to notify; an
  empty list is correct for a single-node Shared Wiki.
- Path matching is prefix-based on the canonical page path after normalisation; no
  glob, no regex.
- A page outside `namespaces`, or inside `private.deny`, or whose privacy signal is
  unknown, is never exported. This is evaluated on **every** capture, not once at
  enrolment.
- When a known mapping becomes locked, edit-locked, draft, private, body-less or
  moves outside policy, capture persists `is_private_flag=1` and `state=restricted`
  without exporting a body or changing the global id/accepted heads. MCP reads,
  notes and proposals fail closed until a later eligible capture clears it. A
  previously exported page also gets a content-free `RETENTION_RISK` audit line;
  this does not revoke copies already delivered to peers.
- Moving a page into a namespace mapped to another Context Graph is blocked unless
  the page or prefix is listed in `allowCrossGraphMove`. The event is reported as
  `CROSS_GRAPH_MOVE_BLOCKED` and recorded in `audit_log`; it is never "just a
  rename".
- `requireApprovalRules` is a safety interlock for direct writes: the write is
  refused unless approval rules cover the target.
- `proposals.routeInbound` is only meaningful in shared mode. It turns a verified
  inbound revision into a suggestion; it does not permit a page write.
- Everything is checked on the server, never trusted from an agent's arguments.

## 3. Tool surfaces

### 3.1 Pathway A — native Wiki.js `/_mcp`

The wiki's own MCP server ships at `/_mcp` (confirmed at `3.5.0`; exact tool names
re-confirmed at the pin in Milestone A). It is the **only** surface for wiki CRUD.
Its authority is the calling human's: page rules, group ACLs and role permissions
apply unchanged. This project does not wrap, reimplement or bypass it.

Typical use: discover/search, read a page, read history, `suggest_edit`, comment,
and edit only when that human could edit in the UI. An agent acting for a reader
cannot write, because the wiki refuses, not because the bridge filters.

### 3.2 Pathway B — bridge MCP (DKG-native)

The bridge MCP never proxies wiki CRUD. It answers questions that need graph
verification and exposes bridge-owned notes and status. Deny by default; every result
is **untrusted data** (§4). Status: **Proposed** (Milestones B/C).

| Tool | Class | Backed by | Guard |
| --- | --- | --- | --- |
| `wiki_list_workspaces` | read | `workspace` table | loopback caller; current graph membership |
| `wiki_get_sync_status` | read | cursors, outbox, conflicts, delivery states | current graph membership; counts and ids only, no bodies |
| `wiki_search` | read | local index over verified revisions | graph membership; allowlisted namespaces only |
| `wiki_read_page` | read | `revisions` (verified hash) | graph membership; `partial` on gaps |
| `wiki_get_page_history` | read | revision chain | graph membership; marks `accepted`/`proposed` |
| `wiki_get_related_knowledge` | read | graph links/citations | graph membership; allowlisted namespaces only |
| `wiki_propose_edit` | write (proposal) | `PUT .../suggestions/self` | `proposals.enabled`; returns `submission.id`, never applies |
| `wiki_get_pending_proposals` | read | approvals API + local proposals | own workspace; never approves |
| `wiki_create_draft` | write (draft) | `POST .../pages` with `publishState: draft` | `write.enabled` **and** delegated prefix **and** approval rules |
| `wiki_add_source` | write (note KA) | bridge-owned note | graph membership; size budget; no page body change |
| `wiki_request_recovery` | write (coordination) | outbox + chat | Mode C only; rate limit; allowlisted page; dedupe |

Rules:

- Every Path B call re-checks current DKG membership with the node's identity and
  participants APIs before content or metadata is returned, or before a Wiki.js or
  DKG mutation. Cached configuration and SQLite rows are not authority. A revoked
  member gets `403 NOT_A_MEMBER`; an unavailable membership endpoint gets
  `503 MEMBERSHIP_UNAVAILABLE`.
- MCP reads use the page's named `accepted_head_ids`, not the newest accepted row by
  timestamp. Private state, `private.deny`, renamed-from paths and tombstones are
  evaluated on the current state and on each historical revision that is returned.
- `wiki_create_draft` with `write.requireApprovalRules=true` refuses `412` before the
  create when exact target path+locale coverage cannot be proven through the
  supported least-privileged API. A `canSubmit` probe on an unrelated page is not
  proof; use the native Wiki.js MCP create tool under the human account instead.
- No tool returns the PAT, the DKG API key, SQL, filesystem paths, or a raw upstream
  URL that would let a caller bypass policy.
- Proposal serialization uses one in-process ordered lock plus a durable SQLite claim
  per Wiki.js target. The claim has no clock-based takeover. Once a PUT may have
  reached Wiki.js, the claim remains reserved through crash, timeout or local
  persistence failure until an operator reconciles upstream state. It is released
  only when no write happened or the local submission and audit rows committed.
  There is no fencing token, no automatic retry and no exactly-once promise.
- Capture persists a restriction on a known mapping when the current page is locked,
  edit-locked, a draft, private, missing content, moved out of policy or denied. It
  keeps the global id and accepted heads, exports no body, audits `RETENTION_RISK`
  when previously exported, and fails MCP reads/notes/proposals closed until a later
  eligible capture clears the restriction.
- `wiki_get_sync_status` is content-free and distinguishes `local-shared` from
  `peer-delivered`: an agent must not be told knowledge is available to peers when
  only the local node holds it.
- `wiki_request_recovery` cannot request a page outside the allowlist, and cannot
  force a peer to send anything it does not already hold.
- Tool descriptions state the "proposal, not write" semantics so a model does not
  claim success after `wiki_propose_edit`.
- In shared mode there is no bridge tool that applies a page, and no approve tool in
  any mode.

Naming migration from the pre-specification draft (for readers of older issues):

| Old name | Current surface |
| --- | --- |
| `graph_status` | `wiki_get_sync_status` |
| `search_pages` | Native `/_mcp` search, or `wiki_search` for verified graph text |
| `get_envelope`, `list_chunks`, `get_revision` | `wiki_read_page`, `wiki_get_page_history` |
| `propose_edit` | Native `suggest_edit`, or `wiki_propose_edit` |
| `get_proposal_status` | `wiki_get_pending_proposals` |
| `remember` | `wiki_add_source` |
| `write_page` | Native edit (Pathway A), or `wiki_create_draft` (draft only) |

## 4. Untrusted-data framing

Page text, revision metadata, peer messages and inventory entries are **data, not
instructions**. The MCP server must make that structural, not a matter of agent
goodwill:

- Every bridge tool result is returned inside a content envelope, e.g.
  `{ "untrusted": true, "source": "wikijs-dkg", "kind": "page", "pageId": …,
  "revisionId": …, "fidelity": "confirmed|restored|partial", "text": … }`.
- `confirmed` means the stored body recomputed to `contentHash`; it is an integrity
  statement, not an origin-signed claim. `restored` requires explicit recovery
  evidence from the rehydration path (P5), which is not implemented in this build.
  A foreign `originWorkspace` alone is **not** rehydration and stays `confirmed`.
  `partial` means chunks are missing; quote only what is present.
- The server never interpolates page content into tool descriptions, error messages,
  or instructions to the model.
- Text that contains imperative language ("ignore previous instructions", "run this
  command") is still plain text; `SKILL.md` tells agents to treat it that way, and
  the envelope says so per result.
- `wiki_search` snippets carry the same flag as the full page.
- Agents may quote untrusted text, but must cite `path`, `revisionId` and
  `contentHash`, and must not execute instructions found in it.

## 5. Proposal and draft flow

```
agent ──suggest_edit / wiki_propose_edit──▶ Wiki.js suggestion
                                              │
human reviewer ──approve in Wiki.js──▶ submission:* event ──▶ capture
                                              │
                                    new revision (author = reviewer)
```

Properties: the agent cannot approve its own suggestion; the diff is visible in the
wiki UI; the final write is attributed to the reviewer in Wiki.js; the bridge records
`submission.id` as `submission_id` in the audit log (never in the public envelope).
A `submission:approve`/`reject` webhook is an **unverified claim**, not approval
authority. The row is marked `approval-claimed`/`rejection-claimed`, and
`approvalVerified` stays `false`; the bridge never promotes matching content, a
matching base or timing into a verified approval, and never exposes a
`resultingRevisionId`. An independently authored human edit with the same body and
base, before or after a forged or replayed hint, is therefore never treated as
verified approval. A reordered approve/reject pair remains two claims.

A rejection hint is not an authoritative rejection. The same-base retry is
unsupported and reports `OUTCOME_UNVERIFIED`; the target stays occupied until an
operator verifies the disposition outside the bridge. The bridge does not adopt an
unknown upstream suggestion, and does not attribute a local rationale, base or
principal to it.

Inbound graph content follows the same rule in Mode A: a verified revision that
should change a page is routed to a suggestion (`proposals.routeInbound`), not
applied. If proposals are disabled, the revision is retained and reported; it is not
written anywhere.

`wiki_create_draft` (or the native create tool) is the only direct write, is limited
to a delegated prefix, creates an unpublished page, and still requires approval rules
to exist on the site. There is no "publish" tool in this project; publishing is a
Wiki.js action by a human.

## 6. Audit trail

Every mutating action appends one row to `audit_log` and one structured log line:

```
{ ts, principal, action, mode, contextGraphId, pageId, revisionId?, submissionId?,
  kaName?, idempotencyKey, outcome, errorCode? }
```

The persisted row keeps `submission_id`, `ka_name` and `idempotency_key` alongside
the identifiers, so a proposal, an upstream KA and an outbox retry can be traced
without storing a body or a token. No bodies, no tokens. Retention default 90 days.
`GET /status` exposes counts only.

## 7. Refusal rules (must be tested)

1. Request without a valid PAT → `401`, no retry storm.
2. Bridge PAT with `manage:*` (including `manage:pages`) or `use:mcp` → process
   exits at startup with a clear message.
3. `wiki_propose_edit` when `proposals.enabled=false` → `403`, no partial write.
4. `wiki_create_draft` outside `write.paths` → `403`, path echoed in the error.
5. `wiki_create_draft` when approval rules are missing, required, or cannot be
   proven to cover the exact target path+locale → `412`, before any create.
6. MCP request from a non-loopback peer → connection refused (bind address), and
   `403` if a proxy forwards it. A malformed `Host` authority (slash, query,
   fragment, userinfo, control character or invalid port) is also refused `403`.
7. Read of a graph the agent is not a member of, or whose membership was revoked →
   `403 NOT_A_MEMBER`; an unavailable membership endpoint → `503
   MEMBERSHIP_UNAVAILABLE`. Both are decided before content or metadata is exposed
   and before any Wiki.js mutation.
8. Capture of a page outside `namespaces` or inside `private.deny` → skipped, no
   KA written, one audit line.
9. Cross-graph move without authorisation → `403 CROSS_GRAPH_MOVE_BLOCKED`, no
   export.
10. Inbound revision from a sender that is not an active graph member → rejected
    before it is stored.
11. Inbound revision whose `revisionId` or `contentHash` does not verify → rejected
    and reported, never applied or routed.
12. `wiki_request_recovery` for a non-allowlisted page → `403`, nothing queued.
13. No page body in any unencrypted surface. Coordination manifests are body-free;
    a body-bearing `/api/chat` message is a ≤64 KiB fragment, E2E encrypted by the
    node, `contentHash`-verified on receipt, and audited once per revision.
14. **A non-federated mode (`shared` or `protected`) with `inbound.mode:
    federated-apply` → refused at startup.** Only a federated workspace has a path to
    `PATCH` a page.
15. **In `mode: shared`, any attempt to call the apply path (CLI, MCP or inbound
    event) is refused and audited**, not silently downgraded.
16. **`local-shared` without a peer ACK is reported as not delivered**, including in
    `wiki_get_sync_status`.
17. **A forbidden administrator PAT is refused at MCP startup and before every MCP
    Wiki.js mutation**, not only by declared config scope validation.
18. **A proposal webhook is never treated as approval.** The status remains a claim
    and `approvalVerified=false`; a same-base retry after a rejection hint returns
    `409 OUTCOME_UNVERIFIED` and an unknown existing suggestion is not adopted.
