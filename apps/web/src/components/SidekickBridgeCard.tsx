// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState } from 'react'
import { formatErrorSentence, type ApiClient, type SidekickStatusDto } from '../api/client'
import { SidekickInstallBanner } from './SidekickInstallBanner'

interface SidekickBridgeCardProps {
  api: ApiClient
  workspaceId: string
  projectId: string
  moduleId: string | null
  onSynced?: () => Promise<void>
}

export function SidekickBridgeCard(props: SidekickBridgeCardProps) {
  const [status, setStatus] = useState<SidekickStatusDto | null>(null)
  const [urlInput, setUrlInput] = useState('http://127.0.0.1:43110')
  const [tokenInput, setTokenInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const refreshStatus = async () => {
    if (typeof props.api.getSidekickStatus !== 'function') return
    try {
      const res = await props.api.getSidekickStatus()
      setStatus(res)
      setUrlInput(res.url)
    } catch {
      // Silent on initial mount to avoid noisy alerts when Sidekick isn't running
    }
  }

  useEffect(() => {
    void refreshStatus()
  }, [props.api])

  const saveSettings = async () => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await props.api.updateSidekickSettings({
        url: urlInput.trim() || undefined,
        token: tokenInput.trim() || undefined
      })
      setStatus(res)
      setTokenInput('')
      setNotice(res.reachable ? `Connected to DKG Sidekick at ${res.url}.` : `Saved Sidekick URL (${res.url}), currently offline.`)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const runSync = async (twoWay: boolean) => {
    if (!props.workspaceId || !props.projectId) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = twoWay
        ? await props.api.syncWithSidekick({
            workspaceId: props.workspaceId,
            projectId: props.projectId,
            moduleId: props.moduleId
          })
        : await props.api.pullFromSidekick({
            workspaceId: props.workspaceId,
            projectId: props.projectId,
            moduleId: props.moduleId
          })
      if (!res.ok) {
        setError(res.error ?? 'Sidekick sync failed.')
      } else {
        setNotice(
          `${twoWay ? 'Two-way sync' : 'Pull'} complete: ${res.pulled} new, ${res.updated} updated from Sidekick, ${res.pushedBack} pushed back to Sidekick.`
        )
        await props.onSynced?.()
      }
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="rounded-[10px] border p-4 space-y-3"
      style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">DKG Sidekick Two-Way Bridge (⇄)</h2>
          <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
            Sync notes, tasks, and handoffs back and forth with your local floating DKG Sidekick desktop companion.
          </p>
        </div>
        <span
          className="px-2 py-0.5 rounded-full border text-[11px] font-medium"
          style={{
            borderColor: status?.reachable ? 'var(--success)' : 'var(--border)',
            color: status?.reachable ? 'var(--success)' : 'var(--text-secondary)'
          }}
        >
          {status?.reachable ? `Online (${status.url})` : 'Sidekick Offline'}
        </span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <input
          type="url"
          value={urlInput}
          onChange={(e) => setUrlInput(e.target.value)}
          placeholder="http://127.0.0.1:43110"
          aria-label="Sidekick daemon URL"
          className="rounded-[6px] border px-2.5 py-1.5 text-xs"
          style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
        />
        <input
          type="password"
          value={tokenInput}
          onChange={(e) => setTokenInput(e.target.value)}
          placeholder={status?.hasToken ? 'Token saved (enter new to replace)' : 'Optional Sidekick bearer token'}
          aria-label="Sidekick bearer token"
          className="rounded-[6px] border px-2.5 py-1.5 text-xs"
          style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => void saveSettings()}
          className="px-3 py-1.5 rounded-[6px] border text-xs cursor-pointer"
          style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
        >
          Save &amp; Check
        </button>
        <button
          type="button"
          disabled={busy || !props.projectId}
          onClick={() => void runSync(false)}
          className="px-3 py-1.5 rounded-[6px] border text-xs cursor-pointer"
          style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
        >
          Pull from Sidekick
        </button>
        <button
          type="button"
          disabled={busy || !props.projectId}
          onClick={() => void runSync(true)}
          className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
          style={{ backgroundColor: 'var(--accent)' }}
        >
          ⇄ Two-Way Sync Now
        </button>
      </div>

      {status && !status.reachable && (
        <SidekickInstallBanner onRetry={() => void refreshStatus()} retrying={busy} />
      )}

      {notice && <div className="text-xs" style={{ color: 'var(--success)' }}>{notice}</div>}
      {error && <div className="text-xs" style={{ color: 'var(--danger)' }}>{error}</div>}
    </div>
  )
}
