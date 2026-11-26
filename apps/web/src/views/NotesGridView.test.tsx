// SPDX-License-Identifier: GPL-3.0-or-later
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ApiClient } from '../api/client'
import type { EnrichedNoteItem } from '../api/types'
import { NotesGridView } from './NotesGridView'

function makeNote(overrides: Partial<EnrichedNoteItem> = {}): EnrichedNoteItem {
  return {
    id: 'note-1',
    type: 'note',
    workspaceId: 'ws-1',
    projectId: 'proj-1',
    moduleId: 'mod-1',
    key: 'note/one',
    title: 'Note One',
    body: 'First body',
    status: 'active',
    version: 1,
    createdBy: 'usr-1',
    updatedBy: 'usr-1',
    createdAt: '2026-11-25T00:00:00.000Z',
    updatedAt: '2026-11-25T00:00:00.000Z',
    deletedAt: null,
    dkgRef: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    meta: { tags: ['core'], pinned: false },
    pinKey: null,
    colorToken: null,
    verificationStatus: 'indexed',
    sourceType: 'manual',
    lastCitedAt: null,
    structuredMeta: {
      tldr: 'Concise note summary',
      key_facts: ['Fact A'],
      action_items: [{ text: 'Verify flow', done: false, assignee: 'alice' }],
      auto_tags: ['auto']
    },
    ...overrides
  }
}

describe('NotesGridView (#42)', () => {
  it('renders Pinned and Others sections, supports fractional pin reordering, and sends Tier 4 filters + relevance query', async () => {
    const pinned1 = makeNote({
      id: 'pin-1',
      title: 'Pinned Alpha',
      pinKey: 'a0',
      meta: { tags: ['alpha'], pinned: true }
    })
    const pinned2 = makeNote({
      id: 'pin-2',
      title: 'Pinned Beta',
      pinKey: 'a2',
      meta: { tags: ['beta'], pinned: true }
    })
    const other1 = makeNote({
      id: 'other-1',
      title: 'Unpinned Note',
      sourceType: 'notebook',
      verificationStatus: 'dkg_verified',
      meta: { tags: ['gamma'], pinned: false }
    })

    const calls: { url: string; body: unknown }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const body = init?.body ? JSON.parse(String(init.body)) : null
        calls.push({ url, body })
        if (url.includes('/api/v1/notes?')) {
          return Response.json({ items: [pinned1, pinned2, other1] })
        }
        if (url.endsWith('/pin')) {
          return Response.json(pinned2)
        }
        return Response.json({})
      })
    )

    const api = new ApiClient('tok_test')
    render(
      <NotesGridView
        api={api}
        workspaceId="ws-1"
        projectId="proj-1"
        moduleId={null}
        captureRequested={0}
        onOpenDrawer={vi.fn()}
        onNotesChanged={vi.fn(async () => {})}
      />
    )

    await waitFor(() => {
      expect(screen.getByLabelText('Pinned notes')).toBeInTheDocument()
      expect(screen.getByLabelText('Other notes')).toBeInTheDocument()
    })
    expect(screen.getByText('Pinned Alpha')).toBeInTheDocument()
    expect(screen.getByText('Pinned Beta')).toBeInTheDocument()
    expect(screen.getByText('Unpinned Note')).toBeInTheDocument()
    expect(screen.getAllByText('Fact A').length).toBeGreaterThanOrEqual(1)

    // Move "Pinned Beta" earlier via fractional order button -> calls pin with beforeOrder/afterOrder
    fireEvent.click(screen.getByRole('button', { name: 'Move Pinned Beta earlier' }))
    await waitFor(() => {
      const pinCall = calls.find((c) => c.url.endsWith('/api/v1/notes/pin-2/pin'))
      expect(pinCall?.body).toEqual({ pinned: true, beforeOrder: null, afterOrder: 'a0' })
    })

    // Also test HTML5 drag-and-drop moving Pinned Alpha after Pinned Beta
    const card1 = screen.getByText('Pinned Alpha').closest('article')!
    const card2 = screen.getByText('Pinned Beta').closest('article')!
    const transfer = { data: {} as Record<string, string>, setData(k: string, v: string) { this.data[k] = v }, getData(k: string) { return this.data[k] ?? '' } }
    fireEvent.dragStart(card1, { dataTransfer: transfer })
    fireEvent.dragOver(card2, { dataTransfer: transfer })
    fireEvent.drop(card2, { dataTransfer: transfer })
    await waitFor(() => {
      const dropPinCall = calls.find((c) => c.url.endsWith('/api/v1/notes/pin-1/pin'))
      expect(dropPinCall?.body).toEqual({ pinned: true, beforeOrder: 'a2', afterOrder: null })
    })

    // Tier 4 facets: sourceType + verificationStatus + search query
    fireEvent.change(screen.getByLabelText('Filter by source'), { target: { value: 'notebook' } })
    fireEvent.change(screen.getByLabelText('Filter by verification'), { target: { value: 'dkg_verified' } })
    fireEvent.change(screen.getByLabelText('Search notes'), { target: { value: 'replication' } })

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.url.includes('sourceType=notebook') &&
            c.url.includes('verificationStatus=dkg_verified') &&
            c.url.includes('sort=relevance') &&
            c.url.includes('q=replication')
        )
      ).toBe(true)
    })
  })
})
