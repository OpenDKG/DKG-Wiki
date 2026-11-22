import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  isForbiddenWikiJsScope,
  loadConfig,
  parseConfig,
  type Config
} from '../config/index.js'
import { compareVersions, DkgClient, DKG_MIN_VERSION } from '../adapters/dkg/client.js'
import { WikiJsClient } from '../adapters/wikijs/client.js'
import { ensureDataDir, openStore } from '../storage/store.js'
import { workspaceStoreFilename } from './paths.js'
import type { CliIo } from './io.js'

export interface InitArgs {
  configPath: string
  force: boolean
  json: boolean
  dataDir: string
  mode: string | undefined
  allowRemote: boolean
  workspaceId: string | undefined
  wikijsUrl: string
  siteId: string
  token: string
  dkgUrl: string
  dkgToken: string
  contextGraphId: string
  createContextGraphName: string | undefined
  namespaces: string[]
  excludePaths: string[]
  chunkBudgetBytes: number | undefined
  maxKaBytes: number | undefined
}

export async function runInit(args: InitArgs, io: CliIo): Promise<number> {
  if (existsSync(args.configPath) && !args.force) {
    const config = loadConfig({ configPath: args.configPath })
    if (args.json) {
      io.out(JSON.stringify({ existing: true, configPath: args.configPath, mode: config.mode, workspaces: config.workspaces.map(summarize) }, null, 2))
    } else {
      io.out(`configuration already exists: ${args.configPath}`)
      for (const workspace of config.workspaces) {
        io.out(
          `  ${workspace.workspaceId} -> ${workspace.contextGraphId} (${workspace.namespaces.length} namespace(s))`
        )
      }
      io.out(`mode: ${config.mode} (inbound ${config.inbound.mode}; automatic publishing off)`)
    }
    return 0
  }

  // Validate every input, including the DKG loopback rule, before the first HTTP
  // request: a dkgToken must never leave the host without --allow-remote.
  const workspaceId = args.workspaceId ?? `urn:uuid:${randomUUID()}`
  const config: Config = parseConfig({
    dataDir: args.dataDir,
    ...(args.mode === undefined ? {} : { mode: args.mode }),
    ...(args.chunkBudgetBytes === undefined ? {} : { chunkBudgetBytes: args.chunkBudgetBytes }),
    ...(args.maxKaBytes === undefined ? {} : { maxKaBytes: args.maxKaBytes }),
    allowRemote: args.allowRemote,
    workspaces: [
      {
        workspaceId,
        contextGraphId: args.contextGraphId,
        namespaces: args.namespaces,
        excludePaths: args.excludePaths,
        wikijs: {
          baseUrl: args.wikijsUrl,
          siteId: args.siteId,
          token: args.token
        },
        dkg: { baseUrl: args.dkgUrl, token: args.dkgToken }
      }
    ]
  })
  const configured = config.workspaces[0]!

  const wiki = new WikiJsClient({
    baseUrl: configured.wikijs.baseUrl,
    siteId: configured.wikijs.siteId,
    token: configured.wikijs.token
  })
  const site = await wiki.getSiteInfo()
  if (site.id !== args.siteId) throw new Error(`Wiki.js reports site ${site.id}, not ${args.siteId}`)

  const version = await wiki.getApiVersion()
  if (compareVersions(version, '3.2.0') < 0) {
    throw new Error(`Wiki.js ${version} is below the supported 3.2.0`)
  }

  const bootstrap = await wiki.getBootstrap()
  if (bootstrap.user?.authenticated !== true) throw new Error('Wiki.js did not accept the token')
  const forbidden = (bootstrap.user.permissions ?? []).filter(isForbiddenWikiJsScope)
  if (forbidden.length > 0) {
    throw new Error(`token holds forbidden permission(s): ${forbidden.join(', ')}`)
  }
  await wiki.searchPages({ limit: 1 })

  const dkg = new DkgClient({
    baseUrl: configured.dkg.baseUrl,
    token: configured.dkg.token
  })
  const status = await dkg.getStatus()
  if (compareVersions(status.version, DKG_MIN_VERSION) < 0) {
    throw new Error(`DKG ${status.version} is below ${DKG_MIN_VERSION}`)
  }
  const identity = await dkg.getAgentIdentity()

  let graphs = await dkg.listContextGraphs()
  let graph = graphs.find((entry) => entry.id === args.contextGraphId)
  if (!graph && args.createContextGraphName) {
    await dkg.createContextGraph({
      id: args.contextGraphId,
      name: args.createContextGraphName
    })
    graphs = await dkg.listContextGraphs()
    graph = graphs.find((entry) => entry.id === args.contextGraphId)
  }
  if (!graph) {
    throw new Error(
      `context graph ${args.contextGraphId} is not known to the node; available: ${
        graphs.map((entry) => entry.id).join(', ') || '(none)'
      }`
    )
  }

  let member = graph.callerInvolved === true
  if (!member) {
    try {
      const participants = await dkg.listParticipants(args.contextGraphId)
      member = participants.allowedAgents.some(
        (address) => address.toLowerCase() === identity.agentAddress.toLowerCase()
      )
    } catch {
      member = false
    }
  }

  const configDirectory = dirname(args.configPath)
  if (configDirectory !== '.') mkdirSync(configDirectory, { recursive: true })
  writeFileSync(args.configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  chmodSync(args.configPath, 0o600)

  ensureDataDir(config.dataDir)
  const store = openStore({
    dataDir: config.dataDir,
    filename: workspaceStoreFilename(workspaceId)
  })
  try {
    store.upsertWorkspace({
      workspace_id: workspaceId,
      site_id: args.siteId,
      context_graph_id: args.contextGraphId,
      namespaces_json: JSON.stringify(args.namespaces),
      role: 'primary',
      created_at: new Date().toISOString()
    })
  } finally {
    store.close()
  }

  if (args.json) {
    io.out(
      JSON.stringify(
        {
          created: true,
          configPath: args.configPath,
          workspace: summarize(config.workspaces[0]!),
          member,
          mode: config.mode,
          inboundMode: config.inbound.mode
        },
        null,
        2
      )
    )
  } else {
    io.out(`wrote ${args.configPath} (mode 0600)`)
    io.out(`workspace ${workspaceId} -> context graph ${args.contextGraphId}`)
    io.out(`namespaces: ${args.namespaces.length === 0 ? '(none - nothing exports)' : args.namespaces.join(', ')}`)
    io.out(`member: ${member ? 'yes' : 'no - ask the curator to approve the join before syncing'}`)
    io.out('private-by-default: pages with an unknown privacy signal are never exported')
    io.out(`mode: ${config.mode} (inbound ${config.inbound.mode}; automatic publishing off)`)
  }
  return 0
}

function summarize(workspace: Config['workspaces'][number]): Record<string, unknown> {
  return {
    workspaceId: workspace.workspaceId,
    contextGraphId: workspace.contextGraphId,
    siteId: workspace.wikijs.siteId,
    namespaces: workspace.namespaces,
    excludePaths: workspace.excludePaths
  }
}
