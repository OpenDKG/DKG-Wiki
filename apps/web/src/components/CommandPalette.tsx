// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ApiClient } from '../api/client'
import type { NodeEnvelope } from '../api/types'
import type { AppRoute } from '../lib/routes'
import { SearchIcon } from './Icons'

interface PaletteItem {
  id: string
  group: 'Commands' | 'Matches'
  title: string
  subtitle?: string
  onSelect: () => void
}

interface CommandPaletteProps {
  open: boolean
  api: ApiClient
  workspaceId: string
  moduleId: string | null
  onClose: () => void
  onNavigate: (route: AppRoute) => void
  onOpenNode: (node: NodeEnvelope) => void
  onTriggerNewPage: () => void
  onTriggerNewNote: () => void
}

export function CommandPalette(props: CommandPaletteProps) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<NodeEnvelope[]>([])
  const [activeIndex, setActiveIndex] = useState(0)
  const [loading, setLoading] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (props.open) {
      setQuery('')
      setResults([])
      setActiveIndex(0)
      requestAnimationFrame(() => inputRef.current?.focus())
    }
  }, [props.open])

  useEffect(() => {
    if (!props.open) return
    const trimmed = query.trim()
    if (trimmed.length < 2 || !props.workspaceId) {
      setResults([])
      return
    }
    let cancelled = false
    setLoading(true)
    const timer = window.setTimeout(() => {
      void props.api
        .search(props.workspaceId, trimmed, props.moduleId, 12)
        .then((res) => {
          if (!cancelled) {
            setResults(res.items)
            setActiveIndex(0)
          }
        })
        .catch(() => {
          if (!cancelled) setResults([])
        })
        .finally(() => {
          if (!cancelled) setLoading(false)
        })
    }, 120)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [props.open, props.api, props.workspaceId, props.moduleId, query])

  const commandItems = useMemo<PaletteItem[]>(() => {
    const base: PaletteItem[] = [
      {
        id: 'cmd-module',
        group: 'Commands',
        title: 'Go to Module home',
        subtitle: 'G then M',
        onSelect: () => props.onNavigate({ view: 'overview', workspaceId: props.workspaceId })
      },
      {
        id: 'cmd-docs',
        group: 'Commands',
        title: 'Open Docs tree',
        onSelect: () => props.onNavigate({ view: 'page' })
      },
      {
        id: 'cmd-notes',
        group: 'Commands',
        title: 'Open Notes cards',
        onSelect: () => props.onNavigate({ view: 'notes' })
      },
      {
        id: 'cmd-notebook',
        group: 'Commands',
        title: 'Open AI Notebook',
        onSelect: () => props.onNavigate({ view: 'notebook' })
      },
      {
        id: 'cmd-whiteboard',
        group: 'Commands',
        title: 'Open Whiteboard',
        onSelect: () => props.onNavigate({ view: 'whiteboard' })
      },
      {
        id: 'cmd-documents',
        group: 'Commands',
        title: 'Open Documents & Files',
        onSelect: () => props.onNavigate({ view: 'documents' })
      },
      {
        id: 'cmd-board',
        group: 'Commands',
        title: 'Open Task board',
        onSelect: () => props.onNavigate({ view: 'board' })
      },
      {
        id: 'cmd-inbox',
        group: 'Commands',
        title: 'Go to Handoff Inbox',
        subtitle: 'G then I',
        onSelect: () => props.onNavigate({ view: 'inbox' })
      },
      {
        id: 'cmd-ledger',
        group: 'Commands',
        title: 'Go to Activity Ledger',
        subtitle: 'G then L',
        onSelect: () => props.onNavigate({ view: 'ledger' })
      },
      {
        id: 'cmd-github',
        group: 'Commands',
        title: 'Open GitHub integration',
        onSelect: () => props.onNavigate({ view: 'github' })
      },
      {
        id: 'cmd-new-page',
        group: 'Commands',
        title: 'Create new page',
        subtitle: 'N',
        onSelect: props.onTriggerNewPage
      },
      {
        id: 'cmd-new-note',
        group: 'Commands',
        title: 'Capture a quick note',
        subtitle: 'C',
        onSelect: props.onTriggerNewNote
      }
    ]
    const needle = query.trim().toLowerCase()
    return needle ? base.filter((item) => item.title.toLowerCase().includes(needle)) : base
  }, [props, query])

  const items: PaletteItem[] = useMemo(() => {
    const matchItems: PaletteItem[] = results.map((node) => ({
      id: `node-${node.id}`,
      group: 'Matches',
      title: node.title || node.key,
      subtitle: `${node.type} · ${node.key}`,
      onSelect: () => props.onOpenNode(node)
    }))
    return [...matchItems, ...commandItems]
  }, [results, commandItems, props])

  if (!props.open) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-20 px-4"
      style={{ backgroundColor: 'rgba(0, 0, 0, 0.55)' }}
      onClick={props.onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        className="w-full max-w-xl rounded-[14px] border overflow-hidden"
        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border-strong)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 px-3 py-2.5 border-b" style={{ borderColor: 'var(--border)' }}>
          <SearchIcon size={16} style={{ color: 'var(--text-secondary)' }} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault()
                props.onClose()
              } else if (e.key === 'ArrowDown') {
                e.preventDefault()
                setActiveIndex((idx) => (items.length ? (idx + 1) % items.length : 0))
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                setActiveIndex((idx) => (items.length ? (idx - 1 + items.length) % items.length : 0))
              } else if (e.key === 'Enter' && items[activeIndex]) {
                e.preventDefault()
                items[activeIndex]!.onSelect()
                props.onClose()
              }
            }}
            placeholder="Search pages, tasks, notes, or jump to a command…"
            aria-label="Command search"
            className="w-full bg-transparent text-sm outline-none"
            style={{ color: 'var(--text-primary)' }}
          />
          {loading && (
            <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              Searching…
            </span>
          )}
        </div>

        <ul className="max-h-80 overflow-y-auto p-1.5" role="listbox" aria-label="Results">
          {items.length === 0 ? (
            <li className="px-3 py-4 text-xs text-center" style={{ color: 'var(--text-secondary)' }}>
              No matching pages, tasks, or commands.
            </li>
          ) : (
            items.map((item, idx) => (
              <li key={item.id}>
                <button
                  type="button"
                  role="option"
                  aria-selected={idx === activeIndex}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => {
                    item.onSelect()
                    props.onClose()
                  }}
                  className="w-full flex items-center justify-between gap-3 px-3 py-2 rounded-[6px] text-left text-sm cursor-pointer"
                  style={{
                    backgroundColor: idx === activeIndex ? 'var(--surface-2)' : 'transparent',
                    color: 'var(--text-primary)'
                  }}
                >
                  <span className="truncate">{item.title}</span>
                  <span className="text-xs shrink-0" style={{ color: 'var(--text-secondary)' }}>
                    {item.subtitle ?? item.group}
                  </span>
                </button>
              </li>
            ))
          )}
        </ul>
      </div>
    </div>
  )
}
