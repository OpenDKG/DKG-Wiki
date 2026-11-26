# AI Provider Terms-of-Service Compliance and Sanctioned Connection Architecture

- **Issue:** [#122](https://github.com/OpenDKG/DKG-Wiki/issues/122) · **Decision:** [ADR-0019](12-ARCHITECTURE_DECISIONS.md)
- **Related:** [`05`](05-AGENT_COLLABORATION_ARCHITECTURE.md) (agent principals), [`09`](09-SECURITY_AND_THREAT_MODEL.md) §7 (secrets and redaction), [`10`](10-DEPLOYMENT_AND_OPERATIONS.md) §4 (configuration)
- **Status:** Accepted for Release 1.

OpenDKG touches AI systems in two different directions. Mixing them is where terms-of-service, account and data-governance risk comes from, so the two directions never share a code path.

| Direction | What it is | Who authenticates | Code |
| --- | --- | --- | --- |
| **Path A — inbound** | An agent runtime the user already owns and licenses (Antigravity, Claude Code, OpenCode, Cursor, Codex CLI, a local agent) reads and writes the workspace. | The runtime holds an `opd_…` bearer token issued by a human. OpenDKG never sees the runtime's own provider credentials. | `packages/mcp`, `/api/v1/*`, `packages/identity` |
| **Path B — outbound** | OpenDKG's built-in features call a model: Notebook grounded chat, Studio generators, `NoteEnrichmentWorker`, semantic embeddings. | A local runtime needs no credential; an official developer API needs a developer API key that the deployment or a workspace/user owns. | `apps/api/src/ai-provider.ts`, `ai-runtime.ts`, `ai-byok.ts` |

---

## 1. Path A — inbound agent integration

The agent runs natively in the user's own licensed client under the user's own terms and connects **to** OpenDKG:

1. A human creates (or owns) an agent principal and issues it an `opd_…` token (`packages/identity/src/tokens.ts`; hashed at rest).
2. The runtime talks to OpenDKG through the MCP server (`packages/mcp`, 11 workspace tools) or the scoped REST API.
3. Every call goes through `authorize()`. An agent can never hold more than its owner, cannot publish, merge, archive or grant (see `05` §7, `09` §5).

OpenDKG exposes **no** tool or endpoint through which an agent can read, write, list or invoke AI provider credentials. `packages/mcp/test/ai-boundary-122.test.ts` pins the tool list and fails if a provider, BYOK, egress or credential tool appears.

| Runtime | Supported connection | Not supported |
| --- | --- | --- |
| Antigravity | Path A: its own MCP/REST client with an `opd_…` token | Reusing its OAuth/IDE tokens; wrapping it as an inference backend |
| Claude Code | Path A: MCP server with an `opd_…` token | Reusing `sk-ant-oat*` / `sk-ant-sid*` tokens or a `claude.ai` session; running the `claude` CLI on the server |
| OpenCode | Path A: MCP server or REST token | Extracting provider credentials from its config |
| Cursor | Path A: MCP server or REST token under the user's Cursor licence | Extracting its internal session tokens; routing enrichment through its extension host |
| Codex CLI | Path A: MCP server or REST token | Reusing ChatGPT web/seat credentials |

## 2. Path B — outbound application inference

| Provider | Supported connection | Credential | Endpoint (allowlisted) |
| --- | --- | --- | --- |
| **Ollama, llama.cpp, vLLM, LM Studio** (default, no ToS risk) | `ollama` or OpenAI-compatible provider on loopback, or on a private-LAN host with `OPENDKG_LLM_ALLOW_PRIVATE_URL=true` | none | loopback / approved private IP |
| **Gemini Developer API** | `gemini` provider, `x-goog-api-key` | developer API key (`AIza…`) | `generativelanguage.googleapis.com` |
| **Anthropic API** | `anthropic` provider, `/v1/messages`, `x-api-key` | developer key `sk-ant-api…` | `api.anthropic.com` |
| **OpenAI API** | `openai` provider, `/chat/completions`, `/embeddings` | developer key `sk-…` / `sk-proj-…` | `api.openai.com` |
| Enterprise gateways | `openai` (OpenAI-compatible) | the enterprise's own key | `*.openai.azure.com`, `bedrock-runtime.*.amazonaws.com`, `*.aiplatform.googleapis.com`, `openrouter.ai`, or any host with `OPENDKG_LLM_ALLOW_CUSTOM_GATEWAY=true` |
| Extractive fallback | none (`OPENDKG_LLM_PROVIDER` unset, or blocked by policy) | none | no network |

### Guardrails enforced before any HTTP call

- **Endpoint allowlist.** A remote `baseUrl` / `OPENDKG_ENRICH_URL` must be HTTPS and match the sanctioned hosts above. A different public host is refused unless `OPENDKG_LLM_ALLOW_CUSTOM_GATEWAY=true` (an explicit, deployment-level enterprise opt-in). The existing SSRF checks in `validateAiBaseUrl()` still apply: metadata hosts, embedded credentials, query/hash, plaintext remote HTTP, private/reserved ranges, `redirect: 'error'`, clamped timeouts.
- **Consumer web domains are never valid**, with or without the gateway opt-in: `claude.ai`, `chatgpt.com`, `chat.openai.com`, `gemini.google.com`, `aistudio.google.com` (and subdomains), plus the `/backend-api` path used by unofficial bridges.
- **Credential shape.** `AiProviderConfigError` is raised for `sk-ant-oat*`, `sk-ant-sid*`, `Cookie:` / `sessionKey=` / `__Secure-next-auth.session-token=` strings, `Bearer …` prefixes, JWT-shaped session tokens and keys containing whitespace or separators. The error never echoes the key.
- **No subprocesses.** `apps/api`, `apps/cli` and `packages/*` never import `child_process` or spawn `claude`, `codex`, `antigravity` or any other consumer CLI. A test scans the sources.
- **Redaction.** `x-api-key`, `x-goog-api-key`, `authorization`, `cookie`, `sk-ant-*`, `sk-*`, `AIza*`, JWTs and `OPENDKG_*_API_KEY=…` are scrubbed from every typed provider error and from audit text. Keys are held in closures; `configSummary` carries no secret.
- **Rate limits.** HTTP `429`/`503` are retried at most twice by default (`maxRetries`, max 5) honoring `Retry-After`, otherwise with exponential backoff from 500 ms, each wait capped (default 10 s, minimum 250 ms). A hint longer than the cap is surfaced as an error carrying `retryAfterMs` instead of being waited out. The request timeout bounds the whole sequence.

## 3. Data-egress policy (`llm_egress_policy`)

Sending workspace content to a model is a data-governance decision, so it is made per workspace and optionally narrowed per module.

| Policy | Meaning |
| --- | --- |
| `local_only` (**default**) | Only loopback / approved private-LAN models. External cloud APIs are blocked even if a server key exists. |
| `byok_approved` | Sanctioned external developer APIs are also allowed, but only after a human workspace admin **records consent**. Without consent it behaves like `local_only`. |
| `disabled` | No LLM or embedding call at all, local or external. Everything stays on the deterministic extractive engine. |

- **Effective policy = most restrictive of workspace and module** (`disabled` < `local_only` < `byok_approved`). A module can narrow but never widen.
- Consent is a workspace-level record (who, when). Leaving `byok_approved` clears it; returning to it needs fresh consent.
- Absent settings (or a deployment without the settings store) mean `local_only`: fail closed.
- Enforcement sits in one place, `AiRuntime.resolve()`, which Notebook chat, Studio generators, source embedding and `NoteEnrichmentWorker` all use. The enrichment webhook (`OPENDKG_ENRICH_URL`) is gated by the same policy through its endpoint class.
- Every response states the truth: `mode` (`llm_synthesized` | `extractive_fallback`), `endpointClass` (`local` | `external_byok` | `offline_fallback`), `egressPolicy`, `consentRecorded` and `blockedReason` (`policy_disabled` | `policy_local_only` | `consent_required`). `NotebookView` renders them beside `data-synthesis-mode`.

API (human principals only for changes; agents and MCP tokens are refused):

```
GET    /api/v1/ai/settings?workspaceId=&moduleId=   effective policy, consent, provider disclosure, key presence
PUT    /api/v1/ai/settings                          { workspaceId, moduleId?, llmEgressPolicy, consent? }   workspace: admin · module: maintain
PUT    /api/v1/ai/byok                              { workspaceId, scope: workspace|user, provider, apiKey, model?, baseUrl? }
DELETE /api/v1/ai/byok?workspaceId=&scope=
```

## 4. Bring-your-own-key (BYOK)

- Keys are stored **encrypted at rest** (AES-256-GCM, key derived with HKDF from `OPENDKG_MASTER_SECRET`, ≥ 32 characters, or the first line of `OPENDKG_MASTER_SECRET_FILE`). Workspace id, owner and provider are bound as AAD, so a ciphertext copied to another workspace/owner row fails authentication.
- One key per `(workspace, owner)`: owner `''` is the workspace-shared key (admin), otherwise a human's personal key (any member with write access).
- Resolution order for a human request: personal key → workspace-shared key → deployment (env) provider. Each candidate is then checked against the egress policy.
- **Agent/MCP principals never use BYOK keys** and cannot create, read or delete them. Background enrichment (no principal) may use only the workspace-shared key.
- Keys, ciphertext and hints are never returned by any API, error or log. Without a master secret, BYOK storage is refused (`503 byok_unavailable`) while env/local providers keep working.
- Keys are validated for shape and `baseUrl` for sanctioned hosts when stored, not only when used.
- **Not exported.** `workspace_ai_settings`, `module_ai_settings` and `ai_byok_keys` are excluded from `EXPORT_TABLES`, so `pnpm drill:restore`, export bundles and Local → Self-hosted migration never carry keys or consent. A restored or migrated deployment starts at `local_only` and the admin re-enters keys and re-grants consent. A physical backup (`pg_dump`, SQLite file) holds only ciphertext that is unreadable without `OPENDKG_MASTER_SECRET`; keep that secret outside the database and its backups.

## 5. Audit

Each model call that reached a provider appends a sanitized event to the workspace Activity Ledger (`ai.inference`, `ai.embedding`) with: `operation`, `provider`, `model`, `mode`, `egressPolicy`, `endpointClass`, `keySource`, `moduleId` and token counts. It never contains prompts, completions, source text, titles or credentials. Calls blocked by policy make no provider request and write no inference event.

## 6. What OpenDKG Will Never Do

- Harvest, store, wrap, proxy or reuse a consumer OAuth token, web session, cookie or IDE token (`sk-ant-oat*`, `sk-ant-sid*`, `sessionKey`, `__Secure-next-auth.session-token`, JWT sessions).
- Spawn a consumer CLI or app (`claude`, `codex`, `antigravity`, Cursor, …) as an inference backend, headless or otherwise.
- Point at `claude.ai`, `chatgpt.com`, `chat.openai.com`, `gemini.google.com`, `aistudio.google.com`, or at an unofficial reverse proxy for them.
- Share one consumer subscription seat across workspace members or automate it unattended.
- Send workspace content to an external API without a recorded workspace consent, or at all under `local_only` / `disabled`.
- Return, log or export a provider key, ciphertext or consent record, or let an agent/MCP token reach them.
- Put prompts, completions or secrets into the ledger, logs or error messages.
- Loop tightly against a rate-limited provider.

## 7. Configuration reference

| Variable | Purpose |
| --- | --- |
| `OPENDKG_LLM_PROVIDER` | `openai` (OpenAI-compatible, `openrouter`), `anthropic`, `gemini` (`google`), `ollama`, or unset/`none` |
| `OPENDKG_LLM_MODEL`, `OPENDKG_EMBED_MODEL`, `OPENDKG_EMBED_PROVIDER` | model selection (`OPENDKG_EMBED_MODEL=none` disables embeddings) |
| `OPENDKG_LLM_API_KEY` (or `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`/`GOOGLE_API_KEY`) | deployment developer key |
| `OPENDKG_LLM_BASE_URL`, `OPENDKG_EMBED_BASE_URL`, `OLLAMA_HOST` | endpoint override (allowlisted) |
| `OPENDKG_LLM_ALLOW_PRIVATE_URL` | permit private-LAN local runtimes |
| `OPENDKG_LLM_ALLOW_CUSTOM_GATEWAY` | enterprise opt-in for a non-allowlisted public HTTPS gateway |
| `OPENDKG_LLM_TIMEOUT_MS` | per-request timeout (1 000–120 000) |
| `OPENDKG_ENRICH_URL`, `OPENDKG_ENRICH_API_KEY` | optional enrichment webhook (same allowlist, credential and policy checks) |
| `OPENDKG_MASTER_SECRET` / `OPENDKG_MASTER_SECRET_FILE` | enables encrypted BYOK storage |

A misconfigured provider degrades to the extractive fallback and the reason (redacted) is reported in `aiStatus.configError`; the application never starts calling a refused endpoint.
