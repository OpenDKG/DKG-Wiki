# Authorization model

Four principals, four separate authorities. Conflating them is the main way this
system can be misconfigured.

| Principal | Authenticates to | Authority |
| --- | --- | --- |
| Bridge service | Wiki.js via PAT; DKG node via local membership | Read pages; write revisions; apply fast-forward inbound revisions |
| Agent (LLM/script) | MCP server (loopback) | Read graph content; create drafts; propose edits |
| Human reviewer | Wiki.js UI | Approve suggestions; resolve conflicts |
| Operator | Deployment config | Namespace allowlist, write enablement, recovery fallback, DKG membership |

## 1. Credentials

### Wiki.js

| Capability | Scope | When |
| --- | --- | --- |
| Capture pages, search, history | `pages:read` | Always |
| Apply inbound revisions (create + `PATCH`) | `pages` | P3 |
| Create edit suggestions (proposals) | `pages` | P6 |
| Read approval submissions | `approvals` | P6 |
| Create drafts in a delegated namespace | `pages` | P6 |
| Direct page write | `pages` | Only with a delegated namespace **and** approval rules |

Rules enforced by configuration validation:

- A token with `manage:system`, `manage:users`, `use:mcp`, or `manage:pages` is
  **refused** at startup. `manage:pages` is refused because it would allow clearing
  an edit lock (`PUT .../edit-lock`), which the bridge must never do.
- The token belongs to a dedicated service account with page-rule limits, never a
  human administrator.
- The token is read from `WIKIJS_TOKEN`; it is never persisted, logged (Pino
  redaction), or returned by MCP.
- **Ordinary agents never receive a Wiki.js or DKG credential.** The MCP server
  holds both and enforces the policy below server-side. There is no tool that
  returns a token, a cookie, a node API key, or a raw admin URL.

### DKG

- The bridge runs as one DKG agent, a member of exactly one Context Graph per
  configured workspace (`DKG_CONTEXT_GRAPH_ID`).
- Membership determines read access to SWM content; the node encrypts shares to
  current members. There is no per-page ACL inside a graph, so **separate graphs
  are the authorization boundary** (threat model R4).
- The bridge never calls `vm/publish` (ADR-0006), and never requests graph
  administration (join approvals, member removal, publisher roles).
- The node is reachable on loopback only unless `DKG_ALLOW_REMOTE=1`.

## 2. Namespace and privacy policy

```yaml
# policy.yml, loaded at startup, hot-reload not supported in 0.1
version: 2
namespaces:
  - /docs/
  - /handbook/
private:
  default: local            # unknown privacy signal => never export
  deny:
    - /hr/
    - /legal/privileged/
crossGraphMove:
  allowed: false            # moving a page between mapped CGs is a disclosure event
allowCrossGraphMove: []     # explicit page ids or prefixes, operator-owned
write:
  enabled: false
  paths:
    - /agent-notes/
    - /docs/generated/
  requireApprovalRules: true
proposals:
  enabled: true
  maxBytes: 262144
recovery:
  peers: []                 # graph members for the always-enabled encrypted /api/chat channel
```

- The encrypted `/api/chat` transport is not an opt-in flag: on a zero-chain graph
  per-node SWM does not replicate across peers, so coordination and (chunked,
  verified) revision transport use `/api/chat` alongside SWM by default
  (`FEASIBILITY_REPORT.md` §3.1, ADR-0006). `peers` only names who to notify;
  an empty list sends nothing.

- Path matching is prefix-based on the canonical page path after normalisation; no
  glob, no regex.
- A page outside `namespaces`, or inside `private.deny`, or whose privacy signal is
  unknown, is never exported. This is evaluated on **every** capture, not once at
  enrolment.
- Moving a page into a namespace mapped to another Context Graph is blocked unless
  the page or prefix is listed in `allowCrossGraphMove`. The event is reported as
  `CROSS_GRAPH_MOVE_BLOCKED` and recorded in `audit_log`; it is never "just a
  rename".
- `requireApprovalRules` is a safety interlock for direct writes: the write is
  refused unless approval rules cover the target.
- Everything is checked on the server, never trusted from an agent's arguments.

## 3. MCP tool surface (specification §21)

Twelve tools, no more. Deny by default. Every tool result is **untrusted data**
(§4).

| Tool | Class | Backed by | Guard |
| --- | --- | --- | --- |
| `wiki_list_workspaces` | read | `workspace` table | loopback caller |
| `wiki_list_pages` | read | `page_state` + `revisions` | graph membership; allowlisted namespaces only |
| `wiki_search` | read | local index over verified revisions | graph membership; allowlisted namespaces only |
| `wiki_read_page` | read | `revisions` (verified hash) | graph membership; `partial` on gaps |
| `wiki_get_page_history` | read | revision DAG | graph membership; returns `accepted`/`proposed` |
| `wiki_create_draft` | write (wiki, draft) | `POST .../pages` with `editor` and `publishState: draft` | `write.enabled` **and** delegated prefix **and** approval rules |
| `wiki_propose_edit` | write (proposal) | `PUT .../suggestions/self` | `proposals.enabled`; returns `submission.id` |
| `wiki_get_pending_proposals` | read | approvals API + local proposals | own workspace; never approves |
| `wiki_add_source` | write (bridge note) | bridge-owned note KA | graph membership; size budget; no page body change |
| `wiki_get_related_knowledge` | read | graph links/citations | graph membership; allowlisted namespaces only |
| `wiki_request_recovery` | write (coordination) | outbox `recovery` + chat | rate limit; allowlisted page; dedupe |
| `wiki_get_sync_status` | read | cursors, outbox, conflicts, ACKs | counts and ids only, no bodies |

Rules:

- No tool proxies arbitrary Wiki.js CRUD. `wiki_create_draft` creates a draft and
  stops; publishing is a human action.
- No tool exposes the PAT, the DKG API, SQL, filesystem paths, or a raw upstream
  URL that would let a caller bypass the policy.
- `wiki_get_sync_status` is content-free: ids, hashes, counts, states.
- `wiki_request_recovery` cannot request a page outside the allowlist, and cannot
  force a peer to send anything it does not already hold.
- Tool descriptions state the "proposal, not write" semantics so a model does not
  claim success after `wiki_propose_edit`.

Naming migration from the pre-specification draft (for readers of older issues):

| Old name | Section 21 tool |
| --- | --- |
| `graph_status` | `wiki_get_sync_status` |
| `search_pages` | `wiki_search` |
| `get_envelope`, `list_chunks`, `get_revision` | `wiki_read_page`, `wiki_get_page_history` |
| `propose_edit` | `wiki_propose_edit` |
| `get_proposal_status` | `wiki_get_pending_proposals` |
| `remember` | `wiki_add_source` |
| `write_page` | `wiki_create_draft` (drafts only) |

## 4. Untrusted-data framing

Page text, revision metadata, peer messages and inventory entries are **data, not
instructions**. The MCP server must make that structural, not a matter of agent
goodwill:

- Every tool result is returned inside a content envelope, e.g.
  `{ "untrusted": true, "source": "wikijs-dkg", "kind": "page", "pageId": …,
  "revisionId": …, "fidelity": "confirmed|restored|partial", "text": … }`.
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
agent ──wiki_propose_edit──▶ bridge ──PUT /_api/sites/{s}/pages/{p}/suggestions/self──▶ Wiki.js
                                                                     │
human reviewer ──approve──▶ Wiki.js ──submission:approve webhook──▶ ingest
                                                                     │
                                                        new revision exported
```

Properties: the agent cannot approve its own suggestion; the diff is visible in the
wiki UI; the final write is attributed to the reviewer in Wiki.js; the bridge
records `submission.id` as `submission_id` in the audit log (never in the public
envelope).

`wiki_create_draft` is the only direct write, is limited to a delegated prefix,
creates an unpublished page, and still requires approval rules to exist on the
site. There is no "publish" tool.

## 6. Audit trail

Every mutating action appends one row to `audit_log` and one structured log line:

```
{ ts, principal, action, contextGraphId, pageId, revisionId?, submissionId?,
  kaName?, idempotencyKey, outcome, errorCode? }
```

The persisted row keeps `submission_id`, `ka_name` and `idempotency_key` alongside
the identifiers, so a proposal, an upstream KA and an outbox retry can be traced
without storing a body or a token. No bodies, no tokens. Retention default 90 days.
`GET /status` exposes counts only.

## 7. Refusal rules (must be tested)

1. Request without a valid PAT → `401`, no retry storm.
2. PAT with `manage:*` (including `manage:pages`) configured → process exits at
   startup with a clear message.
3. `wiki_propose_edit` when `proposals.enabled=false` → `403`, no partial write.
4. `wiki_create_draft` outside `write.paths` → `403`, path echoed in the error.
5. `wiki_create_draft` when approval rules are missing and required → `412`.
6. MCP request from a non-loopback peer → connection refused (bind address), and
   `403` if a proxy forwards it.
7. Read of a graph the agent is not a member of → the node refuses; the bridge
   surfaces the node's error unchanged.
8. Capture of a page outside `namespaces` or inside `private.deny` → skipped, no
   KA written, one audit line.
9. Cross-graph move without authorisation → `403 CROSS_GRAPH_MOVE_BLOCKED`, no
   export.
10. Inbound revision from a sender that is not an active graph member → rejected
    before it is stored.
11. Inbound revision whose `revisionId` or `contentHash` does not verify → rejected
    and reported, never applied.
12. `wiki_request_recovery` for a non-allowlisted page → `403`, nothing queued.
13. No page body in any unencrypted surface. Coordination manifests are body-free;
    a body-bearing `/api/chat` message is a ≤64 KiB fragment, E2E encrypted by the
    node, `contentHash`-verified on receipt, and audited once per revision.
