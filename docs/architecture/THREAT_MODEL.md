# Threat model

Scope: the bridge process, its local data, the credentials it holds, the revisions
it moves between Wiki.js 3.x installations and a DKG V10 node, and the peer
coordination channel. Method: assets → trust boundaries → abuse cases →
mitigations → residual risk → test.

## 1. Assets

| Asset | Why it matters |
| --- | --- |
| Wiki page bodies | May be private, regulated, or contain credentials by accident |
| Revision history | Losing it is the failure mode the project exists to prevent |
| Wiki.js PAT | Read access, and `pages` write once inbound apply ships |
| Webhook shared secret | Allows forcing capture work |
| DKG agent identity / keys | Defines graph membership and read rights on SWM |
| Local SQLite (`revisions`) | Contains plaintext page bodies and hashes; now the durable copy |
| Graph membership list | Privacy-sensitive; reveals who can read |
| Peer inventory / ACK stream | Reveals page ids, revision ids and counts to graph members |
| Agent answers | May be quoted as authoritative; wrong or leaked content is harmful |

## 2. Trust boundaries

1. **Wiki.js → ingest.** Untrusted input: anyone who learns the webhook token can
   post. No signature exists upstream, so the body is never trusted.
2. **bridge → Wiki.js REST.** Trusted request, untrusted response shape; validated
   with Zod. `423` and `409` are policy answers, not transient errors.
3. **DKG graph → bridge (inbound).** **Untrusted content.** Anyone who can write to
   the graph can publish a revision. Every field is verified (schema, `revisionId`,
   `contentHash`, chunks, parents, member identity) before it is stored or applied.
4. **bridge → DKG node.** Loopback only by default; the node is trusted for
   encryption and membership, which is itself a dependency (R1).
5. **DKG graph → agents.** Any graph member may read; membership is the security
   boundary, not the bridge.
6. **bridge ↔ bridge (`/api/chat`).** E2E encrypted and signed upstream, but a peer
   may be malicious or compromised; messages are claims, not truth.
7. **agents → MCP.** Untrusted text in tool arguments, and untrusted text in tool
   results (prompt injection through wiki content).
8. **Host → data directory.** Filesystem permissions are the only at-rest control.

## 3. Abuse cases and mitigations

| # | Abuse case | Mitigation | Residual | Test |
| --- | --- | --- | --- | --- |
| T1 | Forged/replayed webhook to force work or inject content | Header compared in constant time; body discarded; page re-read from REST; per-page work coalesced | Work amplification only | `ingest` unit + 1k-delivery load test |
| T2 | Webhook body used to write content | Impossible by construction: the handler persists only `{siteId,pageId,cause}` | — | Code review + test asserting no body use |
| T3 | Stolen PAT | Least scope; dedicated service account; secret only in env; logs redact | Attacker reads what the account reads | Token-scope integration test |
| T4 | Over-broad token (admin, `manage:pages`) | Config refuses `manage:*`; `manage:pages` would allow clearing edit locks | Operator error | Config unit test |
| T5 | Private body leaks to an unencrypted DKG surface | Only lifecycle routes; no `wm/import-file`; no VM publish; chat body-free by default | Node-side encryption (R1) | Grep gate + contract test |
| T6 | Body leaks through logs | Logs record ids, hashes, sizes — never bodies; Pino redaction | Debug mode could be abused | Log assertion test |
| T7 | Body leaks through MCP to an unauthorized caller | Loopback bind; graph membership is the boundary; allowlisted namespaces only | Local multi-user host | P6 integration test |
| T8 | Prompt injection from wiki content steering an agent | Tool results are wrapped `untrusted: true`; write tools are proposal-only by default; no content interpolated into instructions | Model behaviour | Red-team corpus in P7 |
| T9 | Agent writes destructive content | Drafts in a delegated prefix only; proposals otherwise; approval-rule interlock; no publish tool | Operator disables guardrails | Policy unit tests |
| T10 | Oversized page causes rejection or truncation | 48 KiB chunk budget; deterministic split; typed error; 3 MiB split path | Very large pages until split ships | Fuzz + boundary tests |
| T11 | Truncated/partial graph content quoted as complete | `chunkCount` + per-chunk `sha256` + `contentHash`; readers report `partial` | — | Corrupt-chunk test |
| T12 | Share replay causes duplicate/divergent state | Content-addressed revision ids; idempotency key; recovery jobs observed, never resubmitted | — | Recovery drill |
| T13 | DKG node exposed beyond loopback | `dkg.baseUrl` must be loopback unless `DKG_ALLOW_REMOTE=1` | Explicit override | Config test |
| T14 | SSRF via configurable URLs | Only `wikijs.baseUrl` and `dkg.baseUrl` are fetch targets; no page-supplied URLs fetched | Operator-supplied internal targets | Config review |
| T15 | Local data readable by another host user | Data dir `0700`; docs state it; no world-readable SQLite | Host misconfiguration | Deployment check in P7 |
| T16 | Supply-chain install script | CI fails on lifecycle scripts; `onlyBuiltDependencies` limited to `better-sqlite3` | Upstream compromise | CI gate |
| T17 | Copyleft contamination (AGPL Wiki.js) | No code copying; HTTP-only; licence gate | — | CI + review |
| T18 | DoS by flooding capture | Coalesce per page; outbox cap; backoff; health reports depth | Resource exhaustion | Load test |
| T19 | **Forged inbound revision** (wrong page, wrong parents, spliced body) | Recompute `revisionId` and `contentHash`; verify chunk hashes; reject on mismatch; never apply an unverified revision | A revision that is internally consistent but semantically malicious | P3 verifier tests |
| T20 | **Loop amplification** (applied revision re-exported forever) | Echo suppression by content hash; no export when content equals the applied revision | A human saving byte-identical content produces a no-op, not a revision | P3 test asserting zero echo revisions |
| T21 | **Silent overwrite of concurrent work** | Divergent branches retained as `proposed`; merge must cite every tip; no LWW, no head-as-register | A resolver can still choose bad text — but the other branch stays readable | P4 DAG tests |
| T22 | **Cross-graph disclosure by move** | Cross-context-graph moves refused unless explicitly authorised; reported | Operator authorises too broadly | Policy test |
| T23 | **Private page exported after it becomes private** | Per-capture privacy check; stop on change; report `RETENTION_RISK` | Already-shared revisions may persist on peers (R6) | Policy test + documented limit |
| T24 | **Hostile peer inventory / ACK spoofing** | Chat is signed upstream; dedupe on `messageId`; ACKs are advisory and never gate a write; inventory entries are cross-checked against revisions | A member can lie about what it has, which only affects recovery routing | P4/P5 tests |
| T25 | **Rehydration forgery** (peer re-shares altered "history") | Rehydrated revision must recompute to the original `revisionId`/`contentHash`; marked `fidelity: restored` | Authorship is not origin-signed (R5) | P5 rehydration test |
| T26 | **Body leak through the encrypted chat transport** | Bodies only in SWM or E2E-encrypted chat; graph members only; 64 KiB fragments; receiver verifies hashes; audited | Peer storage/logs outside our control | P5 transport test + grep gate |
| T27 | **Path collision** (two global pages, one local path) | `path_conflict` state, human resolves, never overwrite | Operator error | P3 apply test |
| T28 | **Unbounded local retention** (disk growth) | Explicit retention policy; pruning only with another replica's ACK and past SWM TTL | Disk exhaustion on a small host | P7 ops check |

## 4. Accepted risks (documented, not fixed)

- **R1:** confidentiality of SWM content depends on the DKG node's member-key
  encryption. The bridge does not implement or audit it. Gate G1.
- **R2:** the webhook header is a shared secret with no replay window. A leaked
  header lets an attacker trigger reads, not writes.
- **R3:** SQLite is unencrypted. Host-level controls are the mitigation; encrypting
  it adds key management with no threat-model win on a single-tenant host.
- **R4:** agents with graph access can read everything in the graph. Per-page
  authorization inside a graph is not offered by the node; use separate graphs.
- **R5:** revisions are integrity-verified, not origin-signed. Knowledge Asset
  storage does not sign quad content, so `authorIdentity` is an attribution claim
  and a rehydrated copy proves "this content had this id", not "the author wrote
  it". Membership and hash verification are what the bridge can prove.
- **R6:** a revision already shared cannot be un-shared from a peer that copied it.
  "Make this page private" stops future exports, not past disclosures. This is
  stated to operators before export is enabled.
- **R7:** the DKG node's chat ACL mode is deployment-dependent; the bridge assumes
  loopback and graph membership, and does not attempt to enforce peer-level policy
  the node owns.

## 5. Out of scope

- Compromise of the Wiki.js server or the DKG node themselves.
- Browser-side attacks on the wiki UI.
- Chain-level attacks on VM publishing (not in MVP).
- Malicious graph members exfiltrating content they are entitled to read.
- Traffic analysis of the peer chat channel.
