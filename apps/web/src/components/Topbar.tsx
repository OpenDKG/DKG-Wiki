// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from 'react'
import type { StreamStatus } from '../api/ws'
import { hasOpenDkgDragData, readOpenDkgDragData, type DragItemPayload } from '../lib/dnd'
import { SearchIcon, SidebarToggleIcon, SunMoonIcon } from './Icons'

interface TopbarProps {
  workspaceName: string
  projectName: string
  moduleName: string | null
  principalName: string
  principalKind: string
  theme: 'dark' | 'light'
  simpleMode?: boolean
  onToggleSimpleMode?: () => void
  draftCount?: number
  draftTrayOpen?: boolean
  onToggleDraftTray?: () => void
  onDropIntoDraftTray?: (item: DragItemPayload) => void
  streamStatus: StreamStatus
  streamGapNotice: string | null
  activeCollaborators?: Array<{ id: string; name: string; kind: string; active: boolean }>
  canGoBack?: boolean
  canGoForward?: boolean
  onGoBack?: () => void
  onGoForward?: () => void
  onToggleSidebar: () => void
  onOpenPalette: () => void
  onToggleTheme: () => void
  onToggleShortcuts: () => void
  onSignOut: () => void
}

const STREAM_LABEL: Record<StreamStatus, { label: string; color: string }> = {
  connected: { label: 'Live', color: 'var(--success)' },
  connecting: { label: 'Syncing', color: 'var(--warning)' },
  disconnected: { label: 'Offline', color: 'var(--warning)' },
  unauthorized: { label: 'Auth needed', color: 'var(--danger)' }
}

export function Topbar(props: TopbarProps) {
  const statusInfo = STREAM_LABEL[props.streamStatus]
  const [draftDragOver, setDraftDragOver] = useState(false)

  return (
    <header
      className="h-12 border-b px-3 flex items-center justify-between gap-3 shrink-0"
      style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
    >
      <div className="flex items-center gap-2 min-w-0">
        <button
          type="button"
          onClick={props.onToggleSidebar}
          aria-label="Toggle navigation sidebar"
          className="p-1.5 rounded-[6px] border cursor-pointer hover:opacity-80"
          style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
        >
          <SidebarToggleIcon size={15} />
        </button>

        {props.onGoBack && props.onGoForward && (
          <div className="flex items-center gap-1" role="group" aria-label="History navigation">
            <button
              type="button"
              onClick={props.onGoBack}
              disabled={!props.canGoBack}
              aria-label="Go back"
              title="Go back (previous view)"
              className="px-2 py-1 rounded-[6px] border text-xs font-semibold cursor-pointer hover:opacity-80 disabled:opacity-35 disabled:cursor-default"
              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            >
              ←
            </button>
            <button
              type="button"
              onClick={props.onGoForward}
              disabled={!props.canGoForward}
              aria-label="Go forward"
              title="Go forward (next view)"
              className="px-2 py-1 rounded-[6px] border text-xs font-semibold cursor-pointer hover:opacity-80 disabled:opacity-35 disabled:cursor-default"
              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            >
              →
            </button>
          </div>
        )}

        <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-sm truncate">
          <span className="font-medium truncate">{props.workspaceName}</span>
          {!props.simpleMode && props.projectName && (
            <>
              <span style={{ color: 'var(--text-disabled)' }}>▸</span>
              <span className="truncate" style={{ color: 'var(--text-secondary)' }}>
                {props.projectName}
              </span>
            </>
          )}
          {!props.simpleMode && props.moduleName && (
            <>
              <span style={{ color: 'var(--text-disabled)' }}>▸</span>
              <span className="truncate font-medium" style={{ color: 'var(--accent)' }}>
                {props.moduleName}
              </span>
            </>
          )}
        </nav>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {props.streamGapNotice && (
          <span
            className="text-xs px-2 py-1 rounded-[6px] border"
            style={{ borderColor: 'var(--warning)', color: 'var(--warning)', backgroundColor: 'var(--surface-2)' }}
          >
            {props.streamGapNotice}
          </span>
        )}

        <button
          type="button"
          onClick={props.onOpenPalette}
          aria-label="Open command palette"
          className="flex items-center gap-3 px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer whitespace-nowrap shrink-0"
          style={{
            backgroundColor: 'var(--surface-2)',
            borderColor: 'var(--border)',
            color: 'var(--text-secondary)'
          }}
        >
          <SearchIcon size={13} />
          <span className="hidden sm:inline">{props.simpleMode ? 'Search anything…' : 'Search or jump…'}</span>
          {!props.simpleMode && (
            <kbd
              className="px-1.5 py-0.5 rounded text-[11px] font-mono border shrink-0"
              style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            >
              ⌘K
            </kbd>
          )}
        </button>

        {!props.simpleMode && props.activeCollaborators && props.activeCollaborators.length > 0 && (
          <div
            className="hidden lg:flex items-center gap-1 px-2 py-1 rounded-[6px] border text-[11px]"
            style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)', color: 'var(--text-secondary)' }}
            title="Live collaborators & AI agents in this workspace"
          >
            {props.activeCollaborators.slice(0, 4).map((c) => (
              <span
                key={c.id}
                className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded-full border text-[10px]"
                style={{
                  borderColor: c.active ? 'var(--success)' : 'var(--border)',
                  color: 'var(--text-primary)',
                  backgroundColor: 'var(--surface-1)'
                }}
              >
                <span
                  className="w-1.5 h-1.5 rounded-full"
                  style={{ backgroundColor: c.active ? 'var(--success)' : 'var(--text-disabled)' }}
                />
                {c.kind === 'agent' ? '🤖 ' : ''}
                {c.name}
              </span>
            ))}
          </div>
        )}

        {!props.simpleMode && (
          <div
            className="hidden md:flex items-center gap-1.5 px-2 py-1 rounded-[6px] border text-xs"
            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            title="Realtime workspace connection status"
          >
            <span
              className="w-2 h-2 rounded-full inline-block"
              style={{ backgroundColor: statusInfo.color }}
              aria-hidden="true"
            />
            <span>{statusInfo.label}</span>
          </div>
        )}

        {!props.simpleMode && props.onToggleDraftTray && (
          <button
            type="button"
            onClick={props.onToggleDraftTray}
            onDragOver={(ev) => {
              if (hasOpenDkgDragData(ev)) {
                ev.preventDefault()
                setDraftDragOver(true)
              }
            }}
            onDragLeave={() => setDraftDragOver(false)}
            onDrop={(ev) => {
              ev.preventDefault()
              setDraftDragOver(false)
              const item = readOpenDkgDragData(ev)
              if (item) props.onDropIntoDraftTray?.(item)
            }}
            title="Universal Draft & Drop Tray — click to open or drop any Note, Group message, or Handoff here"
            className="px-2.5 py-1 rounded-[6px] border text-xs font-medium flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            style={{
              backgroundColor: draftDragOver || props.draftTrayOpen ? 'var(--accent)' : 'var(--surface-2)',
              borderColor: draftDragOver || props.draftTrayOpen || (props.draftCount ?? 0) > 0 ? 'var(--accent)' : 'var(--border)',
              color: draftDragOver || props.draftTrayOpen ? '#fff' : 'var(--text-primary)'
            }}
          >
            <span>{draftDragOver ? '⬇ Drop' : '📥 Drafts'}</span>
            {(props.draftCount ?? 0) > 0 && (
              <span
                className="px-1.5 py-0.2 rounded-full text-[10px] font-bold"
                style={{
                  backgroundColor: draftDragOver || props.draftTrayOpen ? '#fff' : 'var(--accent)',
                  color: draftDragOver || props.draftTrayOpen ? 'var(--accent)' : '#fff'
                }}
              >
                {props.draftCount}
              </span>
            )}
          </button>
        )}

        {props.onToggleSimpleMode && (
          <button
            type="button"
            onClick={props.onToggleSimpleMode}
            title={
              props.simpleMode
                ? 'Simple Mode is ON — easy everyday view with all features. Click for Advanced Mode.'
                : 'Advanced Mode is ON — full power-user view. Click for Simple Mode.'
            }
            className="px-2.5 py-1 rounded-[6px] border text-xs font-medium cursor-pointer whitespace-nowrap"
            style={{
              backgroundColor: props.simpleMode ? 'rgba(16, 185, 129, 0.14)' : 'var(--surface-2)',
              borderColor: props.simpleMode ? 'var(--success)' : 'var(--border)',
              color: props.simpleMode ? 'var(--success)' : 'var(--text-secondary)'
            }}
          >
            {props.simpleMode ? '✨ Simple' : '⚙ Advanced'}
          </button>
        )}

        <button
          type="button"
          onClick={props.onToggleTheme}
          aria-label={`Switch to ${props.theme === 'dark' ? 'light' : 'dark'} theme`}
          className="p-1.5 rounded-[6px] border cursor-pointer"
          style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
          title={`Theme: ${props.theme}`}
        >
          <SunMoonIcon size={15} />
        </button>

        {!props.simpleMode && (
          <button
            type="button"
            onClick={props.onToggleShortcuts}
            aria-label="Keyboard shortcuts"
            className="px-2 py-1 rounded-[6px] border text-xs font-mono cursor-pointer"
            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
          >
            ?
          </button>
        )}

        <div className="flex items-center gap-2 pl-1">
          <span
            className="px-2 py-1 rounded-[6px] text-xs font-medium border"
            style={{
              backgroundColor: 'var(--surface-2)',
              borderColor: 'var(--border)',
              color: 'var(--text-primary)'
            }}
          >
            {props.principalName}
            {props.principalKind === 'agent' ? ' · agent' : ''}
          </span>
          <button
            type="button"
            onClick={props.onSignOut}
            className="text-xs px-2 py-1 rounded-[6px] border cursor-pointer hover:opacity-80"
            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
          >
            Sign out
          </button>
        </div>
      </div>
    </header>
  )
}
