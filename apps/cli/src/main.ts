// SPDX-License-Identifier: GPL-3.0-or-later
import { doctor } from './doctor.js'
import { init } from './init.js'
import { migrateMode, MIGRATION_MODES, type MigrationMode } from './migrate-mode.js'
import { join, setup } from './onboard.js'
import { serve } from './serve.js'
import { generateServiceConfig, writeServiceConfig, type ServiceTarget } from './service.js'
import { exportToFile, importFromFile } from './transfer.js'

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`)
}

const help = `opendkg — DKG Swarm (formerly OpenDKG Workspace / DKG-Wiki)

Usage:
  opendkg init    [--database <url>] [--workspace <name>] [--slug <slug>] [--admin <name>]
  opendkg setup   [--database <url>] [--workspace <name>] [--slug <slug>] [--admin <name>] [--project <name>] [--module <name>]
  opendkg serve   [--database <url>] [--host <host>] [--port <port>] [--web-dir <dir>]
  opendkg join    --api <url> --invite <token> --token <bearer>
  opendkg doctor  [--database <url>]
  opendkg export  [--database <url>] [--out <file>]
  opendkg import  [--database <url>] --in <file>
  opendkg migrate <local-to-self-hosted|local-to-hybrid|self-hosted-to-local> --from <url> --to <url> [--relay-url <url>] [--peer-id <id>] [--verify-only]
  opendkg service <systemd|windows> [--out <file>] [--database <url>] [--host <host>] [--port <port>] [--workdir <dir>] [--web-dir <dir>]

DATABASE_URL defaults to ./opendkg.db (SQLite) and accepts postgres:// URLs.
The token printed by init/setup is shown once; only its hash is stored.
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
    case 'setup': {
      const result = await setup({
        databaseUrl,
        workspaceName: arg('workspace'),
        workspaceSlug: arg('slug'),
        adminName: arg('admin'),
        projectName: arg('project'),
        moduleName: arg('module')
      })
      console.log(JSON.stringify(result, null, 2))
      return
    }
    case 'serve': {
      const portArg = arg('port')
      const running = await serve({
        databaseUrl,
        host: arg('host'),
        port: portArg !== undefined ? Number(portArg) : undefined,
        webDir: arg('web-dir')
      })
      console.log(`opendkg serving on ${running.url}`)
      const shutdown = async (): Promise<void> => {
        await running.close()
        process.exit(0)
      }
      process.on('SIGINT', () => void shutdown())
      process.on('SIGTERM', () => void shutdown())
      return
    }
    case 'join': {
      const apiUrl = arg('api')
      const inviteToken = arg('invite') ?? arg('invite-token')
      const bearerToken = arg('token') ?? arg('bearer-token')
      if (!apiUrl) throw new Error('--api <url> is required')
      if (!inviteToken) throw new Error('--invite <token> is required')
      if (!bearerToken) throw new Error('--token <bearer> is required')
      const result = await join({ apiUrl, inviteToken, bearerToken })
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
    case 'migrate': {
      const subcommand = process.argv[3] as MigrationMode | undefined
      if (!subcommand || !MIGRATION_MODES.includes(subcommand)) {
        throw new Error(`migration mode must be one of: ${MIGRATION_MODES.join(', ')}`)
      }
      const fromUrl = arg('from') ?? arg('source') ?? databaseUrl
      const toUrl = arg('to') ?? arg('target')
      if (!fromUrl) throw new Error('--from <url> is required')
      if (!toUrl) throw new Error('--to <url> is required')
      const relayUrl = arg('relay-url')
      const peerId = arg('peer-id')
      const result = await migrateMode({
        mode: subcommand,
        sourceUrl: fromUrl,
        targetUrl: toUrl,
        verifyOnly: hasFlag('verify-only'),
        hybridPeer:
          relayUrl || peerId
            ? {
                peerId: peerId ?? 'edge-local',
                relayUrl: relayUrl ?? '',
                publicKey: arg('public-key'),
                encryptionPublicKey: arg('encryption-key')
              }
            : undefined
      })
      console.log(JSON.stringify(result, null, 2))
      return
    }
    case 'service': {
      const target = process.argv[3] as ServiceTarget | undefined
      if (target !== 'systemd' && target !== 'windows') {
        throw new Error('service target must be one of: systemd, windows')
      }
      const portArg = arg('port')
      const outPath = arg('out')
      const serviceOptions = {
        target,
        databaseUrl,
        host: arg('host'),
        port: portArg !== undefined ? Number(portArg) : undefined,
        workDir: arg('workdir'),
        webDir: arg('web-dir'),
        serviceName: arg('name')
      }
      if (outPath) {
        console.log(JSON.stringify(writeServiceConfig({ ...serviceOptions, outPath }), null, 2))
      } else {
        process.stdout.write(generateServiceConfig(serviceOptions).content)
      }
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
