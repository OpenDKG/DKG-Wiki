---
name: wikijs-dkg
description: Query and contribute to a Wiki.js 3.x knowledge base through its DKG V10 Context Graph memory.
---

# SKILL: wikijs-dkg

Use this skill when a task needs wiki knowledge that lives in a DKG Context Graph,
or when the user wants a page change proposed rather than applied.

## Prerequisites

- The `wikijs-dkg` MCP server is configured and reports `graph_status.state = ready`.
- You know the `siteId`; ask the user if more than one site is bridged.
- You have no need for credentials: the bridge holds them. Never ask for a PAT.

## Tools

| Tool | Purpose | Mutates |
| --- | --- | --- |
| `graph_status` | Sync health, cursor, pending outbox | no |
| `search_pages` | Full-text search over captured revisions | no |
| `get_envelope` | Revision metadata and chunk manifest | no |
| `list_chunks` | Chunk hashes and sizes only | no |
| `get_revision` | Envelope plus reassembled Markdown | no |
| `propose_edit` | Wiki.js edit suggestion | yes (proposal) |
| `get_proposal_status` | Approval state of a proposal | no |
| `remember` | Bridge-owned note in the graph | yes (note KA) |

## Procedure

1. `graph_status`. If `state` is not `ready`, say so and stop; stale answers are
   worse than none.
2. `search_pages` with a concrete query. Narrow with `pathPrefix` or `locale`
   instead of scanning many results.
3. `get_revision` for each candidate you intend to rely on. Quote with
   `path` + `revision` + `sha256` short form, e.g. `docs/onboarding@r12 (a1b2c3d4)`.
4. If the answer depends on content marked `unpublished` or `restricted`, say that
   the graph's copy may lag or omit it.
5. For changes: `propose_edit` with the exact Markdown and a one-line rationale.
   Report the `submissionId`; never say the page was updated.

## Output rules

- Cite every claim with page path and revision.
- If chunks are missing, state which indices and that the text is incomplete.
- Do not paraphrase secrets, personal data, or content from password-protected
  pages; report that it exists and is restricted.
- Keep proposals minimal: change only what the user asked to change.
