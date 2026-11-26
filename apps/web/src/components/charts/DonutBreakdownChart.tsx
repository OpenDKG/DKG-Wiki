// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from 'react'

export interface DonutSlice {
  key: string
  label: string
  value: number
  color: string
}

interface DonutBreakdownChartProps {
  title: string
  subtitle?: string
  items: DonutSlice[]
  centerLabel?: string
}

export function DonutBreakdownChart(props: DonutBreakdownChartProps) {
  const [hoveredKey, setHoveredKey] = useState<string | null>(null)
  const nonZero = props.items.filter((item) => item.value > 0)
  const total = nonZero.reduce((sum, item) => sum + item.value, 0)

  const radius = 42
  const circumference = 2 * Math.PI * radius

  let runningOffset = 0
  const arcs = nonZero.map((item) => {
    const length = total > 0 ? (item.value / total) * circumference : 0
    const offset = runningOffset
    runningOffset += length
    return { item, length, offset }
  })

  const hoveredItem = hoveredKey ? nonZero.find((item) => item.key === hoveredKey) ?? null : null

  return (
    <div
      className="rounded-[10px] border p-4 space-y-3"
      style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
    >
      <div>
        <h3 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
          {props.title}
        </h3>
        {props.subtitle && (
          <p className="text-[11px] mt-0.5" style={{ color: 'var(--text-disabled)' }}>
            {props.subtitle}
          </p>
        )}
      </div>

      {total === 0 ? (
        <div className="py-6 text-center text-xs" style={{ color: 'var(--text-disabled)' }}>
          No items recorded yet.
        </div>
      ) : (
        <div className="flex flex-col sm:flex-row items-center gap-4">
          <div className="relative w-32 h-32 shrink-0">
            <svg viewBox="0 0 112 112" className="w-full h-full -rotate-90" role="img" aria-label={props.title}>
              <circle
                cx="56"
                cy="56"
                r={radius}
                fill="none"
                stroke="var(--surface-2)"
                strokeWidth="14"
              />
              {arcs.map(({ item, length, offset }) => {
                const isActive = hoveredKey === item.key
                return (
                  <circle
                    key={item.key}
                    cx="56"
                    cy="56"
                    r={radius}
                    fill="none"
                    stroke={item.color}
                    strokeWidth={isActive ? 17 : 14}
                    strokeDasharray={`${Math.max(0, length - 1.5)} ${circumference}`}
                    strokeDashoffset={-offset}
                    className="cursor-pointer transition-all"
                    onMouseEnter={() => setHoveredKey(item.key)}
                    onMouseLeave={() => setHoveredKey(null)}
                  />
                )
              })}
            </svg>
            <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none text-center">
              <span className="text-lg font-semibold leading-tight">
                {hoveredItem ? hoveredItem.value : total}
              </span>
              <span className="text-[10px] uppercase tracking-wider" style={{ color: 'var(--text-disabled)' }}>
                {hoveredItem ? hoveredItem.label : (props.centerLabel ?? 'Total')}
              </span>
            </div>
          </div>

          <ul className="flex-1 w-full space-y-1.5 text-xs">
            {props.items.map((item) => {
              const pct = total > 0 ? Math.round((item.value / total) * 100) : 0
              const active = hoveredKey === item.key
              return (
                <li
                  key={item.key}
                  onMouseEnter={() => setHoveredKey(item.key)}
                  onMouseLeave={() => setHoveredKey(null)}
                  className="flex items-center justify-between gap-2 px-2 py-1 rounded-[6px] cursor-default"
                  style={{ backgroundColor: active ? 'var(--surface-2)' : 'transparent' }}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: item.color }} />
                    <span className="truncate">{item.label}</span>
                  </span>
                  <span className="font-mono shrink-0" style={{ color: 'var(--text-secondary)' }}>
                    {item.value} ({pct}%)
                  </span>
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </div>
  )
}
