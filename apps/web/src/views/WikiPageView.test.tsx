// SPDX-License-Identifier: GPL-3.0-or-later
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ApiClient } from '../api/client'
import type { AnnotationItem, NodeEnvelope } from '../api/types'
import { WikiPageView } from './WikiPageView'

function makeNode(overrides: Partial<NodeEnvelope> = {}): NodeEnvelope {
  return {
    id: 'page-1',
    type: 'page',
    workspaceId: 'ws-1',
    projectId: 'proj-1',
    moduleId: 'mod-1',
    key: 'docs/architecture',
    title: 'System Architecture',
    body: '# Architecture\n\nInitial paragraph.',
    status: 'draft',
    version: 1,
    createdBy: 'usr-1',
    updatedBy: 'usr-1',
    createdAt: '2026-11-25T00:00:00.000Z',
    updatedAt: '2026-11-25T00:00:00.000Z',
    deletedAt: null,
    dkgRef: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    meta: {},
    ...overrides
  }
}

describe('WikiPageView with BlockMarkdownEditor & Inline Annotations (#42)', () => {
  it('supports formatting toolbar, slash commands, [[entity]] autocomplete, and safe React preview', async () => {
    const page = makeNode()
    const note = makeNode({
      id: 'note-1',
      type: 'note',
      key: 'note/auth-rule',
      title: 'Auth Token Rule',
      body: 'Tokens rotate hourly.'
    })

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/tree')) return Response.json({ items: [{ node: page, children: [] }] })
      if (url.includes('/proposals')) return Response.json({ items: [] })
      if (url.endsWith('/backlinks')) return Response.json({ items: [] })
      if (url.endsWith('/annotations')) return Response.json({ items: [] })
      if (url.includes('/api/v1/search?')) return Response.json({ items: [note] })
      return Response.json({ items: [] })
    })
    vi.stubGlobal('fetch', fetchMock)

    const api = new ApiClient('tok_test')
    render(
      <WikiPageView
        api={api}
        workspaceId="ws-1"
        projectId="proj-1"
        moduleId="mod-1"
        principalKind="human"
        selectedNodeKey={page.key}
        pages={[page]}
        allNodes={[page, note]}
        onSelectNodeKey={vi.fn()}
        onOpenNode={vi.fn()}
        onOpenDrawer={vi.fn()}
        onNodeChanged={vi.fn(async () => {})}
        onNewPage={vi.fn()}
      />
    )

    const textarea = (await screen.findByLabelText('Page content')) as HTMLTextAreaElement
    expect(textarea.value).toContain('# Architecture')

    // Formatting toolbar: click Callout button
    fireEvent.click(screen.getByRole('button', { name: 'Callout' }))
    expect(textarea.value).toContain('> [!NOTE]')

    // Slash command: type "/" at start of a line -> opens menu -> select Checklist
    fireEvent.change(textarea, {
      target: { value: '/', selectionStart: 1, selectionEnd: 1 }
    })
    fireEvent.select(textarea, { target: { selectionStart: 1, selectionEnd: 1 } })
    const slashMenu = await screen.findByRole('listbox', { name: 'Slash commands' })
    expect(slashMenu).toBeInTheDocument()
    fireEvent.click(screen.getByRole('option', { name: /Checklist/ }))
    expect(textarea.value).toBe('- [ ] ')

    // [[entity]] live autocomplete popup
    const withWikiTrigger = '- [ ] Check [[auth'
    fireEvent.change(textarea, {
      target: {
        value: withWikiTrigger,
        selectionStart: withWikiTrigger.length,
        selectionEnd: withWikiTrigger.length
      }
    })
    const entityMenu = await screen.findByRole('listbox', { name: 'Workspace entity links' })
    expect(entityMenu).toBeInTheDocument()
    const option = await screen.findByRole('option', { name: /Auth Token Rule/ })
    fireEvent.click(option)
    expect(textarea.value).toBe('- [ ] Check [[note/auth-rule]]')

    // Preview mode renders pure React elements safely (no dangerouslySetInnerHTML)
    const richBody = [
      '# Overview',
      '',
      '- [x] Verify **bold** and *italic* and `code`',
      '',
      '> [!NOTE]',
      '> Safe callout',
      '',
      '[Docs](https://example.com) and [Bad](javascript:alert(1))'
    ].join('\n')
    fireEvent.change(textarea, { target: { value: richBody } })
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))

    const preview = screen.getByTestId('markdown-preview')
    expect(preview.querySelector('h1')?.textContent).toBe('Overview')
    const checkbox = preview.querySelector('input[type="checkbox"]') as HTMLInputElement
    expect(checkbox.checked).toBe(true)
    expect(preview.querySelector('strong')?.textContent).toBe('bold')
    expect(preview.querySelector('em')?.textContent).toBe('italic')
    expect(preview.querySelector('code')?.textContent).toBe('code')
    const links = preview.querySelectorAll('a')
    expect(links).toHaveLength(1)
    expect(links[0]?.getAttribute('href')).toBe('https://example.com')

    // Split mode keeps both textarea and preview mounted
    fireEvent.click(screen.getByRole('button', { name: 'Split' }))
    expect(screen.getByLabelText('Page content')).toBeInTheDocument()
    expect(screen.getByTestId('markdown-preview')).toBeInTheDocument()
  })

  it('creates, filters, and resolves/reopens inline annotations', async () => {
    const page = makeNode()
    let storedAnnotations: AnnotationItem[] = []

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (url.endsWith('/tree')) return Response.json({ items: [{ node: page, children: [] }] })
      if (url.includes('/proposals')) return Response.json({ items: [] })
      if (url.endsWith('/backlinks')) return Response.json({ items: [] })
      if (url.endsWith('/annotations') && method === 'GET') {
        return Response.json({ items: storedAnnotations })
      }
      if (url.endsWith('/annotations') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          body: string
          anchorQuote?: string
          lineStart?: number
          lineEnd?: number
        }
        const created: AnnotationItem = {
          id: 'ann-1',
          type: 'message',
          workspaceId: 'ws-1',
          projectId: 'proj-1',
          moduleId: 'mod-1',
          key: `annotation/${page.id}/ann-1`,
          title: '',
          body: body.body,
          status: 'open',
          version: 1,
          createdBy: 'usr-1',
          updatedBy: 'usr-1',
          createdAt: '2026-11-25T00:00:00.000Z',
          updatedAt: '2026-11-25T00:00:00.000Z',
          deletedAt: null,
          dkgRef: null,
          leaseOwner: null,
          leaseExpiresAt: null,
          meta: {
            threadNodeId: page.id,
            kind: 'annotation',
            anchorQuote: body.anchorQuote ?? null,
            lineStart: body.lineStart ?? null,
            lineEnd: body.lineEnd ?? null,
            resolved: false
          }
        }
        storedAnnotations = [created]
        return Response.json(created, { status: 201 })
      }
      if (url.endsWith('/annotations/ann-1') && method === 'PATCH') {
        const patch = JSON.parse(String(init?.body)) as { resolved?: boolean }
        const existing = storedAnnotations[0]!
        const updated: AnnotationItem = {
          ...existing,
          version: existing.version + 1,
          status: patch.resolved ? 'resolved' : 'open',
          meta: { ...existing.meta, resolved: Boolean(patch.resolved) }
        }
        storedAnnotations = [updated]
        return Response.json(updated)
      }
      return Response.json({ items: [] })
    })
    vi.stubGlobal('fetch', fetchMock)

    const api = new ApiClient('tok_test')
    render(
      <WikiPageView
        api={api}
        workspaceId="ws-1"
        projectId="proj-1"
        moduleId="mod-1"
        principalKind="human"
        selectedNodeKey={page.key}
        pages={[page]}
        onSelectNodeKey={vi.fn()}
        onOpenNode={vi.fn()}
        onOpenDrawer={vi.fn()}
        onNodeChanged={vi.fn(async () => {})}
        onNewPage={vi.fn()}
      />
    )

    fireEvent.change(await screen.findByLabelText('Anchor quote'), {
      target: { value: 'Initial paragraph.' }
    })
    fireEvent.change(screen.getByLabelText('Line start'), { target: { value: '3' } })
    fireEvent.change(screen.getByLabelText('Line end'), { target: { value: '4' } })
    fireEvent.change(screen.getByLabelText('Annotation comment'), {
      target: { value: 'Expand on deployment constraints' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Add annotation' }))

    await waitFor(() => {
      expect(screen.getByText('Expand on deployment constraints')).toBeInTheDocument()
      expect(screen.getByText('“Initial paragraph.”')).toBeInTheDocument()
      expect(screen.getByText('L3–L4')).toBeInTheDocument()
    })

    // Resolve annotation
    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Reopen' })).toBeInTheDocument()
    })

    // Filter Open -> hides resolved annotation
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    expect(screen.queryByText('Expand on deployment constraints')).not.toBeInTheDocument()

    // Filter Resolved -> shows it again
    fireEvent.click(screen.getByRole('button', { name: 'Resolved' }))
    expect(screen.getByText('Expand on deployment constraints')).toBeInTheDocument()
  })
})
