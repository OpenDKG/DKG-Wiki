# Authorization model

Three principals, three separate authorities. Conflating them is the main way this
system can be misconfigured.

| Principal | Authenticates to | Authority |
| --- | --- | --- |
| Bridge service | Wiki.js via PAT; DKG node via local membership | Read pages; write Knowledge Assets |
| Agent (LLM/script) | MCP server (loopback) | Read graph content; propose edits |
| Human reviewer | Wiki.js UI | Approve suggestions; final say |

## 1. Wiki.js credentials

| Capability | Scope | When |
| --- | --- | --- |
| Capture pages, search, history | `pages:read` | Always |
| Propose edits | `pages` (suggestion creation) | P5 |
| Read approval submissions | `approvals` | P5 |
| Direct page write | `pages` | Only when a delegated namespace is configured |

Rules enforced by configuration validation:

- A token with `manage:system`, `manage:users`, or `use:mcp` is **refused** by the
  bridge: it exceeds any bridge need and would survive a page-rule restriction.
- The token belongs to a dedicated service account with page-rule limits, not to a
  human administrator.
- The token is read from `WIKIJS_TOKEN`; it is never persisted, logged (Pino
  redaction), or returned by MCP.

Upstream facts behind this: PATs act as their creating user, carry coarse scopes,
and are accepted only on `/_api` and `/_mcp` — see
`docs/research/API_COMPATIBILITY.md`.

## 2. DKG authority

- The bridge runs as one DKG agent, a member of exactly one Context Graph per
  configured bridge instance (`DKG_CONTEXT_GRAPH_ID`).
- Membership determines read access to SWM content; the node encrypts shares to
  current members. There is no per-page ACL inside a graph, so **separate graphs
  are the authorization boundary** (threat model R4).
- The bridge never calls `vm/publish`; on-chain publication would be a separate
  grant (ADR-0006).
- The node is reachable on loopback only unless `DKG_ALLOW_REMOTE=1`.

## 3. Agent capabilities

Deny by default. The MCP server exposes:

| Tool | Class | Guard |
| --- | --- | --- |
| `graph_status` | read | none |
| `search_pages` | read | graph membership |
| `get_envelope`, `list_chunks`, `get_revision` | read | graph membership |
| `remember` | write (bridge-owned notes) | graph membership, size budget |
| `propose_edit` | write (wiki, mediated) | policy file + `pages` scope |
| `get_proposal_status` | read | own proposals |
| `write_page` | write (wiki, direct) | `WIKIJS_AGENT_WRITE=1` **and** delegated path |

### Delegated namespace

```yaml
# policy.yml, loaded at startup, hot-reload not supported in 0.1
version: 1
write:
  enabled: false                 # direct writes off unless true
  paths:                         # only these prefixes may be written
    - /agent-notes/
    - /docs/generated/
  requireApprovalRules: true     # refuse if the site has no approval rule covering the path
proposals:
  enabled: true
  maxBytes: 262144               # refuse absurd suggestions
```

- Path matching is prefix-based on the canonical page path, after normalisation;
  no glob, no regex (fewer footguns).
- `requireApprovalRules` is a safety interlock: direct writes are refused unless
  Wiki.js approval rules exist for the target, so an agent mistake still meets a
  human gate.
- Everything is checked on the server, never trusted from the agent's arguments.

## 4. Proposal flow (default agent write path)

```
agent ──propose_edit──▶ bridge ──POST /_api/sites/{s}/pages/{p}/suggestions/self──▶ Wiki.js
                                                                  │
human reviewer ──approve──▶ Wiki.js ──submission:approve webhook──▶ ingest
                                                                  │
                                                        next capture = new revision
```

Properties: the agent cannot approve its own suggestion; the diff is visible in the
wiki UI; the final write is attributed to the reviewer in Wiki.js, and the bridge
records the `submissionId` in the revision envelope's provenance (P5).

## 5. Audit trail

Every mutating action appends one line to `audit_log` (SQLite) and the structured
log:

```
{ ts, principal, action, siteId, pageId, submissionId?, kaName?, idempotencyKey,
  outcome, errorCode? }
```

No bodies. Retention default 90 days. `GET /status` exposes counts only.

## 6. Refusal rules (must be tested)

1. Request without a valid PAT → `401`, no retry storm.
2. PAT with `manage:*` configured → process exits at startup with a clear message.
3. `propose_edit` when `proposals.enabled=false` → `403`, no partial write.
4. `write_page` outside `write.paths` → `403`, path echoed in the error.
5. `write_page` when approval rules are missing and required → `412`.
6. MCP request from a non-loopback peer → connection refused (bind address), and
   `403` if a proxy forwards it.
7. Read of a graph the agent is not a member of → the node refuses; the bridge
   surfaces the node's error unchanged.
