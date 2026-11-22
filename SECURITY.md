# Security policy

## Reporting

Email `security@opendkg.org` with a description, reproduction steps, affected
version/commit, and impact. Do not open a public issue. Acknowledgement within
72 hours; a fix or mitigation plan within 14 days for confirmed issues.

## Supported versions

`main` only during pre-release. Once tagged, the latest minor receives fixes.

## Threat model

`docs/architecture/THREAT_MODEL.md` is the authoritative list of assets, trust
boundaries, and mitigations. Summary of what this project treats as non-negotiable:

1. **Wiki content confidentiality.** Page bodies are written only into SWM
   Knowledge Assets sealed to Context Graph members, or kept local. Never into
   `wm/import-file` or a public graph. Chat is body-free by default; the encrypted,
   operator-gated recovery fallback (ADR-0006) is the single documented exception.
2. **No implicit trust in webhooks or events.** Wiki.js `3.5.0` webhooks are
   unauthenticated apart from a static `Authorization` header; DKG SSE events name a
   graph, not a revision. Both are hints: the page is re-read over authenticated
   REST and every revision is re-verified by `revisionId` and `contentHash`.
3. **Least-privilege tokens.** `pages:read` for reading, `pages` for inbound apply,
   `pages` + `approvals` for proposals and drafts, on a dedicated service account.
   Administrator tokens and `manage:pages` (which can clear edit locks) are refused
   by configuration validation.
4. **Local-only DKG access by default.** Non-loopback `dkg.baseUrl` is rejected
   unless `DKG_ALLOW_REMOTE=1`.
5. **Integrity is checked, not assumed.** Every revision, envelope and chunk carries
   SHA-256; readers verify before quoting. Mismatch is reported as partial, and an
   unverified revision is never applied.

## Secrets

Configuration comes from the environment (`WIKIJS_TOKEN`, `WIKIJS_WEBHOOK_TOKEN`).
Logs redact token fields. No secret is written to SQLite, Git, DKG, or MCP output.
`.env*` is ignored except `.env.example`.

## Dependency policy

No install lifecycle scripts; no copyleft dependency; `THIRD_PARTY_NOTICES.md`
updated in the same change that adds a dependency. CI enforces the first two.

## Known limits (pre-release)

- No webhook replay protection beyond the shared header; a captured header can
  force re-reads (no content is trusted, so impact is bounded to work amplification).
- No at-rest encryption of the local SQLite index; protect the host and data
  directory (`BRIDGE_DATA_DIR`).
- Agent write-back is policy-gated, not capability-proof; see
  `docs/protocols/AUTHORIZATION_MODEL.md`.
