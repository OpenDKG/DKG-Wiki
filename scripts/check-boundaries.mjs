// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Allowed `@opendkg/*` dependencies per workspace package/app, derived from
 * docs/architecture/03-SYSTEM_ARCHITECTURE.md §1.
 */
const ALLOWED_WORKSPACE_DEPS = {
  '@opendkg/core': [],
  '@opendkg/shared': ['@opendkg/core'],
  '@opendkg/agents': ['@opendkg/core', '@opendkg/shared'],
  '@opendkg/github': ['@opendkg/core', '@opendkg/shared'],
  '@opendkg/db': ['@opendkg/core', '@opendkg/shared'],
  '@opendkg/identity': ['@opendkg/core', '@opendkg/shared', '@opendkg/db'],
  '@opendkg/dkg-memory': ['@opendkg/core', '@opendkg/shared', '@opendkg/db'],
  '@opendkg/swarm': ['@opendkg/core', '@opendkg/shared', '@opendkg/dkg-memory'],
  '@opendkg/mcp': ['@opendkg/core', '@opendkg/shared', '@opendkg/dkg-memory', '@opendkg/swarm'],
  '@opendkg/web': ['@opendkg/shared'],
  '@opendkg/cf-worker': [],
  '@opendkg/swarm-worker': ['@opendkg/core', '@opendkg/shared', '@opendkg/dkg-memory', '@opendkg/swarm'],
  '@opendkg/api': [
    '@opendkg/core',
    '@opendkg/shared',
    '@opendkg/agents',
    '@opendkg/github',
    '@opendkg/db',
    '@opendkg/identity',
    '@opendkg/dkg-memory',
    '@opendkg/swarm',
    '@opendkg/mcp'
  ],
  '@opendkg/cli': [
    '@opendkg/core',
    '@opendkg/shared',
    '@opendkg/agents',
    '@opendkg/github',
    '@opendkg/db',
    '@opendkg/identity',
    '@opendkg/dkg-memory',
    '@opendkg/swarm',
    '@opendkg/mcp',
    '@opendkg/api'
  ]
}

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs'])
const IGNORE_DIRS = new Set(['node_modules', 'dist', '.git'])

function listWorkspaceDirs() {
  const dirs = []
  for (const group of ['packages', 'apps']) {
    const base = join(ROOT, group)
    if (!existsSync(base)) continue
    for (const entry of readdirSync(base)) {
      const full = join(base, entry)
      if (statSync(full).isDirectory() && existsSync(join(full, 'package.json'))) {
        dirs.push(full)
      }
    }
  }
  return dirs.sort()
}

function collectSourceFiles(dir) {
  const files = []
  if (!existsSync(dir)) return files
  for (const entry of readdirSync(dir)) {
    if (IGNORE_DIRS.has(entry)) continue
    const full = join(dir, entry)
    const stat = statSync(full)
    if (stat.isDirectory()) {
      files.push(...collectSourceFiles(full))
    } else {
      const dot = entry.lastIndexOf('.')
      if (dot >= 0 && SOURCE_EXTENSIONS.has(entry.slice(dot))) {
        files.push(full)
      }
    }
  }
  return files
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
}

function extractSpecifiers(source) {
  const cleaned = stripComments(source)
  const specifiers = []
  const staticImportExport = /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g
  const dynamicImport = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g

  for (const regex of [staticImportExport, dynamicImport]) {
    let match
    while ((match = regex.exec(cleaned)) !== null) {
      specifiers.push(match[1])
    }
  }
  return specifiers
}

function findCycles(graph) {
  const state = new Map() // 0 = unvisited, 1 = visiting, 2 = visited
  const stack = []
  const cycles = []

  function dfs(node) {
    state.set(node, 1)
    stack.push(node)

    for (const next of graph.get(node) ?? []) {
      const nextState = state.get(next) ?? 0
      if (nextState === 1) {
        const idx = stack.indexOf(next)
        cycles.push([...stack.slice(idx), next])
      } else if (nextState === 0 && graph.has(next)) {
        dfs(next)
      }
    }

    stack.pop()
    state.set(node, 2)
  }

  for (const node of graph.keys()) {
    if ((state.get(node) ?? 0) === 0) dfs(node)
  }
  return cycles
}

const workspaces = listWorkspaceDirs()
const violations = []
const graph = new Map()

for (const wsDir of workspaces) {
  const pkgPath = join(wsDir, 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  const name = pkg.name
  const relPkgPath = relative(ROOT, pkgPath)

  if (!Object.prototype.hasOwnProperty.call(ALLOWED_WORKSPACE_DEPS, name)) {
    violations.push(`${relPkgPath}: unconfigured workspace package "${name}" in boundary policy`)
    continue
  }

  const allowed = new Set(ALLOWED_WORKSPACE_DEPS[name])
  const edges = new Set()
  graph.set(name, edges)

  const declaredInternal = new Set()
  for (const section of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const deps = pkg[section] ?? {}
    for (const dep of Object.keys(deps)) {
      if (!dep.startsWith('@opendkg/')) continue
      declaredInternal.add(dep)
      edges.add(dep)
      if (!allowed.has(dep)) {
        violations.push(`${relPkgPath} (${section}): "${name}" is not allowed to depend on "${dep}"`)
      }
    }
  }

  const files = collectSourceFiles(wsDir)
  for (const file of files) {
    const relFile = relative(ROOT, file)
    const content = readFileSync(file, 'utf8')
    const specifiers = extractSpecifiers(content)
    for (const specifier of specifiers) {
      if (specifier.startsWith('@opendkg/')) {
        const targetPkg = specifier.split('/').slice(0, 2).join('/')
        edges.add(targetPkg)
        if (targetPkg === name) {
          violations.push(`${relFile}: self-import "${specifier}" is not allowed; use relative imports`)
          continue
        }
        if (!allowed.has(targetPkg)) {
          violations.push(`${relFile}: "${name}" is not allowed to import "${specifier}"`)
        } else if (!declaredInternal.has(targetPkg)) {
          violations.push(`${relFile}: imports "${specifier}" without declaring "${targetPkg}" in ${relPkgPath}`)
        }
      } else if (specifier.startsWith('.')) {
        const resolved = resolve(dirname(file), specifier)
        const rel = relative(wsDir, resolved)
        if (rel !== '' && (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))) {
          violations.push(`${relFile}: relative import "${specifier}" escapes workspace boundary`)
        }
      }
    }
  }
}

for (const cycle of findCycles(graph)) {
  violations.push(`circular workspace dependency detected: ${cycle.join(' -> ')}`)
}

if (violations.length > 0) {
  console.error(`Boundary check failed with ${violations.length} violation(s):`)
  for (const violation of violations) {
    console.error(`  - ${violation}`)
  }
  process.exit(1)
}

console.log(`Boundary check passed (${workspaces.length} workspaces, 0 violations).`)
