import { useEffect, useState } from 'react'
import { formatErrorSentence, type ApiClient } from '../api/client'
import type {
  HeatmapCell,
  LedgerEventRow,
  LedgerVerifyResult,
  MemberRow,
  ModuleRow,
  NodeRevision
} from '../api/types'
import { computeLineDiff, type DiffLine } from '../lib/diff'

interface LedgerViewProps {
  api: ApiClient
  workspaceId: string
  members: MemberRow[]
  modules: ModuleRow[]
  onRolledBack: () => Promise<void>
}

interface SelectedTarget {
  eventId: string
  nodeId: string
  nodeTitle: string
  targetVersion: number
}

function formatRevisionForDiff(revision: NodeRevision): string {
  const snapshot = revision.snapshot as { title?: unknown; body?: unknown }
  const title = typeof snapshot.title === 'string' ? snapshot.title : ''
  const body = typeof snapshot.body === 'string' ? snapshot.body : ''
  return body ? `Title: ${title}\n\n${body}` : `Title: ${title}`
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
  const [diffState, setDiffState] = useState<{
    loading: boolean
    error: string | null
    currentVersion: number | null
    lines: DiffLine[]
  }>({ loading: false, error: null, currentVersion: null, lines: [] })
  const [selectedTargets, setSelectedTargets] = useState<Record<string, SelectedTarget>>({})
  const [groupReason, setGroupReason] = useState('')
  const [verifyResult, setVerifyResult] = useState<LedgerVerifyResult | null>(null)
  const [verifying, setVerifying] = useState(false)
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
    setVerifyResult(null)
    setSelectedTargets({})
    setGroupReason('')
    setConfirmRollback(null)
  }, [props.workspaceId])

  useEffect(() => {
    void load()
  }, [props.workspaceId, groupBy, filterPrincipal, filterModule, filterType])

  useEffect(() => {
    if (!confirmRollback) {
      setDiffState({ loading: false, error: null, currentVersion: null, lines: [] })
      return
    }

    let cancelled = false
    setDiffState({ loading: true, error: null, currentVersion: null, lines: [] })

    void props.api
      .getRevisions(confirmRollback.nodeId)
      .then((res) => {
        if (cancelled) return
        const revisions = res.items
        const currentRev = [...revisions].sort((a, b) => b.version - a.version)[0]
        const targetRev = revisions.find((r) => r.version === confirmRollback.targetVersion)
        if (!currentRev || !targetRev) {
          setDiffState({
            loading: false,
            error: `Revision v${confirmRollback.targetVersion} is unavailable for diff comparison.`,
            currentVersion: currentRev?.version ?? null,
            lines: []
          })
          return
        }
        const lines = computeLineDiff(formatRevisionForDiff(currentRev), formatRevisionForDiff(targetRev))
        setDiffState({
          loading: false,
          error: null,
          currentVersion: currentRev.version,
          lines
        })
      })
      .catch((err) => {
        if (cancelled) return
        setDiffState({
          loading: false,
          error: formatErrorSentence(err),
          currentVersion: null,
          lines: []
        })
      })

    return () => {
      cancelled = true
    }
  }, [confirmRollback?.nodeId, confirmRollback?.targetVersion])

  const executeVerifyChain = async () => {
    setVerifying(true)
    setError(null)
    try {
      const result = await props.api.verifyLedger(props.workspaceId)
      setVerifyResult(result)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setVerifying(false)
    }
  }

  const executeRollback = async () => {
    if (!confirmRollback) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const updated = await props.api.rollbackNode(confirmRollback.nodeId, confirmRollback.targetVersion)
      setNotice(
        `Restored "${updated.title || updated.key}" to version ${confirmRollback.targetVersion} (now v${updated.version}).`
      )
      setConfirmRollback(null)
      await load()
      await props.onRolledBack()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const toggleTargetSelection = (target: SelectedTarget) => {
    setSelectedTargets((prev) => {
      const existing = prev[target.nodeId]
      if (existing?.eventId === target.eventId) {
        const next = { ...prev }
        delete next[target.nodeId]
        return next
      }
      return { ...prev, [target.nodeId]: target }
    })
  }

  const selectedList = Object.values(selectedTargets)

  const executeGroupRollback = async () => {
    if (selectedList.length === 0) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const trimmedReason = groupReason.trim()
      const res = await props.api.rollbackGroup({
        workspaceId: props.workspaceId,
        reason: trimmedReason || undefined,
        targets: selectedList.map((target) => ({
          nodeId: target.nodeId,
          version: target.targetVersion
        }))
      })
      setNotice(
        `Rolled back ${res.items.length} node(s) in group ${res.rollbackGroupId.slice(0, 8)}.`
      )
      setSelectedTargets({})
      setGroupReason('')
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

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <button
            type="button"
            disabled={verifying}
            onClick={() => void executeVerifyChain()}
            className="rounded-[6px] border px-2.5 py-1 font-medium cursor-pointer"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            {verifying ? 'Verifying…' : 'Verify hash chain'}
          </button>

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
            <option value="ledger.rollback_group">ledger.rollback_group</option>
          </select>
        </div>
      </div>

      {verifyResult && (
        <div
          role={verifyResult.valid ? 'status' : 'alert'}
          className="rounded-[6px] border px-3 py-2 text-xs font-medium"
          style={{
            borderColor: verifyResult.valid ? 'var(--success)' : 'var(--danger)',
            color: verifyResult.valid ? 'var(--success)' : 'var(--danger)',
            backgroundColor: 'var(--surface-1)'
          }}
        >
          {verifyResult.valid
            ? `Chain valid — ${verifyResult.checkedCount} events verified`
            : `Chain broken at seq #${verifyResult.brokenAtSeq ?? '?'}: ${verifyResult.reason ?? 'unknown'}`}
        </div>
      )}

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

      {/* Confirm rollback dialog with inline Time-Travel Diff */}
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

          <div className="space-y-1.5">
            <div className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
              Time-Travel Diff
              {diffState.currentVersion !== null &&
                ` (v${diffState.currentVersion} → v${confirmRollback.targetVersion})`}
            </div>
            {diffState.loading && (
              <div className="text-xs" style={{ color: 'var(--text-disabled)' }}>
                Loading revision diff…
              </div>
            )}
            {diffState.error && (
              <div className="text-xs" style={{ color: 'var(--danger)' }}>
                {diffState.error}
              </div>
            )}
            {!diffState.loading && !diffState.error && diffState.lines.length > 0 && (
              <pre
                className="rounded-[6px] border p-2 text-xs overflow-x-auto font-mono max-h-60 overflow-y-auto"
                style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg)' }}
              >
                {diffState.lines.map((line, index) => (
                  <div
                    key={index}
                    style={{
                      color:
                        line.kind === 'add'
                          ? 'var(--success)'
                          : line.kind === 'remove'
                            ? 'var(--danger)'
                            : 'var(--text-secondary)'
                    }}
                  >
                    {line.kind === 'add' ? '+ ' : line.kind === 'remove' ? '- ' : '  '}
                    {line.text}
                  </div>
                ))}
              </pre>
            )}
          </div>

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
      <div className="rounded-[10px] border p-4 space-y-3" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
            Timeline ({events.length})
          </h2>

          {selectedList.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <input
                type="text"
                value={groupReason}
                onChange={(e) => setGroupReason(e.target.value)}
                aria-label="Rollback reason"
                placeholder="Reason (optional)"
                className="rounded-[6px] border px-2 py-1"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => void executeGroupRollback()}
                className="px-2.5 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                style={{ backgroundColor: 'var(--warning)' }}
              >
                Rollback selected ({selectedList.length})
              </button>
            </div>
          )}
        </div>

        <ul className="divide-y" style={{ borderColor: 'var(--border)' }}>
          {events.map((evt) => {
            const payloadVersion = typeof evt.payload.version === 'number' ? evt.payload.version : null
            const canRollback = Boolean(
              evt.nodeId && payloadVersion !== null && payloadVersion > 1 && evt.type === 'node.updated'
            )
            const targetVersion = payloadVersion !== null ? payloadVersion - 1 : 0
            const nodeLabel = evt.nodeTitle || evt.nodeKey || evt.nodeId || ''
            const isSelected = Boolean(evt.nodeId && selectedTargets[evt.nodeId]?.eventId === evt.id)

            return (
              <li key={evt.id} className="py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-start gap-2.5">
                  {canRollback && evt.nodeId && (
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() =>
                        toggleTargetSelection({
                          eventId: evt.id,
                          nodeId: evt.nodeId!,
                          nodeTitle: nodeLabel,
                          targetVersion
                        })
                      }
                      aria-label={`Select ${nodeLabel} v${targetVersion}`}
                      className="mt-1 cursor-pointer"
                    />
                  )}
                  <div className="space-y-0.5">
                    <div>
                      <span className="font-mono font-semibold">{evt.type}</span>
                      {evt.nodeTitle && <span className="ml-2">· {evt.nodeTitle}</span>}
                      {payloadVersion !== null && (
                        <span className="ml-2" style={{ color: 'var(--text-secondary)' }}>
                          (v{payloadVersion})
                        </span>
                      )}
                      {evt.type === 'ledger.rollback_group' && typeof evt.payload.reason === 'string' && evt.payload.reason && (
                        <span className="ml-2" style={{ color: 'var(--text-secondary)' }}>
                          — {evt.payload.reason}
                        </span>
                      )}
                    </div>
                    <div style={{ color: 'var(--text-disabled)' }}>
                      #{evt.seq} · {evt.principalId.slice(0, 10)} · {new Date(evt.createdAt).toLocaleString()}
                    </div>
                  </div>
                </div>

                {canRollback && (
                  <button
                    type="button"
                    onClick={() =>
                      setConfirmRollback({
                        nodeId: evt.nodeId!,
                        nodeTitle: nodeLabel,
                        targetVersion
                      })
                    }
                    className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  >
                    Rollback to v{targetVersion}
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
