// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState } from 'react'
import {
  formatErrorSentence,
  type AiHarnessesResponse,
  type ApiClient
} from '../api/client'

interface AiHarnessCardProps {
  api: ApiClient
}

export function AiHarnessCard({ api }: AiHarnessCardProps) {
  const [data, setData] = useState<AiHarnessesResponse | null>(null)
  const [selectedHarness, setSelectedHarness] = useState<string>('')
  const [selectedModel, setSelectedModel] = useState<string>('')
  const [showSnippet, setShowSnippet] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const loadHarnesses = async (surfaceError = false) => {
    if (typeof api.getAiHarnesses !== 'function') return
    setBusy(true)
    if (surfaceError) setError(null)
    try {
      const res = await api.getAiHarnesses()
      if (!res || !Array.isArray(res.harnesses)) return
      setData(res)
      setSelectedHarness(res.activeHarnessId ?? res.autoDetectedHarnessId ?? '')
      setSelectedModel(res.selectedModel ?? res.autoDetectedModel ?? '')
    } catch (err) {
      if (surfaceError) setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    void loadHarnesses(false)
  }, [api])

  const harnesses = data?.harnesses ?? []
  const activeItem = harnesses.find((h) => h.id === selectedHarness) ?? null
  const detectedCount = harnesses.filter((h) => h.detected).length

  const handleSelectHarness = (nextId: string) => {
    setSelectedHarness(nextId)
    const item = harnesses.find((h) => h.id === nextId)
    setSelectedModel(item?.detectedModel ?? item?.availableModels?.[0] ?? '')
    setNotice(null)
    setError(null)
  }

  const handleSave = async () => {
    if (typeof api.updateAiHarnessSelection !== 'function') return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const next = await api.updateAiHarnessSelection({
        activeHarnessId: selectedHarness || null,
        selectedModel: selectedModel.trim() || null
      })
      setData(next)
      setSelectedHarness(next.activeHarnessId ?? '')
      setSelectedModel(next.selectedModel ?? '')
      setNotice(
        `Saved active AI harness: ${activeItem?.name ?? next.activeHarnessId ?? 'Auto'}${next.selectedModel ? ` (${next.selectedModel})` : ''}.`
      )
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handleConnectMcp = async () => {
    if (!activeItem || typeof api.connectAiHarnessMcp !== 'function') return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      // Persist the currently selected harness & model FIRST so syncing never snaps back to another harness
      if (typeof api.updateAiHarnessSelection === 'function') {
        await api.updateAiHarnessSelection({
          activeHarnessId: activeItem.id,
          selectedModel: selectedModel.trim() || activeItem.detectedModel || activeItem.availableModels[0] || null
        })
      }
      const res = await api.connectAiHarnessMcp(activeItem.id)
      if (res.ok) {
        setNotice(res.message)
        await loadHarnesses()
      } else {
        setError(res.message)
      }
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handleCopySnippet = async () => {
    if (!activeItem?.mcpSnippet) return
    try {
      await navigator.clipboard.writeText(activeItem.mcpSnippet)
      setNotice(`Copied ToS-safe MCP snippet for ${activeItem.name}.`)
    } catch {
      setError('Clipboard copy failed; copy the snippet manually.')
    }
  }

  return (
    <div
      data-testid="ai-harness-card"
      className="rounded-[10px] border p-4 space-y-3"
      style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
    >
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div>
          <h2 className="text-sm font-semibold">AI Provider &amp; Coding Harnesses (ToS-Safe Auto-Detect)</h2>
          <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
            Automatically detects installed harnesses &amp; configured models via official user configs and loopback APIs only — zero OAuth scraping.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span
            className="inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-semibold"
            style={{
              borderColor: detectedCount > 0 ? 'var(--success)' : 'var(--border)',
              color: detectedCount > 0 ? 'var(--success)' : 'var(--text-secondary)',
              backgroundColor: 'var(--surface-2)'
            }}
          >
            {detectedCount > 0 ? `${detectedCount} detected` : 'Scanning…'}
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() => void loadHarnesses(true)}
            className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer disabled:opacity-50"
            style={{ borderColor: 'var(--border)', color: 'var(--text-primary)', backgroundColor: 'var(--surface-2)' }}
          >
            Rescan
          </button>
        </div>
      </div>

      {/* Harness selector + detected model picker */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
        <div className="space-y-1">
          <label htmlFor="ai-harness-select" className="block font-medium" style={{ color: 'var(--text-secondary)' }}>
            Active AI Harness
          </label>
          <select
            id="ai-harness-select"
            value={selectedHarness}
            onChange={(e) => handleSelectHarness(e.target.value)}
            className="w-full rounded-[6px] border px-2.5 py-1.5 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value="">Auto-detect best available</option>
            {harnesses.map((h) => (
              <option key={h.id} value={h.id}>
                {h.name}
                {h.running ? ' (Running)' : h.detected ? ' (Detected)' : ''}
                {h.detectedModel ? ` — ${h.detectedModel}` : ''}
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1">
          <label htmlFor="ai-harness-model" className="block font-medium" style={{ color: 'var(--text-secondary)' }}>
            Selected Model (extracted from {activeItem?.name ?? 'harness'})
          </label>
          <div className="flex gap-2">
            {(activeItem?.availableModels?.length ?? 0) > 0 && (
              <select
                aria-label="Pick model from harness"
                value={activeItem!.availableModels.includes(selectedModel) ? selectedModel : ''}
                onChange={(e) => {
                  if (e.target.value) setSelectedModel(e.target.value)
                }}
                className="rounded-[6px] border px-2 py-1.5 text-xs font-mono max-w-[55%]"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                <option value="">Models ({activeItem!.availableModels.length})…</option>
                {activeItem!.availableModels.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            )}
            <input
              id="ai-harness-model"
              type="text"
              list="ai-harness-models-list"
              value={selectedModel}
              onChange={(e) => setSelectedModel(e.target.value)}
              placeholder={activeItem?.detectedModel ?? 'e.g. opencode-go/deepseek-v4.1-flash or llama3.2'}
              className="flex-1 min-w-0 rounded-[6px] border px-2.5 py-1.5 text-xs font-mono"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
            <datalist id="ai-harness-models-list">
              {(activeItem?.availableModels ?? []).map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleSave()}
              className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              Save
            </button>
          </div>
        </div>
      </div>

      {/* Selected harness details & 1-click ToS-safe MCP hook */}
      {activeItem && (
        <div
          className="rounded-[8px] border p-3 space-y-2 text-xs"
          style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <strong>{activeItem.name}</strong>
              <span className="ml-2 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                {activeItem.running ? '● Running' : activeItem.detected ? '● Installed' : '○ Not detected locally'}
                {activeItem.connected ? ' · MCP Connected ✓' : ''}
              </span>
            </div>
            <div className="flex items-center gap-2">
              {activeItem.canAutoConnect && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleConnectMcp()}
                  className="px-2.5 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
                  style={{ backgroundColor: 'var(--accent)' }}
                >
                  {activeItem.connected ? 'Re-sync MCP Hook' : '1-Click Connect MCP'}
                </button>
              )}
              {activeItem.mcpSupported && (
                <button
                  type="button"
                  onClick={() => setShowSnippet((v) => !v)}
                  className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                  style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                >
                  {showSnippet ? 'Hide MCP Snippet' : 'View MCP Snippet'}
                </button>
              )}
            </div>
          </div>

          <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
            {activeItem.tosNote}
          </p>

          {showSnippet && activeItem.mcpSnippet && (
            <div className="space-y-1.5 pt-1">
              <pre
                className="rounded-[6px] border p-2.5 text-[11px] font-mono overflow-x-auto"
                style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                {activeItem.mcpSnippet}
              </pre>
              <button
                type="button"
                onClick={() => void handleCopySnippet()}
                className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                Copy Snippet
              </button>
            </div>
          )}
        </div>
      )}

      {/* Detected API key providers strip */}
      {(data?.apiKeyProviders?.length ?? 0) > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span style={{ color: 'var(--text-secondary)' }}>Env providers:</span>
          {data!.apiKeyProviders.map((p) => (
            <span
              key={p.id}
              className="px-2 py-0.5 rounded-full border"
              style={{
                borderColor: p.configured ? 'var(--success)' : 'var(--border)',
                color: p.configured ? 'var(--success)' : 'var(--text-disabled)',
                backgroundColor: 'var(--surface-2)'
              }}
            >
              {p.name} {p.configured ? '✓' : '—'}
            </span>
          ))}
        </div>
      )}

      {error && (
        <div role="alert" className="text-xs" style={{ color: 'var(--danger)' }}>
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className="text-xs" style={{ color: 'var(--success)' }}>
          {notice}
        </div>
      )}
    </div>
  )
}
