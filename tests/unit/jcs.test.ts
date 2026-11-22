import { describe, expect, it } from 'vitest'
import { canonicalJson } from '../../src/canonical/jcs.js'

describe('canonicalJson (RFC 8785)', () => {
  it('sorts keys by UTF-16 code unit and emits no whitespace', () => {
    expect(canonicalJson({ b: 2, a: 1, nested: { z: true, a: null } })).toBe(
      '{"a":1,"b":2,"nested":{"a":null,"z":true}}'
    )
  })

  it('is independent of insertion order and preserves array order', () => {
    const left = { z: [3, 1, 2], a: { y: 1, x: 2 } }
    const right = { a: { x: 2, y: 1 }, z: [3, 1, 2] }
    expect(canonicalJson(left)).toBe(canonicalJson(right))
    expect(canonicalJson(['b', 'a'])).toBe('["b","a"]')
  })

  it('keeps UTF-8 text and escapes control characters', () => {
    expect(canonicalJson({ text: 'héllo 😀' })).toBe('{"text":"héllo 😀"}')
    expect(canonicalJson('\u0000')).toBe('"\\u0000"')
    expect(canonicalJson('\n')).toBe('"\\n"')
  })

  it('sorts by UTF-16 code units, so a surrogate pair sorts before U+E000..U+FFFF', () => {
    // U+1F600 starts with D83D, which is below U+FF5E in code-unit order.
    expect(canonicalJson({ '😀': 1, '\uFF5E': 2 })).toBe('{"😀":1,"～":2}')
  })

  it('refuses values that have no canonical JSON form', () => {
    expect(() => canonicalJson(Number.NaN)).toThrow(/finite/)
    expect(() => canonicalJson(Number.POSITIVE_INFINITY)).toThrow(/finite/)
    expect(() => canonicalJson(undefined)).toThrow(/cannot serialize/)
    expect(() => canonicalJson({ a: undefined })).toThrow(/undefined key/)
    expect(() => canonicalJson('\uD800')).toThrow(/well-formed/)
    expect(() => canonicalJson({ key: '\uDC00' })).toThrow(/well-formed/)
    expect(() => canonicalJson(new Date(0))).toThrow(/plain object/)
    expect(() => canonicalJson(1n)).toThrow(/cannot serialize/)
  })
})
