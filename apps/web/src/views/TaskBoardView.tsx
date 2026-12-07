// SPDX-License-Identifier: GPL-3.0-or-later
import { useState, type FormEvent } from 'react'
import { formatErrorSentence, type ApiClient } from '../api/client'
import type { MemberRow, NodeEnvelope } from '../api/types'
import { PrincipalBadge } from '../components/PrincipalBadge'

interface TaskBoardViewProps {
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
      await props.api.transitionTask(taskId, to, reason)
      setBlockingTaskId(null)
      setBlockReason('')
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

  const filteredTasks = props.tasks.filter((task) => {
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
    <section className="max-w-[1480px] mx-auto p-6 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Task Board</h1>
          <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
            Claim a lease or drag cards across columns; transitions enforce artifact and reviewer checks.
          </p>
        </div>

        <form onSubmit={(e) => void createTask(e)} className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="New task title…"
            className="rounded-[6px] border px-2.5 py-1.5 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          />
          <input
            type="text"
            value={criteria}
            onChange={(e) => setCriteria(e.target.value)}
            placeholder="Acceptance criteria (optional)…"
            className="rounded-[6px] border px-2.5 py-1.5 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          />
          <button
            type="submit"
            disabled={busy}
            className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            Create task
          </button>
        </form>
      </div>

      {/* Filter bar (Humans vs Agents vs Unassigned) */}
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
        <input
          type="search"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="Filter tasks…"
          className="rounded-[6px] border px-2.5 py-1 text-xs w-52"
          style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
        />
      </div>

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

      <div className="flex gap-3.5 overflow-x-auto pb-4 items-start">
        {COLUMNS.map((col) => {
          const items = filteredTasks.filter((task) => task.status === col)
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
              className="w-[276px] shrink-0 rounded-[10px] border p-3 space-y-2.5 transition-colors"
              style={{
                backgroundColor: 'var(--surface-1)',
                borderColor: isDropTarget ? 'var(--accent)' : 'var(--border)',
                boxShadow: isDropTarget ? '0 0 0 1px var(--accent)' : undefined
              }}
            >
              <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
                <span>{col.replace('_', ' ')}</span>
                <span>{items.length}</span>
              </div>

              {items.length === 0 ? (
                <p className="text-xs py-2" style={{ color: 'var(--text-disabled)' }}>
                  Empty
                </p>
              ) : (
                <div className="space-y-2">
                  {items.map((task) => (
                    <div
                      key={task.id}
                      draggable
                      onDragStart={(e) => e.dataTransfer.setData('text/opendkg-node-id', task.id)}
                      className="rounded-[6px] border p-2.5 space-y-2 text-xs"
                      style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1">
                        <div className="font-medium">{task.title}</div>
                        {typeof task.meta.parentTaskId === 'string' && task.meta.parentTaskId && (
                          <span
                            className="px-1.5 py-0.5 rounded border text-[10px]"
                            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                          >
                            Subtask
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5" style={{ color: 'var(--text-disabled)' }}>
                        <span>Lease:</span>
                        <PrincipalBadge principalId={task.leaseOwner} members={members} emptyLabel="none" />
                        {typeof task.meta.assignee === 'string' && task.meta.assignee && (
                          <>
                            <span>· Assignee:</span>
                            <PrincipalBadge principalId={task.meta.assignee} members={members} emptyLabel="unassigned" />
                          </>
                        )}
                      </div>

                      <div className="flex flex-wrap gap-1">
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
                        <button
                          type="button"
                          onClick={() => props.onOpenDrawer(task, 'chat')}
                          className="px-2 py-0.5 rounded border cursor-pointer"
                          style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                        >
                          Chat
                        </button>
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
    </section>
  )
}
