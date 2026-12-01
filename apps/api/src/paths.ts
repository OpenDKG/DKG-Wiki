// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Locate the monorepo root by walking upward for `pnpm-workspace.yaml`.
 * Returns `null` when running outside a workspace checkout (e.g. standalone CLI install).
 */
export function findMonorepoRoot(startDir: string = dirname(fileURLToPath(import.meta.url))): string | null {
  let current = resolve(startDir)
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(resolve(current, 'pnpm-workspace.yaml'))) {
      return current
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

function isNestedWorkspacePackage(rootDir: string, cwd: string): boolean {
  const rel = relative(rootDir, cwd)
  if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) return false
  return (
    rel === 'apps' ||
    rel === 'packages' ||
    rel.startsWith(`apps${sep}`) ||
    rel.startsWith(`packages${sep}`)
  )
}

/**
 * Resolve the base directory for relative `DATABASE_URL` and `STORAGE_PATH` paths:
 * prefers `INIT_CWD` (set by `pnpm`), otherwise falls back to the monorepo root when
 * invoked from inside `apps/*` or `packages/*` (e.g. `pnpm dev:api` / `pnpm --filter`),
 * and finally falls back to `process.cwd()`.
 */
export function resolveRuntimeBaseDir(
  env: NodeJS.ProcessEnv = process.env,
  fallbackCwd: string = process.cwd(),
  monorepoRoot: string | null = findMonorepoRoot()
): string {
  const initCwd = env.INIT_CWD?.trim()
  if (initCwd) return resolve(initCwd)
  const resolvedCwd = resolve(fallbackCwd)
  if (monorepoRoot && isNestedWorkspacePackage(monorepoRoot, resolvedCwd)) {
    return monorepoRoot
  }
  return resolvedCwd
}

/**
 * Normalize `DATABASE_URL` so relative SQLite paths share the same workspace root
 * between `pnpm dev:api` and `opendkg serve`, while preserving Postgres URLs and `:memory:`.
 */
export function resolveDatabaseUrl(
  rawUrl: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  fallbackCwd: string = process.cwd(),
  monorepoRoot: string | null = findMonorepoRoot()
): string {
  const candidate = rawUrl?.trim() || './opendkg.db'
  if (/^postgres(?:ql)?:/i.test(candidate)) return candidate
  const stripped = candidate.replace(/^file:/, '')
  if (stripped === ':memory:' || isAbsolute(stripped)) return stripped
  return resolve(resolveRuntimeBaseDir(env, fallbackCwd, monorepoRoot), stripped)
}

/**
 * Normalize `STORAGE_PATH` so relative local object-storage paths resolve against the
 * same base directory as `DATABASE_URL`.
 */
export function resolveStoragePath(
  rawPath: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  fallbackCwd: string = process.cwd(),
  monorepoRoot: string | null = findMonorepoRoot()
): string {
  const candidate = rawPath?.trim() || './data/objects'
  if (isAbsolute(candidate)) return candidate
  return resolve(resolveRuntimeBaseDir(env, fallbackCwd, monorepoRoot), candidate)
}
