// SPDX-License-Identifier: GPL-3.0-or-later
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '../src/api/client'
import type { SynthesisMode } from '../src/api/types'
import { NotebookView } from '../src/views/NotebookView'

function buildMockNotebookApi(mode: SynthesisMode): ApiClient {
  const provider = mode === 'llm_synthesized' ? 'openai' : null
  const model = mode === 'llm_synthesized' ? 'gpt-4o-mini' : null

  return {
    listNotebooks: vi.fn(async () => ({
      items: [
        {
          id: 'nb-1',
          workspaceId: 'ws-1',
          projectId: 'proj-1',
          moduleId: 'mod-1',
          title: 'Mode Indicator Notebook',
          editorDraft: '',
          createdBy: 'usr-1',
          createdAt: '2026-11-25T00:00:00.000Z',
          updatedAt: '2026-11-25T00:00:00.000Z'
        }
      ]
    })),
    getNotebook: vi.fn(async () => ({
      notebook: {
        id: 'nb-1',
        workspaceId: 'ws-1',
        projectId: 'proj-1',
        moduleId: 'mod-1',
        title: 'Mode Indicator Notebook',
        editorDraft: '',
        createdBy: 'usr-1',
        createdAt: '2026-11-25T00:00:00.000Z',
        updatedAt: '2026-11-25T00:00:00.000Z'
      },
      sources: [
        {
          id: 'src-1',
          notebookId: 'nb-1',
          workspaceId: 'ws-1',
          sourceNodeId: 'page-1',
          sourceType: 'page',
          title: 'Spec Doc',
          dkgUal: null,
          contentHash: 'h1',
          isSelected: true,
          syncStatus: 'indexed' as const,
          syncError: null,
          createdBy: 'usr-1',
          createdAt: '2026-11-25T00:00:00.000Z',
          updatedAt: '2026-11-25T00:00:00.000Z'
        }
      ],
      messages: [],
      notes: [],
      aiStatus: {
        configured: mode === 'llm_synthesized',
        mode,
        provider,
        model
      }
    })),
    askNotebook: vi.fn(async (_nbId: string, question: string) => ({
      userMessage: {
        id: 'm-user',
        notebookId: 'nb-1',
        role: 'user' as const,
        body: question,
        citations: [],
        createdBy: 'usr-1',
        createdAt: '2026-11-25T00:00:00.000Z'
      },
      assistantMessage: {
        id: 'm-assistant',
        notebookId: 'nb-1',
        role: 'assistant' as const,
        body: mode === 'llm_synthesized' ? 'LLM answer [1]' : 'Extractive answer [1]',
        citations: [
          {
            marker: 1,
            sourceId: 'src-1',
            chunkId: 'chk-1',
            headingPath: 'Auth',
            sourceTitle: 'Spec Doc',
            quote: 'Token quote'
          }
        ],
        createdBy: 'usr-1',
        createdAt: '2026-11-25T00:00:01.000Z'
      },
      citations: [
        {
          marker: 1,
          sourceId: 'src-1',
          chunkId: 'chk-1',
          headingPath: 'Auth',
          sourceTitle: 'Spec Doc',
          quote: 'Token quote'
        }
      ],
      mode,
      provider,
      model
    })),
    generateNotebookStudio: vi.fn(async () => ({
      kind: 'briefing' as const,
      title: 'Briefing Doc',
      body: '# Briefing Doc',
      citations: [],
      mode,
      provider,
      model,
      notebookNote: {
        id: 'nb-note-1',
        notebookId: 'nb-1',
        workspaceId: 'ws-1',
        noteNodeId: 'note-1',
        originType: 'studio_briefing',
        title: 'Briefing Doc',
        body: '# Briefing Doc',
        citations: [],
        promotedSourceId: null,
        createdBy: 'usr-1',
        createdAt: '2026-11-25T00:00:02.000Z'
      }
    }))
  } as unknown as ApiClient
}

describe('NotebookView honest mode indicator (#107)', () => {
  afterEach(() => {
    cleanup()
  })

  it('displays LLM synthesized badge on header, chat replies, and studio artifacts when configured', async () => {
    const api = buildMockNotebookApi('llm_synthesized')
    const { container } = render(
      <NotebookView
        api={api}
        workspaceId="ws-1"
        projectId="proj-1"
        moduleId="mod-1"
        sources={[]}
        notes={[]}
        onOpenNode={vi.fn()}
        onCreatedNote={vi.fn(async () => {})}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('LLM synthesized')).toBeInTheDocument()
    })

    fireEvent.change(screen.getByPlaceholderText('Ask across selected sources…'), {
      target: { value: 'Summarize auth' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }))
    await waitFor(() => {
      expect(screen.getByText('LLM answer [1]')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Briefing Doc' }))
    await waitFor(() => {
      expect(screen.getByText('Saved Notes (1)')).toBeInTheDocument()
    })

    const badges = container.querySelectorAll('[data-synthesis-mode="llm_synthesized"]')
    expect(badges.length).toBe(3)
    expect(container.querySelectorAll('[data-synthesis-mode="extractive_fallback"]').length).toBe(0)
  })

  it('displays Extractive fallback badge on header, chat replies, and studio artifacts when fallback runs', async () => {
    const api = buildMockNotebookApi('extractive_fallback')
    const { container } = render(
      <NotebookView
        api={api}
        workspaceId="ws-1"
        projectId="proj-1"
        moduleId="mod-1"
        sources={[]}
        notes={[]}
        onOpenNode={vi.fn()}
        onCreatedNote={vi.fn(async () => {})}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('Extractive fallback')).toBeInTheDocument()
    })

    fireEvent.change(screen.getByPlaceholderText('Ask across selected sources…'), {
      target: { value: 'Summarize auth' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }))
    await waitFor(() => {
      expect(screen.getByText('Extractive answer [1]')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Briefing Doc' }))
    await waitFor(() => {
      expect(screen.getByText('Saved Notes (1)')).toBeInTheDocument()
    })

    const badges = container.querySelectorAll('[data-synthesis-mode="extractive_fallback"]')
    expect(badges.length).toBe(3)
    expect(container.querySelectorAll('[data-synthesis-mode="llm_synthesized"]').length).toBe(0)
  })
})
