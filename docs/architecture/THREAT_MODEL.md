# Threat model

Scope: the bridge process, its local data, the tokens it holds, and the content it
moves between Wiki.js 3.x and a DKG V10 node. Method: assets → trust boundaries →
abuse cases → mitigations → residual risk → test.

## 1. Assets

| Asset | Why it matters |
| --- | --- |
| Wiki page bodies | May be private, regulated, or contain credentials by accident |
| Wiki.js PAT | Grants read (and, if misconfigured, write) access to the wiki |
| Webhook shared secret | Allows forcing capture work |
| DKG agent identity / keys | Defines graph membership and read rights on SWM |
| Local SQLite + chunk cache | Contains plaintext page bodies and hashes |
| Graph membership list | Privacy-sensitive; reveals who can read |
| Agent answers | May be quoted as authoritative; wrong or leaked content is harmful |

## 2. Trust boundaries

1. **Wiki.js → ingest.** Untrusted input: anyone who learns the webhook token can
   post. No signature exists upstream, so the body is never trusted.
2. **bridge → Wiki.js REST.** Trusted request, untrusted response shape (schema
   may change across versions); validated with Zod.
3. **bridge → DKG node.** Loopback only by default; the node is trusted for
   encryption and membership, which is itself a dependency (see residual R1).
4. **DKG graph → agents.** Any graph member may read; membership is the security
   boundary, not the bridge.
5. **agents → MCP.** Untrusted text in tool arguments; agents can be prompt-injected
   by wiki content they read.
6. **Host → data directory.** Filesystem permissions are the only at-rest control.

## 3. Abuse cases and mitigations

| # | Abuse case | Mitigation | Residual | Test |
| --- | --- | --- | --- | --- |
| T1 | Forged/replayed webhook to force work or inject content | Header compared in constant time; body discarded; page re-read from REST; per-page work coalesced | Work amplification only | `ingest` unit + 1k-delivery load test |
| T2 | Webhook body used to write content | Impossible by construction: the handler persists only `{siteId,pageId,cause}` | — | Code review + test asserting no body use |
| T3 | Stolen PAT | Scope `pages:read`; dedicated service account; secret only in env; `.env*` ignored; logs redact | Attacker can read pages the account can read | Token-scope integration test |
| T4 | Over-broad token (admin) | Config refuses `manage:*` scopes when it can detect them; docs require a non-admin account | Operator error | Config unit test |
| T5 | Private body leaks to an unencrypted DKG surface | Only `create`/`wm/write`/`wm/finalize`/`swm/share` used; no `wm/import-file`; no VM publish in MVP; chat carries pointers | Node-side encryption correctness (R1) | Grep gate + contract test |
| T6 | Body leaks through logs | Logs record KA names, hashes, sizes — never bodies; Pino redaction list | Debug mode could be abused | Log assertion test |
| T7 | Body leaks through MCP to an unauthorized caller | MCP server binds loopback; callers are trusted local agents; graph membership is the authorization boundary | Local multi-user host | P4 integration test |
| T8 | Prompt injection from wiki content steering an agent | Tool outputs are data; `AGENTS.md`/`SKILL.md` mark content untrusted; write tools are proposal-only by default | Model behaviour | Red-team corpus in P7 |
| T9 | Agent writes destructive content | Default `propose_edit`; direct write requires `WIKIJS_AGENT_WRITE=1` and a delegated path prefix; approval rules recommended | Operator disables guardrails | Policy unit tests |
| T10 | Oversized page causes rejection or truncation | 48 KiB chunk budget, deterministic split, `OVERSIZED_RDF_LITERAL` handled as a typed error, 3 MiB envelope split path | Very large single pages until split path ships | Fuzz + boundary tests |
| T11 | Truncated/partial graph content quoted as complete | Envelope carries `chunkCount`; readers verify each `sha256` and report `partial: true` | — | Corrupt-chunk test |
| T12 | Share replay causes duplicate/divergent state | `idempotency_key` unique; node rejects duplicate ownership; recovery jobs observed, never resubmitted | — | Recovery drill |
| T13 | DKG node exposed beyond loopback | `dkg.baseUrl` must be loopback unless `DKG_ALLOW_REMOTE=1` | Explicit override | Config test |
| T14 | SSRF via configurable URLs | Only `wikijs.baseUrl` and `dkg.baseUrl` are fetch targets; no page-supplied URLs are fetched | Operator-supplied internal targets | Config review |
| T15 | Local data readable by another host user | Data dir must be `0700`; docs state it; cache pruned | Host misconfiguration | Deployment check in P7 |
| T16 | Supply-chain: install script runs at deploy | CI fails if lifecycle scripts exist; `pnpm.onlyBuiltDependencies` limited to `better-sqlite3` | Upstream package compromise | CI gate |
| T17 | Copyleft contamination (AGPL Wiki.js) | No code copying; HTTP-only; dependency licence gate | — | CI + review |
| T18 | Denial of service by flooding capture | Coalesce per page; outbox depth cap; backoff; health endpoint reports depth | Resource exhaustion | Load test |

## 4. Accepted risks (documented, not fixed)

- **R1:** confidentiality of SWM content depends on the DKG node's member-key
  encryption. The bridge does not implement or audit it. Gate G1 in
  `docs/research/FEASIBILITY_REPORT.md`.
- **R2:** the webhook header is a shared secret with no replay window. A leaked
  header lets an attacker trigger reads, not writes.
- **R3:** SQLite is unencrypted. Host-level controls are the mitigation; encrypting
  it would add key management with no threat-model win on a single-tenant host.
- **R4:** agents with graph access can read everything in the graph. Per-page
  authorization inside a graph is not offered by the node; use separate graphs for
  separate audiences.

## 5. Out of scope

- Compromise of the Wiki.js server or the DKG node themselves.
- Browser-side attacks on the wiki UI.
- Chain-level attacks on VM publishing (not in MVP).
- Malicious graph members exfiltrating content they are entitled to read.
