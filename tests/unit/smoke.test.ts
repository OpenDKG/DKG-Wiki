import Database from 'better-sqlite3'
import { Parser } from 'n3'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { parseConfig } from '../../src/config/index.js'
import { DKG_RDF_LITERAL_SAFE_MUTF8_BYTES } from '../../src/canonical/chunker.js'

describe('toolchain', () => {
  it('parses a minimal workspace configuration', () => {
    const config = parseConfig({
      workspaces: [
        {
          workspaceId: 'urn:uuid:0f8fad5b-d9cb-469f-a165-70867728950e',
          contextGraphId: 'cg-test',
          wikijs: {
            baseUrl: 'https://wiki.example.org',
            siteId: '0f8fad5b-d9cb-469f-a165-70867728950e',
            token: 'x'.repeat(40)
          },
          dkg: { token: 'dkg-token' }
        }
      ]
    })
    expect(config.allowRemote).toBe(false)
    expect(config.workspaces[0]!.dkg.baseUrl).toBe('http://127.0.0.1:9200')
    expect(config.chunkBudgetBytes).toBe(48 * 1024)
  })

  it('rejects an out-of-range chunk budget', () => {
    expect(() =>
      parseConfig({
        chunkBudgetBytes: DKG_RDF_LITERAL_SAFE_MUTF8_BYTES + 1,
        workspaces: [
          {
            workspaceId: 'urn:uuid:0f8fad5b-d9cb-469f-a165-70867728950e',
            contextGraphId: 'cg-test',
            wikijs: {
              baseUrl: 'https://wiki.example.org',
              siteId: '0f8fad5b-d9cb-469f-a165-70867728950e',
              token: 'x'.repeat(40)
            },
            dkg: { token: 'dkg-token' }
          }
        ]
      })
    ).toThrow(/Invalid configuration/)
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

  it('parses RDF with n3', () => {
    const parser = new Parser()
    const quads = parser.parse('<https://a.example/s> <https://a.example/p> "o" .')
    expect(quads).toHaveLength(1)
  })

  it('validates with zod', () => {
    expect(z.string().safeParse('ok').success).toBe(true)
  })
})
