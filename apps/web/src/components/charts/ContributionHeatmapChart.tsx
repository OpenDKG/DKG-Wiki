// SPDX-License-Identifier: GPL-3.0-or-later
import { useMemo, useState } from 'react'
import type { AnalyticsContributor, HeatmapCell, MemberRow, ModuleRow } from '../../api/types'

interface ContributionHeatmapChartProps {
  cells: HeatmapCell[]
  groupBy: 'principal' | 'module'
  members: MemberRow[]
  modules: ModuleRow[]
  contributors?: AnalyticsContributor[]
  title?: string
}

function heatToken(count: number, maxCount: number): string {
  if (count <= 0) return 'var(--heat-0)'
  if (maxCount <= 1) return 'var(--heat-4)'
  const ratio = count / maxCount
  if (ratio <= 0.25) return 'var(--heat-1)'
  if (ratio <= 0.5) return 'var(--heat-2)'
  if (ratio <= 0.75) return 'var(--heat-3)'
  return 'var(--heat-4)'
}

export function ContributionHeatmapChart(props: ContributionHeatmapChartProps) {
  const [hoverInfo, setHoverInfo] = useState<{
    label: string
    day: string
    count: number
  } | null>(null)

  const bucketLabels = useMemo(() => {
    const map = new Map<string, { label: string; badge?: string }>()
    for (const m of props.members) {
      map.set(m.principalId, { label: m.displayName, badge: m.kind })
    }
    for (const c of props.contributors ?? []) {
      map.set(c.principalId, { label: c.displayName, badge: c.kind })
    }
    for (const mod of props.modules) {
      map.set(mod.id, { label: mod.name, badge: 'module' })
    }
    map.set('none', { label: 'Workspace-wide', badge: 'scope' })
    return map
  }, [props.members, props.modules, props.contributors])

  const matrix = useMemo(() => {
    const daysSet = new Set(props.cells.map((c) => c.day))
    const sortedDays = [...daysSet].sort()
    // Ensure a readable grid of at least 7 trailing days if events exist on a single day
    const anchorDay = sortedDays[sortedDays.length - 1]
    const days: string[] = []
    if (anchorDay) {
      const anchorMs = Date.parse(`${anchorDay}T00:00:00Z`)
      const span = Math.max(7, Math.min(21, sortedDays.length))
      if (sortedDays.length < 7 && Number.isFinite(anchorMs)) {
        for (let i = span - 1; i >= 0; i -= 1) {
          days.push(new Date(anchorMs - i * 86_400_000).toISOString().slice(0, 10))
        }
      } else {
        days.push(...sortedDays.slice(-21))
      }
    }

    const byBucket = new Map<string, Map<string, number>>()
    let maxCount = 0
    for (const cell of props.cells) {
      if (!cell) continue
      const bucketKey = String(cell.bucket || 'none')
      const dayKey = String(cell.day || '')
      if (!dayKey) continue
      if (cell.count > maxCount) maxCount = cell.count
      let dayMap = byBucket.get(bucketKey)
      if (!dayMap) {
        dayMap = new Map()
        byBucket.set(bucketKey, dayMap)
      }
      dayMap.set(dayKey, (dayMap.get(dayKey) ?? 0) + cell.count)
    }

    const rows = [...byBucket.entries()]
      .map(([bucket, dayMap]) => {
        const meta = bucketLabels.get(bucket) ?? { label: String(bucket).slice(0, 12) }
        const total = [...dayMap.values()].reduce((acc, v) => acc + v, 0)
        return { bucket, label: meta.label, badge: meta.badge, dayMap, total }
      })
      .sort((a, b) => b.total - a.total || a.label.localeCompare(b.label))

    return { days, rows, maxCount }
  }, [props.cells, bucketLabels])

  return (
    <div
      className="rounded-[10px] border p-4 space-y-3"
      style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
          {props.title ?? 'Contribution Heatmap (30 days)'}
        </h3>
        <div className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--text-disabled)' }}>
          <span>Less</span>
          {(['var(--heat-0)', 'var(--heat-1)', 'var(--heat-2)', 'var(--heat-3)', 'var(--heat-4)'] as const).map(
            (token, idx) => (
              <span
                key={idx}
                className="w-3 h-3 rounded-[3px] border"
                style={{ backgroundColor: token, borderColor: 'var(--border)' }}
              />
            )
          )}
          <span>More</span>
        </div>
      </div>

      {matrix.rows.length === 0 ? (
        <p className="text-xs py-4" style={{ color: 'var(--text-disabled)' }}>
          No recorded events in the selected window.
        </p>
      ) : (
        <div className="space-y-2 overflow-x-auto">
          <div className="min-w-[440px] space-y-1.5">
            <div className="flex items-center gap-2 text-[10px] font-mono" style={{ color: 'var(--text-disabled)' }}>
              <span className="w-40 shrink-0">
                {props.groupBy === 'principal' ? 'Contributor' : 'Module'}
              </span>
              <div
                className="flex-1 grid gap-1"
                style={{ gridTemplateColumns: `repeat(${matrix.days.length}, minmax(14px, 1fr))` }}
              >
                {matrix.days.map((day, i) => (
                  <span key={day} className="text-center truncate">
                    {i === 0 || i === matrix.days.length - 1 || i % 4 === 0 ? day.slice(5) : ''}
                  </span>
                ))}
              </div>
              <span className="w-10 text-right shrink-0">Total</span>
            </div>

            {matrix.rows.map((row) => (
              <div key={row.bucket} className="flex items-center gap-2 text-xs">
                <div className="w-40 shrink-0 flex items-center gap-1.5 min-w-0">
                  <span className="truncate font-medium">{row.label}</span>
                  {row.badge && (
                    <span
                      className="px-1 rounded text-[10px] font-mono shrink-0"
                      style={{ backgroundColor: 'var(--surface-2)', color: 'var(--text-disabled)' }}
                    >
                      {row.badge}
                    </span>
                  )}
                </div>

                <div
                  className="flex-1 grid gap-1"
                  style={{ gridTemplateColumns: `repeat(${matrix.days.length}, minmax(14px, 1fr))` }}
                >
                  {matrix.days.map((day) => {
                    const count = row.dayMap.get(day) ?? 0
                    return (
                      <div
                        key={`${row.bucket}-${day}`}
                        onMouseEnter={() => setHoverInfo({ label: row.label, day, count })}
                        onMouseLeave={() => setHoverInfo(null)}
                        title={`${day} · ${row.label}: ${count}`}
                        className="h-5 rounded-[3px] border flex items-center justify-center text-[10px] font-mono transition-transform hover:scale-105"
                        style={{
                          backgroundColor: heatToken(count, matrix.maxCount),
                          borderColor: count > 0 ? 'var(--border-strong)' : 'var(--border)',
                          color: count > 0 ? '#FFFFFF' : 'transparent'
                        }}
                      >
                        {count > 0 ? count : ''}
                      </div>
                    )
                  })}
                </div>

                <span className="w-10 text-right font-mono font-semibold shrink-0" style={{ color: 'var(--accent)' }}>
                  {row.total}
                </span>
              </div>
            ))}
          </div>

          {hoverInfo && (
            <div className="text-[11px] pt-1" style={{ color: 'var(--text-secondary)' }}>
              <span className="font-mono">{hoverInfo.day}</span> · <strong>{hoverInfo.label}</strong> ·{' '}
              <span className="font-mono">{hoverInfo.count}</span> event{hoverInfo.count === 1 ? '' : 's'}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
