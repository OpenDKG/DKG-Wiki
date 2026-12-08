// SPDX-License-Identifier: GPL-3.0-or-later
import { useState, type DragEvent } from 'react'
import { formatErrorSentence, type ApiClient } from '../api/client'
import type { NodeEnvelope } from '../api/types'
import { hasOpenDkgDragData, readOpenDkgDragData, setOpenDkgDragData, slugifyKey, type DragItemPayload } from '../lib/dnd'
import type { AppRoute } from '../lib/routes'

interface StagingTrayProps {
  api: ApiClient | null
  workspaceId: string
  projectId: string
  moduleId: string | null
  nodes: NodeEnvelope[]
  onNavigate: (route: AppRoute) => void
  onWorkspaceChanged: () => Promise<void>
}

export function StagingTray(props: StagingTrayProps) {
  const [open, setOpen] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [quickTitle, setQuickTitle] = useState('')
  const [quickBody, setQuickBody] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)

  const stagedDrafts = props.nodes.filter(
    (n) => n.deletedAt === null && n.meta?.stagedDraft === true && n.status !== 'archived'
  )

  const stagePayload = async (item: DragItemPayload) => {
    if (!props.api || !props.workspaceId || !props.projectId) return
    setBusy(true)
    setNotice(null)
    try {
      await props.api.createNode({
        type: 'note',
        workspaceId: props.workspaceId,
        projectId: props.projectId,
        moduleId: props.moduleId,
        key: `staging/${slugifyKey(item.title, 'draft')}`,
        title: item.title.slice(0, 100),
        body: item.body || item.title,
        status: 'active',
        meta: {
          stagedDraft: true,
          sourceKind: item.sourceKind,
          sourceId: item.id ?? null,
          docCategory: item.docCategory ?? 'general',
          tags: item.tags ?? ['staging-draft']
        }
      })
      await props.onWorkspaceChanged()
      setOpen(true)
      setNotice(`Added "${item.title.slice(0, 40)}" to Draft Tray.`)
    } catch (err) {
      setNotice(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handleDrop = (ev: DragEvent) => {
    ev.preventDefault()
    setDragOver(false)
    const item = readOpenDkgDragData(ev)
    if (item) void stagePayload(item)
  }

  const handleQuickAdd = async () => {
    const title = quickTitle.trim() || quickBody.trim().slice(0, 72)
    if (!title) return
    await stagePayload({
      sourceKind: 'draft',
      title,
      body: quickBody.trim() || title
    })
    setQuickTitle('')
    setQuickBody('')
  }

  const routeDraft = async (
    draft: NodeEnvelope,
    target: 'task' | 'page' | 'doc_plan' | 'doc_research' | 'notebook' | 'archive' | 'delete'
  ) => {
    if (!props.api || !props.workspaceId || !props.projectId) return
    setBusy(true)
    setNotice(null)
    try {
      if (target === 'delete') {
        await props.api.deleteNode(draft.id, draft.version)
        await props.onWorkspaceChanged()
        setNotice(`Deleted draft "${draft.title}".`)
        return
      }
      if (target === 'archive') {
        await props.api.updateNode(draft.id, draft.version, { status: 'archived' })
        await props.onWorkspaceChanged()
        setNotice(`Archived draft "${draft.title}".`)
        return
      }
      if (target === 'task') {
        await props.api.createTask({
          workspaceId: props.workspaceId,
          projectId: props.projectId,
          moduleId: props.moduleId,
          title: draft.title,
          acceptanceCriteria: ['Routed from Universal Draft Tray']
        })
        await props.api.updateNode(draft.id, draft.version, { status: 'archived' })
        await props.onWorkspaceChanged()
        setNotice(`Converted "${draft.title}" → Task!`)
        return
      }
      if (target === 'page') {
        const key = `wiki/${slugifyKey(draft.title, 'page')}`
        await props.api.createNode({
          type: 'page',
          workspaceId: props.workspaceId,
          projectId: props.projectId,
          moduleId: props.moduleId,
          key,
          title: draft.title,
          body: draft.body || `# ${draft.title}\n`,
          status: 'draft',
          meta: { routedFromDraftId: draft.id }
        })
        await props.api.updateNode(draft.id, draft.version, { status: 'archived' })
        await props.onWorkspaceChanged()
        setNotice(`Created Wiki Page "${draft.title}".`)
        props.onNavigate({ view: 'page', nodeKey: key })
        return
      }
      if (target === 'doc_plan' || target === 'doc_research') {
        const docCategory = target === 'doc_plan' ? 'plans' : 'research'
        const prefix = target === 'doc_plan' ? 'plans' : 'research'
        await props.api.createNode({
          type: 'page',
          workspaceId: props.workspaceId,
          projectId: props.projectId,
          moduleId: props.moduleId,
          key: `${prefix}/${slugifyKey(draft.title, prefix)}`,
          title: draft.title,
          body: draft.body || draft.title,
          status: 'draft',
          meta: { docCategory, routedFromDraftId: draft.id }
        })
        await props.api.updateNode(draft.id, draft.version, { status: 'archived' })
        await props.onWorkspaceChanged()
        setNotice(`Saved "${draft.title}" to Documents (${docCategory}).`)
        return
      }
      if (target === 'notebook') {
        const nb = await props.api.createNotebook({
          workspaceId: props.workspaceId,
          projectId: props.projectId,
          moduleId: props.moduleId,
          title: draft.title,
          editorDraft: draft.body || draft.title
        })
        await props.api.updateNode(draft.id, draft.version, { status: 'archived' })
        await props.onWorkspaceChanged()
        props.onNavigate({ view: 'notebook', notebookId: nb.id })
      }
    } catch (err) {
      setNotice(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  if (!props.api || !props.workspaceId) return null

  return (
    <div
      className="fixed top-14 right-4 z-40 flex flex-col items-end gap-2"
      onDragOver={(ev) => {
        if (hasOpenDkgDragData(ev)) {
          ev.preventDefault()
          setDragOver(true)
        }
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        title="Universal Draft & Drop Tray — drag Notes, Group messages, or Handoffs here to route them anywhere"
        className="px-3 py-1.5 rounded-full border shadow-md text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-transform hover:scale-[1.02]"
        style={{
          backgroundColor: dragOver ? 'var(--accent)' : 'var(--surface-1)',
          borderColor: dragOver || stagedDrafts.length > 0 ? 'var(--accent)' : 'var(--border-strong)',
          color: dragOver ? '#fff' : 'var(--text-primary)'
        }}
      >
        <span>{dragOver ? '⬇ Drop into Draft Tray' : '📥 Draft Tray'}</span>
        {stagedDrafts.length > 0 && (
          <span
            className="px-1.5 py-0.5 rounded-full text-[10px] font-bold"
            style={{ backgroundColor: 'var(--accent)', color: '#fff' }}
          >
            {stagedDrafts.length}
          </span>
        )}
      </button>

      {open && (
        <div
          className="w-[380px] max-w-[92vw] max-h-[70vh] rounded-[12px] border shadow-2xl flex flex-col overflow-hidden"
          style={{
            backgroundColor: 'var(--surface-1)',
            borderColor: dragOver ? 'var(--accent)' : 'var(--border-strong)'
          }}
        >
          <div
            className="px-3.5 py-2.5 border-b flex items-center justify-between gap-2"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
          >
            <div>
              <div className="text-xs font-semibold">📥 Universal Draft Tray ({stagedDrafts.length})</div>
              <div className="text-[10px]" style={{ color: 'var(--text-secondary)' }}>
                Drop notes, group messages, or handoffs here — then route anywhere.
              </div>
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="px-2 py-0.5 rounded border text-xs cursor-pointer"
              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            >
              −
            </button>
          </div>

          {notice && (
            <div
              className="px-3 py-1.5 text-[11px] border-b flex items-center justify-between"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--success)' }}
            >
              <span className="truncate">{notice}</span>
              <button type="button" onClick={() => setNotice(null)} className="underline ml-2 cursor-pointer">
                ✕
              </button>
            </div>
          )}

          {/* Quick Capture Form */}
          <div className="p-2.5 border-b space-y-1.5" style={{ borderColor: 'var(--border)' }}>
            <input
              type="text"
              value={quickTitle}
              onChange={(e) => setQuickTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleQuickAdd()
              }}
              placeholder="Quick draft title or drop anything here…"
              className="w-full rounded-[6px] border px-2.5 py-1 text-xs"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
            <div className="flex gap-1.5">
              <input
                type="text"
                value={quickBody}
                onChange={(e) => setQuickBody(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleQuickAdd()
                }}
                placeholder="Optional details / notes for Human or AI Agent…"
                className="flex-1 rounded-[6px] border px-2.5 py-1 text-xs"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
              <button
                type="button"
                disabled={busy || (!quickTitle.trim() && !quickBody.trim())}
                onClick={() => void handleQuickAdd()}
                className="px-2.5 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-40"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                + Stage
              </button>
            </div>
          </div>

          {/* Staged Draft Cards */}
          <div className="flex-1 overflow-y-auto p-2.5 space-y-2 text-xs">
            {stagedDrafts.length === 0 ? (
              <div
                className="rounded-[8px] border border-dashed p-5 text-center text-xs"
                style={{ borderColor: dragOver ? 'var(--accent)' : 'var(--border)', color: 'var(--text-secondary)' }}
              >
                Drag any <strong>Note</strong>, <strong>Group message</strong>, or <strong>Inbox Handoff</strong> here to stage &amp; sort it.
              </div>
            ) : (
              stagedDrafts.map((draft) => (
                <div
                  key={draft.id}
                  draggable
                  onDragStart={(ev) =>
                    setOpenDkgDragData(ev, {
                      sourceKind: 'draft',
                      id: draft.id,
                      title: draft.title,
                      body: draft.body
                    })
                  }
                  className="rounded-[8px] border p-2.5 space-y-2 cursor-grab active:cursor-grabbing"
                  style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                >
                  <div>
                    <div className="font-semibold leading-snug">{draft.title}</div>
                    {draft.body && draft.body !== draft.title && (
                      <div className="text-[11px] line-clamp-2 mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                        {draft.body}
                      </div>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void routeDraft(draft, 'task')}
                      className="px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-80"
                      style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }}
                    >
                      → Task
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void routeDraft(draft, 'page')}
                      className="px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-80"
                      style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    >
                      → Wiki
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void routeDraft(draft, 'doc_plan')}
                      className="px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-80"
                      style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    >
                      → Plan
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void routeDraft(draft, 'doc_research')}
                      className="px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-80"
                      style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    >
                      → Research
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void routeDraft(draft, 'notebook')}
                      className="px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-80"
                      style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    >
                      → Notebook
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void routeDraft(draft, 'archive')}
                      className="px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-80"
                      style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                    >
                      Archive
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void routeDraft(draft, 'delete')}
                      className="px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-80"
                      style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                    >
                      Delete
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  )
}
