import { useEffect, useState } from 'react'
import { formatErrorSentence, type ApiClient } from '../api/client'
import type { HeatmapCell, LedgerEventRow, MemberRow, ModuleRow } from '../api/types'

interface LedgerViewProps {
  api: ApiClient
  workspaceId: string
  members: MemberRow[]
  modules: ModuleRow[]
  onRolledBack: () => Promise<void>
}

export function LedgerView(props: LedgerViewProps) {
  const [groupBy, setGroupBy] = useState<'principal' | 'module'>('principal')
  const [filterPrincipal, setFilterPrincipal] = useState('')
  const [filterModule, setFilterModule] = useState('')
  const [filterType, setFilterType] = useState('')
  const [heatmap, setHeatmap] = useState<HeatmapCell[]>([])
  const [events, setEvents] = useState<LedgerEventRow[]>([])
  const [confirmRollback, setConfirmRollback] = useState<{
    nodeId: string
    nodeTitle: string
    targetVersion: number
  } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const load = async () => {
    try {
      const [heatRes, evtRes] = await Promise.all([
        props.api.getHeatmap(props.workspaceId, groupBy),
        props.api.listLedger(props.workspaceId, {
          principalId: filterPrincipal || undefined,
          moduleId: filterModule || undefined,
          type: filterType || undefined,
          limit: 100
        })
      ])
      setHeatmap(heatRes.items)
      setEvents(evtRes.items)
    } catch (err) {
      setError(formatErrorSentence(err))
    }
  }

  useEffect(() => {
    void load()
  }, [props.workspaceId, groupBy, filterPrincipal, filterModule, filterType])

  const executeRollback = async () => {
    if (!confirmRollback) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const updated = await props.api.rollbackNode(confirmRollback.nodeId, confirmRollback.targetVersion)
      setNotice(`Restored "${updated.title || updated.key}" to version ${confirmRollback.targetVersion} (now v${updated.version}).`)
      setConfirmRollback(null)
      await load()
      await props.onRolledBack()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="max-w-[1100px] mx-auto p-6 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Activity Ledger</h1>
          <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
            Append-only activity timeline, contributor heatmap, and version rollback.
          </p>
        </div>

        <div className="flex flex-wrap gap-2 text-xs">
          <select
            value={groupBy}
            onChange={(e) => setGroupBy(e.target.value as 'principal' | 'module')}
            aria-label="Heatmap grouping"
            className="rounded-[6px] border px-2 py-1"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value="principal">Heatmap by principal</option>
            <option value="module">Heatmap by module</option>
          </select>

          <select
            value={filterPrincipal}
            onChange={(e) => setFilterPrincipal(e.target.value)}
            aria-label="Filter by principal"
            className="rounded-[6px] border px-2 py-1"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value="">All principals</option>
            {props.members.map((m) => (
              <option key={m.membershipId} value={m.principalId}>
                {m.displayName}
              </option>
            ))}
          </select>

          <select
            value={filterModule}
            onChange={(e) => setFilterModule(e.target.value)}
            aria-label="Filter by module"
            className="rounded-[6px] border px-2 py-1"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value="">All modules</option>
            {props.modules.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>

          <select
            value={filterType}
            onChange={(e) => setFilterType(e.target.value)}
            aria-label="Filter by event type"
            className="rounded-[6px] border px-2 py-1"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value="">All event types</option>
            <option value="node.created">node.created</option>
            <option value="node.updated">node.updated</option>
            <option value="node.reverted">node.reverted</option>
            <option value="node.deleted">node.deleted</option>
            <option value="node.linked">node.linked</option>
          </select>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-[6px] border px-3 py-2 text-xs" style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}>
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-[6px] border px-3 py-2 text-xs" style={{ borderColor: 'var(--success)', color: 'var(--success)' }}>
          {notice}
        </div>
      )}

      {/* Heatmap */}
      <div className="rounded-[10px] border p-4 space-y-2" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
        <h2 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
          Contribution Heatmap (30 days)
        </h2>
        {heatmap.length === 0 ? (
          <p className="text-xs" style={{ color: 'var(--text-disabled)' }}>
            No recorded events in the selected window.
          </p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {heatmap.map((cell, idx) => (
              <div
                key={`${cell.day}-${cell.bucket}-${idx}`}
                className="rounded-[6px] border px-2.5 py-1.5 text-xs"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
              >
                <span className="font-mono">{cell.day}</span> ·{' '}
                <span>{cell.bucket.slice(0, 10)}</span> ·{' '}
                <strong style={{ color: 'var(--accent)' }}>{cell.count}</strong>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Confirm rollback dialog */}
      {confirmRollback && (
        <div
          role="dialog"
          aria-modal="true"
          className="rounded-[10px] border p-4 space-y-3"
          style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--warning)' }}
        >
          <div className="text-sm font-semibold">Confirm rollback</div>
          <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
            Restores <strong>{confirmRollback.nodeTitle}</strong> to version {confirmRollback.targetVersion}. This appends a new revision and records a <code>node.reverted</code> entry without deleting history.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void executeRollback()}
              className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer"
              style={{ backgroundColor: 'var(--warning)' }}
            >
              Restore to v{confirmRollback.targetVersion}
            </button>
            <button
              type="button"
              onClick={() => setConfirmRollback(null)}
              className="px-3 py-1.5 rounded-[6px] border text-xs cursor-pointer"
              style={{ borderColor: 'var(--border)' }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Timeline */}
      <div className="rounded-[10px] border p-4 space-y-2" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
        <h2 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
          Timeline ({events.length})
        </h2>
        <ul className="divide-y" style={{ borderColor: 'var(--border)' }}>
          {events.map((evt) => {
            const payloadVersion = typeof evt.payload.version === 'number' ? evt.payload.version : null
            const canRollback =
              evt.nodeId && payloadVersion !== null && payloadVersion > 1 && evt.type === 'node.updated'
            return (
              <li key={evt.id} className="py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="space-y-0.5">
                  <div>
                    <span className="font-mono font-semibold">{evt.type}</span>
                    {evt.nodeTitle && <span className="ml-2">· {evt.nodeTitle}</span>}
                    {payloadVersion !== null && (
                      <span className="ml-2" style={{ color: 'var(--text-secondary)' }}>
                        (v{payloadVersion})
                      </span>
                    )}
                  </div>
                  <div style={{ color: 'var(--text-disabled)' }}>
                    #{evt.seq} · {evt.principalId.slice(0, 10)} · {new Date(evt.createdAt).toLocaleString()}
                  </div>
                </div>

                {canRollback && (
                  <button
                    type="button"
                    onClick={() =>
                      setConfirmRollback({
                        nodeId: evt.nodeId!,
                        nodeTitle: evt.nodeTitle || evt.nodeKey || evt.nodeId!,
                        targetVersion: payloadVersion - 1
                      })
                    }
                    className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  >
                    Rollback to v{payloadVersion - 1}
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      </div>
    </section>
  )
}
