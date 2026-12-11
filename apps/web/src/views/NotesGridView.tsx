// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { formatErrorSentence, type ApiClient } from '../api/client'
import type { EnrichedNoteItem, NodeEnvelope, NoteSortMode, VerificationStatus } from '../api/types'
import { PinIcon } from '../components/Icons'
import { setOpenDkgDragData } from '../lib/dnd'

interface NotesGridViewProps {
  simpleMode?: boolean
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
  const [searchQuery, setSearchQuery] = useState('')
  const [activeTag, setActiveTag] = useState('')
  const [activeColor, setActiveColor] = useState('')
  const [activeSourceType, setActiveSourceType] = useState('')
  const [activeVerification, setActiveVerification] = useState('')
  const [pinnedOnly, setPinnedOnly] = useState(false)
  const [selectedNoteIds, setSelectedNoteIds] = useState<string[]>([])
  const [draggedPinnedId, setDraggedPinnedId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const toggleSelectNote = (id: string) => {
    setSelectedNoteIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const bulkPromoteSelected = async (target: 'page' | 'task') => {
    const picked = notes.filter((n) => selectedNoteIds.includes(n.id))
    if (picked.length === 0) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      for (const note of picked) {
        const slug =
          (note.title || note.key)
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 40) || 'item'
        const created = await props.api.createNode({
          type: target,
          workspaceId: props.workspaceId,
          projectId: props.projectId,
          moduleId: props.moduleId,
          key: `${target === 'page' ? 'wiki' : 'task'}/${slug}-${Date.now().toString(36).slice(-4)}`,
          title: note.title || note.key,
          body: note.body || '',
          status: target === 'page' ? 'draft' : 'backlog',
          meta: {
            promotedFromNoteId: note.id,
            ...(note.sourceType ? { originSourceType: note.sourceType } : {})
          }
        })
        await props.api.createLink(created.id, note.id, 'produced').catch(() => undefined)
      }
      setSelectedNoteIds([])
      setNotice(
        `Bulk promoted ${picked.length} note${picked.length > 1 ? 's' : ''} to ${target === 'page' ? 'Wiki Pages' : 'Tasks'}.`
      )
      await props.onNotesChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const loadNotes = async () => {
    try {
      const effectiveModuleId = activeSourceType === 'dkg-mini' ? null : props.moduleId
      const res = await props.api.listNotes(props.workspaceId, {
        moduleId: effectiveModuleId,
        sort: sortMode,
        q: searchQuery.trim() || undefined,
        tag: activeTag || undefined,
        colorToken: activeColor || undefined,
        sourceType: activeSourceType || undefined,
        verificationStatus: (activeVerification || undefined) as VerificationStatus | undefined,
        pinned: pinnedOnly || undefined
      })
      // When browsing a specific module with "All sources", also surface workspace-level
      // DKG Sidekick intake notes (moduleId: null) so incoming captures are never hidden.
      if (props.moduleId && !activeSourceType) {
        const intake = await props.api
          .listNotes(props.workspaceId, {
            moduleId: null,
            sort: sortMode,
            q: searchQuery.trim() || undefined,
            tag: activeTag || undefined,
            colorToken: activeColor || undefined,
            sourceType: 'dkg-mini',
            verificationStatus: (activeVerification || undefined) as VerificationStatus | undefined,
            pinned: pinnedOnly || undefined
          })
          .catch(() => ({ items: [] as EnrichedNoteItem[] }))
        const seen = new Set(res.items.map((n) => n.id))
        const extras = intake.items.filter((n) => !seen.has(n.id))
        setNotes([...extras, ...res.items])
      } else {
        setNotes(res.items)
      }
    } catch (err) {
      setError(formatErrorSentence(err))
    }
  }

  const promoteNoteTo = async (note: EnrichedNoteItem, target: 'page' | 'task') => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const slug = (note.title || note.key)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || 'item'
      const created = await props.api.createNode({
        type: target,
        workspaceId: props.workspaceId,
        projectId: props.projectId,
        moduleId: props.moduleId,
        key: `${target === 'page' ? 'wiki' : 'task'}/${slug}-${Date.now().toString(36)}`,
        title: note.title || note.key,
        body: note.body || '',
        status: target === 'page' ? 'draft' : 'backlog',
        meta: {
          promotedFromNoteId: note.id,
          ...(note.sourceType ? { originSourceType: note.sourceType } : {})
        }
      })
      await props.api.createLink(created.id, note.id, 'produced').catch(() => undefined)
      setNotice(
        target === 'page'
          ? `Promoted "${note.title || note.key}" to Wiki Page (Docs tree).`
          : `Created Task from "${note.title || note.key}" on Task board.`
      )
      await props.onNotesChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    void loadNotes()
  }, [
    props.workspaceId,
    props.moduleId,
    sortMode,
    searchQuery,
    activeTag,
    activeColor,
    activeSourceType,
    activeVerification,
    pinnedOnly
  ])

  const allTags = useMemo(() => {
    const set = new Set<string>()
    for (const note of notes) {
      const tags = Array.isArray(note.meta.tags) ? (note.meta.tags as string[]) : []
      for (const tag of tags) set.add(tag)
      for (const tag of note.structuredMeta?.auto_tags ?? []) set.add(tag)
    }
    return [...set].sort()
  }, [notes])

  const pinnedNotes = useMemo(() => notes.filter((n) => n.meta.pinned === true), [notes])
  const otherNotes = useMemo(() => notes.filter((n) => n.meta.pinned !== true), [notes])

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
      await props.api.pinNote(note.id, nextPinned)
      await loadNotes()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const reorderPinned = async (sourceId: string, targetId: string) => {
    if (sourceId === targetId) return
    const sourceIdx = pinnedNotes.findIndex((n) => n.id === sourceId)
    const targetIdx = pinnedNotes.findIndex((n) => n.id === targetId)
    if (sourceIdx < 0 || targetIdx < 0) return

    const movingEarlier = sourceIdx > targetIdx
    const beforeOrder = movingEarlier
      ? (pinnedNotes[targetIdx - 1]?.pinKey ?? null)
      : (pinnedNotes[targetIdx]?.pinKey ?? null)
    const afterOrder = movingEarlier
      ? (pinnedNotes[targetIdx]?.pinKey ?? null)
      : (pinnedNotes[targetIdx + 1]?.pinKey ?? null)

    setBusy(true)
    setError(null)
    try {
      await props.api.pinNote(sourceId, true, { beforeOrder, afterOrder })
      await loadNotes()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const sendNoteToSidekick = async (note: EnrichedNoteItem) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await props.api.pushToSidekick({
        workspaceId: props.workspaceId,
        nodeId: note.id,
        mode: 'note',
        title: note.title || note.key,
        body: note.body || ''
      })
      if (res.ok) {
        setNotice(`Sent "${note.title || note.key}" to DKG Sidekick.`)
      } else {
        setError(res.error ?? 'Could not reach DKG Sidekick.')
      }
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const renderCard = (note: EnrichedNoteItem, pinnedIdx?: number) => {
    const pinned = note.meta.pinned === true
    const manualTags = Array.isArray(note.meta.tags) ? (note.meta.tags as string[]) : []
    const autoTags = note.structuredMeta?.auto_tags ?? []
    const mergedTags = [...new Set([...manualTags, ...autoTags])]
    const noteColor = note.colorToken ?? (typeof note.meta.colorToken === 'string' ? note.meta.colorToken : '')
    const keyFacts = note.structuredMeta?.key_facts?.slice(0, 2) ?? []
    const actionItems = note.structuredMeta?.action_items?.slice(0, 3) ?? []

    return (
      <article
        key={note.id}
        data-note-id={note.id}
        draggable
        onDragStart={(e) => {
          setDraggedPinnedId(pinned ? note.id : null)
          e.dataTransfer.setData('text/opendkg-node-id', note.id)
          setOpenDkgDragData(e, {
            sourceKind: 'note',
            id: note.id,
            title: note.title || note.key,
            body: note.body || '',
            tags: mergedTags
          })
        }}
        onDragEnd={() => setDraggedPinnedId(null)}
        onDragOver={(e) => {
          if (pinned && draggedPinnedId && draggedPinnedId !== note.id) {
            e.preventDefault()
          }
        }}
        onDrop={(e) => {
          if (!pinned) return
          e.preventDefault()
          const sourceId = draggedPinnedId || e.dataTransfer.getData('text/opendkg-node-id')
          setDraggedPinnedId(null)
          if (sourceId && sourceId !== note.id) {
            void reorderPinned(sourceId, note.id)
          }
        }}
        className="rounded-[10px] border p-4 space-y-2.5 flex flex-col justify-between"
        style={{
          backgroundColor: 'var(--surface-1)',
          borderColor: pinned ? 'var(--accent)' : COLOR_SWATCH[noteColor] ?? 'var(--border)'
        }}
      >
        <div className="space-y-1.5">
          <div className="flex items-start justify-between gap-2">
            <div className="space-y-1 min-w-0">
              <div className="flex items-center gap-1.5">
                {!props.simpleMode && (
                  <input
                    type="checkbox"
                    aria-label={`Select ${note.title || note.key}`}
                    checked={selectedNoteIds.includes(note.id)}
                    onChange={() => toggleSelectNote(note.id)}
                    className="cursor-pointer"
                  />
                )}
                <h3 className="text-sm font-semibold truncate">{note.title || note.key}</h3>
              </div>
              {!props.simpleMode && (
                <div className="flex flex-wrap items-center gap-1.5 text-[10px]" style={{ color: 'var(--text-disabled)' }}>
                  <span
                    className="px-1.5 py-0.2 rounded border"
                    style={{
                      borderColor: note.dkgRef ? 'var(--success)' : 'var(--border)',
                      color: note.dkgRef ? 'var(--success)' : 'var(--text-secondary)'
                    }}
                  >
                    {note.dkgRef ? 'Verified' : note.verificationStatus ?? 'Saved'}
                  </span>
                  {note.sourceType === 'dkg-mini' ? (
                    <span
                      className="px-1.5 py-0.5 rounded-full border font-semibold"
                      style={{ borderColor: 'var(--accent)', color: 'var(--accent)', backgroundColor: 'var(--surface-2)' }}
                    >
                      DKG Sidekick
                    </span>
                  ) : (
                    note.sourceType && note.sourceType !== 'manual' && <span>· {note.sourceType}</span>
                  )}
                </div>
              )}
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {pinned && pinnedIdx !== undefined && pinnedNotes.length > 1 && (
                <>
                  <button
                    type="button"
                    disabled={busy || pinnedIdx === 0}
                    onClick={() => void reorderPinned(note.id, pinnedNotes[pinnedIdx - 1]!.id)}
                    aria-label={`Move ${note.title || note.key} earlier`}
                    className="px-1.5 py-0.5 rounded border text-[11px] cursor-pointer disabled:opacity-40"
                    style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                  >
                    ←
                  </button>
                  <button
                    type="button"
                    disabled={busy || pinnedIdx === pinnedNotes.length - 1}
                    onClick={() => void reorderPinned(note.id, pinnedNotes[pinnedIdx + 1]!.id)}
                    aria-label={`Move ${note.title || note.key} later`}
                    className="px-1.5 py-0.5 rounded border text-[11px] cursor-pointer disabled:opacity-40"
                    style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                  >
                    →
                  </button>
                </>
              )}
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
          </div>
          {!props.simpleMode && note.structuredMeta?.tldr && (
            <p className="text-[11px] italic" style={{ color: 'var(--text-disabled)' }}>
              {note.structuredMeta.tldr}
            </p>
          )}
          {note.body && (
            <p className="text-xs whitespace-pre-wrap" style={{ color: 'var(--text-secondary)' }}>
              {note.body}
            </p>
          )}
          {!props.simpleMode && keyFacts.length > 0 && (
            <ul className="space-y-0.5 pl-4 list-disc text-[11px]" style={{ color: 'var(--text-secondary)' }}>
              {keyFacts.map((fact, idx) => (
                <li key={idx}>{fact}</li>
              ))}
            </ul>
          )}
          {!props.simpleMode && actionItems.length > 0 && (
            <ul className="space-y-0.5 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
              {actionItems.map((item, idx) => (
                <li key={idx} className="font-mono">
                  [{item.done ? 'x' : ' '}] {item.text}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="flex flex-col gap-1.5 pt-2 border-t text-[11px] min-w-0" style={{ borderColor: 'var(--border)' }}>
          {!props.simpleMode && mergedTags.length > 0 && (
            <div className="flex flex-wrap gap-1 min-w-0">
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
          )}
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0">
            {!props.simpleMode && (
              <button
                type="button"
                disabled={busy}
                onClick={() => props.onOpenDrawer(note, 'chat')}
                className="cursor-pointer font-medium"
                style={{ color: 'var(--accent)' }}
                title="Open AI & Agent contextual chat for this note"
              >
                Agent Chat
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => void promoteNoteTo(note, 'page')}
              className="cursor-pointer"
              style={{ color: 'var(--text-secondary)' }}
              title="Turn this note into a Page"
            >
              {props.simpleMode ? '→ Page' : '→ Wiki'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void promoteNoteTo(note, 'task')}
              className="cursor-pointer"
              style={{ color: 'var(--text-secondary)' }}
              title="Convert note into a Task on the board"
            >
              → Task
            </button>
            {!props.simpleMode && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void sendNoteToSidekick(note)}
                  className="cursor-pointer"
                  style={{ color: 'var(--accent)' }}
                  title="Send this note back to your floating DKG Sidekick desktop companion"
                >
                  → Sidekick
                </button>
                <button
                  type="button"
                  onClick={() => props.onOpenDrawer(note, 'provenance')}
                  className="cursor-pointer"
                  style={{ color: 'var(--text-disabled)' }}
                >
                  Details
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true)
                    try {
                      await props.api.updateNode(note.id, note.version, { status: 'archived' })
                      setNotice(`Archived note "${note.title || note.key}".`)
                      await loadNotes()
                      await props.onNotesChanged()
                    } catch (err) {
                      setError(formatErrorSentence(err))
                    } finally {
                      setBusy(false)
                    }
                  }}
                  className="cursor-pointer"
                  style={{ color: 'var(--text-secondary)' }}
                  title="Archive this note"
                >
                  Archive
                </button>
              </>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true)
                try {
                  await props.api.deleteNode(note.id, note.version)
                  setNotice(`Deleted note "${note.title || note.key}".`)
                  await loadNotes()
                  await props.onNotesChanged()
                } catch (err) {
                  setError(formatErrorSentence(err))
                } finally {
                  setBusy(false)
                }
              }}
              className="cursor-pointer"
              style={{ color: 'var(--danger)' }}
              title="Delete this note"
            >
              Delete
            </button>
          </div>
        </div>
      </article>
    )
  }

  return (
    <section className="w-full p-5 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">{props.simpleMode ? '📝 My Notes' : 'Smart Notes'}</h1>
          <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
            {props.simpleMode
              ? 'Write down quick ideas, lists, or reminders. Turn any note into a Task or Page in one click.'
              : 'Quick thoughts, DKG Sidekick captures, pinned cards, and tagged references. Select multiple notes for bulk triage or drop them onto Whiteboards.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            type="search"
            aria-label="Search notes"
            value={searchQuery}
            onChange={(e) => {
              const next = e.target.value
              setSearchQuery(next)
              if (next.trim() && sortMode === 'pinned') setSortMode('relevance')
            }}
            placeholder="Search notes…"
            className="rounded-[6px] border px-2.5 py-1 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          />
          {!props.simpleMode && (
            <>
              <select
                aria-label="Sort notes"
                value={sortMode}
                onChange={(e) => setSortMode(e.target.value as NoteSortMode)}
                className="rounded-[6px] border px-2 py-1 text-xs"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                <option value="pinned">Pinned & manual order</option>
                <option value="relevance">Relevance</option>
                <option value="updated">Recently updated</option>
                <option value="created">Recently created</option>
                <option value="cited">Recently cited</option>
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
              <select
                aria-label="Filter by source"
                value={activeSourceType}
                onChange={(e) => setActiveSourceType(e.target.value)}
                className="rounded-[6px] border px-2 py-1 text-xs"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                <option value="">All sources</option>
                <option value="dkg-mini">DKG Sidekick</option>
                <option value="manual">Manual</option>
                <option value="notebook">Notebook</option>
                <option value="extracted">Extracted</option>
                <option value="github">GitHub</option>
              </select>
              <button
                type="button"
                onClick={() => setActiveSourceType((prev) => (prev === 'dkg-mini' ? '' : 'dkg-mini'))}
                className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                style={{
                  backgroundColor: activeSourceType === 'dkg-mini' ? 'var(--surface-2)' : 'transparent',
                  borderColor: activeSourceType === 'dkg-mini' ? 'var(--accent)' : 'var(--border)',
                  color: activeSourceType === 'dkg-mini' ? 'var(--accent)' : 'var(--text-secondary)'
                }}
              >
                From Sidekick
              </button>
              <select
                aria-label="Filter by verification"
                value={activeVerification}
                onChange={(e) => setActiveVerification(e.target.value)}
                className="rounded-[6px] border px-2 py-1 text-xs"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                <option value="">All statuses</option>
                <option value="local_draft">Local draft</option>
                <option value="indexed">Indexed</option>
                <option value="dkg_verified">DKG verified</option>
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
            </>
          )}
        </div>
      </div>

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
            {!props.simpleMode && (
              <input
                type="text"
                value={tagsInput}
                onChange={(e) => setTagsInput(e.target.value)}
                placeholder="Tags (comma-separated)…"
                className="rounded-[6px] border px-2.5 py-1 text-xs"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
            )}
            <select
              aria-label="Note color"
              value={colorToken}
              onChange={(e) => setColorToken(e.target.value)}
              className="rounded-[6px] border px-2 py-1 text-xs"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            >
              <option value="">{props.simpleMode ? 'Color: Default' : 'Default color'}</option>
              <option value="amber">{props.simpleMode ? '🟡 Yellow' : 'Amber'}</option>
              <option value="blue">{props.simpleMode ? '🔵 Blue' : 'Blue'}</option>
              <option value="emerald">{props.simpleMode ? '🟢 Green' : 'Green'}</option>
              <option value="rose">{props.simpleMode ? '🩷 Pink' : 'Rose'}</option>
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
      {selectedNoteIds.length > 0 && (
        <div
          className="rounded-[8px] border px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
          style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--accent)' }}
        >
          <span className="font-medium">
            {selectedNoteIds.length} note{selectedNoteIds.length > 1 ? 's' : ''} selected for bulk triage
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void bulkPromoteSelected('task')}
              className="px-2.5 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              Create Tasks ({selectedNoteIds.length})
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void bulkPromoteSelected('page')}
              className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer disabled:opacity-50"
              style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            >
              Promote to Wiki ({selectedNoteIds.length})
            </button>
            <button
              type="button"
              onClick={() => setSelectedNoteIds([])}
              className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer"
              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            >
              Clear
            </button>
          </div>
        </div>
      )}

      {notice && (
        <div role="status" className="rounded-[6px] border px-3 py-2 text-xs" style={{ borderColor: 'var(--success)', color: 'var(--success)' }}>
          {notice}
        </div>
      )}

      {notes.length === 0 ? (
        <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
          No notes match this filter. Capture a note above to get started.
        </p>
      ) : (
        <div className="space-y-6">
          {pinnedNotes.length > 0 && (
            <section aria-label="Pinned notes" className="space-y-2.5">
              <h2 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
                Pinned ({pinnedNotes.length})
              </h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {pinnedNotes.map((note, idx) => renderCard(note, idx))}
              </div>
            </section>
          )}
          {otherNotes.length > 0 && (
            <section aria-label="Other notes" className="space-y-2.5">
              {pinnedNotes.length > 0 && (
                <h2 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
                  Others ({otherNotes.length})
                </h2>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {otherNotes.map((note) => renderCard(note))}
              </div>
            </section>
          )}
        </div>
      )}
    </section>
  )
}
