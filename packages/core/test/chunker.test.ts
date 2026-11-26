// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest'
import {
  DKG_RDF_LITERAL_SAFE_MUTF8_BYTES,
  chunkMarkdown,
  mutf8Bytes,
  rdfLiteralBytes
} from '../src/chunker.js'

describe('mutf8Bytes', () => {
  it('counts ASCII, NUL and supplementary characters as Java does', () => {
    expect(mutf8Bytes('abc')).toBe(3)
    expect(mutf8Bytes('\u0000')).toBe(2)
    expect(mutf8Bytes('é')).toBe(2)
    expect(mutf8Bytes('€')).toBe(3)
    expect(mutf8Bytes('😀')).toBe(6)
  })
})

describe('rdfLiteralBytes', () => {
  it('adds quotes, the datatype suffix and one extra byte per escaped character', () => {
    expect(rdfLiteralBytes('a"b')).toBe(mutf8Bytes('a\\"b') + 4 + 'xsd:string'.length)
  })
})

describe('chunkMarkdown', () => {
  const emoji = '😀'.repeat(200)
  const text = `# Title\n\n${emoji}\n\n${'paragraph text. '.repeat(400)}`

  it('round-trips the input exactly', () => {
    const chunks = chunkMarkdown(text, 1024)
    expect(chunks.map((chunk) => chunk.text).join('')).toBe(text)
  })

  it('never emits a chunk above the budget or the DKG ceiling', () => {
    for (const budget of [1024, 4096, 48 * 1024]) {
      const chunks = chunkMarkdown(text, budget)
      for (const chunk of chunks) {
        expect(chunk.rdfLiteralBytes).toBeLessThanOrEqual(budget)
        expect(chunk.rdfLiteralBytes).toBeLessThanOrEqual(DKG_RDF_LITERAL_SAFE_MUTF8_BYTES)
      }
    }
  })

  it('keeps paragraph breaks when they leave at least half the budget', () => {
    const chunks = chunkMarkdown('a'.repeat(600) + '\n\n' + 'b'.repeat(600), 1024)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks[0]!.text.endsWith('a\n\n')).toBe(true)
  })

  it('rejects an out-of-range budget', () => {
    expect(() => chunkMarkdown('x', 0)).toThrow(RangeError)
    expect(() => chunkMarkdown('x', DKG_RDF_LITERAL_SAFE_MUTF8_BYTES + 1)).toThrow(RangeError)
  })

  it('chunks a large input in linear time', () => {
    const large = 'a'.repeat(256 * 1024)
    const started = performance.now()
    const chunks = chunkMarkdown(large, 48 * 1024)
    const elapsed = performance.now() - started
    expect(chunks.map((chunk) => chunk.text).join('')).toBe(large)
    expect(elapsed).toBeLessThan(2_000)
  })
})
