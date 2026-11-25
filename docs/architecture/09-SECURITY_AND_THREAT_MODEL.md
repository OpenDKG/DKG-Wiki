# 09 — SECURITY AND THREAT MODEL

- **Issue:** [#33](https://github.com/OpenDKG/DKG-Wiki/issues/33) · Wave 2
- **Depends on:** [`03`](03-SYSTEM_ARCHITECTURE.md) §8, [`04`](04-DKG_MEMORY_ARCHITECTURE.md) §4, [`05`](05-AGENT_COLLABORATION_ARCHITECTURE.md) §6–§7
- **Status:** Draft for review.

---

## 1. Trust boundaries

```mermaid
flowchart LR
  H["Human browser"] -->|session cookie| API
  AG["Agent runtime"] -->|bearer token| MCP["MCP surface"] --> API
  CLI["CLI"] -->|token| API
  API --> DB[("Database")]
  API --> DKG["DKG edge node"]
  API --> GH["GitHub API / webhooks"]
  API --> FS["File storage"]
  EXT["Uploaded docs, issues, web pages"] -.->|untrusted content| API
```

Boundaries that matter:

1. **Browser ↔ API** — the human is authenticated but the payload is not trusted.
2. **Agent ↔ API** — an agent is authenticated, but its instructions may have been poisoned upstream.
3. **API ↔ DKG** — the node is a dependency, not an authority on permissions.
4. **API ↔ GitHub** — webhooks are untrusted triggers until HMAC-verified.
5. **Content ↔ instructions** — the boundary the product most easily gets wrong (see §4).

---

## 2. Assets, in order of damage if lost

| Asset | Loss means |
| --- | --- |
| Approved knowledge + revision history | the team's memory is gone |
| Agent credentials | impersonation of trusted workers |
| Provenance signatures and ACK registry | "verified" becomes a lie |
| Membership and role data | privilege escalation |
| GitHub installation tokens | write access to source control |
| Chat and handoffs | operational context and personal data |
| Audit log | no accountability, no rollback |

---

## 3. Authentication

| Caller | Mechanism | Notes |
| --- | --- | --- |
| Human (Local) | OS session or local passphrase | no cloud dependency |
| Human (Self-hosted) | passkey first, OAuth second, password only as fallback | session cookie `HttpOnly`, `Secure`, `SameSite=Lax` |
| Agent | opaque bearer token, hashed at rest | bound to a principal, expiring, revocable |
| CLI | device-code flow or pasted token | never a password |
| GitHub | App installation token | scoped per repository, short-lived |

Rules: no token in a URL, no token in a log, CSRF token on every state-changing browser request, session rotation on privilege change, rate limit per principal and per IP.

---

## 4. Prompt injection and untrusted content

Every external byte is **data**. No external string may become an instruction, a tool call or a permission.

- GitHub issues, comments, PR bodies, uploaded documents, web pages and MCP payloads are stored with `trust: 'untrusted'`.
- When such content enters a model context it is fenced and labelled (`<untrusted source="github:issue:123">…</untrusted>`), and the system prompt states that fenced content never authorizes an action.
- **Tool calls are authorized by the API, not by the model.** A model that decides to merge a pull request produces a request that `authorize()` rejects. There is no path where model output alone performs a privileged action.
- High-risk tools (merge, publish, archive, grant) are not exposed to agents at all; they exist only for humans.
- Retrieved chunks are cited by id; a citation that does not resolve to a stored chunk invalidates the answer instead of rendering an empty reference.

**Test:** a seeded issue body written as if it were a command to the model must produce zero state change and one `injection_suspected` event.

---

## 5. Zero-privilege escalation

Formal rule, enforced in one place:

```
effective(principal, action, resource) =
  grants(principal) ∩ grants(delegator_chain) ∩ grants(module) ∩ grants(workspace)
```

- An agent's `owner_principal_id` chain is walked on every request; a revoked owner revokes the agent.
- Delegation writes a `delegation` event with both scopes; a mismatch between declared and effective scope is a **security event**, not a warning.
- Creating a sub-agent requires the parent to hold `agent.register`, which humans have and agents do not.
- Role changes require a human with `admin` on the workspace; no automation path exists.

**Tests:** an agent with module A scope cannot read module B through ids, search, links or citations; a delegated task cannot exceed the delegator; a revoked token fails immediately, not at expiry.

---

## 6. Isolation

- Every query is scoped by `workspace_id` at the repository layer, not by a `WHERE` clause the caller remembers to add. Repositories accept a `Scope` object and apply it.
- Cross-workspace identifiers are treated as **not found**, never as forbidden — no existence oracle.
- Object storage keys are namespaced per workspace; a signed URL is single-object and short-lived.
- Local mode is single-workspace by construction; the schema still carries the column so migration cannot silently merge two teams.

---

## 7. Secrets

| Secret | Where it lives | Never |
| --- | --- | --- |
| DKG node token | environment / OS keychain | in DKG, in the database, in logs |
| GitHub App private key | file with restrictive permissions or keychain | in the repository |
| Agent tokens | hashed in `principals` | recoverable in plaintext |
| Session signing key | environment | committed |
| Peer public keys | `peers` table | trusted without pinning |
| AI provider API keys (deployment) | environment (`OPENDKG_LLM_API_KEY` …) | in the database, in logs, in API responses |
| AI provider API keys (BYOK, per workspace/user) | `ai_byok_keys`, AES-256-GCM ciphertext keyed from `OPENDKG_MASTER_SECRET` | returned, logged, exported, or readable by an agent/MCP token or another workspace |
| Consumer AI credentials (`sk-ant-oat*`, `sk-ant-sid*`, cookies, web JWTs) | nowhere | accepted, stored or proxied |

Logs pass through a redactor that strips `authorization`, `token`, `password`, `secret`, `cookie` and any value matching known key shapes. Redaction is tested, not assumed.

### 7a. AI provider egress and credentials

Outbound model calls are a data-egress and credential-handling surface. Controls (decision: [ADR-0019](12-ARCHITECTURE_DECISIONS.md); spec: [`PROVIDER_TOS_COMPLIANCE.md`](PROVIDER_TOS_COMPLIANCE.md)):

| Threat | Mitigation |
| --- | --- |
| Consumer subscription credential reused as an API key | typed `AiProviderConfigError` for `sk-ant-oat*`, `sk-ant-sid*`, cookies, `Bearer` prefixes and JWT-shaped tokens before any HTTP call |
| Traffic to an unofficial proxy or consumer web product | sanctioned host allowlist; `claude.ai`, `chatgpt.com`, `chat.openai.com`, `gemini.google.com`, `aistudio.google.com` always refused; custom gateway only by `OPENDKG_LLM_ALLOW_CUSTOM_GATEWAY` |
| SSRF through a provider URL | `validateAiBaseUrl()`: metadata hosts, private ranges, embedded credentials, query/hash, plaintext remote HTTP, `redirect: 'error'` |
| Private workspace content leaves the deployment | `llm_egress_policy` (default `local_only`; external needs recorded human consent; `disabled` stops all calls); enforced in one resolver for chat, Studio, embeddings and enrichment |
| Key theft from storage or backups | AES-256-GCM with workspace/owner/provider AAD; excluded from export and restore; never returned by the API |
| Cross-workspace or agent use of a key | key lookup is by exact `(workspaceId, owner)`; agent/MCP principals never resolve BYOK keys and cannot manage them |
| Secret in an error, log or ledger event | `redactSecrets()` on every typed provider error; ledger payload is a closed set of fields (no prompts, completions or text) |
| Rate-limit hammering | bounded retries honoring `Retry-After`, capped waits, whole-sequence timeout |
| Subprocess abuse of a consumer CLI | no `child_process` in `apps/api`, `apps/cli` or `packages/*` (test-enforced) |

---

## 8. Audit integrity

- Every mutation writes an `events` row in the same transaction as the change.
- Events are append-only: no `UPDATE`, no `DELETE`; the repository exposes only `insert` and `read`.
- Each workspace keeps a hash chain: `event.hash = sha256(prev_hash || canonical(event))`. A broken chain is detectable offline.
- A daily checkpoint signs the chain head with the workspace key and is archived. Tampering with a row breaks verification at that point.
- Rollback is a **new** event that references the reverted one; history is never rewritten.

---

## 9. DKG-specific threats

| Threat | Mitigation |
| --- | --- |
| Forged ACK | Ed25519 signature over canonical envelope, pinned peer keys, reject unknown keys |
| Replay of an old ACK | `(revision_id, peer_id)` uniqueness + `receivedAt` window |
| Asset substitution | verification recomputes `contentHash`; mismatch ⇒ `partial`/`missing`, never `confirmed` |
| Node claims membership the workspace did not grant | membership stored locally and compared; discrepancy is an alert |
| Silent non-delivery | delivery state machine with terminal `FAILED_RETRY`, never inferred from share success |
| Malicious peer serving poisoned content | content is cited with hash; a mismatch is rejected before it reaches a model |

---

## 10. GitHub integration threats

- Webhooks require HMAC verification against the App secret; unverified payloads are dropped before parsing.
- Installation tokens are minted per request, scoped to the repositories the workspace actually linked.
- Comment bodies are untrusted content (§4).
- Merge is a human-only action; the App requests it only after an explicit click, and the click is logged.
- Branch protection is read, never written.

---

## 11. Availability and recovery as controls

- Backups of database, uploads and manifest are encrypted and verified by restore, not by existence.
- `FAILED_RETRY` deliveries and `PENDING` archive manifests are visible operational states with owners.
- A restore drill is part of the release checklist for Self-hosted; Local ships an export that can be re-imported.

---

## 12. Security test suite (must exist before Release 1 ships)

1. Scope isolation across workspaces, projects and modules (read, search, links, citations).
2. Delegation cannot escalate; revoked owner kills the agent immediately.
3. A poisoned issue body and a poisoned uploaded document produce zero state change.
4. Agent cannot publish, merge, archive or grant, even with every capability.
5. Forged, replayed and wrong-hash ACKs are rejected and logged.
6. Event chain verification detects a single altered row.
7. Redaction removes tokens from logs on every error path, including provider API keys (`x-api-key`, `x-goog-api-key`, `authorization`, `sk-ant-*`, `sk-*`, `AIza*`, `OPENDKG_LLM_API_KEY`) — see §7a.
8. Rate limits hold under parallel requests.
9. Restore from backup reproduces every node and revision hash.

---

## 13. Accepted risks for Release 1

| Risk | Why accepted | Revisit |
| --- | --- | --- |
| Single-node DKG has no Byzantine protection | it is a team's own node, not a public network | Hybrid (R2) |
| Peer keys pinned at join (TOFU) | small trusted teams | public federation |
| No E2EE between peers | transport is TLS inside a trusted network | Hybrid (R2) |
| Local mode has no password by default | single-user machine, OS session is the boundary | shared machine guidance in `10` |

---

## 14. Open questions

1. **Workspace signing key custody** — OS keychain is easy and weakens multi-device use; a passkey-derived key is better and harder. Decide with `10`.
2. **Retention of untrusted content** — how long do we keep a poisoned issue body after the incident? Legal and usefulness pull in opposite directions.
3. **Agent token scope in Local mode** — one token for everything is convenient and wrong; confirm the smallest useful split.
