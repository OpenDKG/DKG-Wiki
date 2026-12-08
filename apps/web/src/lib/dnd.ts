// SPDX-License-Identifier: GPL-3.0-or-later
import type { DragEvent } from 'react'

export const OPENDKG_DND_MIME = 'application/x-opendkg-item'

export interface DragItemPayload {
  sourceKind: 'note' | 'group_message' | 'handoff' | 'document' | 'task' | 'workflow_result' | 'draft'
  id?: string
  title: string
  body: string
  tags?: string[]
  docCategory?: 'plans' | 'handoffs' | 'research' | 'general'
}

export function setOpenDkgDragData(ev: DragEvent, payload: DragItemPayload): void {
  try {
    ev.dataTransfer.setData(OPENDKG_DND_MIME, JSON.stringify(payload))
    ev.dataTransfer.setData('text/plain', `${payload.title}\n\n${payload.body}`.trim())
    ev.dataTransfer.effectAllowed = 'copyMove'
  } catch {
    // ignore in restricted environments
  }
}

export function hasOpenDkgDragData(ev: DragEvent): boolean {
  const types = Array.from(ev.dataTransfer.types ?? [])
  return types.includes(OPENDKG_DND_MIME) || types.includes('text/plain')
}

export function readOpenDkgDragData(ev: DragEvent): DragItemPayload | null {
  try {
    const raw = ev.dataTransfer.getData(OPENDKG_DND_MIME)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<DragItemPayload>
      if (typeof parsed.title === 'string' || typeof parsed.body === 'string') {
        return {
          sourceKind: parsed.sourceKind ?? 'draft',
          id: parsed.id,
          title: (parsed.title ?? '').trim() || (parsed.body ?? '').trim().slice(0, 72) || 'Untitled Draft',
          body: (parsed.body ?? '').trim(),
          tags: Array.isArray(parsed.tags) ? parsed.tags : undefined,
          docCategory: parsed.docCategory
        }
      }
    }
    const plain = ev.dataTransfer.getData('text/plain')?.trim()
    if (plain) {
      return {
        sourceKind: 'draft',
        title: plain.split('\n')[0]!.slice(0, 72),
        body: plain
      }
    }
  } catch {
    // ignore malformed drag payload
  }
  return null
}

export function slugifyKey(text: string, fallback = 'item'): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 42)
  return `${slug || fallback}-${Date.now().toString(36).slice(-4)}`
}
