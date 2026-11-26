// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest'
import { prefixedId, uuidv7 } from '../src/ids.js'

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

describe('uuidv7', () => {
  it('emits a well-formed version 7 UUID with the RFC variant', () => {
    expect(uuidv7()).toMatch(UUID_V7)
  })

  it('encodes the timestamp so later ids sort after earlier ones', () => {
    const earlier = uuidv7(1_700_000_000_000)
    const later = uuidv7(1_700_000_000_001)
    expect(earlier < later).toBe(true)
  })

  it('does not collide across many calls in the same millisecond', () => {
    const ids = new Set(Array.from({ length: 2_000 }, () => uuidv7(1_700_000_000_000)))
    expect(ids.size).toBe(2_000)
  })

  it('supports prefixed ids', () => {
    expect(prefixedId('ws')).toMatch(/^ws_[0-9a-f]{32}$/)
  })
})
