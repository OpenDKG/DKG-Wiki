import Database from 'better-sqlite3'
import { Parser } from 'n3'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { loadConfig } from '../../src/config.js'
import { DKG_RDF_LITERAL_SAFE_MUTF8_BYTES } from '../../src/canonical/chunker.js'

describe('toolchain', () => {
  it('parses configuration from environment variables', () => {
    const config = loadConfig({
      WIKIJS_BASE_URL: 'https://wiki.example.org',
      WIKIJS_SITE_ID: '0f8fad5b-d9cb-469f-a165-70867728950e',
      WIKIJS_TOKEN: 'x'.repeat(40),
      DKG_CONTEXT_GRAPH_ID: 'cg-test'
    })
    expect(config.dkg.baseUrl).toBe('http://127.0.0.1:9200')
    expect(config.bridge.chunkBudgetBytes).toBe(48 * 1024)
  })

  it('rejects a non-loopback DKG url and a short token', () => {
    expect(() =>
      loadConfig({
        WIKIJS_BASE_URL: 'https://wiki.example.org',
        WIKIJS_SITE_ID: '0f8fad5b-d9cb-469f-a165-70867728950e',
        WIKIJS_TOKEN: 'short',
        DKG_CONTEXT_GRAPH_ID: 'cg-test'
      })
    ).toThrow(/Invalid configuration/)
    expect(() =>
      loadConfig({
        WIKIJS_BASE_URL: 'https://wiki.example.org',
        WIKIJS_SITE_ID: '0f8fad5b-d9cb-469f-a165-70867728950e',
        WIKIJS_TOKEN: 'x'.repeat(40),
        DKG_BASE_URL: 'http://dkg.internal:9200',
        DKG_CONTEXT_GRAPH_ID: 'cg-test'
      })
    ).toThrow(/loopback/)
  })

  it('opens an in-memory SQLite database', () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE revision (id TEXT PRIMARY KEY, sha256 TEXT NOT NULL)')
    db.prepare('INSERT INTO revision (id, sha256) VALUES (?, ?)').run('r1', 'abc')
    const row = db.prepare('SELECT sha256 FROM revision WHERE id = ?').get('r1') as {
      sha256: string
    }
    expect(row.sha256).toBe('abc')
    db.close()
  })

  it('serializes and re-parses a quad with N3', () => {
    const parser = new Parser()
    const quads = parser.parse(
      '<https://wikijs-dkg.opendkg.org/ns#rev/1> <https://wikijs-dkg.opendkg.org/ns#sha256> "abc" .'
    )
    expect(quads).toHaveLength(1)
    expect(quads[0]!.object.value).toBe('abc')
  })

  it('pins the DKG literal ceiling this bridge budgets against', () => {
    expect(DKG_RDF_LITERAL_SAFE_MUTF8_BYTES).toBe(60_000)
    expect(z.number().int().safeParse(60_000).success).toBe(true)
  })
})
