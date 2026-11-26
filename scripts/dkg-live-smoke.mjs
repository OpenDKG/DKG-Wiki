// SPDX-License-Identifier: GPL-3.0-or-later
import { pathToFileURL } from 'node:url'
import { runDkgLiveSmoke } from '../packages/dkg-memory/src/index.js'

export { runDkgLiveSmoke }

function arg(name) {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

async function main() {
  const baseUrl = arg('url') ?? process.env.DKG_URL
  const apiKey = arg('api-key') ?? process.env.DKG_API_KEY ?? process.env.DKG_TOKEN
  if (!baseUrl || !baseUrl.trim()) {
    console.error('Usage: tsx scripts/dkg-live-smoke.mjs --url <http://host:8900> [--api-key <key>] (or set DKG_URL)')
    process.exit(1)
  }

  const summary = await runDkgLiveSmoke({ baseUrl, apiKey })
  console.log(JSON.stringify(summary, null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
