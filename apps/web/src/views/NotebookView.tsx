// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { formatErrorSentence, type ApiClient } from '../api/client'
import { AiEgressBanner } from '../components/AiEgressBanner'
import type {
  AiEndpointClass,
  LlmEgressPolicy,
  NodeEnvelope,
  NotebookAiStatus,
  NotebookChunkRow,
  NotebookCitation,
  NotebookMessageRow,
  NotebookNoteRow,
  NotebookRow,
  NotebookSourceRow,
  StudioArtifactKind,
  SynthesisMode
} from '../api/types'

interface NotebookViewProps {
  api: ApiClient
  workspaceId: string
  projectId: string
  moduleId: string | null
  notebookId?: string
  sources: NodeEnvelope[]
  notes: NodeEnvelope[]
  onOpenNode: (node: NodeEnvelope) => void
  onExploreGraph?: (notebookId: string) => void
  onCreatedNote: () => Promise<void>
}

const STUDIO_BUTTONS: readonly { kind: StudioArtifactKind; label: string }[] = [
  { kind: 'briefing', label: 'Briefing Doc' },
  { kind: 'architecture', label: 'Architecture Spec' },
  { kind: 'timeline', label: 'Timeline' },
  { kind: 'mindmap', label: 'Mind Map' }
]

const SYNC_LABELS: Record<NotebookSourceRow['syncStatus'], string> = {
  indexed: 'Ready',
  pending: 'Indexing',
  error: 'Error'
}

interface ModeBadgeInfo {
  mode: SynthesisMode
  provider?: string | null
  model?: string | null
  endpointClass?: AiEndpointClass
  egressPolicy?: LlmEgressPolicy
}

function SynthesisModeBadge({ info }: { info: ModeBadgeInfo }) {
  const isLlm = info.mode === 'llm_synthesized'
  const detail = info.provider
    ? `${info.provider}${info.model ? ` (${info.model})` : ''}`
    : isLlm
      ? 'Configured LLM provider'
      : 'Local deterministic extractive synthesis'
  return (
    <span
      data-synthesis-mode={info.mode}
      data-endpoint-class={info.endpointClass}
      data-egress-policy={info.egressPolicy}
      title={detail}
      className="inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-mono"
      style={{
        borderColor: isLlm ? 'var(--accent)' : 'var(--border)',
        color: isLlm ? 'var(--accent)' : 'var(--text-secondary)',
        backgroundColor: 'var(--surface-2)'
      }}
    >
      {isLlm ? 'LLM synthesized' : 'Extractive fallback'}
    </span>
  )
}

export function NotebookView(props: NotebookViewProps) {
  const [notebooks, setNotebooks] = useState<NotebookRow[]>([])
  const [activeNotebook, setActiveNotebook] = useState<NotebookRow | null>(null)
  const [sources, setSources] = useState<NotebookSourceRow[]>([])
  const [messages, setMessages] = useState<NotebookMessageRow[]>([])
  const [notebookNotes, setNotebookNotes] = useState<NotebookNoteRow[]>([])
  const [aiStatus, setAiStatus] = useState<NotebookAiStatus | null>(null)
  const [messageModes, setMessageModes] = useState<Record<string, ModeBadgeInfo>>({})
  const [noteModes, setNoteModes] = useState<Record<string, ModeBadgeInfo>>({})

  const [centerTab, setCenterTab] = useState<'chat' | 'editor'>('chat')
  const [prompt, setPrompt] = useState('')
  const [editorDraft, setEditorDraft] = useState('')
  const [highlightedSourceId, setHighlightedSourceId] = useState<string | null>(null)
  const [inspectedChunk, setInspectedChunk] = useState<NotebookChunkRow | null>(null)

  const [addSourceOpen, setAddSourceOpen] = useState(false)
  const [customTitle, setCustomTitle] = useState('')
  const [customContent, setCustomContent] = useState('')
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const hydrateNotebook = useCallback(
    async (id: string) => {
      const detail = await props.api.getNotebook(id)
      setActiveNotebook(detail.notebook)
      setSources(detail.sources)
      setMessages(detail.messages)
      setNotebookNotes(detail.notes)
      setAiStatus(detail.aiStatus ?? null)
      setEditorDraft(detail.notebook.editorDraft)
      setInspectedChunk(null)
    },
    [props.api]
  )

  useEffect(() => {
    if (!props.workspaceId) return
    let cancelled = false
    setLoading(true)
    setError(null)

    void (async () => {
      try {
        const listed = await props.api.listNotebooks(props.workspaceId, props.moduleId)
        if (cancelled) return

        let targetId =
          props.notebookId && listed.items.some((nb) => nb.id === props.notebookId)
            ? props.notebookId
            : props.notebookId ?? listed.items[0]?.id

        let list = listed.items
        if (!targetId && props.projectId) {
          const created = await props.api.createNotebook({
            workspaceId: props.workspaceId,
            projectId: props.projectId,
            moduleId: props.moduleId,
            title: 'Workspace Notebook'
          })
          if (cancelled) return
          list = [created, ...list]
          targetId = created.id
        }

        setNotebooks(list)
        if (targetId) {
          await hydrateNotebook(targetId)
        }
      } catch (err) {
        if (!cancelled) setError(formatErrorSentence(err))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [props.api, props.workspaceId, props.projectId, props.moduleId, props.notebookId, hydrateNotebook])

  useEffect(() => {
    return () => {
      if (draftTimerRef.current) clearTimeout(draftTimerRef.current)
    }
  }, [])

  const selectedSources = useMemo(() => sources.filter((item) => item.isSelected), [sources])

  const attachedNodeIds = useMemo(
    () => new Set(sources.map((src) => src.sourceNodeId).filter((id): id is string => Boolean(id))),
    [sources]
  )

  const availableWorkspaceNodes = useMemo(
    () => props.sources.filter((node) => !attachedNodeIds.has(node.id)),
    [props.sources, attachedNodeIds]
  )

  const createNewNotebook = async () => {
    if (!props.workspaceId || !props.projectId) return
    setBusy(true)
    setError(null)
    try {
      const created = await props.api.createNotebook({
        workspaceId: props.workspaceId,
        projectId: props.projectId,
        moduleId: props.moduleId,
        title: `Notebook ${notebooks.length + 1}`
      })
      setNotebooks((prev) => [created, ...prev])
      await hydrateNotebook(created.id)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const toggleSource = async (src: NotebookSourceRow) => {
    if (!activeNotebook) return
    const nextSelected = !src.isSelected
    setSources((prev) => prev.map((item) => (item.id === src.id ? { ...item, isSelected: nextSelected } : item)))
    setError(null)
    try {
      const updated = await props.api.toggleNotebookSource(activeNotebook.id, src.id, nextSelected)
      setSources((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
    } catch (err) {
      setSources((prev) => prev.map((item) => (item.id === src.id ? src : item)))
      setError(formatErrorSentence(err))
    }
  }

  const removeSource = async (sourceId: string) => {
    if (!activeNotebook) return
    setBusy(true)
    setError(null)
    try {
      await props.api.deleteNotebookSource(activeNotebook.id, sourceId)
      setSources((prev) => prev.filter((item) => item.id !== sourceId))
      if (highlightedSourceId === sourceId) setHighlightedSourceId(null)
      if (inspectedChunk?.sourceId === sourceId) setInspectedChunk(null)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const attachNodeSource = async (nodeId: string) => {
    if (!activeNotebook) return
    setBusy(true)
    setError(null)
    try {
      const res = await props.api.addNotebookSource(activeNotebook.id, { sourceNodeId: nodeId })
      setSources((prev) => [...prev, res.source])
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const addCustomSource = async (event: FormEvent) => {
    event.preventDefault()
    if (!activeNotebook || !customTitle.trim() || !customContent.trim()) return
    setBusy(true)
    setError(null)
    try {
      const res = await props.api.addNotebookSource(activeNotebook.id, {
        title: customTitle.trim(),
        rawContent: customContent.trim(),
        sourceType: 'markdown'
      })
      setSources((prev) => [...prev, res.source])
      setCustomTitle('')
      setCustomContent('')
      setAddSourceOpen(false)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const changeEgressPolicy = async (policy: LlmEgressPolicy, consent: boolean) => {
    if (!activeNotebook) return
    setBusy(true)
    setError(null)
    try {
      await props.api.setAiEgressPolicy({
        workspaceId: props.workspaceId,
        llmEgressPolicy: policy,
        consent
      })
      await hydrateNotebook(activeNotebook.id)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const askGrounded = async (event: FormEvent) => {
    event.preventDefault()
    if (!prompt.trim() || !activeNotebook) return
    const question = prompt.trim()
    setPrompt('')
    setBusy(true)
    setError(null)
    try {
      const res = await props.api.askNotebook(activeNotebook.id, question)
      const resolvedMode: SynthesisMode = res.mode ?? aiStatus?.mode ?? 'extractive_fallback'
      setMessageModes((prev) => ({
        ...prev,
        [res.assistantMessage.id]: {
          mode: resolvedMode,
          provider: res.provider ?? (resolvedMode === 'llm_synthesized' ? aiStatus?.provider ?? null : null),
          model: res.model ?? (resolvedMode === 'llm_synthesized' ? aiStatus?.model ?? null : null),
          endpointClass: res.endpointClass ?? aiStatus?.endpointClass,
          egressPolicy: res.egressPolicy ?? aiStatus?.egressPolicy
        }
      }))
      setMessages((prev) => [...prev, res.userMessage, res.assistantMessage])
    } catch (err) {
      setPrompt(question)
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const inspectCitation = async (cit: NotebookCitation) => {
    setHighlightedSourceId(cit.sourceId)
    if (!activeNotebook) return
    try {
      const chunk = await props.api.getNotebookChunk(activeNotebook.id, cit.chunkId)
      setInspectedChunk(chunk)
    } catch {
      // keep source highlight even if chunk preview fetch is unavailable
    }
  }

  const handleDraftChange = (value: string) => {
    setEditorDraft(value)
    if (!activeNotebook) return
    const notebookId = activeNotebook.id
    if (draftTimerRef.current) clearTimeout(draftTimerRef.current)
    draftTimerRef.current = setTimeout(() => {
      void props.api.updateNotebook(notebookId, { editorDraft: value }).catch(() => {})
    }, 300)
  }

  const pinToNote = async (
    title: string,
    body: string,
    originType: string,
    citations: NotebookCitation[] = []
  ) => {
    if (!activeNotebook) return
    setBusy(true)
    setError(null)
    try {
      const saved = await props.api.pinNotebookNote(activeNotebook.id, {
        title,
        body,
        originType,
        citations
      })
      setNotebookNotes((prev) => [saved.notebookNote, ...prev])
      await props.onCreatedNote()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const generateStudioCard = async (kind: StudioArtifactKind) => {
    if (!activeNotebook) return
    setBusy(true)
    setError(null)
    try {
      const res = await props.api.generateNotebookStudio(activeNotebook.id, kind)
      if (res.notebookNote) {
        const resolvedMode: SynthesisMode = res.mode ?? aiStatus?.mode ?? 'extractive_fallback'
        const noteId = res.notebookNote.id
        setNoteModes((prev) => ({
          ...prev,
          [noteId]: {
            mode: resolvedMode,
            provider: res.provider ?? (resolvedMode === 'llm_synthesized' ? aiStatus?.provider ?? null : null),
            model: res.model ?? (resolvedMode === 'llm_synthesized' ? aiStatus?.model ?? null : null),
            endpointClass: res.endpointClass ?? aiStatus?.endpointClass,
            egressPolicy: res.egressPolicy ?? aiStatus?.egressPolicy
          }
        }))
        setNotebookNotes((prev) => [res.notebookNote!, ...prev])
      }
      await props.onCreatedNote()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const promoteNote = async (noteId: string) => {
    if (!activeNotebook) return
    setBusy(true)
    setError(null)
    try {
      const res = await props.api.promoteNotebookNote(activeNotebook.id, noteId)
      setSources((prev) => [...prev.filter((s) => s.id !== res.source.id), res.source])
      if (res.notebookNote) {
        setNotebookNotes((prev) => prev.map((n) => (n.id === res.notebookNote!.id ? res.notebookNote! : n)))
      }
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="max-w-[1280px] mx-auto p-4 grid grid-cols-1 lg:grid-cols-[260px_1fr_280px] gap-4 h-full">
      {/* Left: SourcesDrawer */}
      <div
        className="rounded-[10px] border p-3 space-y-3 overflow-y-auto"
        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
            Sources ({selectedSources.length}/{sources.length})
          </h2>
          <button
            type="button"
            onClick={() => setAddSourceOpen((v) => !v)}
            className="text-[11px] px-2 py-0.5 rounded border cursor-pointer"
            style={{ borderColor: 'var(--border)', color: 'var(--accent)' }}
          >
            {addSourceOpen ? 'Close' : '+ Add'}
          </button>
        </div>

        {addSourceOpen && (
          <div
            className="rounded-[6px] border p-2 space-y-2 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
          >
            {availableWorkspaceNodes.length > 0 && (
              <div className="space-y-1">
                <div className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                  From workspace
                </div>
                <div className="flex flex-wrap gap-1">
                  {availableWorkspaceNodes.slice(0, 6).map((node) => (
                    <button
                      key={node.id}
                      type="button"
                      disabled={busy}
                      onClick={() => void attachNodeSource(node.id)}
                      className="px-1.5 py-0.5 rounded border text-[11px] cursor-pointer truncate max-w-full"
                      style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    >
                      + {node.title || node.key}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <form onSubmit={(e) => void addCustomSource(e)} className="space-y-1.5">
              <input
                type="text"
                value={customTitle}
                onChange={(e) => setCustomTitle(e.target.value)}
                placeholder="Source title"
                className="w-full rounded border px-2 py-1 text-xs"
                style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
              <textarea
                value={customContent}
                onChange={(e) => setCustomContent(e.target.value)}
                placeholder="Paste markdown or reference notes…"
                rows={3}
                className="w-full rounded border px-2 py-1 text-xs resize-none"
                style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
              <button
                type="submit"
                disabled={busy || !customTitle.trim() || !customContent.trim()}
                className="w-full py-1 rounded text-xs font-medium text-white cursor-pointer disabled:opacity-50"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                Index source
              </button>
            </form>
          </div>
        )}

        {loading && sources.length === 0 ? (
          <p className="text-xs" style={{ color: 'var(--text-disabled)' }}>
            Loading notebook…
          </p>
        ) : sources.length === 0 ? (
          <p className="text-xs" style={{ color: 'var(--text-disabled)' }}>
            Add workspace pages, notes, or markdown snippets to ground this notebook.
          </p>
        ) : (
          <ul className="space-y-1.5">
            {sources.map((src) => {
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
                  <div className="flex items-start justify-between gap-1">
                    <label className="flex items-start gap-2 cursor-pointer min-w-0 flex-1">
                      <input
                        type="checkbox"
                        checked={src.isSelected}
                        onChange={() => void toggleSource(src)}
                        className="mt-0.5"
                      />
                      <span className="min-w-0">
                        <span className="block font-medium truncate">{src.title}</span>
                        <span className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--text-disabled)' }}>
                          <span>{src.sourceType}</span>
                          <span>·</span>
                          <span>{SYNC_LABELS[src.syncStatus]}</span>
                        </span>
                      </span>
                    </label>
                    <button
                      type="button"
                      aria-label={`Remove ${src.title}`}
                      onClick={() => void removeSource(src.id)}
                      className="text-[11px] px-1 cursor-pointer"
                      style={{ color: 'var(--text-disabled)' }}
                    >
                      ×
                    </button>
                  </div>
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
        <div
          className="px-4 py-2.5 border-b flex flex-wrap items-center justify-between gap-2"
          style={{ borderColor: 'var(--border)' }}
        >
          <div className="flex items-center gap-2 min-w-0">
            {notebooks.length > 1 ? (
              <select
                aria-label="Select notebook"
                value={activeNotebook?.id ?? ''}
                onChange={(e) => void hydrateNotebook(e.target.value)}
                className="rounded-[6px] border px-2 py-1 text-xs font-semibold"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                {notebooks.map((nb) => (
                  <option key={nb.id} value={nb.id}>
                    {nb.title}
                  </option>
                ))}
              </select>
            ) : (
              <span className="text-sm font-semibold truncate">
                {activeNotebook?.title ?? (props.notebookId ? `Notebook · ${props.notebookId}` : 'Notebook')}
              </span>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => void createNewNotebook()}
              className="text-[11px] px-2 py-0.5 rounded border cursor-pointer"
              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            >
              + New
            </button>
            {activeNotebook && props.onExploreGraph && (
              <button
                type="button"
                onClick={() => props.onExploreGraph!(activeNotebook.id)}
                className="text-[11px] px-2 py-0.5 rounded border cursor-pointer"
                style={{ borderColor: 'var(--border)', color: 'var(--accent)' }}
              >
                Subgraph
              </button>
            )}
            {aiStatus && <SynthesisModeBadge info={aiStatus} />}
          </div>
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
        <AiEgressBanner status={aiStatus} busy={busy} onChangePolicy={changeEgressPolicy} />

        {centerTab === 'chat' ? (
          <div className="flex-1 flex flex-col justify-between p-4 gap-3 overflow-y-auto">
            <div className="space-y-3">
              {messages.length === 0 ? (
                <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                  Ask a question grounded only in the checked sources on the left.
                </p>
              ) : (
                messages.map((entry) => {
                  const assistantModeInfo: ModeBadgeInfo | null =
                    entry.role !== 'assistant'
                      ? null
                      : messageModes[entry.id] ??
                        (entry.mode
                          ? { mode: entry.mode, provider: entry.provider, model: entry.model }
                          : aiStatus
                            ? {
                                mode: aiStatus.mode,
                                provider: aiStatus.provider,
                                model: aiStatus.model,
                                endpointClass: aiStatus.endpointClass,
                                egressPolicy: aiStatus.egressPolicy
                              }
                            : null)
                  return (
                  <div
                    key={entry.id}
                    className="rounded-[10px] border p-3 text-xs space-y-2"
                    style={{
                      backgroundColor: entry.role === 'user' ? 'var(--surface-2)' : 'var(--bg)',
                      borderColor: 'var(--border)'
                    }}
                  >
                    {assistantModeInfo && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10px] uppercase tracking-wider" style={{ color: 'var(--text-disabled)' }}>
                          Answer
                        </span>
                        <SynthesisModeBadge info={assistantModeInfo} />
                      </div>
                    )}
                    <p className="whitespace-pre-wrap">{entry.body}</p>
                    {entry.citations.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 items-center pt-1">
                        {entry.citations.map((cit) => (
                          <button
                            key={`${cit.marker}-${cit.chunkId}`}
                            type="button"
                            onClick={() => void inspectCitation(cit)}
                            title={cit.quote}
                            className="px-1.5 py-0.5 rounded border text-[11px] font-mono cursor-pointer"
                            style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }}
                          >
                            [{cit.marker}] {cit.sourceTitle}
                          </button>
                        ))}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void pinToNote('Pinned notebook answer', entry.body, 'ai_pinned', entry.citations)
                          }
                          className="ml-auto text-[11px] px-2 py-0.5 rounded border cursor-pointer"
                          style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                        >
                          Pin to Note
                        </button>
                      </div>
                    )}
                  </div>
                  )
                })
              )}

              {inspectedChunk && (
                <div
                  className="rounded-[8px] border p-3 text-xs space-y-1"
                  style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--accent)' }}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-semibold">
                      {inspectedChunk.sourceTitle}
                      {inspectedChunk.headingPath ? ` · ${inspectedChunk.headingPath}` : ''}
                    </span>
                    <button
                      type="button"
                      onClick={() => setInspectedChunk(null)}
                      className="text-[11px] cursor-pointer"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      Close
                    </button>
                  </div>
                  <p className="whitespace-pre-wrap" style={{ color: 'var(--text-secondary)' }}>
                    {inspectedChunk.content}
                  </p>
                </div>
              )}
            </div>

            <form onSubmit={(e) => void askGrounded(e)} className="flex gap-2">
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
                disabled={busy}
                className="px-3 py-2 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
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
              onChange={(e) => handleDraftChange(e.target.value)}
              aria-label="Notebook draft editor"
              placeholder="Synthesize findings here — switching tabs preserves this draft."
              className="flex-1 w-full rounded-[6px] border p-3 text-sm font-mono resize-none"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={busy || !activeNotebook}
                onClick={() =>
                  activeNotebook && void props.api.updateNotebook(activeNotebook.id, { editorDraft })
                }
                className="px-3 py-1.5 rounded-[6px] border text-xs cursor-pointer disabled:opacity-50"
                style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
              >
                Save draft
              </button>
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
            {STUDIO_BUTTONS.map(({ kind, label }) => (
              <button
                key={kind}
                type="button"
                disabled={busy || !activeNotebook}
                onClick={() => void generateStudioCard(kind)}
                className="px-2 py-2 rounded-[6px] border text-xs text-left cursor-pointer disabled:opacity-50"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-2 pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
          <h3 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
            Saved Notes ({notebookNotes.length})
          </h3>
          {notebookNotes.slice(0, 8).map((note) => {
            const noteNodeMeta = note.noteNodeId
              ? (props.notes.find((n) => n.id === note.noteNodeId)?.meta as
                  | { synthesisMode?: SynthesisMode; synthesisProvider?: string | null; synthesisModel?: string | null }
                  | undefined)
              : undefined
            const studioModeInfo: ModeBadgeInfo | null = note.originType.startsWith('studio_')
              ? noteModes[note.id] ??
                (note.mode
                  ? { mode: note.mode, provider: note.provider, model: note.model }
                  : noteNodeMeta?.synthesisMode
                    ? {
                        mode: noteNodeMeta.synthesisMode,
                        provider: noteNodeMeta.synthesisProvider ?? null,
                        model: noteNodeMeta.synthesisModel ?? null
                      }
                    : null)
              : null
            return (
              <div
                key={note.id}
                className="rounded-[6px] border p-2 text-xs space-y-1"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
              >
                <div className="font-medium truncate">{note.title}</div>
                {studioModeInfo && (
                  <div>
                    <SynthesisModeBadge info={studioModeInfo} />
                  </div>
                )}
                {note.promotedSourceId ? (
                  <span className="text-[11px]" style={{ color: 'var(--text-disabled)' }}>
                    Promoted to sources
                  </span>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void promoteNote(note.id)}
                    className="text-[11px] cursor-pointer"
                    style={{ color: 'var(--accent)' }}
                  >
                    Promote to selected sources
                  </button>
                )}
              </div>
            )
          })}
        </div>
      </div>
    </section>
  )
}
