import { useMemo, useState, type FormEvent } from 'react'
import { formatErrorSentence, type ApiClient } from '../api/client'
import type { NodeEnvelope } from '../api/types'

interface NotebookViewProps {
  api: ApiClient
  workspaceId: string
  projectId: string
  moduleId: string | null
  notebookId?: string
  sources: NodeEnvelope[]
  notes: NodeEnvelope[]
  onOpenNode: (node: NodeEnvelope) => void
  onCreatedNote: () => Promise<void>
}

interface ChatEntry {
  id: string
  role: 'user' | 'assistant'
  text: string
  citations: { marker: number; source: NodeEnvelope; quote: string }[]
}

export function NotebookView(props: NotebookViewProps) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(
    () => new Set(props.sources.slice(0, 3).map((item) => item.id))
  )
  const [centerTab, setCenterTab] = useState<'chat' | 'editor'>('chat')
  const [prompt, setPrompt] = useState('')
  const [chatHistory, setChatHistory] = useState<ChatEntry[]>([])
  const [editorDraft, setEditorDraft] = useState('')
  const [highlightedSourceId, setHighlightedSourceId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const selectedSources = useMemo(
    () => props.sources.filter((item) => selectedIds.has(item.id)),
    [props.sources, selectedIds]
  )

  const toggleSource = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const askGrounded = (event: FormEvent) => {
    event.preventDefault()
    if (!prompt.trim()) return
    const question = prompt.trim()
    setPrompt('')

    const citations = selectedSources.map((source, idx) => ({
      marker: idx + 1,
      source,
      quote: (source.body || source.title || source.key).slice(0, 140)
    }))

    const answer =
      citations.length === 0
        ? 'No sources are selected. Toggle at least one source in the left drawer to ground an answer.'
        : `Based on ${citations.length} selected source(s) (${citations
            .map((c) => `[${c.marker}] ${c.source.title || c.source.key}`)
            .join(', ')}): ${citations.map((c) => `[${c.marker}] ${c.quote}`).join(' ')}`

    setChatHistory((prev) => [
      ...prev,
      { id: `u-${Date.now()}`, role: 'user', text: question, citations: [] },
      { id: `a-${Date.now() + 1}`, role: 'assistant', text: answer, citations }
    ])
  }

  const pinToNote = async (title: string, body: string, originType: string) => {
    setBusy(true)
    setError(null)
    try {
      await props.api.createNode({
        type: 'note',
        workspaceId: props.workspaceId,
        projectId: props.projectId,
        moduleId: props.moduleId,
        key: `note/studio-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        title,
        body,
        status: 'active',
        meta: { originType, sourceIds: selectedSources.map((s) => s.id), tags: ['notebook'] }
      })
      await props.onCreatedNote()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const generateStudioCard = async (kind: 'Briefing Doc' | 'Architecture Spec' | 'Timeline' | 'Mind Map') => {
    const summaryLines = selectedSources.map(
      (src, idx) => `- [${idx + 1}] ${src.title || src.key}: ${(src.body || '').slice(0, 100)}`
    )
    const body =
      summaryLines.length > 0
        ? `${kind} synthesized from selected sources:\n\n${summaryLines.join('\n')}`
        : `${kind} placeholder — select sources in the notebook drawer first.`
    await pinToNote(`${kind}`, body, `studio_${kind.toLowerCase().replace(/\s+/g, '_')}`)
  }

  return (
    <section className="max-w-[1280px] mx-auto p-4 grid grid-cols-1 lg:grid-cols-[260px_1fr_280px] gap-4 h-full">
      {/* Left: SourcesDrawer */}
      <div
        className="rounded-[10px] border p-3 space-y-3 overflow-y-auto"
        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
            Sources ({selectedSources.length}/{props.sources.length})
          </h2>
        </div>
        {props.sources.length === 0 ? (
          <p className="text-xs" style={{ color: 'var(--text-disabled)' }}>
            Create pages or notes first to include them as notebook sources.
          </p>
        ) : (
          <ul className="space-y-1.5">
            {props.sources.map((src) => {
              const checked = selectedIds.has(src.id)
              const highlighted = highlightedSourceId === src.id
              return (
                <li
                  key={src.id}
                  className="rounded-[6px] border p-2 text-xs space-y-1"
                  style={{
                    backgroundColor: highlighted ? 'var(--surface-2)' : 'transparent',
                    borderColor: highlighted ? 'var(--accent)' : 'var(--border)'
                  }}
                >
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleSource(src.id)}
                      className="mt-0.5"
                    />
                    <span className="min-w-0">
                      <span className="block font-medium truncate">{src.title || src.key}</span>
                      <span style={{ color: 'var(--text-disabled)' }}>{src.type}</span>
                    </span>
                  </label>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {/* Center: SynthesisCanvas */}
      <div
        className="rounded-[10px] border flex flex-col overflow-hidden"
        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
      >
        <div className="px-4 py-2.5 border-b flex items-center justify-between" style={{ borderColor: 'var(--border)' }}>
          <span className="text-sm font-semibold">
            Notebook {props.notebookId ? `· ${props.notebookId}` : ''}
          </span>
          <div className="flex gap-1" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={centerTab === 'chat'}
              onClick={() => setCenterTab('chat')}
              className="px-2.5 py-1 rounded-[6px] text-xs cursor-pointer"
              style={{
                backgroundColor: centerTab === 'chat' ? 'var(--surface-2)' : 'transparent',
                color: centerTab === 'chat' ? 'var(--text-primary)' : 'var(--text-secondary)'
              }}
            >
              Grounded chat
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={centerTab === 'editor'}
              onClick={() => setCenterTab('editor')}
              className="px-2.5 py-1 rounded-[6px] text-xs cursor-pointer"
              style={{
                backgroundColor: centerTab === 'editor' ? 'var(--surface-2)' : 'transparent',
                color: centerTab === 'editor' ? 'var(--text-primary)' : 'var(--text-secondary)'
              }}
            >
              Editor
            </button>
          </div>
        </div>

        {centerTab === 'chat' ? (
          <div className="flex-1 flex flex-col justify-between p-4 gap-3 overflow-y-auto">
            <div className="space-y-3">
              {chatHistory.length === 0 ? (
                <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                  Ask a question grounded only in the checked sources on the left.
                </p>
              ) : (
                chatHistory.map((entry) => (
                  <div
                    key={entry.id}
                    className="rounded-[10px] border p-3 text-xs space-y-2"
                    style={{
                      backgroundColor: entry.role === 'user' ? 'var(--surface-2)' : 'var(--bg)',
                      borderColor: 'var(--border)'
                    }}
                  >
                    <p className="whitespace-pre-wrap">{entry.text}</p>
                    {entry.citations.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 items-center pt-1">
                        {entry.citations.map((cit) => (
                          <button
                            key={cit.marker}
                            type="button"
                            onClick={() => setHighlightedSourceId(cit.source.id)}
                            title={cit.quote}
                            className="px-1.5 py-0.5 rounded border text-[11px] font-mono cursor-pointer"
                            style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }}
                          >
                            [{cit.marker}] {cit.source.title || cit.source.key}
                          </button>
                        ))}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void pinToNote('Pinned notebook answer', entry.text, 'ai_pinned')}
                          className="ml-auto text-[11px] px-2 py-0.5 rounded border cursor-pointer"
                          style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                        >
                          Pin to Note
                        </button>
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>

            <form onSubmit={askGrounded} className="flex gap-2">
              <input
                type="text"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Ask across selected sources…"
                className="flex-1 rounded-[6px] border px-3 py-2 text-xs"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
              <button
                type="submit"
                className="px-3 py-2 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                Ask
              </button>
            </form>
          </div>
        ) : (
          <div className="flex-1 p-4 flex flex-col gap-3">
            <textarea
              value={editorDraft}
              onChange={(e) => setEditorDraft(e.target.value)}
              aria-label="Notebook draft editor"
              placeholder="Synthesize findings here — switching tabs preserves this draft."
              className="flex-1 w-full rounded-[6px] border p-3 text-sm font-mono resize-none"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
            <div className="flex justify-end">
              <button
                type="button"
                disabled={busy || !editorDraft.trim()}
                onClick={() => void pinToNote('Notebook synthesis', editorDraft, 'editor_draft')}
                className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                Save draft to Notes
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Right: StudioNotesRail */}
      <div
        className="rounded-[10px] border p-3 space-y-4 overflow-y-auto"
        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
      >
        <div className="space-y-2">
          <h2 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
            Studio Generators
          </h2>
          {error && (
            <div role="alert" className="text-xs" style={{ color: 'var(--danger)' }}>
              {error}
            </div>
          )}
          <div className="grid grid-cols-2 gap-1.5">
            {(['Briefing Doc', 'Architecture Spec', 'Timeline', 'Mind Map'] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                disabled={busy}
                onClick={() => void generateStudioCard(kind)}
                className="px-2 py-2 rounded-[6px] border text-xs text-left cursor-pointer"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
              >
                {kind}
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-2 pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
          <h3 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
            Saved Notes ({props.notes.length})
          </h3>
          {props.notes.slice(0, 6).map((note) => (
            <div
              key={note.id}
              className="rounded-[6px] border p-2 text-xs space-y-1"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
            >
              <div className="font-medium truncate">{note.title || note.key}</div>
              <button
                type="button"
                onClick={() => {
                  setSelectedIds((prev) => new Set([...prev, note.id]))
                }}
                className="text-[11px] cursor-pointer"
                style={{ color: 'var(--accent)' }}
              >
                Promote to selected sources
              </button>
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}
