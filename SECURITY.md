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
   REST and every revision is re-verified by `revisionId` and `contentHash`. A
   submission webhook is a *claim*, not approval authority: the bridge records
   `approval-claimed`/`rejection-claimed` and never labels a submission approved or
   links a resulting revision from matching content, base or timing.
3. **Least-privilege tokens.** `pages:read` for reading, `pages` for inbound apply,
   `pages` + `approvals` for proposals and drafts, on a dedicated service account.
   Administrator tokens and `manage:pages` (which can clear edit locks) are refused
   by configuration validation, MCP mutation and MCP startup. MCP reads and writes
   re-check current DKG membership on every call; a revoked member or an unavailable
   membership endpoint fails closed.
4. **Local-only DKG access by default.** Non-loopback `dkg.baseUrl` is rejected
   unless `DKG_ALLOW_REMOTE=1`.
5. **Integrity is checked, not assumed.** Every revision, envelope and chunk carries
   SHA-256; readers verify before quoting. Mismatch is reported as partial, and an
   unverified revision is never applied.

## Secrets

Credentials are supplied by the environment (`WIKIJS_TOKEN`, `WIKIJS_WEBHOOK_TOKEN`,
`DKG_TOKEN`). A configuration may instead name the variable to read (`tokenEnv`,
`webhookTokenEnv`, `dkg.tokenEnv`); references are validated, resolved before any
HTTP request, and never interpolated. `init` writes references only, never resolved
values. Literal token fields remain loadable for older configurations but are
discouraged. Logs redact token fields. No secret is written to SQLite, Git, DKG, or
MCP output. `.env*` is ignored except `.env.example`.

`sync` plans by default (`dryRun: true`). That default suppresses every known
upstream mutation — DKG share, outbox drain, chat, head repair, Wiki.js apply and
proposal — while still updating local bridge metadata in SQLite. A live run requires
an explicit `dryRun: false`; `--dry-run` can only add planning.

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
- MCP direct drafts refuse `412` when `write.requireApprovalRules=true` because the
  supported least-privileged API cannot prove that a scoped approval rule covers the
  exact target path and locale. Use the native Wiki.js MCP surface under the human
  account for that write.
- The bridge never returns `fidelity: restored` without explicit P5 recovery
  evidence. P5 is not implemented, so a foreign-origin revision verified by hash is
  `confirmed` for integrity and is not claimed to be origin-signed.
- Proposal webhook outcomes are claims. Without an authenticated authoritative
  upstream outcome, the bridge does not verify approval, does not expose a
  `resultingRevisionId`, and does not automatically retry a rejection or adopt an
  unknown existing suggestion. A reserved proposal target claimed before or during
  an ambiguous upstream write stays reserved until an operator reconciles it.
