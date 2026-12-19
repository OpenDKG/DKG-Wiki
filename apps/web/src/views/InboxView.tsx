// SPDX-License-Identifier: GPL-3.0-or-later
import { useState, type FormEvent } from 'react'
import { formatErrorSentence, type ApiClient } from '../api/client'
import type { MemberRow, NodeEnvelope } from '../api/types'
import { setOpenDkgDragData, slugifyKey } from '../lib/dnd'

interface InboxViewProps {
  api: ApiClient
  simpleMode?: boolean
  workspaceId: string
  projectId: string
  moduleId: string | null
  members: MemberRow[]
  handoffs: NodeEnvelope[]
  onOpenDrawer: (node: NodeEnvelope, tab: 'chat' | 'history' | 'links' | 'provenance') => void
  onChanged: () => Promise<void>
}

export function InboxView(props: InboxViewProps) {
  const [toPrincipalId, setToPrincipalId] = useState('')
  const [summary, setSummary] = useState('')
  const [blocker, setBlocker] = useState('')
  const [nextStep, setNextStep] = useState('')
  const [inboxFilter, setInboxFilter] = useState<'all' | 'pending' | 'agent' | 'human'>('all')
  const [inboxSort, setInboxSort] = useState<'newest' | 'oldest' | 'sender' | 'status'>('newest')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const approveWorkflowHandoff = async (handoff: NodeEnvelope) => {
    const workflowId = typeof handoff.meta.workflowId === 'string' ? handoff.meta.workflowId : ''
    if (!workflowId) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await props.api.runWorkflow(workflowId, {
        input: handoff.title,
        humanApproved: true
      })
      await props.api.closeHandoff(handoff.id)
      setNotice(
        `Curator approved "${handoff.title}". Workflow run ${res.run.id} completed (${res.run.steps.length} steps).`
      )
      await props.onChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const memberById = new Map(props.members.map((m) => [m.principalId, m]))
  const filteredHandoffs = props.handoffs
    .filter((h) => {
      if (inboxFilter === 'pending') return h.status === 'sent'
      if (inboxFilter === 'agent') return memberById.get(h.createdBy)?.kind === 'agent'
      if (inboxFilter === 'human') return (memberById.get(h.createdBy)?.kind ?? 'human') === 'human'
      return true
    })
    .sort((a, b) => {
      if (inboxSort === 'oldest') return Date.parse(a.createdAt) - Date.parse(b.createdAt)
      if (inboxSort === 'sender') {
        const sa = memberById.get(a.createdBy)?.displayName ?? a.createdBy
        const sb = memberById.get(b.createdBy)?.displayName ?? b.createdBy
        return sa.localeCompare(sb)
      }
      if (inboxSort === 'status') return a.status.localeCompare(b.status)
      return Date.parse(b.createdAt) - Date.parse(a.createdAt)
    })

  const saveHandoffToDocuments = async (handoff: NodeEnvelope) => {
    setBusy(true)
    setError(null)
    try {
      await props.api.createNode({
        type: 'page',
        workspaceId: props.workspaceId,
        projectId: props.projectId,
        moduleId: props.moduleId,
        key: `handoffs/${slugifyKey(handoff.title, 'handoff')}`,
        title: handoff.title,
        body: handoff.body || `# ${handoff.title}\n\nSaved from Inbox Handoff (${handoff.id}).`,
        status: 'draft',
        meta: { docCategory: 'handoffs', sourceHandoffId: handoff.id }
      })
      setNotice(`Saved "${handoff.title}" to Documents → Handoffs.`)
      await props.onChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const sendHandoff = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await props.api.createHandoff({
        workspaceId: props.workspaceId,
        projectId: props.projectId,
        moduleId: props.moduleId,
        toPrincipalId,
        summary: summary.trim(),
        blockers: blocker.trim() ? [blocker.trim()] : [],
        nextSteps: nextStep.trim() ? [nextStep.trim()] : []
      })
      setSummary('')
      setBlocker('')
      setNextStep('')
      await props.onChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const ack = async (id: string) => {
    setBusy(true)
    setError(null)
    try {
      await props.api.ackHandoff(id)
      await props.onChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const close = async (id: string) => {
    setBusy(true)
    setError(null)
    try {
      await props.api.closeHandoff(id)
      await props.onChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="w-full p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{props.simpleMode ? 'Messages & Requests' : 'Handoff & Approval Inbox'}</h1>
          <p className="text-sm mt-0.5" style={{ color: 'var(--text-secondary)' }}>
            {props.simpleMode
              ? 'Messages, tasks, and approvals waiting for you from your team and AI helpers.'
              : 'Messages, tasks, and approval requests waiting for you from teammates and AI.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              ['all', `All (${props.handoffs.length})`],
              ['pending', `Needs Action (${props.handoffs.filter((h) => h.status === 'sent').length})`],
              ['agent', 'From Agents'],
              ['human', 'From Humans']
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setInboxFilter(id)}
              className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
              style={{
                backgroundColor: inboxFilter === id ? 'var(--accent)' : 'var(--surface-1)',
                borderColor: inboxFilter === id ? 'var(--accent)' : 'var(--border)',
                color: inboxFilter === id ? '#fff' : 'var(--text-secondary)'
              }}
            >
              {label}
            </button>
          ))}
          <select
            aria-label="Sort inbox"
            value={inboxSort}
            onChange={(e) => setInboxSort(e.target.value as 'newest' | 'oldest' | 'sender' | 'status')}
            className="rounded-[6px] border px-2 py-1 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value="newest">Sort: Newest</option>
            <option value="oldest">Sort: Oldest</option>
            <option value="sender">Sort: Sender</option>
            <option value="status">Sort: Status</option>
          </select>
        </div>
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

      {notice && (
        <div
          className="rounded-[6px] border px-3 py-2 text-xs"
          style={{ borderColor: 'var(--success)', color: 'var(--success)', backgroundColor: 'var(--surface-2)' }}
        >
          {notice}
        </div>
      )}

      <div className="space-y-3">
        {filteredHandoffs.length === 0 ? (
          <div className="rounded-[10px] border p-5 text-sm" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-secondary)' }}>
            Inbox clear. No pending handoffs require your response right now.
          </div>
        ) : (
          filteredHandoffs.map((handoff) => {
            const ageHours = (Date.now() - new Date(handoff.createdAt).getTime()) / 3_600_000
            const overdue = handoff.status === 'sent' && ageHours >= 24
            const blockers = Array.isArray(handoff.meta.blockers) ? (handoff.meta.blockers as string[]) : []
            const nextSteps = Array.isArray(handoff.meta.nextSteps) ? (handoff.meta.nextSteps as string[]) : []
            const sender = memberById.get(handoff.createdBy)
            const fromAgent = sender?.kind === 'agent'

            return (
              <div
                key={handoff.id}
                draggable
                onDragStart={(ev) =>
                  setOpenDkgDragData(ev, {
                    sourceKind: 'handoff',
                    id: handoff.id,
                    title: handoff.title,
                    body: handoff.body || handoff.title,
                    docCategory: 'handoffs'
                  })
                }
                title="Drag this handoff into the Draft Tray or onto Documents / Task Board in the sidebar"
                className="rounded-[10px] border p-4 space-y-2.5 cursor-grab active:cursor-grabbing"
                style={{
                  backgroundColor: 'var(--surface-1)',
                  borderColor: overdue ? 'var(--warning)' : 'var(--border)'
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className="px-1.5 py-0.5 rounded text-xs uppercase font-semibold"
                      style={{
                        backgroundColor: fromAgent ? 'rgba(139, 92, 246, 0.18)' : 'rgba(16, 185, 129, 0.14)',
                        color: fromAgent ? '#a78bfa' : '#34d399'
                      }}
                    >
                      {fromAgent ? `Agent · ${sender?.displayName ?? 'AI'}` : sender?.displayName ?? 'Teammate'}
                    </span>
                    <span className="text-sm font-semibold">{handoff.title}</span>
                    <span className="px-2 py-0.5 rounded border text-xs" style={{ borderColor: 'var(--border)' }}>
                      {handoff.status}
                    </span>
                    {overdue && (
                      <span
                        className="px-2 py-0.5 rounded text-xs font-medium"
                        style={{ backgroundColor: 'var(--surface-2)', color: 'var(--warning)' }}
                      >
                        Overdue (&gt;24h unacknowledged)
                      </span>
                    )}
                  </div>
                  <span className="text-xs" style={{ color: 'var(--text-disabled)' }}>
                    {new Date(handoff.createdAt).toLocaleString()}
                  </span>
                </div>

                {blockers.length > 0 && (
                  <div className="text-xs">
                    <strong style={{ color: 'var(--danger)' }}>Blockers:</strong> {blockers.join(', ')}
                  </div>
                )}
                {nextSteps.length > 0 && (
                  <div className="text-xs">
                    <strong style={{ color: 'var(--accent)' }}>Next steps:</strong> {nextSteps.join(', ')}
                  </div>
                )}

                <div className="flex flex-wrap gap-2 pt-1">
                  {typeof handoff.meta.workflowId === 'string' && handoff.meta.workflowId && handoff.status !== 'closed' && (
                    <button
                      type="button"
                      disabled={busy}
                      title="Approve this Human Curator Gate and resume the paused workflow to SWM / Verified Memory"
                      onClick={() => void approveWorkflowHandoff(handoff)}
                      className="px-2.5 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
                      style={{ backgroundColor: 'var(--success)' }}
                    >
                      ✓ Approve &amp; Run SWM
                    </button>
                  )}
                  {handoff.status === 'sent' && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void ack(handoff.id)}
                      className="px-2.5 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                      style={{ backgroundColor: 'var(--accent)' }}
                    >
                      Acknowledge
                    </button>
                  )}
                  {handoff.status !== 'closed' && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void close(handoff.id)}
                      className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                      style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    >
                      Close
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => props.onOpenDrawer(handoff, 'chat')}
                    className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                  >
                    Open thread
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void saveHandoffToDocuments(handoff)}
                    title="Save this handoff into the Documents → Handoffs library"
                    className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--accent)' }}
                  >
                    📄 Save to Documents
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true)
                      try {
                        await props.api.deleteNode(handoff.id, handoff.version)
                        setNotice(`Deleted handoff "${handoff.title}".`)
                        await props.onChanged()
                      } catch (err) {
                        setError(formatErrorSentence(err))
                      } finally {
                        setBusy(false)
                      }
                    }}
                    className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                    style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                  >
                    Delete
                  </button>
                </div>
              </div>
            )
          })
        )}
      </div>

      {/* Send handoff form */}
      <form
        onSubmit={(e) => void sendHandoff(e)}
        className="rounded-[10px] border p-4 space-y-3"
        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
      >
        <h2 className="text-sm font-semibold">Send a handoff</h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <select
            value={toPrincipalId}
            onChange={(e) => setToPrincipalId(e.target.value)}
            required
            aria-label="Recipient"
            className="rounded-[6px] border px-2.5 py-1.5 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value="">Select teammate or agent…</option>
            {props.members.map((m) => (
              <option key={m.membershipId} value={m.principalId}>
                {m.displayName} ({m.kind} · {m.role})
              </option>
            ))}
          </select>
          <input
            type="text"
            value={summary}
            onChange={(e) => setSummary(e.target.value)}
            required
            placeholder="Summary of handoff…"
            className="rounded-[6px] border px-2.5 py-1.5 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          />
          <input
            type="text"
            value={blocker}
            onChange={(e) => setBlocker(e.target.value)}
            placeholder="Blocker (optional if next step given)…"
            className="rounded-[6px] border px-2.5 py-1.5 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          />
          <input
            type="text"
            value={nextStep}
            onChange={(e) => setNextStep(e.target.value)}
            placeholder="Next step…"
            className="rounded-[6px] border px-2.5 py-1.5 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          />
        </div>
        <button
          type="submit"
          disabled={busy || !toPrincipalId || !summary.trim()}
          className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
          style={{ backgroundColor: 'var(--accent)' }}
        >
          Send handoff
        </button>
      </form>
    </section>
  )
}
