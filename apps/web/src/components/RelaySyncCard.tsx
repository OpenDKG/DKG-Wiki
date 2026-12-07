// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState } from 'react'
import {
  formatErrorSentence,
  type ApiClient,
  type DkgTransportMode,
  type RelayStatusResponse
} from '../api/client'

interface RelaySyncCardProps {
  api: ApiClient
}

const MODE_OPTIONS: Array<{
  id: DkgTransportMode
  title: string
  subtitle: string
}> = [
  {
    id: 'cloud-relay',
    title: 'OpenDKG Cloud Relay (Recommended)',
    subtitle: 'Instant E2EE sync & Safety Shield via Cloudflare — zero local node or Python setup.'
  },
  {
    id: 'byo-remote',
    title: 'Remote DKG Node (BYO)',
    subtitle: 'Connect to your own self-hosted OriginTrail DKG v10 HTTPS endpoint.'
  },
  {
    id: 'local-node',
    title: 'Local DKG V10 Node (Advanced)',
    subtitle: 'Optional local OriginTrail DKG v10 node (never auto-installed or auto-started).'
  }
]

function compactNumber(n?: number): string {
  if (!n || n <= 0) return '—'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}

export function RelaySyncCard({ api }: RelaySyncCardProps) {
  const [mode, setMode] = useState<DkgTransportMode>('cloud-relay')
  const [relayUrl, setRelayUrl] = useState('https://relay.opendkg.org')
  const [remoteDkgUrl, setRemoteDkgUrl] = useState('')
  const [status, setStatus] = useState<RelayStatusResponse | null>(null)
  const [saving, setSaving] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [selfHostOpen, setSelfHostOpen] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (typeof api.getRelayStatus !== 'function') return
    let active = true
    void api
      .getRelayStatus()
      .then((res) => {
        if (!active || !res) return
        setStatus(res)
        if (res.dkgTransportMode) setMode(res.dkgTransportMode)
        if (res.dkgRelayUrl) setRelayUrl(res.dkgRelayUrl)
        setRemoteDkgUrl(res.remoteDkgUrl ?? '')
      })
      .catch(() => {
        // Keep safe defaults if status request fails.
      })
    return () => {
      active = false
    }
  }, [api])

  const saveTransport = async (nextMode: DkgTransportMode) => {
    setMode(nextMode)
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      const updated = await api.updateRelaySettings({
        dkgTransportMode: nextMode,
        dkgRelayUrl: relayUrl.trim() || 'https://relay.opendkg.org',
        remoteDkgUrl: remoteDkgUrl.trim()
      })
      setStatus(updated)
      setNotice(
        nextMode === 'cloud-relay'
          ? 'Switched to OpenDKG Cloud Relay (E2EE).'
          : nextMode === 'byo-remote'
            ? 'Switched to Remote DKG Node (BYO).'
            : 'Switched to Local DKG V10 Node (manual opt-in).'
      )
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setSaving(false)
    }
  }

  const handleSyncRules = async () => {
    setSyncing(true)
    setError(null)
    setNotice(null)
    try {
      const [nextStatus, sync] = await Promise.all([api.getRelayStatus(), api.syncRelayRuleset()])
      setStatus({ ...nextStatus, blackboxRuleset: sync.snapshot })
      if (sync.ok) {
        setNotice(`Protected · Synced ${sync.rulesCount.toLocaleString('en-US')} verified Safety Shield rules via OpenDKG Relay.`)
      } else {
        setNotice(`Relay check complete (${nextStatus.relay.ok ? 'Online' : nextStatus.relay.error ?? 'Offline'}).`)
      }
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setSyncing(false)
    }
  }

  const verifiedRules = status?.blackboxRuleset?.verifiedRulesCount ?? status?.relay?.verifiedRules
  const triples = status?.blackboxRuleset?.downloadedTriples ?? status?.relay?.downloadedTriples
  const assets = status?.blackboxRuleset?.graphAssets ?? status?.relay?.graphAssets
  const relayOnline = status?.relay?.ok === true

  return (
    <div
      data-testid="relay-sync-card"
      className="rounded-[10px] border p-4 space-y-3"
      style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
    >
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div>
          <h2 className="text-sm font-semibold">DKG V10 Sync &amp; Blackbox Safety Shield</h2>
          <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
            Thin-Layer Zero-Knowledge Relay by default — zero 4 GB local DKG node or Python runtime required.
          </p>
        </div>
        <span
          className="inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-semibold"
          style={{
            borderColor: mode === 'cloud-relay' && relayOnline ? 'var(--success)' : 'var(--border)',
            color: mode === 'cloud-relay' && relayOnline ? 'var(--success)' : 'var(--text-secondary)',
            backgroundColor: 'var(--surface-2)'
          }}
        >
          {mode === 'cloud-relay' ? (relayOnline ? 'Online · E2EE' : 'Protected · E2EE') : mode}
        </span>
      </div>

      {mode === 'cloud-relay' && (verifiedRules || triples || assets) && (
        <div className="grid grid-cols-3 gap-2 text-xs">
          <div className="rounded-[6px] border px-3 py-2" style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}>
            <div className="text-[10px] uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>Verified Rules</div>
            <div className="font-mono font-semibold mt-0.5" style={{ color: 'var(--success)' }}>{compactNumber(verifiedRules)}</div>
          </div>
          <div className="rounded-[6px] border px-3 py-2" style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}>
            <div className="text-[10px] uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>DKG Triples</div>
            <div className="font-mono font-semibold mt-0.5" style={{ color: 'var(--accent)' }}>{compactNumber(triples)}</div>
          </div>
          <div className="rounded-[6px] border px-3 py-2" style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}>
            <div className="text-[10px] uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>DKG Assets</div>
            <div className="font-mono font-semibold mt-0.5">{compactNumber(assets)}</div>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
        {MODE_OPTIONS.map((opt) => {
          const active = mode === opt.id
          return (
            <button
              key={opt.id}
              type="button"
              disabled={saving}
              onClick={() => void saveTransport(opt.id)}
              className="rounded-[8px] border p-3 text-left cursor-pointer disabled:opacity-60"
              style={{
                backgroundColor: 'var(--surface-2)',
                borderColor: active ? 'var(--accent)' : 'var(--border)'
              }}
            >
              <div className="text-xs font-semibold flex items-center justify-between gap-1">
                <span>{opt.title}</span>
                {active && <span style={{ color: 'var(--accent)' }}>✓</span>}
              </div>
              <div className="text-[11px] mt-1" style={{ color: 'var(--text-secondary)' }}>
                {opt.subtitle}
              </div>
            </button>
          )
        })}
      </div>

      {mode === 'cloud-relay' && (
        <div className="space-y-2">
          <div className="flex gap-2">
            <input
              type="url"
              value={relayUrl}
              onChange={(e) => setRelayUrl(e.target.value)}
              placeholder="https://relay.opendkg.org"
              aria-label="OpenDKG Relay URL"
              className="flex-1 rounded-[6px] border px-2.5 py-1.5 text-xs font-mono"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
            <button
              type="button"
              disabled={saving}
              onClick={() => void saveTransport('cloud-relay')}
              className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              Save
            </button>
            <button
              type="button"
              disabled={syncing}
              onClick={() => void handleSyncRules()}
              className="px-3 py-1.5 rounded-[6px] border text-xs font-medium cursor-pointer disabled:opacity-50"
              style={{ borderColor: 'var(--border)', color: 'var(--text-primary)', backgroundColor: 'var(--surface-2)' }}
            >
              {syncing ? 'Syncing…' : 'Sync Shield Rules'}
            </button>
          </div>

          <button
            type="button"
            onClick={() => setSelfHostOpen((v) => !v)}
            className="text-xs underline cursor-pointer"
            style={{ color: 'var(--text-secondary)' }}
          >
            {selfHostOpen ? 'Hide Self-Host Relay Guide' : 'Self-Host Your Own Relay (3 steps)'}
          </button>

          {selfHostOpen && (
            <div
              className="rounded-[6px] border p-3 text-xs space-y-1"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            >
              <div className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                Run a private or community OpenDKG Relay on Cloudflare:
              </div>
              <ol className="list-decimal pl-5 space-y-1">
                <li>
                  Clone <code className="font-mono">OpenDKG/DKG-Sidekick</code> and open <code className="font-mono">packages/auth-worker</code>.
                </li>
                <li>
                  Run <code className="font-mono">npx wrangler deploy</code> to deploy your zero-knowledge Cloudflare Worker.
                </li>
                <li>
                  Paste your worker URL (e.g. <code className="font-mono">https://relay.yourdomain.com</code>) above and click <strong>Save</strong>.
                </li>
              </ol>
            </div>
          )}
        </div>
      )}

      {mode === 'byo-remote' && (
        <div className="flex gap-2">
          <input
            type="url"
            value={remoteDkgUrl}
            onChange={(e) => setRemoteDkgUrl(e.target.value)}
            placeholder="https://dkg.yourdomain.com"
            aria-label="Remote OriginTrail DKG V10 HTTPS URL"
            className="flex-1 rounded-[6px] border px-2.5 py-1.5 text-xs font-mono"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          />
          <button
            type="button"
            disabled={saving}
            onClick={() => void saveTransport('byo-remote')}
            className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            Save
          </button>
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
