// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from 'react'
import type { ApiClient } from '../api/client'

interface GlobalContextMenuProps {
  api: ApiClient | null
  workspaceId: string
  projectId: string
  moduleId: string | null
  onOpenPalette: () => void
  onOpenSidekickChat: () => void
  onNewPage: () => void
  onWorkspaceChanged: () => Promise<void>
}

interface MenuState {
  x: number
  y: number
  selectedText: string
  editableEl: HTMLInputElement | HTMLTextAreaElement | null
}

export function GlobalContextMenu(props: GlobalContextMenuProps) {
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const lastCopiedRef = useRef<string>('')

  useEffect(() => {
    const onContextMenu = (ev: MouseEvent) => {
      // Allow Shift+Right-Click to open native browser DevTools menu
      if (ev.shiftKey) return
      // Let specialized canvas context menus (Whiteboard / Workflows cards) handle their own right-click
      const target = ev.target as HTMLElement | null
      if (target?.closest('[data-custom-context-menu="true"]')) return

      ev.preventDefault()
      const editableEl =
        target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')
          ? (target as HTMLInputElement | HTMLTextAreaElement)
          : null
      const inputSelection =
        editableEl && editableEl.selectionStart !== null && editableEl.selectionEnd !== null
          ? editableEl.value.slice(editableEl.selectionStart, editableEl.selectionEnd).trim()
          : ''
      const selectedText = inputSelection || (window.getSelection()?.toString().trim() ?? '')

      const menuW = 220
      const menuH = 260
      const x = Math.min(ev.clientX, window.innerWidth - menuW - 12)
      const y = Math.min(ev.clientY, window.innerHeight - menuH - 12)
      setMenu({ x: Math.max(8, x), y: Math.max(8, y), selectedText, editableEl })
    }

    const close = () => setMenu(null)
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setMenu(null)
    }

    window.addEventListener('contextmenu', onContextMenu)
    window.addEventListener('click', close)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('contextmenu', onContextMenu)
      window.removeEventListener('click', close)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [])

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 2600)
    return () => clearTimeout(t)
  }, [toast])

  const notify = (msg: string) => {
    setMenu(null)
    setToast(msg)
  }

  const copyText = async (text: string, label: string) => {
    lastCopiedRef.current = text
    let copied = false
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
        copied = true
      }
    } catch {
      // Fall back to execCommand below
    }
    if (!copied) {
      try {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        copied = document.execCommand('copy')
        document.body.removeChild(ta)
      } catch {
        copied = false
      }
    }
    notify(copied ? `Copied ${label}.` : `Copied ${label} (in-app clipboard).`)
  }

  const pasteIntoEditable = async () => {
    if (!menu?.editableEl) return
    const el = menu.editableEl
    let clip: string | undefined
    try {
      if (navigator.clipboard?.readText) {
        clip = await navigator.clipboard.readText()
      }
    } catch {
      clip = undefined
    }
    if (!clip && lastCopiedRef.current) {
      clip = lastCopiedRef.current
    }
    if (clip !== undefined && clip.length > 0) {
      const start = el.selectionStart ?? el.value.length
      const end = el.selectionEnd ?? el.value.length
      const nextVal = el.value.slice(0, start) + clip + el.value.slice(end)
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
      setter?.call(el, nextVal)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.focus()
      const caret = start + clip.length
      try {
        el.setSelectionRange(caret, caret)
      } catch {
        // ignore for input types without selection range
      }
      notify('Pasted.')
    } else {
      notify('Clipboard empty — copy text first or press Ctrl+V.')
    }
  }

  const createFromSelection = async (kind: 'note' | 'task' | 'sidekick') => {
    if (!menu?.selectedText || !props.api || !props.workspaceId) return
    const text = menu.selectedText
    setMenu(null)
    try {
      if (kind === 'sidekick') {
        const res = await props.api.pushToSidekick({
          workspaceId: props.workspaceId,
          mode: 'note',
          title: text.slice(0, 72),
          body: text,
          tags: ['from-selection']
        })
        setToast(res.ok ? 'Sent selection to DKG Sidekick.' : res.error ?? 'Sidekick offline.')
      } else if (kind === 'task' && props.projectId) {
        await props.api.createTask({
          workspaceId: props.workspaceId,
          projectId: props.projectId,
          moduleId: props.moduleId,
          title: text.slice(0, 120),
          acceptanceCriteria: ['Created from text selection']
        })
        await props.onWorkspaceChanged()
        setToast('Created Task from selection.')
      } else if (kind === 'note' && props.projectId) {
        await props.api.createNode({
          type: 'note',
          workspaceId: props.workspaceId,
          projectId: props.projectId,
          moduleId: props.moduleId,
          key: `note/sel-${Date.now().toString(36)}`,
          title: text.slice(0, 72),
          body: text,
          status: 'active',
          meta: { tags: ['quick-clip'] }
        })
        await props.onWorkspaceChanged()
        setToast('Saved Note from selection.')
      }
    } catch {
      setToast('Action failed.')
    }
  }

  return (
    <>
      {menu && (
        <div
          role="menu"
          aria-label="Workspace context menu"
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-50 w-56 rounded-[10px] border p-1.5 shadow-xl text-xs space-y-0.5"
          style={{
            left: menu.x,
            top: menu.y,
            backgroundColor: 'var(--surface-1)',
            borderColor: 'var(--border-strong)',
            color: 'var(--text-primary)'
          }}
        >
          {menu.selectedText && (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => void copyText(menu.selectedText, 'selection')}
                className="w-full text-left px-2.5 py-1.5 rounded-[6px] cursor-pointer hover:opacity-80"
                style={{ backgroundColor: 'var(--surface-2)' }}
              >
                Copy selected text
              </button>
              {props.api && props.projectId && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void createFromSelection('note')}
                    className="w-full text-left px-2.5 py-1.5 rounded-[6px] cursor-pointer hover:opacity-80"
                  >
                    + Save as Note
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void createFromSelection('task')}
                    className="w-full text-left px-2.5 py-1.5 rounded-[6px] cursor-pointer hover:opacity-80"
                  >
                    + Create Task
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void createFromSelection('sidekick')}
                    className="w-full text-left px-2.5 py-1.5 rounded-[6px] cursor-pointer hover:opacity-80"
                    style={{ color: 'var(--accent)' }}
                  >
                    → Send to DKG Sidekick
                  </button>
                </>
              )}
              <div className="my-1 border-t" style={{ borderColor: 'var(--border)' }} />
            </>
          )}

          {menu.editableEl && (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => void pasteIntoEditable()}
                className="w-full text-left px-2.5 py-1.5 rounded-[6px] cursor-pointer hover:opacity-80"
              >
                Paste
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  menu.editableEl?.select()
                  setMenu(null)
                }}
                className="w-full text-left px-2.5 py-1.5 rounded-[6px] cursor-pointer hover:opacity-80"
              >
                Select all
              </button>
              <div className="my-1 border-t" style={{ borderColor: 'var(--border)' }} />
            </>
          )}

          <button
            type="button"
            role="menuitem"
            onClick={() => void copyText(window.location.href, 'page link')}
            className="w-full text-left px-2.5 py-1.5 rounded-[6px] cursor-pointer hover:opacity-80"
          >
            Copy page link
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenu(null)
              props.onNewPage()
            }}
            className="w-full text-left px-2.5 py-1.5 rounded-[6px] cursor-pointer hover:opacity-80"
          >
            + New Wiki Page
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenu(null)
              props.onOpenSidekickChat()
            }}
            className="w-full text-left px-2.5 py-1.5 rounded-[6px] cursor-pointer hover:opacity-80"
          >
            Open Sidekick Chat
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenu(null)
              props.onOpenPalette()
            }}
            className="w-full text-left px-2.5 py-1.5 rounded-[6px] cursor-pointer hover:opacity-80"
          >
            Command Palette (⌘K)
          </button>
          <div className="px-2.5 pt-1 text-[10px]" style={{ color: 'var(--text-disabled)' }}>
            Tip: Shift + Right-click for browser menu
          </div>
        </div>
      )}

      {toast && (
        <div
          role="status"
          className="fixed bottom-4 right-4 z-50 px-3 py-1.5 rounded-[8px] border text-xs shadow-lg"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--accent)', color: 'var(--text-primary)' }}
        >
          {toast}
        </div>
      )}
    </>
  )
}
