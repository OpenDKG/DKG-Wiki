// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Collision-free lexicographical fractional indexing for manual note ordering.
 *
 * Uses lowercase digits + letters (`0-9a-z`, ASCII-ordered across JS, SQLite,
 * and PostgreSQL) and never emits trailing `'0'`, guaranteeing a valid key
 * strictly between any two distinct valid keys (`before < key < after`).
 */

const DIGITS = '0123456789abcdefghijklmnopqrstuvwxyz'
const BASE = DIGITS.length

function charIndex(char: string): number {
  const index = DIGITS.indexOf(char)
  if (index === -1) throw new RangeError(`invalid fractional index character: ${char}`)
  return index
}

function validateKey(key: string): void {
  if (key.length === 0) throw new RangeError('fractional index key must not be empty')
  if (/^0+$/.test(key)) throw new RangeError('fractional index key must not consist solely of zeroes')
  for (const char of key) charIndex(char)
}

/**
 * Compute a lexicographical midpoint strictly greater than `before` and
 * strictly less than `after`. Either bound may be omitted/null.
 */
export function fractionalMidpoint(before?: string | null, after?: string | null): string {
  const left = before && before.length > 0 ? before : null
  const right = after && after.length > 0 ? after : null

  if (left !== null) validateKey(left)
  if (right !== null) validateKey(right)
  if (left !== null && right !== null && !(left < right)) {
    throw new RangeError(`fractional bounds must satisfy before < after (${left} >= ${right})`)
  }

  let prefix = ''
  let i = 0
  const low = left ?? ''
  const high = right ?? ''

  while (true) {
    const da = i < low.length ? charIndex(low[i]!) : 0
    const db = high && i < high.length ? charIndex(high[i]!) : BASE

    if (da === db) {
      prefix += DIGITS[da]!
      i += 1
      continue
    }

    if (db - da > 1) {
      const mid = Math.floor((da + db) / 2)
      const candidate = prefix + DIGITS[mid]!
      if (!/^0+$/.test(candidate) && (left === null || left < candidate) && (right === null || candidate < right)) {
        return candidate
      }
    }

    // Either db - da === 1 or candidate collided with left/zeros: take da and advance.
    prefix += DIGITS[da]!
    i += 1
    // Once we pick da strictly below high[i-1], high no longer constrains subsequent positions.
    while (true) {
      const nextA = i < low.length ? charIndex(low[i]!) : 0
      const midTail = Math.floor((nextA + BASE) / 2)
      const candidate = prefix + DIGITS[midTail]!
      if (!/^0+$/.test(candidate) && (left === null || left < candidate)) {
        return candidate
      }
      prefix += DIGITS[nextA]!
      i += 1
    }
  }
}

/**
 * Map any finite numeric pin order into a strictly order-preserving ASCII key
 * inside the same `0-9a-z` lexicographical alphabet (`numberToPinKey(a) < numberToPinKey(b)`
 * whenever `a < b`).
 */
export function numberToPinKey(value: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError('pin order must be a finite number')
  }
  const normalized = value === 0 ? 0 : value
  if (normalized >= 0) {
    const intPart = Math.floor(normalized)
    const fracPart = Math.round((normalized - intPart) * 1_000_000)
    if (fracPart >= 1_000_000) {
      return `p${String(intPart + 1).padStart(16, '0')}000001`
    }
    const fracStr = String(fracPart).padStart(6, '0')
    return `p${String(intPart).padStart(16, '0')}${fracStr === '000000' ? '000001' : fracStr}`
  }

  const abs = -normalized
  let intPart = Math.floor(abs)
  let fracPart = Math.round((abs - intPart) * 1_000_000)
  if (fracPart >= 1_000_000) {
    intPart += 1
    fracPart = 0
  }
  const combined = `${String(intPart).padStart(16, '0')}${String(fracPart).padStart(6, '0')}`
  const inverted = [...combined].map((ch) => String(9 - Number(ch))).join('')
  return `n${inverted}`
}
