// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest'
import { DKG_RDF_LITERAL_SAFE_MUTF8_BYTES, mutf8Bytes } from '@opendkg/core'
import {
  escapeRdfLiteral,
  extractContentFromQuads,
  serializeRevisionToQuads,
  unescapeRdfLiteral
} from '../src/index.js'

describe('RDF N-Quads serialization (#76, #28)', () => {
  it('escapes quotes, backslashes, whitespace controls, C0 controls, and DEL (U+007F)', () => {
    const raw = 'line1\nline2\r\t"quote"\\slash\x00\x07\x1B\x7Fend'
    const escaped = escapeRdfLiteral(raw)

    expect(escaped).toContain('\\n')
    expect(escaped).toContain('\\r')
    expect(escaped).toContain('\\t')
    expect(escaped).toContain('\\"quote\\"')
    expect(escaped).toContain('\\\\slash')
    expect(escaped).toContain('\\u0000')
    expect(escaped).toContain('\\u0007')
    expect(escaped).toContain('\\u001B')
    expect(escaped).toContain('\\u007F')
    expect(escaped).not.toMatch(/[\x00-\x1f\x7f]/)
    expect(unescapeRdfLiteral(escaped)).toBe(raw)
  })

  it('generates deterministic public and private Assertion N-Quads for a RevisionRef', () => {
    const ref = {
      revisionId: 'rev-1',
      nodeId: 'node-1',
      workspaceId: 'ws-1',
      subgraph: 'module/core',
      content: '# Title\n\nBody with "quotes", \\backslash, and DEL:\x7F.'
    }

    const first = serializeRevisionToQuads(ref)
    const second = serializeRevisionToQuads(ref)

    expect(first).toEqual(second)
    expect(first.public.length).toBeGreaterThan(0)
    expect(first.private.length).toBeGreaterThan(0)
    expect(first.publicNQuads).not.toContain('Body with')
    expect(first.privateNQuads).toContain('\\u007F')
    expect(extractContentFromQuads([...first.public, ...first.private])).toBe(ref.content)

    const pubOnly = serializeRevisionToQuads(ref, { visibility: 'public' })
    expect(pubOnly.private).toEqual([])
    expect(extractContentFromQuads(pubOnly.public)).toBe(ref.content)
  })

  it('enforces the 60 KB MUTF-8 ceiling even with heavy control/DEL escaping and emoji', () => {
    const adversarial = `${'\x7F'.repeat(15_000)}${'😀'.repeat(12_000)}${'\n\t"\\'.repeat(8_000)}`
    const quads = serializeRevisionToQuads({
      revisionId: 'rev-large',
      nodeId: 'node-large',
      workspaceId: 'ws-1',
      subgraph: 'module/large',
      content: adversarial
    })

    expect(quads.chunks.length).toBeGreaterThan(1)
    for (const line of [...quads.public, ...quads.private]) {
      expect(line).not.toMatch(/[\x00-\x1f\x7f]/)
      expect(mutf8Bytes(line)).toBeLessThanOrEqual(DKG_RDF_LITERAL_SAFE_MUTF8_BYTES + 512)
    }
    for (const chunk of quads.chunks) {
      expect(chunk.rdfLiteralBytes).toBeLessThanOrEqual(DKG_RDF_LITERAL_SAFE_MUTF8_BYTES)
    }
    expect(extractContentFromQuads([...quads.public, ...quads.private])).toBe(adversarial)
  })

  it('round-trips empty content cleanly', () => {
    const quads = serializeRevisionToQuads({
      revisionId: 'rev-empty',
      nodeId: 'node-empty',
      workspaceId: 'ws-1',
      subgraph: 'workspace/ws-1',
      content: ''
    })
    expect(extractContentFromQuads([...quads.public, ...quads.private])).toBe('')
  })
})
