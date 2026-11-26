// SPDX-License-Identifier: GPL-3.0-or-later
import { useId, useMemo, useState } from 'react'
import type { AnalyticsDailyPoint } from '../../api/types'

interface ActivityAreaChartProps {
  data: AnalyticsDailyPoint[]
  title?: string
  subtitle?: string
  height?: number
}

export function ActivityAreaChart(props: ActivityAreaChartProps) {
  const gradId = useId().replace(/:/g, '_')
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const [seriesVisible, setSeriesVisible] = useState({
    human: true,
    agent: true,
    system: true
  })

  const points = props.data
  const width = 720
  const height = props.height ?? 210
  const padLeft = 36
  const padRight = 16
  const padTop = 18
  const padBottom = 28
  const plotW = width - padLeft - padRight
  const plotH = height - padTop - padBottom

  const computed = useMemo(() => {
    const totals = points.map((d) => {
      const h = seriesVisible.human ? d.human : 0
      const a = seriesVisible.agent ? d.agent : 0
      const s = seriesVisible.system ? d.system : 0
      return { ...d, h, a, s, visibleTotal: h + a + s }
    })
    const maxVal = Math.max(4, ...totals.map((d) => d.visibleTotal))
    const stepX = totals.length > 1 ? plotW / (totals.length - 1) : plotW
    const barW = totals.length > 0 ? Math.min(18, Math.max(4, (plotW / Math.max(1, totals.length)) * 0.58)) : 12

    const coords = totals.map((d, idx) => {
      const x = totals.length === 1 ? padLeft + plotW / 2 : padLeft + idx * stepX
      const y = padTop + plotH - (d.visibleTotal / maxVal) * plotH
      return { x, y, d }
    })

    const linePath =
      coords.length === 0
        ? ''
        : coords.map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ')

    const areaPath =
      coords.length === 0
        ? ''
        : `${linePath} L ${coords[coords.length - 1]!.x.toFixed(1)} ${(padTop + plotH).toFixed(1)} L ${coords[0]!.x.toFixed(1)} ${(padTop + plotH).toFixed(1)} Z`

    return { totals, maxVal, barW, coords, linePath, areaPath }
  }, [points, seriesVisible, plotW, plotH])

  const hovered = hoverIdx !== null ? computed.coords[hoverIdx] ?? null : null
  const labelIndices = useMemo(() => {
    if (points.length <= 5) return points.map((_, i) => i)
    const mid = Math.floor((points.length - 1) / 2)
    return [0, Math.floor(mid / 2), mid, Math.floor((mid + points.length - 1) / 2), points.length - 1]
  }, [points])

  const toggleSeries = (key: 'human' | 'agent' | 'system') => {
    setSeriesVisible((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  return (
    <div
      className="rounded-[10px] border p-4 space-y-3"
      style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
            {props.title ?? 'Workspace Activity Velocity'}
          </h3>
          {props.subtitle && (
            <p className="text-[11px] mt-0.5" style={{ color: 'var(--text-disabled)' }}>
              {props.subtitle}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          {(
            [
              ['human', 'Human', 'var(--chart-human)'],
              ['agent', 'Agent', 'var(--chart-agent)'],
              ['system', 'System', 'var(--chart-system)']
            ] as const
          ).map(([key, label, color]) => {
            const active = seriesVisible[key]
            return (
              <button
                key={key}
                type="button"
                onClick={() => toggleSeries(key)}
                className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border cursor-pointer"
                style={{
                  borderColor: active ? color : 'var(--border)',
                  backgroundColor: active ? 'var(--surface-2)' : 'transparent',
                  color: active ? 'var(--text-primary)' : 'var(--text-disabled)',
                  opacity: active ? 1 : 0.6
                }}
              >
                <span className="w-2 h-2 rounded-full" style={{ backgroundColor: color }} />
                {label}
              </button>
            )
          })}
        </div>
      </div>

      {points.length === 0 ? (
        <div className="py-10 text-center text-xs" style={{ color: 'var(--text-disabled)' }}>
          No recorded activity in this time window.
        </div>
      ) : (
        <div className="relative">
          <svg
            viewBox={`0 0 ${width} ${height}`}
            className="w-full h-auto overflow-visible"
            role="img"
            aria-label={props.title ?? 'Workspace activity chart'}
            onMouseLeave={() => setHoverIdx(null)}
          >
            <defs>
              <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.28" />
                <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.02" />
              </linearGradient>
            </defs>

            {/* Horizontal gridlines */}
            {[0, 0.5, 1].map((ratio) => {
              const y = padTop + plotH * (1 - ratio)
              const val = Math.round(computed.maxVal * ratio)
              return (
                <g key={ratio}>
                  <line
                    x1={padLeft}
                    y1={y}
                    x2={width - padRight}
                    y2={y}
                    stroke="var(--border)"
                    strokeDasharray={ratio === 0 ? undefined : '3 4'}
                    strokeWidth="1"
                  />
                  <text
                    x={padLeft - 6}
                    y={y + 3}
                    textAnchor="end"
                    fontSize="10"
                    fill="var(--text-disabled)"
                  >
                    {val}
                  </text>
                </g>
              )
            })}

            {/* Area fill under total curve */}
            {computed.areaPath && <path d={computed.areaPath} fill={`url(#${gradId})`} />}

            {/* Stacked bars by contributor kind */}
            {computed.coords.map(({ x, d }, idx) => {
              const baseBottom = padTop + plotH
              const hHeight = (d.h / computed.maxVal) * plotH
              const aHeight = (d.a / computed.maxVal) * plotH
              const sHeight = (d.s / computed.maxVal) * plotH
              const isHover = hoverIdx === idx

              return (
                <g key={d.date}>
                  {isHover && (
                    <rect
                      x={x - computed.barW * 0.8}
                      y={padTop}
                      width={computed.barW * 1.6}
                      height={plotH}
                      rx={3}
                      fill="var(--surface-2)"
                      opacity={0.75}
                    />
                  )}
                  {hHeight > 0 && (
                    <rect
                      x={x - computed.barW / 2}
                      y={baseBottom - hHeight}
                      width={computed.barW}
                      height={hHeight}
                      rx={1.5}
                      fill="var(--chart-human)"
                      opacity={isHover ? 1 : 0.78}
                    />
                  )}
                  {aHeight > 0 && (
                    <rect
                      x={x - computed.barW / 2}
                      y={baseBottom - hHeight - aHeight}
                      width={computed.barW}
                      height={aHeight}
                      rx={1.5}
                      fill="var(--chart-agent)"
                      opacity={isHover ? 1 : 0.82}
                    />
                  )}
                  {sHeight > 0 && (
                    <rect
                      x={x - computed.barW / 2}
                      y={baseBottom - hHeight - aHeight - sHeight}
                      width={computed.barW}
                      height={sHeight}
                      rx={1.5}
                      fill="var(--chart-system)"
                      opacity={isHover ? 1 : 0.85}
                    />
                  )}
                </g>
              )
            })}

            {/* Trend line + dots */}
            {computed.linePath && (
              <path
                d={computed.linePath}
                fill="none"
                stroke="var(--accent)"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}

            {computed.coords.map(({ x, y, d }, idx) => {
              const active = hoverIdx === idx
              if (d.visibleTotal === 0 && !active) return null
              return (
                <circle
                  key={`pt-${d.date}`}
                  cx={x}
                  cy={y}
                  r={active ? 4.5 : 2.8}
                  fill="var(--surface-1)"
                  stroke="var(--accent)"
                  strokeWidth={active ? 2.5 : 1.8}
                />
              )
            })}

            {/* X-axis date ticks */}
            {labelIndices.map((idx) => {
              const point = computed.coords[idx]
              if (!point) return null
              return (
                <text
                  key={`lbl-${point.d.date}`}
                  x={point.x}
                  y={height - 6}
                  textAnchor="middle"
                  fontSize="10"
                  fill="var(--text-disabled)"
                >
                  {point.d.date.slice(5)}
                </text>
              )
            })}

            {/* Invisible hover hit targets */}
            {computed.coords.map(({ x, d }, idx) => {
              const hitW = Math.max(12, plotW / Math.max(1, points.length))
              return (
                <rect
                  key={`hit-${d.date}`}
                  x={x - hitW / 2}
                  y={padTop}
                  width={hitW}
                  height={plotH}
                  fill="transparent"
                  className="cursor-crosshair"
                  onMouseEnter={() => setHoverIdx(idx)}
                />
              )
            })}
          </svg>

          {hovered && (
            <div
              className="mt-2 rounded-[6px] border px-3 py-1.5 text-xs flex flex-wrap items-center justify-between gap-2"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border-strong)' }}
            >
              <span className="font-mono font-medium">{hovered.d.date}</span>
              <span className="flex flex-wrap items-center gap-3" style={{ color: 'var(--text-secondary)' }}>
                <span>
                  Total: <strong style={{ color: 'var(--text-primary)' }}>{hovered.d.visibleTotal}</strong>
                </span>
                <span style={{ color: 'var(--chart-human)' }}>Human: {hovered.d.human}</span>
                <span style={{ color: 'var(--chart-agent)' }}>Agent: {hovered.d.agent}</span>
                <span style={{ color: 'var(--chart-system)' }}>System: {hovered.d.system}</span>
                <span>+{hovered.d.creates} created · ~{hovered.d.updates} edited</span>
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
