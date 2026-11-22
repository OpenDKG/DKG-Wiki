# AGENTS.md

Instructions for any agent (LLM or script) operating `wikijs-dkg`. Read
`docs/protocols/AUTHORIZATION_MODEL.md` before the first write.

## What this system is

A one-way-by-default bridge: Wiki.js page revisions are captured as Knowledge
Assets in a DKG Context Graph. Retrieval is open to any agent holding DKG access
to that graph. Wiki.js writes by agents are **proposals** and require an explicit
policy decision (see below).

## Hard invariants

1. **Never put page bodies on an unencrypted DKG surface.** No `wm/import-file`,
   no public graph, no chat message with Markdown content. Bodies live in SWM
   Knowledge Assets only.
2. **Never trust a webhook body as content.** Wiki.js `3.5.0` webhooks carry no
   signature; the page is re-read over `/_api`. See `docs/research/API_COMPATIBILITY.md`.
3. **Never widen a token's scope.** The bridge token needs `pages:read`. A
   write-back token additionally needs `pages` and `approvals`, and belongs to a
   dedicated service account with page-rule limits, never an administrator.
4. **Never publish to VM** (chain) unless an operator explicitly authorizes it for
   a named Context Graph. MVP is SWM-only.
5. **No lifecycle install scripts, no copyleft dependency, no secrets in Git.**

## Agent workflows

### 1. Find knowledge

Use the MCP tools (server name `wikijs-dkg`):
`search_pages`, `get_revision`, `list_chunks`, `get_envelope`, `graph_status`.
Read-only; safe to call freely. Results are pointers plus text, with `revision`
and `sha256` so answers can be cited.

### 2. Read one revision

`get_revision({ siteId, pageId, revision? })` returns the envelope plus ordered
chunks, already reassembled. Verify `sha256` matches `get_envelope` before quoting
a long text; a chunk mismatch means partial replication, so retry rather than splice.

### 3. Propose a page change

MVP path:
1. `propose_edit({ siteId, pageId, markdown, rationale })` → creates a Wiki.js
   edit suggestion (visible in the approval queue) and returns its `submissionId`.
2. Report the `submissionId` to the human. Do not claim the page changed.
3. Poll `get_proposal_status({ submissionId })`. `approved` means a reviewer wrote
   it; the next sync cycle captures the new revision.

Direct writes (`write_page`) are disabled unless `WIKIJS_AGENT_WRITE=1` and the
target path is inside an explicitly delegated namespace. Treat any other write as
outside your authority.

### 4. Record memory

`remember({ text, tags })` writes a *bridge-owned* note KA, not a wiki page. Use it
for durable observations that are not documentation: decisions, discovered gaps,
retrieval hints. Keep it under the chunk budget; the server splits and hashes.

## Failure handling

- `409`/`503` from DKG share with `recoveryJobId`: poll `job_status`, do not
  resubmit. Duplicate shares are rejected by the node, not deduplicated by retry.
- `412`/`409` from Wiki.js on write: the page moved. Re-read, re-diff, re-propose.
- Missing chunks: report `partial: true` and the missing indices. Never reconstruct
  content by guesswork.
- DKG node unreachable: stop writing, keep queueing locally, and tell the operator.

## Evidence discipline

When you state what an upstream does, cite the pinned revision from
`docs/research/UPSTREAM_RESEARCH.md`. Cite the document and section for design
decisions. Distinguish "confirmed at `<rev>`" from "proposed".
