import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseConfig } from '../../src/config/index.js'
import { openStore } from '../../src/storage/store.js'
import { workspaceStoreFilename } from '../../src/cli/paths.js'
import { BackupError, createBackup, verifyBackup } from '../../src/sync/backup.js'

const dirs: string[] = []
const secretSentinel = 'WIKI_PAT_SECRET_DO_NOT_RECORD_IN_MANIFEST_123456'

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wikijs-dkg-backup-unit-'))
  dirs.push(dir)
  return dir
}

function makeConfig(dataDir: string, mode: 'shared' | 'protected' = 'protected') {
  return parseConfig({
    dataDir,
    mode,
    workspaces: [
      {
        workspaceId: 'urn:uuid:11111111-1111-4111-8111-111111111111',
        contextGraphId: 'docs',
        namespaces: ['/docs'],
        wikijs: {
          baseUrl: 'https://wiki.test',
          siteId: '0f8fad5b-d9cb-469f-a165-70867728950e',
          token: secretSentinel
        },
        dkg: { baseUrl: 'http://127.0.0.1:9200', token: 'dkg-secret-token-value' }
      }
    ]
  })
}

describe('Mode B backup and manifest verification', () => {
  it('creates a checksummed manifest with SQLite VACUUM INTO and optional artefacts, excluding secrets', () => {
    const dir = tempDir()
    const dataDir = join(dir, 'data')
    const config = makeConfig(dataDir)
    const wsId = config.workspaces[0]!.workspaceId
    const store = openStore({ dataDir, filename: workspaceStoreFilename(wsId) })
    store.upsertWorkspace({
      workspace_id: wsId,
      site_id: config.workspaces[0]!.wikijs.siteId,
      context_graph_id: 'docs',
      namespaces_json: JSON.stringify(['/docs']),
      role: 'primary',
      created_at: '2026-11-22T00:00:00.000Z'
    })
    store.close()

    const pgDumpPath = join(dir, 'wiki.dump')
    const wikiConfigPath = join(dir, 'wiki-config.yml')
    const assetsDir = join(dir, 'uploads')
    mkdirSync(join(assetsDir, 'sub'), { recursive: true })
    writeFileSync(pgDumpPath, 'PGDMP-TEST-PAYLOAD')
    writeFileSync(wikiConfigPath, 'port: 3000\n')
    writeFileSync(join(assetsDir, 'sub', 'diagram.png'), 'PNGDATA')

    const outDir = join(dir, 'backup-out')
    const created = createBackup(config, {
      outDir,
      pgDumpPath,
      wikiConfigPath,
      assetsDir
    })

    expect(created.manifest.mode).toBe('protected')
    expect(created.manifest.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(created.manifest.artefacts.every((a) => /^sha256:[0-9a-f]{64}$/.test(a.sha256))).toBe(
      true
    )
    expect(created.manifest.artefacts.map((a) => a.kind)).toEqual([
      'bridge-sqlite',
      'postgres-dump',
      'wiki-config',
      'wiki-asset'
    ])
    const rawManifest = readFileSync(created.manifestPath, 'utf8')
    expect(rawManifest).not.toContain(secretSentinel)
    expect(rawManifest).not.toContain('dkg-secret-token-value')
    expect(statSync(created.manifestPath).mode & 0o777).toBe(0o600)

    const verified = verifyBackup(created.manifestPath)
    expect(verified).toMatchObject({ ok: true, mode: 'protected', artefactsVerified: 4 })
  })

  it('rejects non-empty target, tampered checksums, missing artefacts, and path traversal in manifest', () => {
    const dir = tempDir()
    const dataDir = join(dir, 'data')
    const config = makeConfig(dataDir)
    const wsId = config.workspaces[0]!.workspaceId
    const store = openStore({ dataDir, filename: workspaceStoreFilename(wsId) })
    store.close()

    const pgDumpPath = join(dir, 'wiki.dump')
    writeFileSync(pgDumpPath, 'original-pg-dump')
    const outDir = join(dir, 'backup-out')
    const created = createBackup(config, { outDir, pgDumpPath })

    expect(() => createBackup(config, { outDir })).toThrowError(BackupError)

    writeFileSync(join(outDir, 'postgres', 'wiki.dump'), 'corrupted-pg-dump')
    expect(() => verifyBackup(created.manifestPath)).toThrowError(/checksum mismatch/)

    rmSync(join(outDir, 'postgres', 'wiki.dump'))
    expect(() => verifyBackup(created.manifestPath)).toThrowError(/missing/)

    const badManifest = join(outDir, 'bad-manifest.json')
    writeFileSync(
      badManifest,
      JSON.stringify({
        schemaVersion: 1,
        createdAt: '2026-11-22T00:00:00.000Z',
        mode: 'protected',
        bridgeVersion: '0.1.0',
        artefacts: [
          {
            name: '../escape.txt',
            kind: 'wiki-config',
            sha256: `sha256:${createHash('sha256').update('x').digest('hex')}`,
            bytes: 1
          }
        ]
      })
    )
    expect(() => verifyBackup(badManifest)).toThrowError(/invalid backup artefact path/)

    // A manifest artefact without a checksum is invalid, not a weak backup.
    const noChecksum = join(outDir, 'no-checksum.json')
    writeFileSync(
      noChecksum,
      JSON.stringify({
        schemaVersion: 1,
        createdAt: '2026-11-22T00:00:00.000Z',
        mode: 'protected',
        bridgeVersion: '0.1.0',
        artefacts: [{ name: 'postgres/wiki.dump', kind: 'postgres-dump', bytes: 1 }]
      })
    )
    expect(() => verifyBackup(noChecksum)).toThrowError(/invalid artefact entry/)
  })

  it('refuses symlinks inside assetsDir', () => {
    const dir = tempDir()
    const dataDir = join(dir, 'data')
    const config = makeConfig(dataDir)
    const store = openStore({
      dataDir,
      filename: workspaceStoreFilename(config.workspaces[0]!.workspaceId)
    })
    store.close()
    const assetsDir = join(dir, 'uploads')
    mkdirSync(assetsDir, { recursive: true })
    writeFileSync(join(dir, 'outside.txt'), 'secret')
    symlinkSync(join(dir, 'outside.txt'), join(assetsDir, 'link.txt'))

    expect(() =>
      createBackup(config, { outDir: join(dir, 'backup-out'), assetsDir })
    ).toThrowError(/symlink/)
  })

  it('rejects missing optional source files and SQLite schema version mismatch', () => {
    const dir = tempDir()
    const dataDir = join(dir, 'data')
    const config = makeConfig(dataDir)
    const wsId = config.workspaces[0]!.workspaceId
    const store = openStore({ dataDir, filename: workspaceStoreFilename(wsId) })
    store.close()

    expect(() =>
      createBackup(config, { outDir: join(dir, 'missing-pg'), pgDumpPath: join(dir, 'nope.dump') })
    ).toThrowError(/backup source file not found/)

    const outDir = join(dir, 'backup-schema')
    const created = createBackup(config, { outDir })
    const raw = JSON.parse(readFileSync(created.manifestPath, 'utf8')) as {
      artefacts: Array<Record<string, unknown>>
    }
    raw.artefacts[0]!.schemaVersion = 999
    writeFileSync(created.manifestPath, JSON.stringify(raw))
    expect(() => verifyBackup(created.manifestPath)).toThrowError(/schema version mismatch/)

    // Corrupt SQLite payload with matching hash fails with BackupError
    const bogusBytes = Buffer.from('not-a-sqlite-db')
    const sqlitePath = join(outDir, String(raw.artefacts[0]!.name))
    writeFileSync(sqlitePath, bogusBytes)
    raw.artefacts[0]!.schemaVersion = 6
    raw.artefacts[0]!.bytes = bogusBytes.length
    raw.artefacts[0]!.sha256 = `sha256:${createHash('sha256').update(bogusBytes).digest('hex')}`
    writeFileSync(created.manifestPath, JSON.stringify(raw))
    expect(() => verifyBackup(created.manifestPath)).toThrowError(BackupError)
  })
})
