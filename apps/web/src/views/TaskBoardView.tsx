// SPDX-License-Identifier: GPL-3.0-or-later
import { useState, type FormEvent } from 'react'
import { formatErrorSentence, type ApiClient } from '../api/client'
import type { MemberRow, NodeEnvelope } from '../api/types'
import { PrincipalBadge } from '../components/PrincipalBadge'
import { setOpenDkgDragData } from '../lib/dnd'

interface TaskBoardViewProps {
  simpleMode?: boolean
  api: ApiClient
  workspaceId: string
  projectId: string
  moduleId: string | null
  principalId: string
  tasks: NodeEnvelope[]
  members?: MemberRow[]
  onOpenDrawer: (node: NodeEnvelope, tab: 'chat' | 'history' | 'links' | 'provenance') => void
  onTasksChanged: () => Promise<void>
}

const COLUMNS = [
  'backlog',
  'assigned',
  'in_progress',
  'needs_assistance',
  'awaiting_review',
  'blocked',
  'done'
] as const

export function TaskBoardView(props: TaskBoardViewProps) {
  const [title, setTitle] = useState('')
  const [criteria, setCriteria] = useState('')
  const [blockReason, setBlockReason] = useState('')
  const [blockingTaskId, setBlockingTaskId] = useState<string | null>(null)
  const [delegatingTaskId, setDelegatingTaskId] = useState<string | null>(null)
  const [delegateTitle, setDelegateTitle] = useState('')
  const [delegateCriteria, setDelegateCriteria] = useState('')
  const [delegateAssignee, setDelegateAssignee] = useState('')
  const [assistingTaskId, setAssistingTaskId] = useState<string | null>(null)
  const [assistToPrincipalId, setAssistToPrincipalId] = useState('')
  const [assistSummary, setAssistSummary] = useState('')
  const [assistBlockers, setAssistBlockers] = useState('')
  const [assistNextSteps, setAssistNextSteps] = useState('')
  const [ownerFilter, setOwnerFilter] = useState<'all' | 'human' | 'agent' | 'unassigned'>('all')
  const [viewMode, setViewMode] = useState<'board' | 'list'>('board')
  const [allColumns, setAllColumns] = useState(false)
  const [hideClosed, setHideClosed] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [dragOverCol, setDragOverCol] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const sendTaskToSidekick = async (task: NodeEnvelope) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await props.api.pushToSidekick({
        workspaceId: props.workspaceId,
        nodeId: task.id,
        mode: 'plan',
        title: task.title,
        body: task.body || `Task status: ${task.status}`
      })
      if (res.ok) setNotice(`Sent task "${task.title}" to DKG Sidekick.`)
      else setError(res.error ?? 'Could not reach DKG Sidekick.')
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const createTask = async (event: FormEvent) => {
    event.preventDefault()
    if (!title.trim()) return
    setBusy(true)
    setError(null)
    try {
      await props.api.createTask({
        workspaceId: props.workspaceId,
        projectId: props.projectId,
        moduleId: props.moduleId,
        title: title.trim(),
        acceptanceCriteria: criteria
          .split(',')
          .map((c) => c.trim())
          .filter(Boolean)
      })
      setTitle('')
      setCriteria('')
      await props.onTasksChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const claim = async (taskId: string) => {
    setBusy(true)
    setError(null)
    try {
      await props.api.claimTask(taskId)
      await props.onTasksChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const release = async (taskId: string) => {
    setBusy(true)
    setError(null)
    try {
      await props.api.releaseTask(taskId)
      await props.onTasksChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const transition = async (taskId: string, to: string, reason?: string) => {
    setBusy(true)
    setError(null)
    try {
      const target = props.tasks.find((t) => t.id === taskId)
      const needsDirectUpdate =
        Boolean(target) &&
        ((to === 'done' && target!.status !== 'awaiting_review') ||
          target!.status === 'done' ||
          (to === 'in_progress' && target!.status === 'backlog'))
      if (needsDirectUpdate && target) {
        await props.api.updateNode(target.id, target.version, { status: to })
      } else {
        await props.api.transitionTask(taskId, to, reason)
      }
      setBlockingTaskId(null)
      setBlockReason('')
      setNotice(to === 'done' ? 'Marked task as Done ✓' : null)
      await props.onTasksChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const splitCsv = (raw: string) =>
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)

  const submitDelegation = async (taskId: string) => {
    if (!delegateTitle.trim()) return
    setBusy(true)
    setError(null)
    try {
      await props.api.delegateTask(taskId, {
        title: delegateTitle.trim(),
        acceptanceCriteria: splitCsv(delegateCriteria),
        assignee: delegateAssignee.trim() || null
      })
      setDelegatingTaskId(null)
      setDelegateTitle('')
      setDelegateCriteria('')
      setDelegateAssignee('')
      await props.onTasksChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const submitAssistance = async (taskId: string) => {
    if (!assistToPrincipalId.trim() || !assistSummary.trim()) return
    setBusy(true)
    setError(null)
    try {
      await props.api.requestAssistance(taskId, {
        toPrincipalId: assistToPrincipalId.trim(),
        summary: assistSummary.trim(),
        blockers: splitCsv(assistBlockers),
        nextSteps: splitCsv(assistNextSteps)
      })
      setAssistingTaskId(null)
      setAssistToPrincipalId('')
      setAssistSummary('')
      setAssistBlockers('')
      setAssistNextSteps('')
      await props.onTasksChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const members = props.members ?? []
  const memberById = new Map(members.map((m) => [m.principalId, m]))

  const archiveTask = async (task: NodeEnvelope) => {
    setBusy(true)
    setError(null)
    try {
      await props.api.updateNode(task.id, task.version, { status: 'archived' })
      setNotice(`Archived "${task.title}".`)
      await props.onTasksChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const deleteTask = async (task: NodeEnvelope) => {
    setBusy(true)
    setError(null)
    try {
      await props.api.deleteNode(task.id, task.version)
      setNotice(`Deleted "${task.title}".`)
      await props.onTasksChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const filteredTasks = props.tasks.filter((task) => {
    if (hideClosed && (task.status === 'done' || task.status === 'archived')) return false
    const q = searchQuery.trim().toLowerCase()
    if (q && !task.title.toLowerCase().includes(q) && !task.key.toLowerCase().includes(q)) return false
    if (ownerFilter === 'all') return true
    const assigneeId = typeof task.meta.assignee === 'string' && task.meta.assignee ? task.meta.assignee : task.leaseOwner
    if (ownerFilter === 'unassigned') return !assigneeId
    if (!assigneeId) return false
    const m = memberById.get(assigneeId)
    return m?.kind === ownerFilter
  })

  return (
    <section className="w-full p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{props.simpleMode ? '✅ My Tasks' : 'Task Board'}</h1>
          <p className="text-sm mt-0.5" style={{ color: 'var(--text-secondary)' }}>
            {props.simpleMode
              ? 'Add a task, drag it to Doing, and click ✓ Done when finished.'
              : 'Drag tasks between columns, click ✓ Done when finished, or assign work to teammates and AI.'}
          </p>
        </div>

        <form onSubmit={(e) => void createTask(e)} className="flex flex-wrap items-center gap-2.5">
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={props.simpleMode ? 'What needs to be done?' : 'New task title…'}
            className="rounded-xl border px-3.5 py-2 text-sm min-w-[220px]"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          />
          {!props.simpleMode && (
            <input
              type="text"
              value={criteria}
              onChange={(e) => setCriteria(e.target.value)}
              placeholder="Acceptance criteria (optional)…"
              className="rounded-xl border px-3.5 py-2 text-sm min-w-[220px]"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
          )}
          <button
            type="submit"
            disabled={busy}
            className="px-4 py-2 rounded-xl text-sm font-semibold text-white cursor-pointer"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            {props.simpleMode ? '+ Add Task' : 'Create task'}
          </button>
        </form>
      </div>

      {/* Filter bar (Humans vs Agents vs Unassigned) */}
      {!props.simpleMode && (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              ['all', `All (${props.tasks.length})`],
              ['human', 'Humans'],
              ['agent', 'AI Agents'],
              ['unassigned', 'Unassigned']
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setOwnerFilter(id)}
              className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
              style={{
                backgroundColor: ownerFilter === id ? 'var(--accent)' : 'var(--surface-1)',
                borderColor: ownerFilter === id ? 'var(--accent)' : 'var(--border)',
                color: ownerFilter === id ? '#fff' : 'var(--text-secondary)'
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-[6px] border overflow-hidden text-xs" style={{ borderColor: 'var(--border)' }}>
            <button
              type="button"
              onClick={() => setViewMode('board')}
              className="px-2.5 py-1 cursor-pointer"
              style={{
                backgroundColor: viewMode === 'board' ? 'var(--accent)' : 'var(--surface-1)',
                color: viewMode === 'board' ? '#fff' : 'var(--text-secondary)'
              }}
            >
              Board
            </button>
            <button
              type="button"
              onClick={() => setViewMode('list')}
              className="px-2.5 py-1 cursor-pointer"
              style={{
                backgroundColor: viewMode === 'list' ? 'var(--accent)' : 'var(--surface-1)',
                color: viewMode === 'list' ? '#fff' : 'var(--text-secondary)'
              }}
            >
              List
            </button>
          </div>
          {!props.simpleMode && viewMode === 'board' && (
            <button
              type="button"
              onClick={() => setAllColumns((v) => !v)}
              className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
              style={{
                backgroundColor: allColumns ? 'var(--accent)' : 'var(--surface-1)',
                borderColor: allColumns ? 'var(--accent)' : 'var(--border)',
                color: allColumns ? '#fff' : 'var(--text-secondary)'
              }}
              title="Switch between clean 4-column screen-fit board and all 7 granular workflow columns"
            >
              {allColumns ? 'All 7 Columns' : '4-Col Fit'}
            </button>
          )}
          <button
            type="button"
            onClick={() => setHideClosed((v) => !v)}
            className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
            style={{
              backgroundColor: hideClosed ? 'var(--accent)' : 'var(--surface-1)',
              borderColor: hideClosed ? 'var(--accent)' : 'var(--border)',
              color: hideClosed ? '#fff' : 'var(--text-secondary)'
            }}
          >
            {hideClosed ? 'Hiding Done/Archived' : 'Hide Done'}
          </button>
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filter tasks…"
            className="rounded-[6px] border px-2.5 py-1 text-xs w-52"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          />
        </div>
      </div>
      )}

      {notice && (
        <div
          className="rounded-[6px] border px-3 py-2 text-xs"
          style={{ borderColor: 'var(--success)', color: 'var(--success)', backgroundColor: 'var(--surface-2)' }}
        >
          {notice}
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-[6px] border px-3 py-2 text-xs"
          style={{ borderColor: 'var(--danger)', color: 'var(--danger)', backgroundColor: 'var(--surface-2)' }}
        >
          {error}
        </div>
      )}

      {viewMode === 'list' ? (
        <div
          className="rounded-[10px] border overflow-x-auto"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
        >
          <table className="w-full text-xs text-left border-collapse">
            <thead>
              <tr className="border-b" style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}>
                <th className="px-3 py-2 font-semibold">Task</th>
                <th className="px-3 py-2 font-semibold">Status</th>
                <th className="px-3 py-2 font-semibold">Owner / Lease</th>
                <th className="px-3 py-2 font-semibold text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {filteredTasks.map((task) => (
                <tr key={task.id} className="border-b" style={{ borderColor: 'var(--border)' }}>
                  <td className="px-3 py-2 font-medium">{task.title}</td>
                  <td className="px-3 py-2 font-mono uppercase text-xs">{task.status.replace('_', ' ')}</td>
                  <td className="px-3 py-2">
                    <PrincipalBadge
                      principalId={(typeof task.meta.assignee === 'string' && task.meta.assignee) || task.leaseOwner}
                      members={members}
                      emptyLabel="unassigned"
                    />
                  </td>
                  <td className="px-3 py-2 text-right space-x-1.5 whitespace-nowrap">
                    {task.status !== 'done' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void transition(task.id, 'done')}
                        className="px-2 py-0.5 rounded border cursor-pointer"
                        style={{ borderColor: 'var(--success)', color: 'var(--success)' }}
                      >
                        ✓ Done
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void archiveTask(task)}
                      className="px-2 py-0.5 rounded border cursor-pointer"
                      style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                    >
                      Archive
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void deleteTask(task)}
                      className="px-2 py-0.5 rounded border cursor-pointer"
                      style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
      <div
        className={
          props.simpleMode
            ? 'grid grid-cols-1 md:grid-cols-3 gap-4 pb-4 items-start'
            : allColumns
              ? 'flex gap-3.5 overflow-x-auto pb-4 items-start'
              : 'grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3.5 pb-4 items-start'
        }
      >
        {(props.simpleMode
          ? (['backlog', 'in_progress', 'done'] as const)
          : allColumns
            ? COLUMNS
            : (['backlog', 'in_progress', 'awaiting_review', 'done'] as const)
        ).map((col) => {
          const items = props.simpleMode
            ? filteredTasks.filter((task) => {
                if (col === 'backlog') return task.status === 'backlog' || task.status === 'assigned'
                if (col === 'in_progress') return task.status === 'in_progress' || task.status === 'awaiting_review' || task.status === 'needs_assistance' || task.status === 'blocked'
                return task.status === 'done'
              })
            : allColumns
              ? filteredTasks.filter((task) => task.status === col)
              : filteredTasks.filter((task) => {
                  if (col === 'backlog') return task.status === 'backlog' || task.status === 'assigned'
                  if (col === 'in_progress') return task.status === 'in_progress'
                  if (col === 'awaiting_review') {
                    return task.status === 'awaiting_review' || task.status === 'needs_assistance' || task.status === 'blocked'
                  }
                  return task.status === 'done'
                })
          const colTitle = props.simpleMode
            ? col === 'backlog'
              ? '📋 To Do'
              : col === 'in_progress'
                ? '⚡ Doing'
                : '✅ Done'
            : allColumns
              ? col.replace('_', ' ')
              : col === 'backlog'
                ? '📋 To Do / Backlog'
                : col === 'in_progress'
                  ? '⚡ In Progress'
                  : col === 'awaiting_review'
                    ? '👀 Review & Blocked'
                    : '✅ Done'
          const isDropTarget = dragOverCol === col
          return (
            <div
              key={col}
              onDragOver={(e) => {
                if (e.dataTransfer.types.includes('text/opendkg-node-id')) {
                  e.preventDefault()
                  if (dragOverCol !== col) setDragOverCol(col)
                }
              }}
              onDragLeave={() => {
                if (dragOverCol === col) setDragOverCol(null)
              }}
              onDrop={(e) => {
                e.preventDefault()
                setDragOverCol(null)
                const taskId = e.dataTransfer.getData('text/opendkg-node-id')
                const dragged = props.tasks.find((t) => t.id === taskId)
                if (dragged && dragged.status !== col) {
                  void transition(taskId, col)
                }
              }}
              className={`${props.simpleMode || !allColumns ? 'min-w-0' : 'w-[300px] shrink-0'} max-h-[75vh] flex flex-col rounded-2xl border p-4 space-y-3 transition-colors overflow-hidden swarm-card`}
              style={{
                borderColor: isDropTarget ? 'var(--accent)' : 'var(--border)',
                boxShadow: isDropTarget ? '0 0 0 2px var(--accent)' : undefined
              }}
            >
              <div className="flex items-center justify-between text-sm font-bold uppercase tracking-wider shrink-0" style={{ color: 'var(--text-secondary)' }}>
                <span>{colTitle}</span>
                <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold" style={{ backgroundColor: 'var(--surface-2)', color: 'var(--text-primary)' }}>{items.length}</span>
              </div>

              {items.length === 0 ? (
                <p className="text-sm py-3" style={{ color: 'var(--text-disabled)' }}>
                  Empty
                </p>
              ) : (
                <div className="space-y-2.5 overflow-y-auto overflow-x-hidden pr-1 flex-1 min-h-0">
                  {items.map((task) => (
                    <div
                      key={task.id}
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData('text/opendkg-node-id', task.id)
                        setOpenDkgDragData(e, {
                          sourceKind: 'task',
                          id: task.id,
                          title: task.title,
                          body: task.body || task.title
                        })
                      }}
                      className="rounded-xl border p-4 space-y-2.5 text-sm cursor-grab active:cursor-grabbing min-w-0 overflow-hidden"
                      style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="font-semibold text-[15.5px] leading-snug">{task.title}</div>
                        {typeof task.meta.parentTaskId === 'string' && task.meta.parentTaskId && (
                          <span
                            className="px-2 py-0.5 rounded-full border text-xs"
                            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                          >
                            Subtask
                          </span>
                        )}
                      </div>
                      {(() => {
                        const activeOwnerId =
                          task.leaseOwner ||
                          (typeof task.meta.assignee === 'string' && task.meta.assignee ? task.meta.assignee : null)
                        return (
                          <div className="flex flex-wrap items-center gap-1.5 text-xs min-w-0">
                            <span
                              className="inline-flex flex-wrap items-center gap-1.5 px-2.5 py-1 rounded-full border font-medium max-w-full break-words"
                              style={{
                                borderColor: activeOwnerId ? 'var(--accent)' : 'var(--border)',
                                backgroundColor: activeOwnerId ? 'rgba(99, 102, 241, 0.12)' : 'var(--surface-1)',
                                color: activeOwnerId ? 'var(--text-primary)' : 'var(--text-disabled)'
                              }}
                              title="Who is currently working on this task"
                            >
                              <span className="shrink-0">{activeOwnerId ? 'Working:' : '⚪'}</span>
                              <PrincipalBadge principalId={activeOwnerId} members={members} emptyLabel="Unassigned" />
                            </span>
                            {!props.simpleMode && task.leaseOwner && typeof task.meta.assignee === 'string' && task.meta.assignee && task.meta.assignee !== task.leaseOwner && (
                              <span style={{ color: 'var(--text-disabled)' }}>
                                · Assignee: <PrincipalBadge principalId={task.meta.assignee} members={members} emptyLabel="none" />
                              </span>
                            )}
                          </div>
                        )
                      })()}

                      <div className="flex flex-wrap gap-1.5">
                        {props.simpleMode ? (
                          <>
                            {!task.leaseOwner && task.status !== 'done' && (
                              <button
                                type="button"
                                disabled={busy}
                                aria-label="Claim"
                                onClick={() => void claim(task.id)}
                                className="px-2.5 py-1 rounded border font-medium cursor-pointer"
                                style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }}
                              >
                                ▶ Start
                              </button>
                            )}
                            {task.status !== 'done' && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void transition(task.id, 'done')}
                                title="Mark task as completed"
                                className="px-2.5 py-1 rounded border font-medium cursor-pointer"
                                style={{ borderColor: 'var(--success)', color: 'var(--success)' }}
                              >
                                ✓ Done
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void deleteTask(task)}
                              title="Delete this task"
                              className="px-2 py-1 rounded border cursor-pointer"
                              style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                            >
                              Delete
                            </button>
                          </>
                        ) : (
                          <>
                            {!task.leaseOwner && task.status !== 'done' && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void claim(task.id)}
                                className="px-2 py-0.5 rounded border cursor-pointer"
                                style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }}
                              >
                                Claim
                              </button>
                            )}
                            {task.leaseOwner === props.principalId && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void release(task.id)}
                                className="px-2 py-0.5 rounded border cursor-pointer"
                                style={{ borderColor: 'var(--border)' }}
                              >
                                Release
                              </button>
                            )}
                            {task.status === 'in_progress' && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void transition(task.id, 'awaiting_review')}
                                className="px-2 py-0.5 rounded border cursor-pointer"
                                style={{ borderColor: 'var(--border)' }}
                              >
                                Review
                              </button>
                            )}
                            {task.status === 'in_progress' && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  setAssistingTaskId(assistingTaskId === task.id ? null : task.id)
                                  setDelegatingTaskId(null)
                                  setBlockingTaskId(null)
                                }}
                                className="px-2 py-0.5 rounded border cursor-pointer"
                                style={{ borderColor: 'var(--border)', color: 'var(--warning)' }}
                              >
                                Need help
                              </button>
                            )}
                            {task.status === 'awaiting_review' && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void transition(task.id, 'done')}
                                className="px-2 py-0.5 rounded border cursor-pointer"
                                style={{ borderColor: 'var(--success)', color: 'var(--success)' }}
                              >
                                Mark done
                              </button>
                            )}
                            {task.status !== 'done' && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  setDelegatingTaskId(delegatingTaskId === task.id ? null : task.id)
                                  setAssistingTaskId(null)
                                  setBlockingTaskId(null)
                                }}
                                className="px-2 py-0.5 rounded border cursor-pointer"
                                style={{ borderColor: 'var(--border)' }}
                              >
                                Delegate
                              </button>
                            )}
                            {task.status !== 'done' && task.status !== 'blocked' && (
                              <button
                                type="button"
                                onClick={() => setBlockingTaskId(task.id)}
                                className="px-2 py-0.5 rounded border cursor-pointer"
                                style={{ borderColor: 'var(--border)', color: 'var(--warning)' }}
                              >
                                Block
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void sendTaskToSidekick(task)}
                              title="Send this task to your floating DKG Sidekick desktop companion"
                              className="px-2 py-0.5 rounded border cursor-pointer"
                              style={{ borderColor: 'var(--border)', color: 'var(--accent)' }}
                            >
                              → Sidekick
                            </button>
                            {task.status !== 'done' && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void transition(task.id, 'done')}
                                title="Mark task as completed"
                                className="px-2 py-0.5 rounded border cursor-pointer"
                                style={{ borderColor: 'var(--success)', color: 'var(--success)' }}
                              >
                                ✓ Done
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void archiveTask(task)}
                              title="Archive this task"
                              className="px-2 py-0.5 rounded border cursor-pointer"
                              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                            >
                              Archive
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void deleteTask(task)}
                              title="Delete this task"
                              className="px-2 py-0.5 rounded border cursor-pointer"
                              style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                            >
                              Delete
                            </button>
                            <button
                              type="button"
                              onClick={() => props.onOpenDrawer(task, 'chat')}
                              className="px-2 py-0.5 rounded border cursor-pointer"
                              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                            >
                              Chat
                            </button>
                          </>
                        )}
                      </div>

                      {delegatingTaskId === task.id && (
                        <div className="space-y-1.5 pt-1">
                          <input
                            type="text"
                            value={delegateTitle}
                            onChange={(e) => setDelegateTitle(e.target.value)}
                            placeholder="Subtask title…"
                            className="w-full rounded border px-2 py-1 text-xs"
                            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                          />
                          <input
                            type="text"
                            value={delegateCriteria}
                            onChange={(e) => setDelegateCriteria(e.target.value)}
                            placeholder="Acceptance criteria (optional)…"
                            className="w-full rounded border px-2 py-1 text-xs"
                            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                          />
                          {members.length > 0 ? (
                            <select
                              aria-label="Delegate assignee"
                              value={delegateAssignee}
                              onChange={(e) => setDelegateAssignee(e.target.value)}
                              className="w-full rounded border px-2 py-1 text-xs"
                              style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                            >
                              <option value="">Unassigned</option>
                              {members.map((m) => (
                                <option key={m.membershipId} value={m.principalId}>
                                  {m.displayName} ({m.kind})
                                </option>
                              ))}
                            </select>
                          ) : (
                            <input
                              type="text"
                              value={delegateAssignee}
                              onChange={(e) => setDelegateAssignee(e.target.value)}
                              placeholder="Assignee principal ID (optional)…"
                              className="w-full rounded border px-2 py-1 text-xs"
                              style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                            />
                          )}
                          <div className="flex gap-1">
                            <button
                              type="button"
                              disabled={busy || !delegateTitle.trim()}
                              onClick={() => void submitDelegation(task.id)}
                              className="px-2 py-0.5 rounded text-white cursor-pointer disabled:opacity-50"
                              style={{ backgroundColor: 'var(--accent)' }}
                            >
                              Create subtask
                            </button>
                            <button
                              type="button"
                              onClick={() => setDelegatingTaskId(null)}
                              className="px-2 py-0.5 rounded border cursor-pointer"
                              style={{ borderColor: 'var(--border)' }}
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}

                      {assistingTaskId === task.id && (
                        <div className="space-y-1.5 pt-1">
                          {members.length > 0 ? (
                            <select
                              aria-label="Assistance recipient"
                              value={assistToPrincipalId}
                              onChange={(e) => setAssistToPrincipalId(e.target.value)}
                              className="w-full rounded border px-2 py-1 text-xs"
                              style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                            >
                              <option value="">Select helper…</option>
                              {members.map((m) => (
                                <option key={m.membershipId} value={m.principalId}>
                                  {m.displayName} ({m.kind})
                                </option>
                              ))}
                            </select>
                          ) : (
                            <input
                              type="text"
                              aria-label="Assistance recipient"
                              value={assistToPrincipalId}
                              onChange={(e) => setAssistToPrincipalId(e.target.value)}
                              placeholder="Helper principal ID…"
                              className="w-full rounded border px-2 py-1 text-xs"
                              style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                            />
                          )}
                          <input
                            type="text"
                            value={assistSummary}
                            onChange={(e) => setAssistSummary(e.target.value)}
                            placeholder="Assistance summary…"
                            className="w-full rounded border px-2 py-1 text-xs"
                            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                          />
                          <input
                            type="text"
                            value={assistBlockers}
                            onChange={(e) => setAssistBlockers(e.target.value)}
                            placeholder="Blockers (comma-separated)…"
                            className="w-full rounded border px-2 py-1 text-xs"
                            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                          />
                          <input
                            type="text"
                            value={assistNextSteps}
                            onChange={(e) => setAssistNextSteps(e.target.value)}
                            placeholder="Next steps (comma-separated)…"
                            className="w-full rounded border px-2 py-1 text-xs"
                            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                          />
                          <div className="flex gap-1">
                            <button
                              type="button"
                              disabled={busy || !assistToPrincipalId.trim() || !assistSummary.trim()}
                              onClick={() => void submitAssistance(task.id)}
                              className="px-2 py-0.5 rounded text-white cursor-pointer disabled:opacity-50"
                              style={{ backgroundColor: 'var(--warning)' }}
                            >
                              Request help
                            </button>
                            <button
                              type="button"
                              onClick={() => setAssistingTaskId(null)}
                              className="px-2 py-0.5 rounded border cursor-pointer"
                              style={{ borderColor: 'var(--border)' }}
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}

                      {blockingTaskId === task.id && (
                        <div className="space-y-1.5 pt-1">
                          <input
                            type="text"
                            value={blockReason}
                            onChange={(e) => setBlockReason(e.target.value)}
                            placeholder="Blocker reason…"
                            className="w-full rounded border px-2 py-1 text-xs"
                            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                          />
                          <div className="flex gap-1">
                            <button
                              type="button"
                              onClick={() => void transition(task.id, 'blocked', blockReason)}
                              className="px-2 py-0.5 rounded text-white cursor-pointer"
                              style={{ backgroundColor: 'var(--warning)' }}
                            >
                              Confirm block
                            </button>
                            <button
                              type="button"
                              onClick={() => setBlockingTaskId(null)}
                              className="px-2 py-0.5 rounded border cursor-pointer"
                              style={{ borderColor: 'var(--border)' }}
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )
        })}
      </div>
      )}
    </section>
  )
}
