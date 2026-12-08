// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from 'react'

export type DetectedOs = 'windows' | 'macos' | 'linux'

export function detectClientOs(): DetectedOs {
  if (typeof navigator === 'undefined') return 'windows'
  const uaDataPlatform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ?? ''
  const raw = `${uaDataPlatform} ${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`.toLowerCase()
  if (raw.includes('mac') || raw.includes('darwin') || raw.includes('iphone') || raw.includes('ipad')) {
    return 'macos'
  }
  if (raw.includes('win')) {
    return 'windows'
  }
  return 'linux'
}

const SIDEKICK_RELEASES_URL = 'https://github.com/OpenDKG/DKG-Sidekick/releases/latest'

const INSTALLER_CONFIG: Record<
  DetectedOs,
  {
    label: string
    shellName: string
    packageHint: string
    command: string
  }
> = {
  windows: {
    label: 'Windows',
    shellName: 'PowerShell',
    packageHint: '.exe / .msi',
    command: 'irm https://raw.githubusercontent.com/OpenDKG/DKG-Sidekick/main/scripts/install.ps1 | iex'
  },
  macos: {
    label: 'macOS',
    shellName: 'Terminal',
    packageHint: '.dmg',
    command: 'curl -fsSL https://raw.githubusercontent.com/OpenDKG/DKG-Sidekick/main/scripts/install.sh | bash'
  },
  linux: {
    label: 'Linux',
    shellName: 'Terminal',
    packageHint: '.AppImage / .deb',
    command: 'curl -fsSL https://raw.githubusercontent.com/OpenDKG/DKG-Sidekick/main/scripts/install.sh | bash'
  }
}

export interface SidekickInstallBannerProps {
  compact?: boolean
  onRetry?: () => void
  retrying?: boolean
}

export function SidekickInstallBanner({ compact = false, onRetry, retrying = false }: SidekickInstallBannerProps) {
  const [os, setOs] = useState<DetectedOs>(() => detectClientOs())
  const [expanded, setExpanded] = useState(!compact)
  const [copied, setCopied] = useState(false)

  const cfg = INSTALLER_CONFIG[os]

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(cfg.command)
      setCopied(true)
      setTimeout(() => setCopied(false), 2200)
    } catch {
      const ta = document.createElement('textarea')
      ta.value = cfg.command
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      try {
        document.execCommand('copy')
        setCopied(true)
        setTimeout(() => setCopied(false), 2200)
      } finally {
        ta.remove()
      }
    }
  }

  return (
    <div
      className="rounded-[8px] border p-2.5 space-y-2 text-xs"
      style={{
        backgroundColor: 'rgba(99, 102, 241, 0.08)',
        borderColor: 'rgba(99, 102, 241, 0.35)'
      }}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="font-semibold text-[11px] flex items-center gap-1.5" style={{ color: 'var(--text-primary)' }}>
            <span>⚡ Install DKG Sidekick ({cfg.label})</span>
          </div>
          <p className="text-[11px] mt-0.5 leading-snug" style={{ color: 'var(--text-secondary)' }}>
            Get floating desktop chat, E2EE team groups, and instant screen capture outside the browser. Auto-pairs once launched.
          </p>
        </div>
        {compact && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="shrink-0 px-2 py-0.5 rounded-[5px] border text-[10px] font-medium cursor-pointer"
            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)', backgroundColor: 'var(--surface-1)' }}
          >
            {expanded ? 'Hide' : '1-Shot Install'}
          </button>
        )}
      </div>

      {expanded && (
        <div className="space-y-2 pt-0.5">
          {/* OS Auto-Detect Selector */}
          <div className="flex items-center justify-between gap-1.5 flex-wrap">
            <div className="inline-flex rounded-[6px] border p-0.5" style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-1)' }}>
              {(['windows', 'macos', 'linux'] as const).map((item) => (
                <button
                  key={item}
                  type="button"
                  onClick={() => {
                    setOs(item)
                    setCopied(false)
                  }}
                  className="px-2 py-0.5 rounded-[4px] text-[10px] font-medium cursor-pointer"
                  style={{
                    backgroundColor: os === item ? 'var(--accent)' : 'transparent',
                    color: os === item ? '#ffffff' : 'var(--text-secondary)'
                  }}
                >
                  {INSTALLER_CONFIG[item].label}
                </button>
              ))}
            </div>
            <span className="text-[10px]" style={{ color: 'var(--text-disabled)' }}>
              Auto-detected: {cfg.label}
            </span>
          </div>

          {/* 1-Shot Command Box */}
          <div
            className="rounded-[6px] border px-2 py-1.5 font-mono text-[10px] break-all select-all"
            style={{
              backgroundColor: 'var(--surface-1)',
              borderColor: 'var(--border)',
              color: 'var(--text-primary)'
            }}
            title={`Run in ${cfg.shellName}`}
          >
            {cfg.command}
          </div>

          {/* Actions */}
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => void copyCommand()}
              className="px-2.5 py-1 rounded-[6px] text-[11px] font-medium text-white cursor-pointer"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              {copied ? `✓ Copied (${cfg.shellName})` : `📋 Copy 1-Shot Installer`}
            </button>
            <a
              href={SIDEKICK_RELEASES_URL}
              target="_blank"
              rel="noreferrer"
              className="px-2.5 py-1 rounded-[6px] border text-[11px] font-medium no-underline"
              style={{
                borderColor: 'var(--border)',
                backgroundColor: 'var(--surface-1)',
                color: 'var(--text-primary)'
              }}
            >
              ⬇ Download {cfg.label} ({cfg.packageHint})
            </a>
            {onRetry && (
              <button
                type="button"
                disabled={retrying}
                onClick={onRetry}
                className="px-2 py-1 rounded-[6px] border text-[11px] cursor-pointer disabled:opacity-50"
                style={{
                  borderColor: 'var(--border)',
                  backgroundColor: 'var(--surface-1)',
                  color: 'var(--text-secondary)'
                }}
              >
                {retrying ? 'Checking…' : '↻ Re-check'}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
