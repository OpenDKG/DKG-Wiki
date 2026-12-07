// SPDX-License-Identifier: GPL-3.0-or-later
import type { WhiteboardActivityEntry } from '@opendkg/shared'

interface WhiteboardActivityPanelProps {
  entries: WhiteboardActivityEntry[]
  showAuthors: boolean
  onToggleShowAuthors: () => void
  onFocusElement: (elementId: string) => void
  onClose: () => void
}

export function WhiteboardActivityPanel(props: WhiteboardActivityPanelProps) {
  return (
    <aside
      aria-label="Whiteboard activity and authors"
      className="w-76 border-l flex flex-col shrink-0 overflow-hidden"
      style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
    >
      <div className="p-3 border-b space-y-2" style={{ borderColor: 'var(--border)' }}>
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-xs font-semibold uppercase tracking-wider">Board Activity & Authors</h2>
          <button
            type="button"
            onClick={props.onClose}
            className="text-xs cursor-pointer"
            style={{ color: 'var(--text-secondary)' }}
          >
            Close
          </button>
        </div>
        <label className="flex items-center justify-between gap-2 text-xs cursor-pointer">
          <span style={{ color: 'var(--text-secondary)' }}>Show author badges on canvas</span>
          <input
            type="checkbox"
            checked={props.showAuthors}
            onChange={props.onToggleShowAuthors}
            aria-label="Show author badges on canvas"
          />
        </label>
      </div>

      <div className="flex-1 overflow-y-auto p-2.5 space-y-2">
        {props.entries.length === 0 ? (
          <div className="rounded-[8px] border p-3 text-xs" style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}>
            No board edits recorded yet. Every sticky, shape, connector, or AI agent addition is tracked here.
          </div>
        ) : (
          props.entries.map((entry) => {
            const isAgent = entry.principalKind === 'agent'
            return (
              <div
                key={entry.id}
                className="rounded-[8px] border p-2.5 space-y-1 text-xs"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="inline-flex items-center gap-1 font-medium truncate">
                    <span
                      className="px-1.5 py-0.2 rounded text-[10px] uppercase font-semibold"
                      style={{
                        backgroundColor: isAgent ? 'rgba(139, 92, 246, 0.18)' : 'rgba(16, 185, 129, 0.16)',
                        color: isAgent ? '#a78bfa' : '#34d399'
                      }}
                    >
                      {isAgent ? 'Agent' : 'Human'}
                    </span>
                    <span className="truncate">{entry.principalName}</span>
                  </span>
                  <span className="text-[10px] shrink-0" style={{ color: 'var(--text-disabled)' }}>
                    {new Date(entry.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                </div>
                <div style={{ color: 'var(--text-secondary)' }}>{entry.summary}</div>
                {entry.elementId && entry.action !== 'deleted' && (
                  <button
                    type="button"
                    onClick={() => props.onFocusElement(entry.elementId!)}
                    className="text-[11px] underline cursor-pointer"
                    style={{ color: 'var(--accent)' }}
                  >
                    Focus on canvas
                  </button>
                )}
              </div>
            )
          })
        )}
      </div>
    </aside>
  )
}
