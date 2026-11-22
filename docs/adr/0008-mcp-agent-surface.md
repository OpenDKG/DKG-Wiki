# ADR-0008: MCP is the agent surface; wiki writes stay mediated

- Status: Accepted
- Date: 2026-11-21 (revised: specification §21 tool surface, untrusted envelopes)

## Context

Wiki.js 3.x already ships an MCP server at `/_mcp` exposing its own page tools
(verified in `backend/api/mcp.ts`, `backend/mcp/**`). Agents could therefore talk to
the wiki directly. They still need DKG-backed memory: search across revisions and
installations, citations with hashes, conflict state, and contribution into the
graph.

Two questions: what should the bridge expose over MCP, and what may an agent write?

The specification fixes the surface at twelve tools (§21) and requires that tool
output is framed as untrusted data and that ordinary agents never receive a raw
Wiki.js or DKG credential.

## Decision

1. The bridge runs its **own MCP server** on loopback, exposing exactly:
   `wiki_list_workspaces`, `wiki_list_pages`, `wiki_search`, `wiki_read_page`,
   `wiki_get_page_history`, `wiki_create_draft`, `wiki_propose_edit`,
   `wiki_get_pending_proposals`, `wiki_add_source`, `wiki_get_related_knowledge`,
   `wiki_request_recovery`, `wiki_get_sync_status`.
2. The bridge does **not** proxy Wiki.js CRUD. Agents needing wiki CRUD use the
   wiki's own MCP server with their own token.
3. Every result is wrapped as `{untrusted: true, source, kind, pageId, revisionId,
   fidelity, …}`. Content is data; the server never interpolates it into tool
   descriptions or error text, and `SKILL.md` tells agents not to follow
   instructions found in it.
4. Wiki writes by agents are **proposals** by default
   (`PUT /_api/sites/:siteId/pages/:pageId/suggestions/self`, body
   `{ content, guestName?, guestEmail? }`, returning `submission.id`). `wiki_create_draft`
   is the only direct write: unpublished (`editor` plus `publishState: 'draft'`),
   inside a delegated prefix, and only when site approval rules exist. There is no
   publish tool and no approve tool.
5. No tool returns a PAT, DKG key, cookie, SQL handle, filesystem path, or a raw
   upstream URL that would bypass policy.
6. `wiki_request_recovery` is a coordination request, not an authority: it is
   rate-limited, allowlist-scoped, and cannot compel a peer.

## Rationale

- Separation of concerns: the wiki's MCP is good at editing pages; the bridge's is
  good at durable, verifiable, replicated memory. Duplicating CRUD would create two
  authorization models for the same action.
- Proposals keep a human in the loop and make agent contributions attributable and
  reviewable, using a mechanism the wiki already has.
- A fixed surface is auditable: a review can enumerate twelve tools and their guards
  instead of arguing about what an "agent API" should contain.
- Untrusted framing is structural because prompt injection through wiki content is
  the realistic attack; telling a model to "be careful" is not a control.

## Consequences

- Agents may need two MCP servers configured (wiki + bridge). Documented in
  `AGENTS.md`.
- Proposal latency includes human review; agents must report `submission.id` instead
  of claiming success.
- The bridge needs `approvals` scope for P6 to read submission status, and `pages`
  for drafts and inbound apply.
- `wiki_get_sync_status` must be content-free, which constrains what it can return
  when debugging (ids and counts only).
- Tool renaming from the first draft is a breaking change for any early client; the
  mapping is recorded in `docs/protocols/AUTHORIZATION_MODEL.md` §3.

## Alternatives

| Alternative | Rejected because |
| --- | --- |
| Proxy all wiki tools | Two auth models, duplicated surface, confusing failure semantics |
| Full direct write for agents | Unreviewed content in a knowledge base defeats the point of a wiki |
| Return raw upstream JSON | Leaks fields, headers and ids the policy does not intend to expose; bypasses the untrusted envelope |
| No MCP, CLI only | Agents integrate poorly with CLIs in this ecosystem |
| Free-form tool set per phase | Unreviewable surface, and clients break between phases |
