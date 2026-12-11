// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useMemo, useState } from 'react'
import { formatErrorSentence, type ApiClient } from '../api/client'
import type {
  AnalyticsContributor,
  AnalyticsDailyPoint,
  HeatmapCell,
  LedgerEventRow,
  LedgerVerifyResult,
  MemberRow,
  ModuleRow,
  NodeRevision
} from '../api/types'
import { ActivityAreaChart } from '../components/charts/ActivityAreaChart'
import { ContributionHeatmapChart } from '../components/charts/ContributionHeatmapChart'
import { ContributorSwimlane } from '../components/charts/ContributorSwimlane'
import { computeLineDiff, type DiffLine } from '../lib/diff'

interface LedgerViewProps {
  api: ApiClient
  simpleMode?: boolean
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
  const [filterKind, setFilterKind] = useState<'all' | 'human' | 'agent'>('all')
  const [timelineGroup, setTimelineGroup] = useState<'by_user' | 'by_day' | 'flat'>('by_user')
  const [sortDir, setSortDir] = useState<'newest' | 'oldest'>('newest')
  const [visibleLimit, setVisibleLimit] = useState<number>(15)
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

  const memberById = useMemo(
    () => new Map(props.members.map((m) => [m.principalId, m])),
    [props.members]
  )

  const derivedVisuals = useMemo(() => {
    const byDay = new Map<string, AnalyticsDailyPoint>()
    const byPrincipal = new Map<string, AnalyticsContributor>()

    const ascEvents = [...events].sort((a, b) => a.seq - b.seq)
    for (const evt of ascEvents) {
      const member = memberById.get(evt.principalId)
      const kind = member?.kind ?? 'human'
      const displayName = member?.displayName ?? evt.principalId.slice(0, 10)
      const day = evt.createdAt.slice(0, 10) || '1970-01-01'

      let pt = byDay.get(day)
      if (!pt) {
        pt = {
          date: day,
          total: 0,
          human: 0,
          agent: 0,
          system: 0,
          creates: 0,
          updates: 0,
          reverts: 0,
          links: 0,
          github: 0,
          dkg: 0
        }
        byDay.set(day, pt)
      }
      pt.total += 1
      pt[kind] += 1
      if (evt.type === 'node.created') pt.creates += 1
      else if (evt.type === 'node.updated') pt.updates += 1
      else if (evt.type === 'node.reverted' || evt.type === 'ledger.rollback_group') pt.reverts += 1
      else if (evt.type === 'node.linked') pt.links += 1
      else if (evt.type.startsWith('github.')) pt.github += 1
      else if (evt.type.startsWith('dkg.')) pt.dkg += 1

      let contrib = byPrincipal.get(evt.principalId)
      if (!contrib) {
        contrib = {
          principalId: evt.principalId,
          displayName,
          kind,
          role: member?.role ?? 'member',
          totalEvents: 0,
          creates: 0,
          updates: 0,
          reverts: 0,
          githubEvents: 0,
          dkgEvents: 0,
          firstActiveAt: evt.createdAt,
          lastActiveAt: evt.createdAt,
          actions: []
        }
        byPrincipal.set(evt.principalId, contrib)
      }
      contrib.totalEvents += 1
      if (evt.type === 'node.created') contrib.creates += 1
      if (evt.type === 'node.updated') contrib.updates += 1
      if (evt.type === 'node.reverted') contrib.reverts += 1
      if (evt.type.startsWith('github.')) contrib.githubEvents += 1
      if (evt.type.startsWith('dkg.')) contrib.dkgEvents += 1
      contrib.lastActiveAt = evt.createdAt
      contrib.actions.push({
        seq: evt.seq,
        id: evt.id,
        type: evt.type,
        nodeId: evt.nodeId,
        nodeTitle: evt.nodeTitle,
        nodeType: evt.nodeType,
        createdAt: evt.createdAt
      })
    }

    return {
      daily: [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)),
      contributors: [...byPrincipal.values()].sort((a, b) => b.totalEvents - a.totalEvents)
    }
  }, [events, memberById])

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
    <section className="w-full p-5 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">{props.simpleMode ? 'Team History' : 'Activity Ledger'}</h1>
          <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
            {props.simpleMode
              ? 'See who did what, track team activity, and undo mistakes in one click.'
              : 'Append-only activity timeline, contributor heatmap, and version rollback.'}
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

          <div className="flex items-center gap-1">
            {(
              [
                ['all', 'All'],
                ['human', 'Humans'],
                ['agent', 'Agents']
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setFilterKind(id)}
                className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer"
                style={{
                  backgroundColor: filterKind === id ? 'var(--accent)' : 'var(--surface-2)',
                  borderColor: filterKind === id ? 'var(--accent)' : 'var(--border)',
                  color: filterKind === id ? '#fff' : 'var(--text-secondary)'
                }}
              >
                {label}
              </button>
            ))}
          </div>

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
            <option value="github.webhook_received">github.webhook_received</option>
            <option value="dkg.program_executed">dkg.program_executed</option>
          </select>

          <select
            value={timelineGroup}
            onChange={(e) => setTimelineGroup(e.target.value as 'by_user' | 'by_day' | 'flat')}
            aria-label="Group timeline"
            className="rounded-[6px] border px-2 py-1"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value="by_user">Group: By User / Agent</option>
            <option value="by_day">Group: By Day</option>
            <option value="flat">Group: Flat Timeline</option>
          </select>

          <select
            value={sortDir}
            onChange={(e) => setSortDir(e.target.value as 'newest' | 'oldest')}
            aria-label="Sort timeline"
            className="rounded-[6px] border px-2 py-1"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value="newest">Newest first</option>
            <option value="oldest">Oldest first</option>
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

      {/* Visual Heatmap + Velocity + Swimlanes */}
      <ContributionHeatmapChart
        cells={heatmap}
        groupBy={groupBy}
        members={props.members}
        modules={props.modules}
        title="Contribution Heatmap (30 days)"
      />

      {derivedVisuals.daily.length > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <ActivityAreaChart
            data={derivedVisuals.daily}
            title="Event Timeline Velocity"
            subtitle="Filtered ledger activity across days."
            height={175}
          />
          <ContributorSwimlane
            contributors={derivedVisuals.contributors}
            selectedPrincipalId={filterPrincipal || null}
            onSelectPrincipal={(pid) => setFilterPrincipal(pid ?? '')}
          />
        </div>
      )}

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

      {/* Contributor & Action Comparison Charts */}
      {events.length > 0 && (() => {
        const byUser = new Map<string, { label: string; kind: string; count: number }>()
        const byAction = new Map<string, number>()
        for (const ev of events) {
          const m = memberById.get(ev.principalId)
          const key = ev.principalId || 'unknown'
          const prev = byUser.get(key)
          if (prev) prev.count += 1
          else
            byUser.set(key, {
              label: m ? `${m.kind === 'agent' ? '🤖 ' : '👤 '}${m.displayName}` : ev.principalId.slice(0, 10),
              kind: m?.kind ?? 'human',
              count: 1
            })
          byAction.set(ev.type, (byAction.get(ev.type) ?? 0) + 1)
        }
        const userRows = Array.from(byUser.values()).sort((a, b) => b.count - a.count).slice(0, 6)
        const maxUser = Math.max(userRows[0]?.count ?? 1, 1)
        const actionRows = Array.from(byAction.entries()).sort((a, b) => b[1] - a[1]).slice(0, 6)
        const maxAction = Math.max(actionRows[0]?.[1] ?? 1, 1)
        return (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-[10px] border p-4 space-y-2.5" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
              <div className="text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
                Contributor Comparison (Humans vs AI Agents)
              </div>
              <div className="space-y-2">
                {userRows.map((u) => (
                  <div key={u.label} className="space-y-1 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-medium truncate">{u.label}</span>
                      <span className="font-mono text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                        {u.count} ({Math.round((u.count / events.length) * 100)}%)
                      </span>
                    </div>
                    <div className="h-2 rounded overflow-hidden" style={{ backgroundColor: 'var(--surface-2)' }}>
                      <div
                        className="h-full rounded"
                        style={{
                          width: `${(u.count / maxUser) * 100}%`,
                          backgroundColor: u.kind === 'agent' ? '#8b5cf6' : 'var(--accent)'
                        }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-[10px] border p-4 space-y-2.5" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
              <div className="text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
                Activity Breakdown by Action Type
              </div>
              <div className="space-y-2">
                {actionRows.map(([type, count]) => (
                  <div key={type} className="space-y-1 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-mono">{type}</span>
                      <span className="font-mono text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                        {count}
                      </span>
                    </div>
                    <div className="h-2 rounded overflow-hidden" style={{ backgroundColor: 'var(--surface-2)' }}>
                      <div
                        className="h-full rounded"
                        style={{
                          width: `${(count / maxAction) * 100}%`,
                          backgroundColor:
                            type.includes('deleted') || type.includes('rollback')
                              ? 'var(--warning)'
                              : type.includes('created')
                                ? 'var(--success)'
                                : 'var(--accent)'
                        }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )
      })()}

      {/* Timeline */}
      {(() => {
        const humanAction = (type: string): string => {
          switch (type) {
            case 'node.created':
              return 'Created'
            case 'node.updated':
              return 'Edited'
            case 'node.deleted':
              return 'Deleted'
            case 'node.reverted':
              return 'Rolled back'
            case 'node.linked':
              return 'Linked'
            case 'workflow.executed':
              return 'Ran workflow'
            case 'chief.dispatched':
              return 'Chief dispatched'
            case 'ledger.rollback_group':
              return 'Group rollback'
            default:
              return type.replace(/[._]/g, ' ')
          }
        }

        const visibleEvents = (
          filterKind === 'all'
            ? [...events]
            : events.filter((evt) => (memberById.get(evt.principalId)?.kind ?? 'human') === filterKind)
        ).sort((a, b) =>
          sortDir === 'oldest'
            ? Date.parse(a.createdAt) - Date.parse(b.createdAt)
            : Date.parse(b.createdAt) - Date.parse(a.createdAt)
        )

        const renderEventRow = (evt: LedgerEventRow) => {
          const payloadVersion = typeof evt.payload.version === 'number' ? evt.payload.version : null
          const canRollback = Boolean(
            evt.nodeId && payloadVersion !== null && payloadVersion > 1 && evt.type === 'node.updated'
          )
          const targetVersion = payloadVersion !== null ? payloadVersion - 1 : 0
          const nodeLabel = evt.nodeTitle || evt.nodeKey || evt.nodeId || ''
          const isSelected = Boolean(evt.nodeId && selectedTargets[evt.nodeId]?.eventId === evt.id)

          return (
            <li key={evt.id} className="py-2.5 flex items-center justify-between gap-3 text-xs">
              <div className="flex items-start gap-2.5 min-w-0 flex-1">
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
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className="px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase"
                      style={{ backgroundColor: 'var(--surface-2)', color: 'var(--accent)' }}
                    >
                      {humanAction(evt.type)}
                    </span>
                    <span className="font-mono font-semibold">{evt.type}</span>
                    {evt.nodeTitle && <span>· {evt.nodeTitle}</span>}
                    {payloadVersion !== null && (
                      <span style={{ color: 'var(--text-secondary)' }}>(v{payloadVersion})</span>
                    )}
                    {evt.type === 'ledger.rollback_group' && typeof evt.payload.reason === 'string' && evt.payload.reason && (
                      <span style={{ color: 'var(--text-secondary)' }}>— {evt.payload.reason}</span>
                    )}
                  </div>
                  <div style={{ color: 'var(--text-disabled)' }}>
                    #{evt.seq} · {memberById.get(evt.principalId)?.displayName ?? evt.principalId.slice(0, 10)} · {new Date(evt.createdAt).toLocaleString()}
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
        }

        const pagedEvents = visibleEvents.slice(0, visibleLimit)

        const grouped = (() => {
          if (timelineGroup === 'flat') return null
          const map = new Map<string, { label: string; subtitle: string; items: LedgerEventRow[] }>()
          for (const evt of pagedEvents) {
            if (timelineGroup === 'by_user') {
              const m = memberById.get(evt.principalId)
              const key = evt.principalId || 'unknown'
              const existing = map.get(key)
              if (existing) {
                existing.items.push(evt)
              } else {
                map.set(key, {
                  label: m ? `${m.kind === 'agent' ? '🤖 ' : '👤 '}${m.displayName}` : evt.principalId.slice(0, 12),
                  subtitle: m ? `${m.kind} · ${m.role}` : 'contributor',
                  items: [evt]
                })
              }
            } else {
              const dayKey = new Date(evt.createdAt).toLocaleDateString()
              const existing = map.get(dayKey)
              if (existing) existing.items.push(evt)
              else map.set(dayKey, { label: dayKey, subtitle: 'Daily activity', items: [evt] })
            }
          }
          return Array.from(map.entries())
        })()

        return (
          <div className="rounded-[10px] border p-4 space-y-3" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
                Timeline ({visibleEvents.length})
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

            {grouped ? (
              <div className="space-y-3">
                {grouped.map(([groupKey, group]) => (
                  <div
                    key={groupKey}
                    className="rounded-[8px] border p-3 space-y-2"
                    style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold">{group.label}</span>
                        <span className="text-[11px]" style={{ color: 'var(--text-disabled)' }}>
                          {group.subtitle}
                        </span>
                      </div>
                      <span
                        className="px-2 py-0.5 rounded-full text-[11px] font-semibold"
                        style={{ backgroundColor: 'var(--surface-1)', color: 'var(--accent)' }}
                      >
                        {group.items.length} event{group.items.length === 1 ? '' : 's'}
                      </span>
                    </div>
                    <ul className="divide-y" style={{ borderColor: 'var(--border)' }}>
                      {group.items.map(renderEventRow)}
                    </ul>
                  </div>
                ))}
              </div>
            ) : (
              <ul className="divide-y" style={{ borderColor: 'var(--border)' }}>
                {pagedEvents.map(renderEventRow)}
              </ul>
            )}

            {visibleEvents.length > visibleLimit && (
              <div className="flex items-center justify-center gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setVisibleLimit((n) => n + 15)}
                  className="px-3 py-1 rounded-[6px] border text-xs font-medium cursor-pointer"
                  style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }}
                >
                  Show 15 more ({visibleEvents.length - visibleLimit} remaining)
                </button>
                <button
                  type="button"
                  onClick={() => setVisibleLimit(visibleEvents.length)}
                  className="px-3 py-1 rounded-[6px] border text-xs cursor-pointer"
                  style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                >
                  Show all ({visibleEvents.length})
                </button>
              </div>
            )}
          </div>
        )
      })()}
    </section>
  )
}
