// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState, type FormEvent } from 'react'
import {
  formatErrorSentence,
  type ApiClient,
  type SidekickChatResponseDto,
  type SidekickStatusDto
} from '../api/client'
import { SidekickInstallBanner } from './SidekickInstallBanner'

interface SidekickChatDrawerProps {
  open: boolean
  api: ApiClient
  workspaceId: string
  projectId: string
  moduleId: string | null
  onClose: () => void
  onWorkspaceChanged: () => Promise<void>
}

interface ChatTurn {
  id: string
  role: 'user' | 'assistant'
  text: string
  provider?: string
  usedSidekickAi?: boolean
  actions?: SidekickChatResponseDto['executedActions']
  citations?: SidekickChatResponseDto['citations']
}

const TOOL_BINDINGS = [
  { id: 'search', label: 'Search Wiki', hint: 'Ground replies in workspace notes, pages & tasks' },
  { id: 'create_task', label: 'Tasks', hint: 'Use /task <title> to create a task on Task Board' },
  { id: 'create_note', label: 'Notes', hint: 'Use /note <text> to save a note card' },
  { id: 'create_page', label: 'Wiki', hint: 'Use /wiki <title> to draft a Wiki page' },
  { id: 'pin_whiteboard', label: 'Whiteboard', hint: 'Use /board <text> to pin a sticky on the Whiteboard' },
  { id: 'push_sidekick', label: 'Sidekick', hint: 'Use /sidekick <msg> to beam an item to DKG Sidekick' }
] as const

export function SidekickChatDrawer(props: SidekickChatDrawerProps) {
  const [status, setStatus] = useState<SidekickStatusDto | null>(null)
  const [prompt, setPrompt] = useState('')
  const [enabledTools, setEnabledTools] = useState<string[]>(TOOL_BINDINGS.map((t) => t.id))
  const [turns, setTurns] = useState<ChatTurn[]>([
    {
      id: 'welcome',
      role: 'assistant',
      text: 'Sidekick Assistant is connected to your Wiki tools. Ask about your workspace or run commands like `/task`, `/note`, `/wiki`, `/board`, or `/sidekick`.'
    }
  ])
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!props.open || typeof props.api.getSidekickStatus !== 'function') return
    void props.api
      .getSidekickStatus()
      .then(setStatus)
      .catch(() => undefined)
  }, [props.open, props.api])

  if (!props.open) return null

  const toggleTool = (id: string) => {
    setEnabledTools((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const sendMessage = async (ev: FormEvent) => {
    ev.preventDefault()
    const clean = prompt.trim()
    if (!clean || busy) return
    setBusy(true)
    setError(null)
    setNotice(null)
    setPrompt('')
    setTurns((prev) => [...prev, { id: `u_${Date.now()}`, role: 'user', text: clean }])
    try {
      const res = await props.api.sidekickChat({
        workspaceId: props.workspaceId,
        projectId: props.projectId,
        moduleId: props.moduleId,
        prompt: clean,
        tools: enabledTools
      })
      setTurns((prev) => [
        ...prev,
        {
          id: `a_${Date.now()}`,
          role: 'assistant',
          text: res.reply,
          provider: res.provider,
          usedSidekickAi: res.usedSidekickAi,
          actions: res.executedActions,
          citations: res.citations
        }
      ])
      if (res.executedActions.some((a) => a.tool !== 'search' && a.ok)) {
        await props.onWorkspaceChanged()
      }
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const sendTurnToSidekick = async (text: string) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await props.api.pushToSidekick({
        workspaceId: props.workspaceId,
        mode: 'note',
        title: text.slice(0, 72),
        body: text,
        tags: ['from-wiki-chat']
      })
      if (res.ok) {
        setNotice('Sent reply to DKG Sidekick.')
      } else {
        setError(res.error ?? 'Could not reach DKG Sidekick.')
      }
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <aside
      aria-label="Sidekick Assistant Chat"
      data-testid="sidekick-chat-drawer"
      className="w-[380px] max-w-[92vw] border-l flex flex-col shrink-0 overflow-hidden shadow-lg"
      style={{ backgroundColor: 'var(--surface-1)', borderColor: 'rgba(139, 92, 246, 0.38)' }}
    >
      {/* Header */}
      <div
        className="px-3.5 py-2.5 border-b flex items-center justify-between gap-2"
        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-1)' }}
      >
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold">Sidekick Chat</span>
            <span
              title={
                status?.reachable
                  ? `Connected to DKG Sidekick (${status.url})`
                  : `Sidekick daemon offline (${status?.url ?? 'http://127.0.0.1:43110'}) — using local Wiki tools`
              }
              className="px-1.5 py-0.5 rounded-full text-[10px] font-medium border"
              style={{
                borderColor: status?.reachable ? 'var(--success)' : 'var(--border)',
                color: status?.reachable ? 'var(--success)' : 'var(--text-secondary)'
              }}
            >
              {status?.reachable ? 'Sidekick Live' : 'Local Tools'}
            </span>
          </div>
          <p className="text-[11px] truncate" style={{ color: 'var(--text-secondary)' }}>
            Bound to Wiki search, tasks, notes, whiteboard &amp; Sidekick sync
          </p>
        </div>
        <button
          type="button"
          onClick={props.onClose}
          className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer"
          style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
        >
          Close
        </button>
      </div>

      {/* Bound Wiki Tools */}
      <div className="px-3 py-2 border-b space-y-1.5" style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}>
        <div className="text-[10px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-disabled)' }}>
          Bound Workspace Tools
        </div>
        <div className="flex flex-wrap gap-1">
          {TOOL_BINDINGS.map((tool) => {
            const on = enabledTools.includes(tool.id)
            return (
              <button
                key={tool.id}
                type="button"
                title={tool.hint}
                onClick={() => toggleTool(tool.id)}
                className="px-2 py-0.5 rounded-[5px] border text-[11px] cursor-pointer"
                style={{
                  backgroundColor: on ? 'rgba(99, 102, 241, 0.16)' : 'var(--surface-1)',
                  borderColor: on ? 'var(--accent)' : 'var(--border)',
                  color: on ? 'var(--accent)' : 'var(--text-secondary)'
                }}
              >
                {on ? '✓ ' : ''}
                {tool.label}
              </button>
            )
          })}
        </div>
      </div>

      {status && !status.reachable && (
        <div className="px-3 pt-2.5">
          <SidekickInstallBanner
            compact
            onRetry={() => {
              if (typeof props.api.getSidekickStatus === 'function') {
                void props.api.getSidekickStatus().then(setStatus).catch(() => undefined)
              }
            }}
          />
        </div>
      )}

      {/* Messages */}
      <div className="flex-1 overflow-y-auto p-3 space-y-2.5 text-xs">
        {turns.map((turn) => (
          <div
            key={turn.id}
            className={`rounded-[10px] border p-2.5 space-y-1.5 ${turn.role === 'user' ? 'ml-6' : 'mr-2'}`}
            style={{
              backgroundColor: turn.role === 'user' ? 'rgba(99, 102, 241, 0.14)' : 'var(--surface-2)',
              borderColor: turn.role === 'user' ? 'var(--accent)' : 'var(--border)'
            }}
          >
            <div className="flex items-center justify-between gap-2 text-[10px]" style={{ color: 'var(--text-disabled)' }}>
              <span className="font-semibold uppercase">
                {turn.role === 'user' ? 'You' : turn.usedSidekickAi ? `Sidekick AI (${turn.provider})` : 'Sidekick Assistant'}
              </span>
              {turn.role === 'assistant' && turn.id !== 'welcome' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void sendTurnToSidekick(turn.text)}
                  title="Send this reply as a note to your floating DKG Sidekick desktop app"
                  className="underline cursor-pointer"
                  style={{ color: 'var(--accent)' }}
                >
                  → Sidekick
                </button>
              )}
            </div>
            <div className="whitespace-pre-wrap leading-relaxed">{turn.text}</div>
            {turn.actions && turn.actions.length > 0 && (
              <div className="flex flex-wrap gap-1 pt-1">
                {turn.actions.map((act, idx) => (
                  <span
                    key={`${act.tool}-${idx}`}
                    className="px-1.5 py-0.5 rounded text-[10px] border"
                    style={{
                      borderColor: act.ok ? 'var(--success)' : 'var(--warning)',
                      color: act.ok ? 'var(--success)' : 'var(--warning)',
                      backgroundColor: 'var(--surface-1)'
                    }}
                  >
                    {act.label}
                  </span>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>

      {notice && (
        <div className="px-3 py-1.5 text-[11px] border-t" style={{ borderColor: 'var(--border)', color: 'var(--success)' }}>
          {notice}
        </div>
      )}
      {error && (
        <div className="px-3 py-1.5 text-[11px] border-t" style={{ borderColor: 'var(--border)', color: 'var(--danger)' }}>
          {error}
        </div>
      )}

      {/* Quick Slash Chips + Composer */}
      <form onSubmit={(e) => void sendMessage(e)} className="p-2.5 border-t space-y-2" style={{ borderColor: 'var(--border)' }}>
        <div className="flex flex-wrap gap-1">
          {['/task ', '/note ', '/wiki ', '/board ', '/remind ', '/sidekick '].map((cmd) => (
            <button
              key={cmd}
              type="button"
              onClick={() => setPrompt(cmd)}
              className="px-1.5 py-0.5 rounded border text-[10px] font-mono cursor-pointer"
              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)', backgroundColor: 'var(--surface-2)' }}
            >
              {cmd.trim()}
            </button>
          ))}
        </div>
        <div className="flex gap-1.5">
          <input
            type="text"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="Ask Sidekick or run /task, /board, /sidekick…"
            className="flex-1 rounded-[6px] border px-2.5 py-1.5 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          />
          <button
            type="submit"
            disabled={busy || !prompt.trim()}
            className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            {busy ? '…' : 'Send'}
          </button>
        </div>
      </form>
    </aside>
  )
}
