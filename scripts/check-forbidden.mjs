// CI gate from docs/TEST_PLAN.md §7: no VM publishing, import-file, or GraphQL in src.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'

const forbidden = ['vm/publish', 'import-file', 'graphql']
const findings = []

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) walk(path)
    else if (path.endsWith('.ts')) {
      const normalized = path.split(sep).join('/')
      const lines = readFileSync(path, 'utf8').split('\n')
      lines.forEach((line, index) => {
        const lower = line.toLowerCase()
        for (const needle of forbidden) {
          if (lower.includes(needle)) findings.push(`${path}:${index + 1}: ${needle}`)
        }
        if (line.includes('manage:') && !normalized.includes('/config/')) {
          findings.push(`${path}:${index + 1}: manage: scope outside config validation`)
        }
      })
    }
  }
}

walk('src')
if (findings.length > 0) {
  console.error('Forbidden API references in src/:')
  for (const finding of findings) console.error(`  ${finding}`)
  process.exit(1)
}
console.log('forbidden-API check: clean')
