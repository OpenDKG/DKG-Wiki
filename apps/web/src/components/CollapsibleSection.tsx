// SPDX-License-Identifier: GPL-3.0-or-later
import { useState, type ReactNode } from 'react'

interface CollapsibleSectionProps {
  title: string
  count?: number
  defaultOpen?: boolean
  tooltip?: string
  children: ReactNode
}

export function CollapsibleSection(props: CollapsibleSectionProps) {
  const [open, setOpen] = useState(props.defaultOpen ?? true)

  return (
    <div className="space-y-1.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={props.tooltip ?? `Click to ${open ? 'collapse' : 'expand'} ${props.title}`}
        className="w-full flex items-center justify-between gap-2 px-1.5 py-1 rounded-[6px] text-[10px] uppercase tracking-wider font-semibold cursor-pointer hover:opacity-85"
        style={{ color: 'var(--text-secondary)', backgroundColor: 'var(--surface-2)' }}
      >
        <span className="truncate">
          {props.title}
          {props.count !== undefined ? ` (${props.count})` : ''}
        </span>
        <span
          aria-hidden="true"
          className="w-4 h-4 flex items-center justify-center rounded border text-[11px] font-mono leading-none shrink-0"
          style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
        >
          {open ? '−' : '+'}
        </span>
      </button>
      {open && <div>{props.children}</div>}
    </div>
  )
}
