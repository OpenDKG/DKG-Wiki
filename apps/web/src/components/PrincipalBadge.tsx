// SPDX-License-Identifier: GPL-3.0-or-later
import type { MemberRow } from '../api/types'

interface PrincipalBadgeProps {
  principalId: string | null | undefined
  members?: MemberRow[]
  emptyLabel?: string
  showBadge?: boolean
}

/** Renders a principal's resolved `displayName` with an explicit Human/Agent/System badge. */
export function PrincipalBadge({
  principalId,
  members = [],
  emptyLabel = 'unassigned',
  showBadge = true
}: PrincipalBadgeProps) {
  if (!principalId) {
    return <span style={{ color: 'var(--text-disabled)' }}>{emptyLabel}</span>
  }

  const member = members.find((m) => m.principalId === principalId)
  if (!member) {
    return <span className="font-mono">{principalId.slice(0, 8)}</span>
  }

  const badgeLabel = member.kind === 'agent' ? 'Agent' : member.kind === 'system' ? 'System' : 'Human'
  const badgeColor =
    member.kind === 'agent'
      ? 'var(--accent)'
      : member.kind === 'system'
        ? 'var(--warning)'
        : 'var(--text-secondary)'

  return (
    <span className="inline-flex items-center gap-1 min-w-0">
      <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
        {member.displayName}
      </span>
      {showBadge && (
        <span
          className="px-1 py-0.2 rounded border text-[10px] leading-tight shrink-0"
          style={{ borderColor: 'var(--border)', color: badgeColor, backgroundColor: 'var(--surface-1)' }}
        >
          {badgeLabel}
        </span>
      )}
    </span>
  )
}
