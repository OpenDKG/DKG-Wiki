#!/usr/bin/env node
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { configPathFromEnv, loadConfig } from '../config/index.js'
import { processIo, type CliIo } from './io.js'
import { runDoctor } from './doctor.js'
import { runInit } from './init.js'
import { runWorkspaceList, runWorkspaceStatus } from './workspace.js'
import { runSync } from './sync.js'
import { runMcp } from './mcp.js'
import { runJoin, runInvite, runRehydrate, runSetup } from './onboard.js'
import { runServe } from './serve.js'
import { runBackupCreate, runBackupVerify } from './backup.js'

const USAGE = `wikijs-dkg - Wiki.js 3.x <-> OriginTrail DKG V10 bridge

Usage:
  wikijs-dkg doctor [--config <path>] [--json]
  wikijs-dkg init --wikijs-url <url> --site-id <uuid> \\
      (--token <pat> | --token-env <ENV>) \\
      --dkg-url <url> (--dkg-token <token> | --dkg-token-env <ENV>) \\
      --context-graph <id> [--webhook-token-env <ENV>] \\
      [--mode shared|protected|federated] \\
      [--namespace <prefix>]... [--exclude <prefix>]... [--data-dir <dir>] \\
      [--workspace-id <urn:uuid>] [--allow-remote] [--force] [--json]
  wikijs-dkg workspace list [--config <path>] [--json]
  wikijs-dkg workspace status [--config <path>] [--json]
  wikijs-dkg sync [--dry-run] [--direction inbound|outbound|both] [--repair-heads] \\
      [--config <path>] [--json]
  wikijs-dkg serve [--dry-run] [--host 127.0.0.1|::1] [--port <n>] [--config <path>]
  wikijs-dkg mcp [--stdio | --host 127.0.0.1|::1 --port <n>] [--config <path>]
  wikijs-dkg backup create --out <dir> [--pg-dump <file>] [--wiki-config <file>] \\
      [--assets-dir <dir>] [--config <path>] [--json]
  wikijs-dkg backup verify --manifest <path> [--json]
  wikijs-dkg setup --wikijs-url <url> [--site-id <uuid>] \\
      (--token <pat> | --token-env <ENV>) \\
      --dkg-url <url> (--dkg-token <token> | --dkg-token-env <ENV>) \\
      --context-graph <id> [--create-context-graph <name>] [--graph-slug <slug>] \\
      [--subgraph <name>]... [--live] [--allow-remote] [--force] [--json]
  wikijs-dkg join --wikijs-url <url> [--site-id <uuid>] \\
      (--token <pat> | --token-env <ENV>) \\
      --dkg-url <url> (--dkg-token <token> | --dkg-token-env <ENV>) \\
      --context-graph <id> [--graph-slug <slug>] [--curator-peer <peerId>] \\
      [--subgraph <name>]... [--no-rehydrate] [--live] [--allow-remote] [--force] [--json]
  wikijs-dkg invite [--workspace-id <urn:uuid>] [--config <path>] [--json]
  wikijs-dkg rehydrate [--dry-run] [--all] [--path <wikiPath>]... \\
      [--workspace-id <urn:uuid>] [--config <path>] [--json]

\`mode\` defaults to \`shared\` (Mode A): Wiki.js is authoritative, pages export to
the Context Graph, and verified inbound revisions are retained as proposals instead
of being applied. Only \`--mode federated\` (Mode C) may apply remote revisions.
\`sync --dry-run\` plans revisions and prints deterministic quad summaries; live
\`sync\` captures, drains the outbox and (Mode C) repairs advisory heads. Planning is
the configuration default (\`dryRun: true\`): only an explicit \`dryRun: false\` permits
upstream writes, and \`--dry-run\` can only add planning, never remove it.
\`--direction\` defaults to \`both\`: outbound capture plus an inbound scan.
\`--repair-heads\` rebuilds advisory heads on demand in Mode A/B. VM publishing is
never called.
\`serve\` runs the long-lived bridge service on loopback: serialized polling, bounded
webhook triggers and content-free \`/healthz\`, \`/readyz\` and \`/status\`. It does not
auto-share; planning stays the default whenever \`dryRun\` is not explicitly false.
\`mcp\` starts the bridge MCP server: stdio by default, or loopback-only HTTP when
\`--host\`/\`--port\` are given. There is no approve, publish or page-apply tool.
\`backup create\` snapshots each workspace SQLite database with \`VACUUM INTO\` and
writes a SHA-256 manifest; \`backup verify\` fails closed on a missing, resized or
modified artefact. Neither command calls Wiki.js or DKG, and the manifest holds no
credential.
Configuration defaults to $WIKIJS_DKG_CONFIG or ./wikijs-dkg.config.json.`

interface Parsed {
  values: Record<string, string | boolean | string[] | undefined>
  positionals: string[]
}

export async function runCli(
  argv: string[] = process.argv.slice(2),
  io: CliIo = processIo
): Promise<number> {
  let parsed: Parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        config: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean' },
        force: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        'repair-heads': { type: 'boolean' },
        'allow-remote': { type: 'boolean' },
        'wikijs-url': { type: 'string' },
        'site-id': { type: 'string' },
        token: { type: 'string' },
        'token-env': { type: 'string' },
        'dkg-url': { type: 'string' },
        'dkg-token': { type: 'string' },
        'dkg-token-env': { type: 'string' },
        'webhook-token-env': { type: 'string' },
        'context-graph': { type: 'string' },
        'create-context-graph': { type: 'string' },
        'workspace-id': { type: 'string' },
        mode: { type: 'string' },
        'data-dir': { type: 'string' },
        direction: { type: 'string' },
        stdio: { type: 'boolean' },
        host: { type: 'string' },
        port: { type: 'string' },
        'chunk-budget': { type: 'string' },
        'max-ka-bytes': { type: 'string' },
        out: { type: 'string' },
        manifest: { type: 'string' },
        'pg-dump': { type: 'string' },
        'wiki-config': { type: 'string' },
        'assets-dir': { type: 'string' },
        namespace: { type: 'string', multiple: true },
        exclude: { type: 'string', multiple: true },
        'graph-slug': { type: 'string' },
        subgraph: { type: 'string', multiple: true },
        'curator-peer': { type: 'string' },
        live: { type: 'boolean' },
        'no-rehydrate': { type: 'boolean' },
        all: { type: 'boolean' },
        path: { type: 'string', multiple: true }
      }
    })
  } catch (error) {
    io.err(`error: ${(error as Error).message}`)
    io.err(USAGE)
    return 1
  }

  const [command, subcommand] = parsed.positionals
  const json = parsed.values.json === true
  const configPath =
    typeof parsed.values.config === 'string' ? parsed.values.config : configPathFromEnv()

  try {
    if (parsed.values.help === true || command === undefined) {
      io.out(USAGE)
      return parsed.values.help === true ? 0 : 1
    }

    if (command === 'doctor') {
      return await runDoctor(loadConfig({ configPath }), io, json)
    }

    if (command === 'init') {
      return await runInit(
        {
          configPath,
          force: parsed.values.force === true,
          json,
          dataDir: stringValue(parsed, 'data-dir') ?? './data',
          mode: stringValue(parsed, 'mode'),
          allowRemote: parsed.values['allow-remote'] === true,
          workspaceId: stringValue(parsed, 'workspace-id'),
          wikijsUrl: required(parsed, 'wikijs-url'),
          siteId: required(parsed, 'site-id'),
          token: stringValue(parsed, 'token'),
          tokenEnv: stringValue(parsed, 'token-env'),
          dkgUrl: stringValue(parsed, 'dkg-url') ?? 'http://127.0.0.1:9200',
          dkgToken: stringValue(parsed, 'dkg-token'),
          dkgTokenEnv: stringValue(parsed, 'dkg-token-env'),
          webhookTokenEnv: stringValue(parsed, 'webhook-token-env'),
          contextGraphId: required(parsed, 'context-graph'),
          createContextGraphName: stringValue(parsed, 'create-context-graph'),
          namespaces: stringList(parsed, 'namespace'),
          excludePaths: stringList(parsed, 'exclude'),
          chunkBudgetBytes: numberValue(parsed, 'chunk-budget'),
          maxKaBytes: numberValue(parsed, 'max-ka-bytes')
        },
        io
      )
    }

    if (command === 'workspace') {
      if (subcommand === 'list') {
        return await runWorkspaceList(loadConfig({ configPath }), io, json)
      }
      if (subcommand === 'status') {
        return await runWorkspaceStatus(loadConfig({ configPath }), io, json)
      }
      throw new Error('usage: wikijs-dkg workspace list|status [--json]')
    }

    if (command === 'sync') {
      return await runSync(loadConfig({ configPath }), {
        dryRun: parsed.values['dry-run'] === true,
        direction: syncDirection(parsed),
        repairHeads: parsed.values['repair-heads'] === true,
        json
      }, io)
    }

    if (command === 'serve') {
      const host = stringValue(parsed, 'host')
      const port = numberValue(parsed, 'port')
      return await runServe(
        loadConfig({ configPath }),
        {
          dryRun: parsed.values['dry-run'] === true,
          ...(host === undefined ? {} : { host }),
          ...(port === undefined ? {} : { port })
        },
        io
      )
    }

    if (command === 'mcp') {
      const host = stringValue(parsed, 'host')
      const port = numberValue(parsed, 'port')
      const stdio =
        parsed.values.stdio === true ||
        (host === undefined && port === undefined)
      return await runMcp(loadConfig({ configPath }), {
        stdio,
        ...(host === undefined ? {} : { host }),
        ...(port === undefined ? {} : { port })
      }, io)
    }

    if (command === 'backup') {
      if (subcommand === 'create') {
        const pgDumpPath = stringValue(parsed, 'pg-dump')
        const wikiConfigPath = stringValue(parsed, 'wiki-config')
        const assetsDir = stringValue(parsed, 'assets-dir')
        return await runBackupCreate(
          loadConfig({ configPath }),
          {
            outDir: required(parsed, 'out'),
            ...(pgDumpPath === undefined ? {} : { pgDumpPath }),
            ...(wikiConfigPath === undefined ? {} : { wikiConfigPath }),
            ...(assetsDir === undefined ? {} : { assetsDir }),
            json
          },
          io
        )
      }
      if (subcommand === 'verify') {
        return await runBackupVerify({ manifestPath: required(parsed, 'manifest'), json }, io)
      }
      throw new Error('usage: wikijs-dkg backup create|verify [--json]')
    }

    if (command === 'setup') {
      return await runSetup(
        {
          configPath,
          force: parsed.values.force === true,
          json,
          live: parsed.values.live === true,
          dataDir: stringValue(parsed, 'data-dir') ?? './data',
          allowRemote: parsed.values['allow-remote'] === true,
          workspaceId: stringValue(parsed, 'workspace-id'),
          wikijsUrl: required(parsed, 'wikijs-url'),
          siteId: stringValue(parsed, 'site-id'),
          token: stringValue(parsed, 'token'),
          tokenEnv: stringValue(parsed, 'token-env'),
          dkgUrl: stringValue(parsed, 'dkg-url') ?? 'http://127.0.0.1:9200',
          dkgToken: stringValue(parsed, 'dkg-token'),
          dkgTokenEnv: stringValue(parsed, 'dkg-token-env'),
          webhookTokenEnv: stringValue(parsed, 'webhook-token-env'),
          contextGraphId: required(parsed, 'context-graph'),
          createContextGraphName: stringValue(parsed, 'create-context-graph'),
          graphSlug: stringValue(parsed, 'graph-slug'),
          subgraphs: stringList(parsed, 'subgraph'),
          namespaces: stringList(parsed, 'namespace'),
          excludePaths: stringList(parsed, 'exclude')
        },
        io
      )
    }

    if (command === 'join') {
      return await runJoin(
        {
          configPath,
          force: parsed.values.force === true,
          json,
          live: parsed.values.live === true,
          rehydrate: parsed.values['no-rehydrate'] !== true,
          dataDir: stringValue(parsed, 'data-dir') ?? './data',
          allowRemote: parsed.values['allow-remote'] === true,
          workspaceId: stringValue(parsed, 'workspace-id'),
          wikijsUrl: required(parsed, 'wikijs-url'),
          siteId: stringValue(parsed, 'site-id'),
          token: stringValue(parsed, 'token'),
          tokenEnv: stringValue(parsed, 'token-env'),
          dkgUrl: stringValue(parsed, 'dkg-url') ?? 'http://127.0.0.1:9200',
          dkgToken: stringValue(parsed, 'dkg-token'),
          dkgTokenEnv: stringValue(parsed, 'dkg-token-env'),
          contextGraphId: required(parsed, 'context-graph'),
          graphSlug: stringValue(parsed, 'graph-slug'),
          curatorPeerId: stringValue(parsed, 'curator-peer'),
          subgraphs: stringList(parsed, 'subgraph')
        },
        io
      )
    }

    if (command === 'rehydrate') {
      return await runRehydrate(
        loadConfig({ configPath }),
        {
          json,
          dryRun: parsed.values['dry-run'] === true,
          all: parsed.values.all === true,
          paths: stringList(parsed, 'path'),
          workspaceId: stringValue(parsed, 'workspace-id')
        },
        io
      )
    }

    if (command === 'invite') {
      return await runInvite(
        loadConfig({ configPath }),
        {
          json,
          workspaceId: stringValue(parsed, 'workspace-id')
        },
        io
      )
    }

    throw new Error(`unknown command: ${command}`)
  } catch (error) {
    const message = (error as Error).message
    io.err(`error: ${message}`)
    if (process.env.WIKIJS_DKG_DEBUG === '1') io.err((error as Error).stack ?? '')
    return 1
  }
}

function stringValue(parsed: Parsed, name: string): string | undefined {
  const value = parsed.values[name]
  return typeof value === 'string' ? value : undefined
}

function syncDirection(parsed: Parsed): 'inbound' | 'outbound' | 'both' {
  const value = stringValue(parsed, 'direction')
  if (value === undefined) return 'both'
  if (value === 'inbound' || value === 'outbound' || value === 'both') return value
  throw new Error('--direction must be inbound, outbound or both')
}

function required(parsed: Parsed, name: string): string {
  const value = stringValue(parsed, name)
  if (!value) throw new Error(`--${name} is required`)
  return value
}

function stringList(parsed: Parsed, name: string): string[] {
  const value = parsed.values[name]
  if (Array.isArray(value)) return value
  return typeof value === 'string' ? [value] : []
}

function numberValue(parsed: Parsed, name: string): number | undefined {
  const raw = stringValue(parsed, name)
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isInteger(value)) throw new Error(`--${name} must be an integer`)
  return value
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (invokedDirectly) {
  runCli().then((code) => {
    process.exitCode = code
  })
}
