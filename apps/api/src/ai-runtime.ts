// SPDX-License-Identifier: GPL-3.0-or-later
import {
  BYOK_PROVIDERS,
  WORKSPACE_SHARED_OWNER,
  type AiSettingsStore,
  type ByokKeyMeta,
  type ByokProvider,
  type LlmEgressPolicy,
  type NodeStore
} from '@opendkg/db'
import {
  AiProviderConfigError,
  assertApiKeyShape,
  assertSanctionedEndpoint,
  classifyEndpoint,
  createAiProvidersFromConfig,
  readAiEnvFlags,
  redactSecrets,
  validateAiBaseUrl,
  type ActiveAiProviderKind,
  type EmbeddingProvider,
  type EndpointClass,
  type LlmProvider,
  type SynthesisMode
} from './ai-provider.js'
import { ByokVaultError, type ByokVault } from './ai-byok.js'

/**
 * Per-request AI resolution: effective egress policy (workspace ∩ module), consent, BYOK key lookup
 * and the egress gate. Everything that sends workspace content to a model goes through `resolve()`.
 * See docs/architecture/PROVIDER_TOS_COMPLIANCE.md and ADR-0019.
 */

export type { LlmEgressPolicy }
export type EndpointDisclosureClass = EndpointClass | 'offline_fallback'
export type KeySource = 'none' | 'env' | 'injected' | 'workspace_byok' | 'user_byok'
export type EgressBlockReason = 'policy_disabled' | 'policy_local_only' | 'consent_required'

export interface AiPrincipal {
  id: string
  kind: 'human' | 'agent' | 'system'
}

export interface AiScope {
  workspaceId: string
  moduleId?: string | null
  /** `null`/absent = background system work (enrichment): only the workspace-shared key may be used. */
  principal?: AiPrincipal | null
}

export interface AiDisclosure {
  /** Most restrictive of workspace and module policy. */
  egressPolicy: LlmEgressPolicy
  workspacePolicy: LlmEgressPolicy
  modulePolicy: LlmEgressPolicy | null
  consentRecorded: boolean
  configured: boolean
  mode: SynthesisMode
  provider: ActiveAiProviderKind | null
  model: string | null
  endpointClass: EndpointDisclosureClass
  embedding: { provider: ActiveAiProviderKind; model: string; endpointClass: EndpointClass } | null
  keySource: KeySource
  blockedReason: EgressBlockReason | null
  /** Redacted reason a configured BYOK/env provider could not be constructed. */
  configError: string | null
}

export interface ResolvedAi {
  llm: LlmProvider | null
  embedding: EmbeddingProvider | null
  disclosure: AiDisclosure
  llmKeySource: KeySource
}

export interface AiRuntime {
  readonly byokEnabled: boolean
  resolve(scope: AiScope): Promise<ResolvedAi>
  /** Policy gate for a raw endpoint (the enrichment webhook). */
  gateEndpoint(scope: AiScope, endpointClass: EndpointClass): Promise<{ allowed: boolean; reason: EgressBlockReason | null }>
  saveKey(input: {
    workspaceId: string
    scope: 'workspace' | 'user'
    actor: AiPrincipal
    provider: string
    apiKey: string
    model?: string | null
    baseUrl?: string | null
  }): Promise<ByokKeyMeta>
  removeKey(input: { workspaceId: string; scope: 'workspace' | 'user'; actor: AiPrincipal }): Promise<boolean>
  describeKeys(workspaceId: string, actor: AiPrincipal): Promise<{ workspace: ByokKeyMeta | null; user: ByokKeyMeta | null }>
}

export class AiRuntimeError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string
  ) {
    super(redactSecrets(message))
    this.name = 'AiRuntimeError'
  }
}

const POLICY_RANK: Record<LlmEgressPolicy, number> = { disabled: 0, local_only: 1, byok_approved: 2 }

/** Effective policy is the intersection: the more restrictive of the two wins. */
export function mostRestrictivePolicy(a: LlmEgressPolicy, b: LlmEgressPolicy): LlmEgressPolicy {
  return POLICY_RANK[a] <= POLICY_RANK[b] ? a : b
}

/** Mock/legacy providers without an explicit class: Ollama is local, everything else is treated as external. */
export function providerEndpointClass(p: { kind: ActiveAiProviderKind; endpointClass?: EndpointClass }): EndpointClass {
  return p.endpointClass ?? (p.kind === 'ollama' ? 'local' : 'external_byok')
}

export function egressDecision(
  state: { policy: LlmEgressPolicy; consentRecorded: boolean },
  endpointClass: EndpointClass
): { allowed: boolean; reason: EgressBlockReason | null } {
  if (state.policy === 'disabled') return { allowed: false, reason: 'policy_disabled' }
  if (endpointClass === 'local') return { allowed: true, reason: null }
  if (state.policy === 'local_only') return { allowed: false, reason: 'policy_local_only' }
  return state.consentRecorded ? { allowed: true, reason: null } : { allowed: false, reason: 'consent_required' }
}

interface Candidate {
  source: KeySource
  llm: LlmProvider | null
  embedding: EmbeddingProvider | null
}

export interface AiRuntimeOptions {
  settings?: AiSettingsStore | null
  /** Deployment-level providers (env or injected). */
  llm?: LlmProvider | null
  embedding?: EmbeddingProvider | null
  defaultSource?: 'env' | 'injected'
  vault?: ByokVault | null
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>
}

export function createAiRuntime(options: AiRuntimeOptions = {}): AiRuntime {
  const settings = options.settings ?? null
  const vault = options.vault ?? null
  const env = options.env ?? process.env
  const defaultSource = options.defaultSource ?? 'injected'

  const isHuman = (p: AiPrincipal | null | undefined): p is AiPrincipal => p?.kind === 'human'

  async function policyState(scope: AiScope) {
    const [ws, mod] = await Promise.all([
      settings ? settings.getWorkspaceSettings(scope.workspaceId) : null,
      settings && scope.moduleId ? settings.getModuleSettings(scope.moduleId) : null
    ])
    const workspacePolicy: LlmEgressPolicy = ws?.llmEgressPolicy ?? 'local_only'
    const modulePolicy = mod?.llmEgressPolicy ?? null
    return {
      workspacePolicy,
      modulePolicy,
      policy: modulePolicy ? mostRestrictivePolicy(workspacePolicy, modulePolicy) : workspacePolicy,
      consentRecorded: workspacePolicy === 'byok_approved' && Boolean(ws?.consentRecordedAt)
    }
  }

  async function byokCandidate(
    workspaceId: string,
    owner: string,
    source: 'workspace_byok' | 'user_byok'
  ): Promise<{ candidate: Candidate | null; error: string | null }> {
    if (!settings) return { candidate: null, error: null }
    const row = await settings.getByokSecret(workspaceId, owner)
    if (!row) return { candidate: null, error: null }
    if (!vault) return { candidate: null, error: 'BYOK key is stored but OPENDKG_MASTER_SECRET is not configured' }
    try {
      const apiKey = vault.open({ workspaceId, ownerPrincipalId: owner, provider: row.provider }, row.ciphertext)
      const flags = readAiEnvFlags(env)
      const providers = createAiProvidersFromConfig({
        provider: row.provider,
        model: row.model ?? undefined,
        apiKey,
        baseUrl: row.baseUrl ?? undefined,
        ...flags,
        ...(source === 'user_byok' ? { allowPrivateUrl: false } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.sleepImpl ? { sleepImpl: options.sleepImpl } : {})
      })
      return { candidate: { source, llm: providers.llm, embedding: providers.embedding }, error: null }
    } catch (error) {
      const reason =
        error instanceof ByokVaultError
          ? 'stored BYOK key could not be decrypted'
          : error instanceof Error
            ? error.message
            : 'invalid BYOK configuration'
      return { candidate: null, error: redactSecrets(reason) }
    }
  }

  async function resolve(scope: AiScope): Promise<ResolvedAi> {
    const state = await policyState(scope)
    const candidates: Candidate[] = []
    let configError: string | null = null

    if (state.policy !== 'disabled') {
      // Agents/MCP principals never use BYOK keys; background jobs only use the workspace-shared key.
      const humanCaller = isHuman(scope.principal)
      const backgroundCaller = !scope.principal
      if (humanCaller) {
        const user = await byokCandidate(scope.workspaceId, scope.principal!.id, 'user_byok')
        if (user.candidate) candidates.push(user.candidate)
        configError ??= user.error
      }
      if (humanCaller || backgroundCaller) {
        const shared = await byokCandidate(scope.workspaceId, WORKSPACE_SHARED_OWNER, 'workspace_byok')
        if (shared.candidate) candidates.push(shared.candidate)
        configError ??= shared.error
      }
      if (options.llm || options.embedding) {
        candidates.push({ source: defaultSource, llm: options.llm ?? null, embedding: options.embedding ?? null })
      }
    }

    let llmPick: { provider: LlmProvider; source: KeySource } | null = null
    let embedPick: EmbeddingProvider | null = null
    let blocked: EgressBlockReason | null = state.policy === 'disabled' ? 'policy_disabled' : null
    for (const c of candidates) {
      if (!llmPick && c.llm) {
        const decision = egressDecision(state, providerEndpointClass(c.llm))
        if (decision.allowed) llmPick = { provider: c.llm, source: c.source }
        else blocked ??= decision.reason
      }
      if (!embedPick && c.embedding) {
        const decision = egressDecision(state, providerEndpointClass(c.embedding))
        if (decision.allowed) embedPick = c.embedding
        else blocked ??= decision.reason
      }
    }

    const llm = llmPick?.provider ?? null
    const disclosure: AiDisclosure = {
      egressPolicy: state.policy,
      workspacePolicy: state.workspacePolicy,
      modulePolicy: state.modulePolicy,
      consentRecorded: state.consentRecorded,
      configured: candidates.some((c) => c.llm || c.embedding) || Boolean(options.llm || options.embedding),
      mode: llm ? 'llm_synthesized' : 'extractive_fallback',
      provider: llm?.kind ?? null,
      model: llm?.model ?? null,
      endpointClass: llm ? providerEndpointClass(llm) : 'offline_fallback',
      embedding: embedPick
        ? { provider: embedPick.kind, model: embedPick.model, endpointClass: providerEndpointClass(embedPick) }
        : null,
      keySource: llmPick?.source ?? 'none',
      blockedReason: llm ? null : blocked,
      configError
    }
    return { llm, embedding: embedPick, disclosure, llmKeySource: llmPick?.source ?? 'none' }
  }

  function ownerFor(scope: 'workspace' | 'user', actor: AiPrincipal): string {
    return scope === 'workspace' ? WORKSPACE_SHARED_OWNER : actor.id
  }

  function requireHuman(actor: AiPrincipal): void {
    if (actor.kind !== 'human') {
      throw new AiRuntimeError('human_required', 403, 'BYOK keys can only be managed by a human principal')
    }
  }

  return {
    get byokEnabled() {
      return vault !== null && settings !== null
    },

    resolve,

    async gateEndpoint(scope, endpointClass) {
      return egressDecision(await policyState(scope), endpointClass)
    },

    async saveKey(input) {
      requireHuman(input.actor)
      if (!settings || !vault) {
        throw new AiRuntimeError('byok_unavailable', 503, 'BYOK storage requires OPENDKG_MASTER_SECRET (>= 32 characters)')
      }
      if (!(BYOK_PROVIDERS as readonly string[]).includes(input.provider)) {
        throw new AiRuntimeError('invalid_provider', 400, `provider must be one of ${BYOK_PROVIDERS.join(', ')}`)
      }
      const provider = input.provider as ByokProvider
      const apiKey = input.apiKey.trim()
      const model = input.model?.trim() || null
      const baseUrl = input.baseUrl?.trim() || null
      try {
        assertApiKeyShape(apiKey, 'API key')
        if (baseUrl) {
          const flags = readAiEnvFlags(env)
          const isUserScope = input.scope === 'user'
          const validated = validateAiBaseUrl(baseUrl, {
            allowLoopbackHttp: false,
            allowPrivateUrl: isUserScope ? false : flags.allowPrivateUrl
          })
          if (isUserScope && classifyEndpoint(validated) !== 'external_byok') {
            throw new AiProviderConfigError('User-scoped BYOK baseUrl must target an external HTTPS provider endpoint')
          }
          assertSanctionedEndpoint(validated, flags)
        }
      } catch (error) {
        if (error instanceof AiProviderConfigError) throw new AiRuntimeError('invalid_credential', 400, error.message)
        throw error
      }
      if (model && !/^[A-Za-z0-9._:/-]{1,100}$/.test(model)) {
        throw new AiRuntimeError('invalid_model', 400, 'model contains unsupported characters')
      }
      const ownerPrincipalId = ownerFor(input.scope, input.actor)
      return settings.putByokKey({
        workspaceId: input.workspaceId,
        ownerPrincipalId,
        provider,
        model,
        baseUrl,
        ciphertext: vault.seal({ workspaceId: input.workspaceId, ownerPrincipalId, provider }, apiKey),
        createdBy: input.actor.id
      })
    },

    async removeKey(input) {
      requireHuman(input.actor)
      if (!settings) return false
      return settings.deleteByokKey(input.workspaceId, ownerFor(input.scope, input.actor))
    },

    async describeKeys(workspaceId, actor) {
      if (!settings) return { workspace: null, user: null }
      const workspace = await settings.getByokMeta(workspaceId, WORKSPACE_SHARED_OWNER)
      const user = actor.kind === 'human' ? await settings.getByokMeta(workspaceId, actor.id) : null
      return { workspace, user }
    }
  }
}

// ---------------------------------------------------------------------------
// Ledger audit (sanitized)
// ---------------------------------------------------------------------------

export interface AiAuditInput {
  workspaceId: string
  principalId: string
  moduleId?: string | null
  operation: 'notebook_chat' | 'studio_artifact' | 'note_enrichment' | 'embedding'
  disclosure: AiDisclosure
  mode: SynthesisMode
  provider: string | null
  model: string | null
  usage?: { inputTokens?: number; outputTokens?: number }
  inputCount?: number
  fallbackReason?: string | null
}

function safeString(value: string | null | undefined): string | null {
  return value ? redactSecrets(value).slice(0, 120) : null
}

function safeCount(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined
}

/**
 * Append a sanitized inference event to the workspace Activity Ledger: provider, model, egress policy,
 * endpoint class, mode and token counts only. Never prompts, completions, source text or credentials.
 * Audit failure must not break the user's request, so it is swallowed.
 */
export async function recordAiEvent(store: Pick<NodeStore, 'recordEvent'>, input: AiAuditInput): Promise<void> {
  const inputTokens = safeCount(input.usage?.inputTokens)
  const outputTokens = safeCount(input.usage?.outputTokens)
  const inputCount = safeCount(input.inputCount)
  try {
    await store.recordEvent({
      workspaceId: input.workspaceId,
      type: input.operation === 'embedding' ? 'ai.embedding' : 'ai.inference',
      principalId: input.principalId,
      nodeId: null,
      payload: {
        operation: input.operation,
        provider: safeString(input.provider),
        model: safeString(input.model),
        mode: input.mode,
        egressPolicy: input.disclosure.egressPolicy,
        endpointClass: input.disclosure.endpointClass,
        keySource: input.disclosure.keySource,
        moduleId: input.moduleId ?? null,
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(inputCount !== undefined ? { inputCount } : {}),
        ...(input.fallbackReason ? { fallbackReason: safeString(input.fallbackReason) } : {})
      }
    })
  } catch {
    // intentionally ignored; see doc comment
  }
}
