# Obsidian DKG plugin analysis

Purpose: decide what may be reused, and what must not be, before writing any
client code. Pins verified 2026-11-21.

## 1. `jakepel03/obsidian-dkg-plugin@0.3.0`

Commit `eafbb431da8089dde2247dc5714fd34a7b755748`. Licence: MIT, `LICENSE`
present and verified. TypeScript, esbuild, Obsidian plugin layout.

### Structure (confirmed from the tree at that tag)

`src/dkgClient.ts`, `src/identity.ts`, `src/noteSync.ts`, `src/settings.ts`,
`src/dashboardView.ts`, modals for create/join/share/discover/manage, plus
`docs/DESIGN_BRIEF.md` and `PRODUCTION_READINESS_REVIEW.md`.

### What it actually does (confirmed by reading `dkgClient.ts`)

- Talks to a local DKG node over HTTP with a small JSON client: `/api/status`,
  `/api/agent/identity`, `/api/context-graph/*` (list, create, register, sign-join,
  request-join, subscribe, participants, join-requests, approve/reject), then
  Knowledge Asset calls.
- Imports a note with `POST /api/knowledge-assets/:name/wm/import-file`, polls
  `.../wm/extraction-status`, then `POST .../swm/share` and `wm/discard` /
  `wm/pull-from`.
- No visible chunking of long content in `noteSync.ts`; the node's import/extraction
  path is expected to handle the file.

### Assessment

| Aspect | Verdict |
| --- | --- |
| JSON client shape (small typed wrapper, path encoding, error extraction) | **Reusable pattern** |
| Context-graph join/approval flow and naming | **Reusable pattern** |
| `wm/import-file` transport for Markdown | **Rejected** — unencrypted import surface; our design forbids it for page bodies (ADR-0004) |
| Relying on node-side extraction for chunking | **Rejected** — we need deterministic, client-side chunk hashes for verification and recovery |
| Obsidian UI code | Not applicable |

Reuse is limited to patterns: a thin client wrapper, URL-encoded KA names, explicit
lifecycle steps, and the join/approve vocabulary. Any copied source would carry the
MIT notice already recorded in `THIRD_PARTY_NOTICES.md`; nothing is vendored today.

## 2. `Zigoljube/Obsidian-OriginTrail-Shared-Memory@main`

Commit `a28e411df9dd8427eaf9d1995300eda64180b636`.

- **No `LICENSE` file at the pinned commit.** Absence of a licence means all rights
  reserved by default; no code, text, or substantial structure may be reused.
- Excluded from the dependency and design lineage. It may still be *read* for
  factual questions about upstream API behaviour, with the same rules as any
  third-party documentation, but nothing derived from it enters this repository.

## 3. Consequence for `wikijs-dkg`

1. We implement our own DKG client (`src/dkg/`) with only the lifecycle routes in
   `docs/research/API_COMPATIBILITY.md`.
2. Chunking is ours (`src/canonical/chunker.ts`) because correctness depends on
   exact MUTF-8 accounting and stable hashes.
3. Transport for bodies is `POST /api/knowledge-assets` + `wm/write`/`wm/finalize`
   + `swm/share`, never `wm/import-file`.
4. The MIT notice is kept in `THIRD_PARTY_NOTICES.md` so a future copy stays compliant
   without a licence archaeology exercise.
