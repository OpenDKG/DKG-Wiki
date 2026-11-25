import { useState, type FormEvent } from 'react'
import { formatErrorSentence, type ApiClient } from '../api/client'
import type { NodeEnvelope } from '../api/types'

interface TaskBoardViewProps {
  api: ApiClient
  workspaceId: string
  projectId: string
  moduleId: string | null
  principalId: string
  tasks: NodeEnvelope[]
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
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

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

  return (
    <section className="max-w-[1280px] mx-auto p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Task Board</h1>
          <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
            Claim a lease before executing work; transitions enforce artifact and reviewer checks.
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

      {error && (
        <div
          role="alert"
          className="rounded-[6px] border px-3 py-2 text-xs"
          style={{ borderColor: 'var(--danger)', color: 'var(--danger)', backgroundColor: 'var(--surface-2)' }}
        >
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
        {COLUMNS.map((col) => {
          const items = props.tasks.filter((task) => task.status === col)
          return (
            <div
              key={col}
              className="rounded-[10px] border p-3 space-y-2.5"
              style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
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
                      <div className="font-medium">{task.title}</div>
                      <div style={{ color: 'var(--text-disabled)' }}>
                        Lease: {task.leaseOwner ? task.leaseOwner.slice(0, 10) : 'none'}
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
                          onClick={() => props.onOpenDrawer(task, 'chat')}
                          className="px-2 py-0.5 rounded border cursor-pointer"
                          style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                        >
                          Chat
                        </button>
                      </div>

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
