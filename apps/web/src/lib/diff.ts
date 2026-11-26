// SPDX-License-Identifier: GPL-3.0-or-later
export interface DiffLine {
  kind: 'context' | 'add' | 'remove'
  text: string
}

/** Simple line-level LCS diff for inline proposal review (08 §4.2). */
export function computeLineDiff(before: string, after: string): DiffLine[] {
  const a = before.split('\n')
  const b = after.split('\n')
  const m = a.length
  const n = b.length

  // Guard against huge documents blowing up DP memory; fall back to block diff
  if (m * n > 40_000) {
    return [
      ...a.map((text): DiffLine => ({ kind: 'remove', text })),
      ...b.map((text): DiffLine => ({ kind: 'add', text }))
    ]
  }

  const dp: number[][] = Array.from({ length: m + 1 }, () => Array<number>(n + 1).fill(0))
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i]![j] =
        a[i] === b[j] ? 1 + dp[i + 1]![j + 1]! : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
    }
  }

  const lines: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      lines.push({ kind: 'context', text: a[i]! })
      i += 1
      j += 1
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      lines.push({ kind: 'remove', text: a[i]! })
      i += 1
    } else {
      lines.push({ kind: 'add', text: b[j]! })
      j += 1
    }
  }
  while (i < m) {
    lines.push({ kind: 'remove', text: a[i]! })
    i += 1
  }
  while (j < n) {
    lines.push({ kind: 'add', text: b[j]! })
    j += 1
  }
  return lines
}
