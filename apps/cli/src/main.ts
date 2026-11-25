import { doctor } from './doctor.js'
import { init } from './init.js'
import { exportToFile, importFromFile } from './transfer.js'

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

const help = `opendkg — OpenDKG Workspace

Usage:
  opendkg init    [--database <url>] [--workspace <name>] [--slug <slug>] [--admin <name>]
  opendkg doctor  [--database <url>]
  opendkg export  [--database <url>] [--out <file>]
  opendkg import  [--database <url>] --in <file>

DATABASE_URL defaults to ./opendkg.db (SQLite) and accepts postgres:// URLs.
The token printed by init is shown once; only its hash is stored.
`

async function main(): Promise<void> {
  const command = process.argv[2]
  const databaseUrl = arg('database') ?? process.env.DATABASE_URL

  switch (command) {
    case 'init': {
      const result = await init({
        databaseUrl,
        workspaceName: arg('workspace'),
        workspaceSlug: arg('slug'),
        adminName: arg('admin')
      })
      console.log(JSON.stringify(result, null, 2))
      return
    }
    case 'doctor': {
      const report = await doctor(databaseUrl)
      console.log(JSON.stringify(report, null, 2))
      if (!report.ok) process.exitCode = 1
      return
    }
    case 'export': {
      const url = databaseUrl ?? './opendkg.db'
      console.log(JSON.stringify(await exportToFile(url, arg('out') ?? 'opendkg-export.json'), null, 2))
      return
    }
    case 'import': {
      const file = arg('in')
      if (!file) throw new Error('--in <file> is required')
      const url = databaseUrl ?? './opendkg.db'
      console.log(JSON.stringify(await importFromFile(url, file), null, 2))
      return
    }
    default:
      console.log(help)
      if (command && command !== 'help' && command !== '--help') process.exitCode = 1
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
