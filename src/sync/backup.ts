import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import Database from 'better-sqlite3'
import type { Config } from '../config/index.js'
import { VERSION } from '../index.js'
import { workspaceStoreFilename } from '../cli/paths.js'
import { openStore } from '../storage/store.js'

export type ArtefactKind = 'bridge-sqlite' | 'postgres-dump' | 'wiki-config' | 'wiki-asset'

export interface BackupArtefact {
  /** POSIX-style path relative to the backup directory. */
  name: string
  kind: ArtefactKind
  sha256: string
  bytes: number
  schemaVersion?: number
}

export interface BackupManifest {
  schemaVersion: 1
  createdAt: string
  mode: Config['mode']
  bridgeVersion: string
  artefacts: BackupArtefact[]
}

export interface CreateBackupOptions {
  /** Must be absent or empty; a backup never overwrites an earlier one. */
  outDir: string
  /** Operator-produced Postgres dump; copied, never inspected. */
  pgDumpPath?: string
  /** Wiki.js `config.yml`; copied with owner-only permissions. */
  wikiConfigPath?: string
  /** Wiki.js assets directory; copied recursively. */
  assetsDir?: string
}

export interface CreateBackupResult {
  manifestPath: string
  manifest: BackupManifest
}

export interface VerifyBackupResult {
  ok: true
  manifestPath: string
  manifest: BackupManifest
  mode: Config['mode']
  artefactsVerified: number
}

export class BackupError extends Error {
  override name = 'BackupError'
}

const ARTEFACT_KINDS = new Set<string>([
  'bridge-sqlite',
  'postgres-dump',
  'wiki-config',
  'wiki-asset'
])

function fail(message: string): never {
  throw new BackupError(message)
}

function sha256File(path: string): string {
  const hash = createHash('sha256')
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let read: number
    while ((read = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, read))
    }
  } finally {
    closeSync(fd)
  }
  return `sha256:${hash.digest('hex')}`
}

function readSchemaVersion(store: { db: Database.Database }): number | undefined {
  const row = store.db.prepare('SELECT version FROM schema_meta LIMIT 1').get() as
    | { version: number }
    | undefined
  return row?.version
}

function copyAssetTree(source: string, dest: string, prefix: string, names: string[]): void {
  mkdirSync(dest, { recursive: true, mode: 0o700 })
  chmodSync(dest, 0o700)
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const sourcePath = join(source, entry.name)
    const destPath = join(dest, entry.name)
    const name = `${prefix}/${entry.name}`
    // A symlink could point outside the operator's chosen tree; fail closed.
    if (entry.isSymbolicLink()) fail(`assets directory contains a symlink: ${name}`)
    if (entry.isDirectory()) {
      copyAssetTree(sourcePath, destPath, name, names)
      continue
    }
    if (!entry.isFile()) fail(`assets directory contains a non-file: ${name}`)
    copyFileSync(sourcePath, destPath)
    chmodSync(destPath, 0o600)
    names.push(name)
  }
}

function assertSafeArtefactName(name: string): void {
  if (name.length === 0 || name.includes('\0') || name.includes('\\') || isAbsolute(name)) {
    fail(`invalid backup artefact path: ${name}`)
  }
  const segments = name.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    fail(`invalid backup artefact path: ${name}`)
  }
}

function resolveArtefactPath(directory: string, name: string): string {
  assertSafeArtefactName(name)
  const path = resolve(directory, ...name.split('/'))
  if (!path.startsWith(`${directory}${sep}`)) {
    fail(`backup artefact escapes the backup directory: ${name}`)
  }
  return path
}

const BRIDGE_MODES = new Set<string>(['shared', 'protected', 'federated', 'collaborative'])
const SHA256_RE = /^sha256:[0-9a-f]{64}$/

function parseManifest(raw: unknown, manifestPath: string): BackupManifest {
  if (typeof raw !== 'object' || raw === null) fail(`invalid manifest: ${manifestPath}`)
  const value = raw as Record<string, unknown>
  if (value.schemaVersion !== 1) fail(`unsupported manifest schemaVersion in ${manifestPath}`)
  if (
    typeof value.createdAt !== 'string' ||
    typeof value.mode !== 'string' ||
    !BRIDGE_MODES.has(value.mode)
  ) {
    fail(`invalid manifest metadata in ${manifestPath}`)
  }
  if (typeof value.bridgeVersion !== 'string') {
    fail(`invalid manifest bridgeVersion in ${manifestPath}`)
  }
  if (!Array.isArray(value.artefacts) || value.artefacts.length === 0) {
    fail(`manifest lists no artefacts: ${manifestPath}`)
  }
  const seen = new Set<string>()
  const artefacts = value.artefacts.map((entry): BackupArtefact => {
    if (typeof entry !== 'object' || entry === null) fail(`invalid artefact in ${manifestPath}`)
    const artefact = entry as Record<string, unknown>
    if (
      typeof artefact.name !== 'string' ||
      typeof artefact.kind !== 'string' ||
      typeof artefact.sha256 !== 'string' ||
      !SHA256_RE.test(artefact.sha256) ||
      !Number.isInteger(artefact.bytes) ||
      (artefact.bytes as number) < 0
    ) {
      fail(`invalid artefact entry in ${manifestPath}`)
    }
    // Reject traversal before trusting any other field.
    assertSafeArtefactName(artefact.name)
    if (!ARTEFACT_KINDS.has(artefact.kind)) fail(`invalid artefact kind: ${artefact.kind}`)
    if (seen.has(artefact.name)) fail(`duplicate artefact name: ${artefact.name}`)
    seen.add(artefact.name)
    return {
      name: artefact.name,
      kind: artefact.kind as ArtefactKind,
      sha256: artefact.sha256,
      bytes: artefact.bytes as number,
      ...(artefact.schemaVersion !== undefined
        ? Number.isInteger(artefact.schemaVersion) && (artefact.schemaVersion as number) > 0
          ? { schemaVersion: artefact.schemaVersion as number }
          : fail(`invalid artefact schemaVersion in ${manifestPath}`)
        : {})
    }
  })
  return {
    schemaVersion: 1,
    createdAt: value.createdAt,
    mode: value.mode as Config['mode'],
    bridgeVersion: value.bridgeVersion,
    artefacts
  }
}

function copyArtefact(
  source: string,
  dest: string,
  name: string,
  kind: ArtefactKind,
  artefacts: BackupArtefact[]
): void {
  if (!existsSync(source) || !statSync(source).isFile()) {
    fail(`backup source file not found: ${source}`)
  }
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
  chmodSync(dirname(dest), 0o700)
  copyFileSync(source, dest)
  chmodSync(dest, 0o600)
  artefacts.push({
    name,
    kind,
    sha256: sha256File(dest),
    bytes: statSync(dest).size
  })
}

/**
 * Snapshot each configured workspace database and copy the operator-supplied
 * Postgres dump, Wiki.js config and assets into one directory, then write a
 * checksummed manifest. Reads local files only: no DKG or chat call is made.
 */
export function createBackup(
  config: Config,
  options: CreateBackupOptions
): CreateBackupResult {
  const outDir = resolve(options.outDir)
  if (existsSync(outDir)) {
    if (!statSync(outDir).isDirectory()) fail(`backup target is not a directory: ${outDir}`)
    if (readdirSync(outDir).length > 0) fail(`backup directory is not empty: ${outDir}`)
  }
  mkdirSync(outDir, { recursive: true, mode: 0o700 })
  chmodSync(outDir, 0o700)

  const artefacts: BackupArtefact[] = []
  const sqliteDir = join(outDir, 'sqlite')
  mkdirSync(sqliteDir, { recursive: true, mode: 0o700 })
  chmodSync(sqliteDir, 0o700)

  for (const workspace of config.workspaces) {
    const filename = workspaceStoreFilename(workspace.workspaceId)
    const source = join(config.dataDir, filename)
    if (!existsSync(source)) fail(`workspace database not found: ${source}`)
    const store = openStore({ dataDir: config.dataDir, filename })
    try {
      const schemaVersion = readSchemaVersion(store)
      const dest = join(sqliteDir, filename)
      store.backupTo(dest)
      artefacts.push({
        name: `sqlite/${filename}`,
        kind: 'bridge-sqlite',
        sha256: sha256File(dest),
        bytes: statSync(dest).size,
        ...(schemaVersion === undefined ? {} : { schemaVersion })
      })
    } finally {
      store.close()
    }
  }

  if (options.pgDumpPath !== undefined) {
    const name = `postgres/${basename(options.pgDumpPath)}`
    copyArtefact(options.pgDumpPath, join(outDir, ...name.split('/')), name, 'postgres-dump', artefacts)
  }
  if (options.wikiConfigPath !== undefined) {
    const name = `wiki-config/${basename(options.wikiConfigPath)}`
    copyArtefact(options.wikiConfigPath, join(outDir, ...name.split('/')), name, 'wiki-config', artefacts)
  }
  if (options.assetsDir !== undefined) {
    if (!existsSync(options.assetsDir) || !statSync(options.assetsDir).isDirectory()) {
      fail(`backup assets directory not found: ${options.assetsDir}`)
    }
    const assetsDir = join(outDir, 'assets')
    const names: string[] = []
    copyAssetTree(options.assetsDir, assetsDir, 'assets', names)
    names.sort()
    for (const name of names) {
      const path = join(outDir, ...name.split('/'))
      artefacts.push({
        name,
        kind: 'wiki-asset',
        sha256: sha256File(path),
        bytes: statSync(path).size
      })
    }
  }

  const manifest: BackupManifest = {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    mode: config.mode,
    bridgeVersion: VERSION,
    artefacts
  }
  const manifestPath = join(outDir, 'manifest.json')
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 })
  chmodSync(manifestPath, 0o600)
  return { manifestPath, manifest }
}

/** Fail closed on a missing, renamed, resized or modified artefact. */
export function verifyBackup(manifestPath: string): VerifyBackupResult {
  const resolvedManifest = resolve(manifestPath)
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(resolvedManifest, 'utf8'))
  } catch (error) {
    fail(`cannot read backup manifest: ${resolvedManifest} (${(error as Error).message})`)
  }
  const manifest = parseManifest(raw, resolvedManifest)
  const directory = dirname(resolvedManifest)

  for (const artefact of manifest.artefacts) {
    const path = resolveArtefactPath(directory, artefact.name)
    if (!existsSync(path)) fail(`missing backup artefact: ${artefact.name}`)
    if (lstatSync(path).isSymbolicLink()) fail(`backup artefact is a symlink: ${artefact.name}`)
    const stats = statSync(path)
    if (!stats.isFile()) fail(`backup artefact is not a file: ${artefact.name}`)
    if (stats.size !== artefact.bytes) {
      fail(`backup artefact checksum mismatch: ${artefact.name} (size ${stats.size}, expected ${artefact.bytes})`)
    }
    if (sha256File(path) !== artefact.sha256) {
      fail(`backup artefact checksum mismatch: ${artefact.name}`)
    }
    if (artefact.kind === 'bridge-sqlite') {
      let db: Database.Database | undefined
      try {
        db = new Database(path, { readonly: true, fileMustExist: true })
        const result = db.pragma('integrity_check', { simple: true }) as string
        if (result !== 'ok') fail(`backup SQLite integrity check failed: ${artefact.name}`)
        if (artefact.schemaVersion !== undefined) {
          let row: { version: number } | undefined
          try {
            row = db.prepare('SELECT version FROM schema_meta LIMIT 1').get() as
              | { version: number }
              | undefined
          } catch {
            fail(`backup SQLite missing schema_meta: ${artefact.name}`)
          }
          if (row?.version !== artefact.schemaVersion) {
            fail(`backup SQLite schema version mismatch: ${artefact.name}`)
          }
        }
      } catch (error) {
        if (error instanceof BackupError) throw error
        fail(`backup SQLite integrity check failed: ${artefact.name} (${(error as Error).message})`)
      } finally {
        db?.close()
      }
    }
  }

  return {
    ok: true,
    manifestPath: resolvedManifest,
    manifest,
    mode: manifest.mode,
    artefactsVerified: manifest.artefacts.length
  }
}
