# ADR-0012: Agent contributions are proposals; reuse native Wiki.js `/_mcp`

- Status: Accepted
- Date: 2026-11-22
- Relates to ADR-0008 (bridge MCP surface) and ADR-0011 (Shared Wiki default)

## Context

Two temptations appear once the bridge has a DKG connection:

1. Let an agent write graph content that the bridge applies to the wiki. That is
   silent auto-publish with extra steps: the agent's text becomes accepted page
   content without a human deciding it should.
2. Build a full wiki CRUD API inside the bridge MCP, so one tool surface "does
   everything". Wiki.js already ships its own MCP server at `/_mcp`, with tools for
   discovery, pages, history, suggestions, editing and comments. A parallel CRUD
   surface would duplicate permission logic, drift from upstream, and quietly widen
   what an agent can do.

At `3.5.0` the native surface and suggestion route are confirmed: the API is at
`/_api`, MCP at `/_mcp`, and `PUT /_api/sites/:siteId/pages/:pageId/suggestions/self`
returns `{ ok, submission: { id, updatedAt } }`. The exact MCP tool names are
re-confirmed at the pinned tag in Milestone A before code depends on them; the
groups are `discover`, `pages`, `history`, `suggest_edit`, `edit` and `comments`.

## Decision

1. **An agent's contribution is a proposal, comment or draft — never a page write.**
   - Proposal: `PUT .../suggestions/self` (native `suggest_edit`, or
     `wiki_propose_edit` in the bridge), with exact Markdown and a one-line
     rationale.
   - Comment/annotation: native comment tools, or a bridge-owned note KA when the
     observation is about knowledge rather than a page passage.
   - Draft: `POST .../pages` with `publishState: draft`, only under a delegated prefix
     when policy permits and approval rules exist.
2. **No approve tool and no publish tool exist in this project, in any mode.** A
   human approves in Wiki.js. The approval event triggers a normal capture; the
   resulting revision is attributed to the reviewer.
3. **Reuse native `/_mcp` for wiki CRUD (Pathway A).** Agents use the wiki's own
   server with the acting human's identity, so page rules and group ACLs apply. The
   bridge does not proxy, wrap or reimplement those operations.
4. **The bridge MCP stays DKG-native (Pathway B).** It exposes verified revision
   reads, citations, related knowledge, bridge notes and sync/delivery status. It
   never returns a credential, SQL, filesystem path or raw upstream URL, and it has
   no page-apply tool.
5. **Inbound graph content follows the same rule.** A verified revision that should
   change a page is routed to a suggestion (`proposals.routeInbound`), not applied.
   If proposals are disabled, the revision is retained and reported.
6. **Every proposal is traceable.** `submission.id` is stored in `audit_log`
   alongside page id and revision id; the public envelope carries the submission id
   only when it is safe to show.

## Rationale

- **A human decision is the product promise.** "Your agents can contribute, and you
  decide what lands" is the differentiator. Auto-apply makes the DKG a write path
  around review.
- **The wiki already solved permissions.** Reusing `/_mcp` means an agent sees exactly
  what the human sees and can do exactly what that human could do. A second CRUD
  layer would have to re-derive page rules, and would be wrong at the edges.
- **Two surfaces with clear jobs are easier to explain than one blurred surface.**
  Pathway A = the wiki. Pathway B = the memory. An agent knows which to call.
- **Less code to own.** No wiki CRUD client beyond the capture/read paths the bridge
  already needs; no parallel approval implementation.
- **The audit trail is the trust feature.** A reviewer can answer "which agent
  proposed this, and what happened to it?" without reading a model transcript.

## Consequences

- An agent must have a real identity in the wiki to use Pathway A. A service account
  with broad rights is an anti-pattern; use the human's identity or a narrowly
  scoped account.
- The bridge's proposal path still needs `pages` (to create a suggestion) and
  `approvals` (to read status), but never `manage:*`.
- A proposal that is never approved produces no revision. That is correct, and must
  be visible in status rather than looking like a failure.
- Native MCP tool names may change across Wiki.js releases; they are pinned and
  re-checked. The bridge does not abstract them, so there is no translation layer to
  maintain.
- `wiki_propose_edit` and native `suggest_edit` overlap by design: one is available
  when the bridge is the only configured surface, the other when the wiki is. Both
  call the same upstream route.

## Alternatives

| Alternative | Rejected because |
| --- | --- |
| Agent writes page directly | Silent auto-publish; removes the human decision |
| Agent writes a revision that the bridge applies | Same problem with a DAG label |
| Bridge MCP wraps all wiki CRUD | Duplicates permissions, drifts, widens risk |
| Bridge MCP only, no native `/_mcp` | Forces every agent through the bridge and loses the wiki's own identity model |
| Native `/_mcp` only | No verified graph citations, no bridge notes, no delivery status |
| Auto-approve suggestions from a trusted agent | Recreates the same failure with extra steps; trust is not a substitute for a reviewer |
