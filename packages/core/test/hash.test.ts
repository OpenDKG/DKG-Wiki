// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest'
import { canonicalDigest, contentHash, sha256Hex } from '../src/hash.js'

describe('hash', () => {
  it('matches the known SHA-256 of the empty string', () => {
    expect(sha256Hex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    )
  })

  it('prefixes content addresses with the algorithm', () => {
    expect(contentHash('hello')).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(contentHash('hello')).toBe(contentHash('hello'))
    expect(contentHash('hello')).not.toBe(contentHash('hello\n'))
  })

  it('makes canonical digests independent of key order', () => {
    expect(canonicalDigest({ a: 1, b: [2, 3] })).toBe(canonicalDigest({ b: [2, 3], a: 1 }))
    expect(canonicalDigest({ a: 1 })).not.toBe(canonicalDigest({ a: 2 }))
  })
})
