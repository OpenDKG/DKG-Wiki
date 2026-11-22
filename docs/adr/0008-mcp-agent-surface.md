# ADR-0008: MCP is the agent surface; wiki writes stay mediated

- Status: Accepted
- Date: 2026-11-21

## Context

Wiki.js 3.x already ships an MCP server at `/_mcp` exposing its own page tools
(verified in `backend/api/mcp.ts`, `backend/mcp/**`). Agents could therefore talk to
the wiki directly. They still need DKG-backed memory: search across revisions,
citations with hashes, and contribution into the graph.

Two questions: what should the bridge expose over MCP, and what may an agent write?

## Decision

1. The bridge runs its **own MCP server** on loopback, exposing DKG-backed tools:
   `graph_status`, `search_pages`, `get_envelope`, `list_chunks`, `get_revision`,
   `propose_edit`, `get_proposal_status`, `remember`.
2. The bridge does **not** proxy Wiki.js CRUD. Agents needing wiki CRUD use the
   wiki's own MCP server with their own token.
3. Wiki writes by agents are **proposals** by default
   (`POST /_api/sites/:siteId/pages/:pageId/suggestions/self`).
4. Direct writes require `WIKIJS_AGENT_WRITE=1`, a delegated path prefix, and
   approval rules on the target site (interlock).

## Rationale

- Separation of concerns: the wiki's MCP is good at editing pages; the bridge's is
  good at durable, verifiable memory. Duplicating CRUD would create two
  authorization models for the same action.
- Proposals keep a human in the loop and make agent contributions attributable and
  reviewable, using a mechanism the wiki already has.
- Deny-by-default means a misconfigured agent cannot rewrite documentation.

## Consequences

- Agents may need two MCP servers configured (wiki + bridge). Documented in
  `AGENTS.md`.
- Proposal latency includes human review; agents must report `submissionId` instead
  of claiming success.
- The bridge needs `approvals` scope for P5 to read submission status.

## Alternatives

| Alternative | Rejected because |
| --- | --- |
| Proxy all wiki tools | Two auth models, duplicated surface, confusing failure semantics |
| Full direct write for agents | Unreviewed content in a knowledge base defeats the point of a wiki |
| No MCP, CLI only | Agents integrate poorly with CLIs in this ecosystem |
