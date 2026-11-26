// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest'
import { fractionalMidpoint, numberToPinKey } from '../src/index.js'

describe('fractional indexing', () => {
  it('generates collision-free midpoints across 100 consecutive prepends, appends, and splits', () => {
    let head = fractionalMidpoint(null, null)
    const keys: string[] = [head]

    // 40 consecutive prepends
    for (let i = 0; i < 40; i += 1) {
      head = fractionalMidpoint(null, head)
      expect(head < keys[0]!).toBe(true)
      keys.unshift(head)
    }

    // 40 consecutive appends
    let tail = keys.at(-1)!
    for (let i = 0; i < 40; i += 1) {
      tail = fractionalMidpoint(tail, null)
      expect(tail > keys.at(-1)!).toBe(true)
      keys.push(tail)
    }

    // 40 splits between adjacent adjacent keys
    let left = keys[10]!
    const right = keys[11]!
    for (let i = 0; i < 40; i += 1) {
      const mid = fractionalMidpoint(left, right)
      expect(left < mid && mid < right).toBe(true)
      left = mid
    }

    expect(new Set(keys).size).toBe(keys.length)
  })

  it('maps finite numbers preserving strict lexicographical order and rejects non-finite or inverted bounds', () => {
    const nums = [-100, -1.5, -1, 0, 0.25, 1, 2, 100, Date.now()]
    const encoded = nums.map((n) => numberToPinKey(n))
    for (let i = 1; i < encoded.length; i += 1) {
      expect(encoded[i - 1]! < encoded[i]!).toBe(true)
    }

    expect(() => numberToPinKey(Number.NaN)).toThrow(RangeError)
    expect(() => numberToPinKey(Number.POSITIVE_INFINITY)).toThrow(RangeError)
    expect(() => fractionalMidpoint('b', 'a')).toThrow(RangeError)
  })
})
