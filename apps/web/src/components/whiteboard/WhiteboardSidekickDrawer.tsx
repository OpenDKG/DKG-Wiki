// SPDX-License-Identifier: GPL-3.0-or-later
import { useMemo, useState } from 'react'
import type { NodeEnvelope } from '../../api/types'

interface WhiteboardSidekickDrawerProps {
  nodes: NodeEnvelope[]
  busy: boolean
  onAttachNode: (node: NodeEnvelope) => void
  onClose: () => void
}

type DrawerFilter = 'all' | 'sidekick' | 'page' | 'task' | 'note'

function isSidekickNode(node: NodeEnvelope): boolean {
  const sourceType = typeof node.meta?.sourceType === 'string' ? node.meta.sourceType : ''
  const source = typeof node.meta?.source === 'string' ? node.meta.source : ''
  return sourceType === 'dkg-mini' || source === 'dkg-sidekick' || source === 'sidekick'
}

export function WhiteboardSidekickDrawer(props: WhiteboardSidekickDrawerProps) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<DrawerFilter>('all')

  const sidekickCount = useMemo(() => props.nodes.filter(isSidekickNode).length, [props.nodes])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return props.nodes
      .filter((n) => {
        if (filter === 'sidekick') return isSidekickNode(n)
        if (filter === 'page') return n.type === 'page' || n.type === 'decision'
        if (filter === 'task') return n.type === 'task'
        if (filter === 'note') return n.type === 'note'
        return n.type === 'note' || n.type === 'page' || n.type === 'task' || n.type === 'decision'
      })
      .filter((n) => {
        if (!q) return true
        return (
          (n.title || '').toLowerCase().includes(q) ||
          n.key.toLowerCase().includes(q) ||
          (n.body || '').toLowerCase().includes(q)
        )
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 60)
  }, [props.nodes, query, filter])

  return (
    <aside
      aria-label="Workspace and Sidekick drop drawer"
      className="w-76 border-l flex flex-col shrink-0 overflow-hidden"
      style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
    >
      <div className="p-3 border-b space-y-2" style={{ borderColor: 'var(--border)' }}>
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-xs font-semibold uppercase tracking-wider">Drop onto Board</h2>
          <button
            type="button"
            onClick={props.onClose}
            className="text-xs cursor-pointer"
            style={{ color: 'var(--text-secondary)' }}
          >
            Close
          </button>
        </div>

        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search Sidekick notes, pages, tasks…"
          className="w-full rounded-[6px] border px-2.5 py-1.5 text-xs"
          style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
        />

        <div className="flex flex-wrap gap-1">
          {(
            [
              ['all', 'All'],
              ['sidekick', `Sidekick (${sidekickCount})`],
              ['note', 'Notes'],
              ['page', 'Wiki'],
              ['task', 'Tasks']
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setFilter(id)}
              className="px-2 py-0.5 rounded-[5px] border text-[11px] cursor-pointer"
              style={{
                backgroundColor: filter === id ? 'var(--accent)' : 'var(--surface-2)',
                borderColor: filter === id ? 'var(--accent)' : 'var(--border)',
                color: filter === id ? '#fff' : 'var(--text-secondary)'
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-2.5 space-y-2">
        {filtered.length === 0 ? (
          <div className="rounded-[8px] border p-3 text-xs" style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}>
            No matching workspace items found. Capture a note in DKG Sidekick or create one in Notes.
          </div>
        ) : (
          filtered.map((node) => {
            const fromSidekick = isSidekickNode(node)
            return (
              <div
                key={node.id}
                draggable
                onDragStart={(ev) => {
                  ev.dataTransfer.setData('application/x-opendkg-node-id', node.id)
                  ev.dataTransfer.effectAllowed = 'copy'
                }}
                className="rounded-[8px] border p-2.5 space-y-1.5 cursor-grab active:cursor-grabbing"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1 min-w-0">
                    <span
                      className="px-1.5 py-0.5 rounded text-[10px] uppercase font-semibold shrink-0"
                      style={{
                        backgroundColor: fromSidekick ? 'rgba(99, 102, 241, 0.16)' : 'var(--surface-1)',
                        color: fromSidekick ? 'var(--accent)' : 'var(--text-secondary)'
                      }}
                    >
                      {fromSidekick ? 'Sidekick' : node.type}
                    </span>
                    <span className="text-[10px] truncate" style={{ color: 'var(--text-disabled)' }}>
                      {node.status}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={props.busy}
                    onClick={() => props.onAttachNode(node)}
                    className="px-2 py-0.5 rounded-[5px] text-[11px] font-medium text-white shrink-0 cursor-pointer disabled:opacity-50"
                    style={{ backgroundColor: 'var(--accent)' }}
                  >
                    + Pin
                  </button>
                </div>
                <div className="text-xs font-medium leading-snug line-clamp-2">{node.title || node.key}</div>
                {node.body && (
                  <p className="text-[11px] line-clamp-2" style={{ color: 'var(--text-secondary)' }}>
                    {node.body.slice(0, 120)}
                  </p>
                )}
              </div>
            )
          })
        )}
      </div>
    </aside>
  )
}
