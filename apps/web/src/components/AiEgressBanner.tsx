// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from 'react'
import type { AiEndpointClass, LlmEgressPolicy, NotebookAiStatus } from '../api/types'

const POLICY_LABELS: Record<LlmEgressPolicy, string> = {
  local_only: 'Local only',
  byok_approved: 'BYOK approved',
  disabled: 'AI disabled'
}

const ENDPOINT_LABELS: Record<AiEndpointClass, string> = {
  local: 'Local model',
  external_byok: 'External (BYOK)',
  offline_fallback: 'Offline fallback'
}

const KEY_SOURCE_LABELS: Record<string, string> = {
  workspace_byok: "the workspace's own API key",
  user_byok: 'your personal API key',
  env: "the server's deployment API key",
  injected: 'a deployment-provided key'
}

function disclosureText(status: NotebookAiStatus): string {
  const endpoint = status.endpointClass ?? (status.mode === 'llm_synthesized' ? 'external_byok' : 'offline_fallback')
  const provider = status.provider ? `${status.provider}${status.model ? ` (${status.model})` : ''}` : 'the configured provider'
  if (endpoint === 'external_byok') {
    const via = status.keySource ? KEY_SOURCE_LABELS[status.keySource] : undefined
    return `Notebook content is sent to ${provider} through its official developer API${via ? `, using ${via}` : ''}.`
  }
  if (endpoint === 'local') return `Notebook content stays on a local model: ${provider}.`
  switch (status.blockedReason) {
    case 'policy_disabled':
      return 'AI is disabled for this scope. Answers use deterministic extractive synthesis and nothing leaves this server.'
    case 'policy_local_only':
      return 'An external provider is configured but blocked because this scope is local-only. Answers use extractive synthesis.'
    case 'consent_required':
      return 'An external provider is configured but no content leaves until workspace consent is recorded.'
    default:
      return status.configError
        ? `The configured AI provider was refused (${status.configError}). Answers use extractive synthesis.`
        : 'No AI provider is configured. Answers use extractive synthesis and nothing leaves this server.'
  }
}

interface AiEgressBannerProps {
  status: NotebookAiStatus | null
  busy?: boolean
  /** Workspace-level change; the server enforces that only a human admin may apply it. */
  onChangePolicy?: (policy: LlmEgressPolicy, consent: boolean) => Promise<void> | void
}

export function AiEgressBanner({ status, busy = false, onChangePolicy }: AiEgressBannerProps) {
  // `null` = the admin has not touched the selector; show the server's current workspace policy.
  const [draft, setDraft] = useState<LlmEgressPolicy | null>(null)
  const [consent, setConsent] = useState(false)

  if (!status) return null
  const pending: LlmEgressPolicy = draft ?? status.workspacePolicy ?? 'local_only'
  const endpoint = status.endpointClass ?? (status.mode === 'llm_synthesized' ? 'external_byok' : 'offline_fallback')
  const policy = status.egressPolicy ?? status.workspacePolicy ?? 'local_only'
  const external = endpoint === 'external_byok'

  return (
    <section
      aria-label="AI data egress"
      data-ai-egress-banner=""
      data-egress-policy={policy}
      data-endpoint-class={endpoint}
      data-consent={status.consentRecorded ? 'recorded' : 'not_recorded'}
      className="px-3 py-1.5 border-b text-[11px] flex flex-wrap items-center gap-x-3 gap-y-1"
      style={{
        borderColor: 'var(--border)',
        backgroundColor: external ? 'var(--surface-2)' : 'transparent',
        color: 'var(--text-secondary)'
      }}
    >
      <span data-ai-endpoint-class={endpoint} className="font-mono">
        {ENDPOINT_LABELS[endpoint]}
      </span>
      <span data-ai-egress-policy={policy} className="font-mono">
        Policy: {POLICY_LABELS[policy]}
        {status.modulePolicy ? ` (module override: ${POLICY_LABELS[status.modulePolicy]})` : ''}
      </span>
      {(status.workspacePolicy === 'byok_approved' || external) && (
        <span data-ai-consent={status.consentRecorded ? 'recorded' : 'not_recorded'} className="font-mono">
          Consent: {status.consentRecorded ? 'recorded' : 'not recorded'}
        </span>
      )}
      <span data-ai-disclosure="">{disclosureText(status)}</span>
      {onChangePolicy && (
        <span className="flex items-center gap-1.5 ml-auto">
          <label className="flex items-center gap-1">
            <span className="sr-only">Workspace egress policy</span>
            <select
              aria-label="Workspace egress policy"
              value={pending}
              disabled={busy}
              onChange={(e) => {
                setDraft(e.target.value as LlmEgressPolicy)
                setConsent(false)
              }}
              className="text-[11px] px-1 py-0.5 rounded border"
              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)', color: 'var(--text-primary)' }}
            >
              <option value="local_only">{POLICY_LABELS.local_only}</option>
              <option value="byok_approved">{POLICY_LABELS.byok_approved}</option>
              <option value="disabled">{POLICY_LABELS.disabled}</option>
            </select>
          </label>
          {pending === 'byok_approved' && (
            <label className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={consent}
                disabled={busy}
                onChange={(e) => setConsent(e.target.checked)}
              />
              <span>I consent to sending workspace content to the configured external provider</span>
            </label>
          )}
          <button
            type="button"
            disabled={busy || pending === status.workspacePolicy && !(pending === 'byok_approved' && consent)}
            onClick={async () => {
              await onChangePolicy(pending, pending === 'byok_approved' && consent)
              setDraft(null)
              setConsent(false)
            }}
            className="px-2 py-0.5 rounded border cursor-pointer"
            style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            Apply
          </button>
        </span>
      )}
    </section>
  )
}
