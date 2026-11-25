import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { formatErrorSentence, type ApiClient } from '../api/client'
import type { EnrichedNoteItem, NodeEnvelope, NoteSortMode } from '../api/types'
import { PinIcon } from '../components/Icons'

interface NotesGridViewProps {
  api: ApiClient
  workspaceId: string
  projectId: string
  moduleId: string | null
  captureRequested: number
  onOpenDrawer: (node: NodeEnvelope, tab: 'chat' | 'history' | 'links' | 'provenance') => void
  onNotesChanged: () => Promise<void>
}

const COLOR_SWATCH: Record<string, string> = {
  amber: 'var(--warning)',
  blue: 'var(--accent)',
  emerald: 'var(--success)',
  rose: 'var(--danger)'
}

export function NotesGridView(props: NotesGridViewProps) {
  const [notes, setNotes] = useState<EnrichedNoteItem[]>([])
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [tagsInput, setTagsInput] = useState('')
  const [colorToken, setColorToken] = useState('')
  const [sortMode, setSortMode] = useState<NoteSortMode>('pinned')
  const [activeTag, setActiveTag] = useState<string>('')
  const [activeColor, setActiveColor] = useState<string>('')
  const [pinnedOnly, setPinnedOnly] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const loadNotes = async () => {
    try {
      const res = await props.api.listNotes(props.workspaceId, {
        sort: sortMode,
        tag: activeTag || undefined,
        colorToken: activeColor || undefined,
        pinned: pinnedOnly || undefined
      })
      setNotes(res.items)
    } catch (err) {
      setError(formatErrorSentence(err))
    }
  }

  useEffect(() => {
    void loadNotes()
  }, [props.workspaceId, sortMode, activeTag, activeColor, pinnedOnly])

  const allTags = useMemo(() => {
    const set = new Set<string>()
    for (const note of notes) {
      const tags = Array.isArray(note.meta.tags) ? (note.meta.tags as string[]) : []
      for (const tag of tags) set.add(tag)
      for (const tag of note.structuredMeta?.auto_tags ?? []) set.add(tag)
    }
    return [...set].sort()
  }, [notes])

  const captureNote = async (event: FormEvent) => {
    event.preventDefault()
    if (!title.trim() && !body.trim()) return
    setBusy(true)
    setError(null)
    try {
      const tags = tagsInput
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
      await props.api.createNode({
        type: 'note',
        workspaceId: props.workspaceId,
        projectId: props.projectId,
        moduleId: props.moduleId,
        key: `note/${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        title: title.trim() || 'Quick note',
        body: body.trim(),
        status: 'active',
        meta: { tags, pinned: false, ...(colorToken ? { colorToken } : {}) }
      })
      setTitle('')
      setBody('')
      setTagsInput('')
      setColorToken('')
      await loadNotes()
      await props.onNotesChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const togglePin = async (note: EnrichedNoteItem) => {
    setBusy(true)
    setError(null)
    try {
      const nextPinned = note.meta.pinned !== true
      await props.api.pinNote(note.id, nextPinned, nextPinned ? Date.now() : undefined)
      await loadNotes()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="max-w-[1100px] mx-auto p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Smart Notes</h1>
          <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
            Quick thoughts, pinned cards, auto-summaries, and tagged references. Drag any card onto a page to link it.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Sort notes"
            value={sortMode}
            onChange={(e) => setSortMode(e.target.value as NoteSortMode)}
            className="rounded-[6px] border px-2 py-1 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value="pinned">Pinned & manual order</option>
            <option value="updated">Recently updated</option>
            <option value="created">Recently created</option>
            <option value="cited">Recently cited</option>
            <option value="relevance">Relevance</option>
          </select>
          <select
            aria-label="Filter by color"
            value={activeColor}
            onChange={(e) => setActiveColor(e.target.value)}
            className="rounded-[6px] border px-2 py-1 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value="">All colors</option>
            <option value="amber">Amber</option>
            <option value="blue">Blue</option>
            <option value="emerald">Green</option>
            <option value="rose">Rose</option>
          </select>
          <button
            type="button"
            onClick={() => setPinnedOnly((v) => !v)}
            className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
            style={{
              backgroundColor: pinnedOnly ? 'var(--surface-2)' : 'transparent',
              borderColor: pinnedOnly ? 'var(--accent)' : 'var(--border)',
              color: pinnedOnly ? 'var(--accent)' : 'var(--text-secondary)'
            }}
          >
            Pinned only
          </button>
          {allTags.map((tag) => (
            <button
              key={tag}
              type="button"
              onClick={() => setActiveTag((prev) => (prev === tag ? '' : tag))}
              className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
              style={{
                backgroundColor: activeTag === tag ? 'var(--surface-2)' : 'transparent',
                borderColor: activeTag === tag ? 'var(--accent)' : 'var(--border)',
                color: activeTag === tag ? 'var(--accent)' : 'var(--text-secondary)'
              }}
            >
              #{tag}
            </button>
          ))}
        </div>
      </div>

      {/* Quick capture bar */}
      <form
        onSubmit={(e) => void captureNote(e)}
        className="rounded-[10px] border p-4 space-y-2.5"
        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
      >
        <input
          key={props.captureRequested}
          type="text"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Take a note title…"
          autoFocus={props.captureRequested > 0}
          className="w-full bg-transparent text-sm font-medium outline-none"
          style={{ color: 'var(--text-primary)' }}
        />
        <textarea
          rows={2}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder="Write a quick note, observation, or snippet…"
          className="w-full bg-transparent text-sm outline-none resize-none"
          style={{ color: 'var(--text-secondary)' }}
        />
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
          <div className="flex gap-2">
            <input
              type="text"
              value={tagsInput}
              onChange={(e) => setTagsInput(e.target.value)}
              placeholder="Tags (comma-separated)…"
              className="rounded-[6px] border px-2.5 py-1 text-xs"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
            <select
              aria-label="Note color"
              value={colorToken}
              onChange={(e) => setColorToken(e.target.value)}
              className="rounded-[6px] border px-2 py-1 text-xs"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            >
              <option value="">Default color</option>
              <option value="amber">Amber</option>
              <option value="blue">Blue</option>
              <option value="emerald">Green</option>
              <option value="rose">Rose</option>
            </select>
          </div>
          <button
            type="submit"
            disabled={busy}
            className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            Save note
          </button>
        </div>
      </form>

      {error && (
        <div role="alert" className="rounded-[6px] border px-3 py-2 text-xs" style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}>
          {error}
        </div>
      )}

      {notes.length === 0 ? (
        <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
          No notes match this filter. Capture a note above to get started.
        </p>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {notes.map((note) => {
            const pinned = note.meta.pinned === true
            const manualTags = Array.isArray(note.meta.tags) ? (note.meta.tags as string[]) : []
            const autoTags = note.structuredMeta?.auto_tags ?? []
            const mergedTags = [...new Set([...manualTags, ...autoTags])]
            const noteColor = note.colorToken ?? (typeof note.meta.colorToken === 'string' ? note.meta.colorToken : '')
            return (
              <article
                key={note.id}
                draggable
                onDragStart={(e) => e.dataTransfer.setData('text/opendkg-node-id', note.id)}
                className="rounded-[10px] border p-4 space-y-2.5 flex flex-col justify-between"
                style={{
                  backgroundColor: 'var(--surface-1)',
                  borderColor: pinned ? 'var(--accent)' : COLOR_SWATCH[noteColor] ?? 'var(--border)'
                }}
              >
                <div className="space-y-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <h3 className="text-sm font-semibold">{note.title || note.key}</h3>
                    <button
                      type="button"
                      onClick={() => void togglePin(note)}
                      aria-label={pinned ? 'Unpin note' : 'Pin note'}
                      className="p-1 rounded-[6px] border cursor-pointer"
                      style={{
                        borderColor: 'var(--border)',
                        color: pinned ? 'var(--accent)' : 'var(--text-secondary)'
                      }}
                    >
                      <PinIcon size={13} />
                    </button>
                  </div>
                  {note.structuredMeta?.tldr && (
                    <p className="text-[11px] italic" style={{ color: 'var(--text-disabled)' }}>
                      {note.structuredMeta.tldr}
                    </p>
                  )}
                  {note.body && (
                    <p className="text-xs whitespace-pre-wrap" style={{ color: 'var(--text-secondary)' }}>
                      {note.body}
                    </p>
                  )}
                </div>

                <div className="flex items-center justify-between gap-2 pt-2 border-t text-[11px]" style={{ borderColor: 'var(--border)' }}>
                  <div className="flex flex-wrap gap-1">
                    {mergedTags.map((tag) => (
                      <span
                        key={tag}
                        className="px-1.5 py-0.5 rounded border"
                        style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                      >
                        #{tag}
                      </span>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() => props.onOpenDrawer(note, 'provenance')}
                    className="cursor-pointer"
                    style={{ color: 'var(--text-disabled)' }}
                  >
                    Inspect
                  </button>
                </div>
              </article>
            )
          })}
        </div>
      )}
    </section>
  )
}
