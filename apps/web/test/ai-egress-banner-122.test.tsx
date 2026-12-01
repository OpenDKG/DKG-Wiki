// SPDX-License-Identifier: GPL-3.0-or-later
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '../src/api/client'
import type { NotebookAiStatus } from '../src/api/types'
import { AiEgressBanner } from '../src/components/AiEgressBanner'
import { NotebookView } from '../src/views/NotebookView'

const NOTEBOOK = {
  id: 'nb-1',
  workspaceId: 'ws-1',
  projectId: 'proj-1',
  moduleId: 'mod-1',
  title: 'Egress Notebook',
  editorDraft: '',
  createdBy: 'usr-1',
  createdAt: '2026-11-25T00:00:00.000Z',
  updatedAt: '2026-11-25T00:00:00.000Z'
}

function mockApi(statuses: NotebookAiStatus[]): ApiClient {
  let call = 0
  return {
    listNotebooks: vi.fn(async () => ({ items: [NOTEBOOK] })),
    getNotebook: vi.fn(async () => ({
      notebook: NOTEBOOK,
      sources: [],
      messages: [],
      notes: [],
      aiStatus: statuses[Math.min(call++, statuses.length - 1)]
    })),
    setAiEgressPolicy: vi.fn(async () => ({}))
  } as unknown as ApiClient
}

function renderView(api: ApiClient) {
  return render(
    <NotebookView
      api={api}
      workspaceId="ws-1"
      projectId="proj-1"
      moduleId="mod-1"
      sources={[]}
      notes={[]}
      onOpenNode={vi.fn()}
      onCreatedNote={vi.fn(async () => {})}
    />
  )
}

const EXTERNAL_NO_CONSENT: NotebookAiStatus = {
  configured: true,
  mode: 'extractive_fallback',
  provider: null,
  model: null,
  egressPolicy: 'byok_approved',
  workspacePolicy: 'byok_approved',
  modulePolicy: null,
  endpointClass: 'offline_fallback',
  consentRecorded: false,
  blockedReason: 'consent_required',
  keySource: 'none'
}

const EXTERNAL_CONSENTED: NotebookAiStatus = {
  configured: true,
  mode: 'llm_synthesized',
  provider: 'anthropic',
  model: 'claude-3-5-haiku-latest',
  egressPolicy: 'byok_approved',
  workspacePolicy: 'byok_approved',
  modulePolicy: null,
  endpointClass: 'external_byok',
  consentRecorded: true,
  blockedReason: null,
  keySource: 'workspace_byok'
}

describe('NotebookView external egress disclosure & consent (#122)', () => {
  afterEach(() => cleanup())

  it('shows provider, endpoint class, policy and consent next to the synthesis mode badge', async () => {
    const { container } = renderView(mockApi([EXTERNAL_CONSENTED]))
    await waitFor(() => expect(screen.getByText('LLM synthesized')).toBeInTheDocument())

    const banner = container.querySelector('[data-ai-egress-banner]')!
    expect(banner).toHaveAttribute('data-endpoint-class', 'external_byok')
    expect(banner).toHaveAttribute('data-egress-policy', 'byok_approved')
    expect(banner).toHaveAttribute('data-consent', 'recorded')
    expect(banner.textContent).toContain('External (BYOK)')
    expect(banner.textContent).toContain('BYOK approved')
    expect(banner.textContent).toContain('anthropic (claude-3-5-haiku-latest)')
    expect(banner.textContent).toContain("the workspace's own API key")
    expect(banner.textContent).toContain('Consent: recorded')

    const badge = container.querySelector('[data-synthesis-mode="llm_synthesized"]')!
    expect(badge).toHaveAttribute('data-endpoint-class', 'external_byok')
    expect(badge).toHaveAttribute('data-egress-policy', 'byok_approved')
  })

  it('explains an offline fallback caused by missing consent and records consent on request', async () => {
    const api = mockApi([EXTERNAL_NO_CONSENT, EXTERNAL_CONSENTED])
    const { container } = renderView(api)
    await waitFor(() => expect(screen.getByText('Extractive fallback')).toBeInTheDocument())

    const banner = container.querySelector('[data-ai-egress-banner]')!
    expect(banner).toHaveAttribute('data-endpoint-class', 'offline_fallback')
    expect(banner).toHaveAttribute('data-consent', 'not_recorded')
    expect(banner.textContent).toContain('no content leaves until workspace consent is recorded')

    const apply = screen.getByRole('button', { name: 'Apply' })
    expect(apply).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox'))
    expect(apply).toBeEnabled()
    fireEvent.click(apply)

    await waitFor(() =>
      expect(api.setAiEgressPolicy).toHaveBeenCalledWith({
        workspaceId: 'ws-1',
        llmEgressPolicy: 'byok_approved',
        consent: true
      })
    )
    await waitFor(() => expect(screen.getByText('LLM synthesized')).toBeInTheDocument())
    expect(container.querySelector('[data-ai-egress-banner]')).toHaveAttribute('data-consent', 'recorded')
  })

  it('switching to another policy needs no consent checkbox', async () => {
    const api = mockApi([EXTERNAL_CONSENTED, { ...EXTERNAL_CONSENTED, egressPolicy: 'disabled', workspacePolicy: 'disabled' }])
    renderView(api)
    await waitFor(() => expect(screen.getByLabelText('Workspace egress policy')).toBeInTheDocument())

    fireEvent.change(screen.getByLabelText('Workspace egress policy'), { target: { value: 'disabled' } })
    expect(screen.queryByRole('checkbox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await waitFor(() =>
      expect(api.setAiEgressPolicy).toHaveBeenCalledWith({ workspaceId: 'ws-1', llmEgressPolicy: 'disabled', consent: false })
    )
  })
})

describe('AiEgressBanner states (#122)', () => {
  afterEach(() => cleanup())

  const base = { configured: false, mode: 'extractive_fallback' as const, provider: null, model: null }

  it('renders local, disabled and unconfigured disclosures', () => {
    const { container, rerender } = render(
      <AiEgressBanner
        status={{ ...base, configured: true, mode: 'llm_synthesized', provider: 'ollama', model: 'llama3.2', endpointClass: 'local', egressPolicy: 'local_only' }}
      />
    )
    expect(container.querySelector('[data-ai-egress-banner]')).toHaveAttribute('data-endpoint-class', 'local')
    expect(container.textContent).toContain('stays on a local model: ollama (llama3.2)')
    expect(screen.queryByRole('button', { name: 'Apply' })).toBeNull()

    rerender(
      <AiEgressBanner
        status={{ ...base, configured: true, endpointClass: 'offline_fallback', egressPolicy: 'disabled', blockedReason: 'policy_disabled' }}
      />
    )
    expect(container.textContent).toContain('AI is disabled for this scope')

    rerender(<AiEgressBanner status={{ ...base, endpointClass: 'offline_fallback', egressPolicy: 'local_only' }} />)
    expect(container.textContent).toContain('No AI provider is configured')

    rerender(
      <AiEgressBanner
        status={{ ...base, endpointClass: 'offline_fallback', egressPolicy: 'local_only', modulePolicy: 'disabled', configError: 'looks like a Claude consumer OAuth token' }}
      />
    )
    expect(container.textContent).toContain('module override: AI disabled')
    expect(container.textContent).toContain('configured AI provider was refused')
  })

  it('renders nothing before the status is known', () => {
    const { container } = render(<AiEgressBanner status={null} />)
    expect(container.querySelector('[data-ai-egress-banner]')).toBeNull()
  })
})
