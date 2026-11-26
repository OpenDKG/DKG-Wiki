// SPDX-License-Identifier: GPL-3.0-or-later
import { useMemo, useState } from 'react'
import type { AnalyticsContributor, AnalyticsContributorAction } from '../../api/types'

interface ContributorSwimlaneProps {
  contributors: AnalyticsContributor[]
  selectedPrincipalId?: string | null
  onSelectPrincipal?: (principalId: string | null) => void
  onOpenNodeId?: (nodeId: string) => void
}

function actorColor(kind: 'human' | 'agent' | 'system'): string {
  if (kind === 'agent') return 'var(--chart-agent)'
  if (kind === 'system') return 'var(--chart-system)'
  return 'var(--chart-human)'
}

function actionDotColor(type: string): string {
  if (type === 'node.created') return 'var(--success)'
  if (type === 'node.reverted' || type === 'ledger.rollback_group') return 'var(--warning)'
  if (type.startsWith('github.')) return 'var(--chart-github)'
  if (type.startsWith('dkg.')) return 'var(--chart-dkg-swm)'
  if (type === 'node.deleted') return 'var(--danger)'
  return 'var(--accent)'
}

function actionVerb(type: string): string {
  switch (type) {
    case 'node.created':
      return 'created'
    case 'node.updated':
      return 'updated'
    case 'node.reverted':
      return 'reverted'
    case 'node.linked':
      return 'linked'
    case 'node.deleted':
      return 'deleted'
    case 'github.webhook_received':
      return 'webhook'
    case 'dkg.program_executed':
      return 'WASM verified'
    case 'dkg.projection_ingested':
      return 'projected'
    default:
      return type
  }
}

export function ContributorSwimlane(props: ContributorSwimlaneProps) {
  const [hoveredAction, setHoveredAction] = useState<{
    contributor: string
    action: AnalyticsContributorAction
  } | null>(null)

  const activeContributors = useMemo(
    () => props.contributors.filter((c) => c.totalEvents > 0 || c.actions.length > 0),
    [props.contributors]
  )

  const seqBounds = useMemo(() => {
    const seqs = activeContributors.flatMap((c) => c.actions.map((a) => a.seq))
    const times = activeContributors
      .flatMap((c) => c.actions.map((a) => Date.parse(a.createdAt)))
      .filter(Number.isFinite)
    const minSeq = seqs.length > 0 ? Math.min(...seqs) : 1
    const maxSeq = seqs.length > 0 ? Math.max(...seqs) : 1
    const minTs = times.length > 0 ? Math.min(...times) : Date.now()
    const maxTs = times.length > 0 ? Math.max(...times) : minTs
    return { minSeq, maxSeq, minTs, maxTs }
  }, [activeContributors])

  const positionPercent = (action: AnalyticsContributorAction): number => {
    const timeSpan = seqBounds.maxTs - seqBounds.minTs
    const seqSpan = seqBounds.maxSeq - seqBounds.minSeq
    const seqRatio = seqSpan > 0 ? (action.seq - seqBounds.minSeq) / seqSpan : 0.5
    if (timeSpan < 120_000) {
      return 6 + seqRatio * 88
    }
    const ts = Date.parse(action.createdAt)
    const timeRatio = Number.isFinite(ts) ? (ts - seqBounds.minTs) / timeSpan : seqRatio
    // Blend 65% real timestamp + 35% sequence order so same-minute bursts stay distinct.
    return 6 + (timeRatio * 0.65 + seqRatio * 0.35) * 88
  }

  return (
    <div
      className="rounded-[10px] border p-4 space-y-3"
      style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
            Who Did What When — Contributor Swimlanes
          </h3>
          <p className="text-[11px] mt-0.5" style={{ color: 'var(--text-disabled)' }}>
            Chronological action lanes by human, agent, and system actors. Click a marker to open the item.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
          <span className="inline-flex items-center gap-1">
            <span className="w-2 h-2 rounded-full" style={{ backgroundColor: 'var(--success)' }} /> Created
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-2 h-2 rounded-full" style={{ backgroundColor: 'var(--accent)' }} /> Updated
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-2 h-2 rounded-full" style={{ backgroundColor: 'var(--warning)' }} /> Reverted
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-2 h-2 rounded-full" style={{ backgroundColor: 'var(--chart-dkg-swm)' }} /> DKG / WASM
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-2 h-2 rounded-full" style={{ backgroundColor: 'var(--chart-github)' }} /> GitHub
          </span>
        </div>
      </div>

      {activeContributors.length === 0 ? (
        <p className="text-xs py-6 text-center" style={{ color: 'var(--text-disabled)' }}>
          No contributor activity recorded yet.
        </p>
      ) : (
        <div className="space-y-2">
          {activeContributors.map((c) => {
            const isSelected = props.selectedPrincipalId === c.principalId
            const color = actorColor(c.kind)
            const initials = c.displayName
              .split(/\s+/)
              .map((w) => w[0] ?? '')
              .join('')
              .slice(0, 2)
              .toUpperCase()

            return (
              <div
                key={c.principalId}
                className="rounded-[8px] border p-2.5 flex flex-col md:flex-row md:items-center gap-3 transition-colors"
                style={{
                  backgroundColor: isSelected ? 'var(--surface-2)' : 'var(--bg)',
                  borderColor: isSelected ? color : 'var(--border)'
                }}
              >
                <button
                  type="button"
                  onClick={() =>
                    props.onSelectPrincipal?.(isSelected ? null : c.principalId)
                  }
                  className="md:w-56 shrink-0 flex items-center gap-2.5 text-left cursor-pointer"
                >
                  <span
                    className="w-8 h-8 rounded-full flex items-center justify-center text-[11px] font-semibold shrink-0"
                    style={{
                      backgroundColor: 'var(--surface-2)',
                      border: `2px solid ${color}`,
                      color
                    }}
                  >
                    {initials || '?'}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-medium truncate">{c.displayName}</span>
                      <span
                        className="px-1.5 py-0.2 rounded text-[10px] font-mono uppercase shrink-0"
                        style={{ backgroundColor: 'var(--surface-2)', color }}
                      >
                        {c.kind}
                      </span>
                    </div>
                    <div className="text-[11px] flex items-center gap-2" style={{ color: 'var(--text-disabled)' }}>
                      <span>{c.totalEvents} events</span>
                      <span>· +{c.creates}</span>
                      <span>· ~{c.updates}</span>
                    </div>
                  </div>
                </button>

                <div className="flex-1 min-w-0">
                  <div
                    className="relative h-8 rounded-[6px] border flex items-center"
                    style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
                  >
                    <div
                      className="absolute left-3 right-3 h-[2px]"
                      style={{ backgroundColor: 'var(--border-strong)' }}
                    />
                    {c.actions.map((action) => {
                      const leftPct = positionPercent(action)
                      const dotColor = actionDotColor(action.type)
                      const isHovered = hoveredAction?.action.id === action.id
                      return (
                        <button
                          key={action.id}
                          type="button"
                          onMouseEnter={() => setHoveredAction({ contributor: c.displayName, action })}
                          onMouseLeave={() => setHoveredAction(null)}
                          onClick={() => {
                            if (action.nodeId && props.onOpenNodeId) {
                              props.onOpenNodeId(action.nodeId)
                            } else {
                              setHoveredAction({ contributor: c.displayName, action })
                            }
                          }}
                          title={`#${action.seq} ${actionVerb(action.type)} ${action.nodeTitle ?? ''} (${new Date(action.createdAt).toLocaleString()})`}
                          aria-label={`${c.displayName} ${actionVerb(action.type)} ${action.nodeTitle ?? 'event'} #${action.seq}`}
                          className="absolute -translate-x-1/2 rounded-full cursor-pointer transition-transform"
                          style={{
                            left: `${leftPct}%`,
                            width: isHovered ? '13px' : '9px',
                            height: isHovered ? '13px' : '9px',
                            backgroundColor: dotColor,
                            border: '2px solid var(--surface-1)',
                            zIndex: isHovered ? 10 : 1
                          }}
                        />
                      )
                    })}
                  </div>
                </div>
              </div>
            )
          })}

          {hoveredAction && (
            <div
              className="rounded-[6px] border px-3 py-1.5 text-xs flex flex-wrap items-center justify-between gap-2"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border-strong)' }}
            >
              <span>
                <span className="font-mono" style={{ color: 'var(--text-disabled)' }}>
                  #{hoveredAction.action.seq}
                </span>{' '}
                <strong>{hoveredAction.contributor}</strong>{' '}
                <span style={{ color: 'var(--text-secondary)' }}>
                  {actionVerb(hoveredAction.action.type)}
                </span>{' '}
                {hoveredAction.action.nodeTitle ? (
                  <span className="font-medium">{hoveredAction.action.nodeTitle}</span>
                ) : (
                  <span className="font-mono">{hoveredAction.action.type}</span>
                )}
              </span>
              <span className="font-mono text-[11px]" style={{ color: 'var(--text-disabled)' }}>
                {new Date(hoveredAction.action.createdAt).toLocaleString()}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
