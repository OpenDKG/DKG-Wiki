// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef } from 'react'

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return target.isContentEditable
}

export interface ShortcutHandlers {
  onCommandPalette: () => void
  onGoModule: () => void
  onGoInbox: () => void
  onGoLedger: () => void
  onCaptureNote: () => void
  onNewPage: () => void
  onHistoryBack: () => void
  onHistoryForward: () => void
  onToggleHelp: () => void
}

export function useKeyboardShortcuts(handlers: ShortcutHandlers): void {
  const gPressedAt = useRef<number>(0)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        handlers.onCommandPalette()
        return
      }

      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (isEditableTarget(event.target)) return

      const now = Date.now()
      const key = event.key.toLowerCase()

      if (gPressedAt.current > 0 && now - gPressedAt.current < 900) {
        gPressedAt.current = 0
        if (key === 'm') {
          event.preventDefault()
          handlers.onGoModule()
          return
        }
        if (key === 'i') {
          event.preventDefault()
          handlers.onGoInbox()
          return
        }
        if (key === 'l') {
          event.preventDefault()
          handlers.onGoLedger()
          return
        }
      }

      if (key === 'g') {
        gPressedAt.current = now
        return
      }
      gPressedAt.current = 0

      if (key === 'c') {
        event.preventDefault()
        handlers.onCaptureNote()
      } else if (key === 'n') {
        event.preventDefault()
        handlers.onNewPage()
      } else if (event.key === '[') {
        event.preventDefault()
        handlers.onHistoryBack()
      } else if (event.key === ']') {
        event.preventDefault()
        handlers.onHistoryForward()
      } else if (event.key === '?') {
        event.preventDefault()
        handlers.onToggleHelp()
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [handlers])
}
