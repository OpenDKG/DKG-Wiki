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

describe('WikiPageView with TipTap BlockMarkdownEditor & Inline Annotations (#42, #108)', () => {
  it('mounts TipTap visual block editor by default, supports block formatting, reordering, inline annotation highlights, and Edit/Split/Preview modes', async () => {
    const page = makeNode()
    const note = makeNode({
      id: 'note-1',
      type: 'note',
      key: 'note/auth-rule',
      title: 'Auth Token Rule',
      body: 'Tokens rotate hourly.'
    })
    const initialAnnotation: AnnotationItem = {
      id: 'ann-hl-1',
      type: 'message',
      workspaceId: 'ws-1',
      projectId: 'proj-1',
      moduleId: 'mod-1',
      key: `annotation/${page.id}/ann-hl-1`,
      title: '',
      body: 'Clarify scaling assumptions',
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
        anchorQuote: 'Initial paragraph.',
        lineStart: 3,
        lineEnd: 3,
        resolved: false
      }
    }

    let updatedBody: string | null = null

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (url.endsWith('/tree')) return Response.json({ items: [{ node: page, children: [] }] })
      if (url.includes('/proposals')) return Response.json({ items: [] })
      if (url.endsWith('/backlinks')) return Response.json({ items: [] })
      if (url.endsWith('/annotations')) return Response.json({ items: [initialAnnotation] })
      if (url.includes('/api/v1/search?')) return Response.json({ items: [note] })
      if (url.includes(`/api/v1/nodes/${page.id}`) && method === 'PATCH') {
        const parsed = JSON.parse(String(init?.body)) as { body?: string }
        updatedBody = parsed.body ?? null
        return Response.json({ ...page, body: updatedBody ?? page.body, version: page.version + 1 })
      }
      return Response.json({ items: [] })
    })
    vi.stubGlobal('fetch', fetchMock)

    const api = new ApiClient('tok_test')
    const { container } = render(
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

    // Default Blocks mode mounts TipTap ProseMirror visual editor with heading + paragraph + inline annotation highlight mark
    const tiptap = await screen.findByTestId('tiptap-editor-content')
    expect(tiptap.querySelector('h1')?.textContent).toBe('Architecture')
    await waitFor(() => {
      const mark = tiptap.querySelector('mark[data-annotation-id="ann-hl-1"]')
      expect(mark).toBeTruthy()
      expect(mark?.getAttribute('data-annotation-status')).toBe('open')
      expect(mark?.textContent).toBe('Initial paragraph.')
    })

    // Reorder first block down in TipTap Blocks mode and verify saved Markdown swaps blocks cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Move block down' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      expect(updatedBody).not.toBeNull()
    })
    const firstParagraphPos = updatedBody!.indexOf('Initial paragraph.')
    const headingPos = updatedBody!.indexOf('# Architecture')
    expect(firstParagraphPos).toBeGreaterThanOrEqual(0)
    expect(headingPos).toBeGreaterThan(firstParagraphPos)

    // Insert a Table block directly via toolbar in Blocks mode
    fireEvent.click(screen.getByRole('button', { name: 'Table' }))
    await waitFor(() => {
      expect(tiptap.querySelector('table')).toBeTruthy()
    })

    // Switch to Edit (raw Markdown) mode for slash commands and [[entity]] autocomplete
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const textarea = (await screen.findByLabelText('Page content')) as HTMLTextAreaElement

    // Slash command: type "/" -> opens menu -> select Checklist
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

    // Switch back to Blocks mode and ensure Markdown -> TipTap sync preserved the rich content
    fireEvent.click(screen.getByRole('button', { name: 'Blocks' }))
    await waitFor(() => {
      const ed = screen.getByTestId('tiptap-editor-content')
      expect(ed.querySelector('h1')?.textContent).toBe('Overview')
      expect(ed.querySelector('ul[data-type="taskList"]')).toBeTruthy()
    })

    // Split mode keeps both textarea and preview mounted
    fireEvent.click(screen.getByRole('button', { name: 'Split' }))
    expect(screen.getByLabelText('Page content')).toBeInTheDocument()
    expect(screen.getByTestId('markdown-preview')).toBeInTheDocument()
    expect(container).toBeTruthy()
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
      const editorMark = screen.getByTestId('tiptap-editor-content').querySelector('mark[data-annotation-id="ann-1"]')
      expect(editorMark).toBeTruthy()
    })

    // Resolve annotation -> decoration updates to resolved
    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Reopen' })).toBeInTheDocument()
      const editorMark = screen.getByTestId('tiptap-editor-content').querySelector('mark[data-annotation-id="ann-1"]')
      expect(editorMark?.getAttribute('data-annotation-status')).toBe('resolved')
    })

    // Filter Open -> hides resolved annotation
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    expect(screen.queryByText('Expand on deployment constraints')).not.toBeInTheDocument()

    // Filter Resolved -> shows it again
    fireEvent.click(screen.getByRole('button', { name: 'Resolved' }))
    expect(screen.getByText('Expand on deployment constraints')).toBeInTheDocument()
  })

  it('supports slash block menu and [[entity]] autocomplete directly inside TipTap Blocks mode (#108)', async () => {
    const page = makeNode({ body: '' })
    const note = makeNode({
      id: 'note-tip-1',
      type: 'note',
      key: 'note/consensus-spec',
      title: 'Consensus Spec',
      body: 'Leaderless replication.'
    })

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/tree')) return Response.json({ items: [{ node: page, children: [] }] })
      if (url.includes('/proposals') || url.endsWith('/backlinks') || url.endsWith('/annotations')) {
        return Response.json({ items: [] })
      }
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

    const tiptap = await screen.findByTestId('tiptap-editor-content')
    // Type "/" inside Blocks mode -> slash menu appears -> insert Heading block
    fireEvent.input(tiptap, { target: { textContent: '/' } })
    const pSlash = tiptap.querySelector('p')
    if (pSlash) {
      pSlash.textContent = '/'
      const sel = window.getSelection()
      const range = document.createRange()
      range.setStart(pSlash.firstChild!, 1)
      range.collapse(true)
      sel?.removeAllRanges()
      sel?.addRange(range)
      fireEvent(document, new Event('selectionchange'))
    }

    await waitFor(() => {
      expect(screen.getByRole('listbox', { name: 'Slash commands' })).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('option', { name: /Insert Heading/ }))
    await waitFor(() => {
      expect(tiptap.querySelector('h2')).toBeTruthy()
    })

    // Type "[[con" inside Blocks mode -> entity autocomplete appears -> select [[note/consensus-spec]]
    const block = tiptap.querySelector('h2') ?? tiptap.querySelector('p')
    if (block) {
      block.textContent = 'See [[con'
      const sel = window.getSelection()
      const range = document.createRange()
      range.setStart(block.firstChild!, 'See [[con'.length)
      range.collapse(true)
      sel?.removeAllRanges()
      sel?.addRange(range)
      fireEvent(document, new Event('selectionchange'))
    }

    await waitFor(() => {
      expect(screen.getByRole('listbox', { name: 'Workspace entity links' })).toBeInTheDocument()
    })
    fireEvent.click(await screen.findByRole('option', { name: /Consensus Spec/ }))
    await waitFor(() => {
      expect(tiptap.textContent).toContain('[[note/consensus-spec]]')
    })
  })
})
