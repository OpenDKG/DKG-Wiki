import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { compareVersions, DkgClient, DKG_MIN_VERSION } from '../adapters/dkg/client.js'
import { WikiJsClient } from '../adapters/wikijs/client.js'
import { assertBridgeTokenScope } from '../adapters/wikijs/scope.js'
import {
  CREDENTIAL_ENV_NAME_PATTERN,
  isForbiddenWikiJsScope,
  loadConfig,
  parseConfig,
  type Config
} from '../config/index.js'
import { mountRootPath, sanitizeMountSlug } from '../domain/workspaces/mount.js'
import { openStore, ensureDataDir } from '../storage/store.js'
import { rehydrateMountToSwm } from '../sync/collaborative.js'
import type { CliIo } from './io.js'
import { workspaceStoreFilename } from './paths.js'

export interface SetupArgs {
  configPath: string
  force: boolean
  json: boolean
  live: boolean
  dataDir: string
  allowRemote: boolean
  workspaceId: string | undefined
  wikijsUrl: string
  siteId?: string | undefined
  token: string | undefined
  tokenEnv: string | undefined
  dkgUrl: string
  dkgToken: string | undefined
  dkgTokenEnv: string | undefined
  webhookTokenEnv: string | undefined
  contextGraphId: string
  createContextGraphName: string | undefined
  graphSlug: string | undefined
  subgraphs: string[]
  namespaces: string[]
  excludePaths: string[]
}

export interface JoinArgs {
  configPath: string
  force: boolean
  json: boolean
  live: boolean
  rehydrate: boolean
  dataDir: string
  allowRemote: boolean
  workspaceId: string | undefined
  wikijsUrl: string
  siteId?: string | undefined
  token: string | undefined
  tokenEnv: string | undefined
  dkgUrl: string
  dkgToken: string | undefined
  dkgTokenEnv: string | undefined
  contextGraphId: string
  graphSlug: string | undefined
  curatorPeerId: string | undefined
  subgraphs: string[]
}

export interface RehydrateArgs {
  json: boolean
  dryRun: boolean
  all: boolean
  paths: string[]
  workspaceId: string | undefined
}

export interface InviteArgs {
  json: boolean
  workspaceId: string | undefined
}

const PLACEHOLDER_SITE_ID = '00000000-0000-4000-8000-000000000000'

function credentialEnvName(flag: string, name: string): string {
  if (!CREDENTIAL_ENV_NAME_PATTERN.test(name)) {
    throw new Error(`${flag} must be an explicit environment variable name`)
  }
  return name
}

function credentialFromEnv(label: string, name: string, flag: string): string {
  const value = process.env[name]
  if (value === undefined || value === '') {
    throw new Error(`${label} required: set ${name} or pass ${flag} for a one-time check`)
  }
  return value
}

function persistedConfig(
  config: Config,
  refs: { tokenEnv: string; dkgTokenEnv: string; webhookTokenEnv?: string }
): Record<string, unknown> {
  return {
    ...config,
    workspaces: config.workspaces.map((workspace) => {
      const { token: _token, webhookToken: _webhookToken, ...wikijs } = workspace.wikijs
      const { token: _dkgToken, ...dkg } = workspace.dkg
      return {
        ...workspace,
        wikijs: {
          ...wikijs,
          tokenEnv: refs.tokenEnv,
          ...(refs.webhookTokenEnv === undefined
            ? {}
            : { webhookTokenEnv: refs.webhookTokenEnv })
        },
        dkg: { ...dkg, tokenEnv: refs.dkgTokenEnv }
      }
    })
  }
}

function writeSecureConfig(configPath: string, payload: Record<string, unknown>): void {
  const directory = dirname(configPath)
  if (directory !== '.') mkdirSync(directory, { recursive: true })
  writeFileSync(configPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
  chmodSync(configPath, 0o600)
}

function registerWorkspaceStore(config: Config, workspaceIndex = 0): void {
  const workspace = config.workspaces[workspaceIndex]!
  ensureDataDir(config.dataDir)
  const store = openStore({
    dataDir: config.dataDir,
    filename: workspaceStoreFilename(workspace.workspaceId)
  })
  try {
    store.upsertWorkspace({
      workspace_id: workspace.workspaceId,
      site_id: workspace.wikijs.siteId,
      context_graph_id: workspace.contextGraphId,
      namespaces_json: JSON.stringify(workspace.namespaces),
      role: 'primary',
      created_at: new Date().toISOString()
    })
  } finally {
    store.close()
  }
}

async function resolveSiteId(input: {
  wikijsUrl: string
  siteId?: string | undefined
  wikijsToken: string
}): Promise<string> {
  if (input.siteId !== undefined) return input.siteId
  const wiki = new WikiJsClient({
    baseUrl: input.wikijsUrl,
    siteId: PLACEHOLDER_SITE_ID,
    token: input.wikijsToken
  })
  const bootstrap = await wiki.getBootstrap()
  if (bootstrap.user?.authenticated !== true) {
    throw new Error('Wiki.js did not accept the token')
  }
  const forbidden = (bootstrap.user.permissions ?? []).filter(isForbiddenWikiJsScope)
  if (forbidden.length > 0) {
    throw new Error(`token holds forbidden permission(s): ${forbidden.join(', ')}`)
  }
  return bootstrap.site.id
}

async function verifyWikiAndDkg(input: {
  wikijsUrl: string
  siteId: string
  wikijsToken: string
  dkgUrl: string
  dkgToken: string
}): Promise<{
  wiki: WikiJsClient
  dkg: DkgClient
  dkgVersion: string
  agentAddress: string
  authorIdentity: string
  peerId: string | undefined
}> {
  const wiki = new WikiJsClient({
    baseUrl: input.wikijsUrl,
    siteId: input.siteId,
    token: input.wikijsToken
  })
  const site = await wiki.getSiteInfo()
  if (site.id !== input.siteId) {
    throw new Error(`Wiki.js reports site ${site.id}, not ${input.siteId}`)
  }
  const wikiVersion = await wiki.getApiVersion()
  if (compareVersions(wikiVersion, '3.2.0') < 0) {
    throw new Error(`Wiki.js ${wikiVersion} is below the supported 3.2.0`)
  }
  const bootstrap = await wiki.getBootstrap()
  if (bootstrap.user?.authenticated !== true) {
    throw new Error('Wiki.js did not accept the token')
  }
  const forbidden = (bootstrap.user.permissions ?? []).filter(isForbiddenWikiJsScope)
  if (forbidden.length > 0) {
    throw new Error(`token holds forbidden permission(s): ${forbidden.join(', ')}`)
  }

  const dkg = new DkgClient({ baseUrl: input.dkgUrl, token: input.dkgToken })
  const status = await dkg.getStatus()
  if (compareVersions(status.version, DKG_MIN_VERSION) < 0) {
    throw new Error(`DKG ${status.version} is below ${DKG_MIN_VERSION}`)
  }
  const identity = await dkg.getAgentIdentity()
  const peerId =
    identity.peerId ?? (typeof status.peerId === 'string' ? status.peerId : undefined)
  return {
    wiki,
    dkg,
    dkgVersion: status.version,
    agentAddress: identity.agentAddress,
    authorIdentity: identity.agentDid ?? `did:dkg:agent:${identity.agentAddress}`,
    peerId
  }
}

function buildTeammateAgentPrompt(invite: {
  wikijsUrl: string
  siteId: string
  contextGraphId: string
  graphSlug: string
  mountRoot: string
  subgraphs: string[] | '*'
  curatorPeerId?: string
}): string {
  const peerFlag = invite.curatorPeerId ? ` --curator-peer ${invite.curatorPeerId}` : ''
  const sgFlags = Array.isArray(invite.subgraphs)
    ? invite.subgraphs.map((sg) => ` --subgraph ${sg}`).join('')
    : ''
  const sgList = Array.isArray(invite.subgraphs) ? invite.subgraphs.join(', ') : '*'
  return [
    `Set up my workspace to collaborate on our team's shared Wiki.js + OriginTrail DKG Context Graph:`,
    `1. Ensure OpenDKG/wikijs-dkg is installed/built (if missing: git clone https://github.com/OpenDKG/wikijs-dkg.git && cd wikijs-dkg && pnpm install --frozen-lockfile && pnpm build).`,
    `2. Verify my local DKG Edge Node is running at http://127.0.0.1:9200 (or guide me to start it) and confirm I have exported WIKIJS_TOKEN (my personal non-admin Wiki.js PAT) and DKG_TOKEN (my local DKG node token).`,
    `3. Run:`,
    `   wikijs-dkg join --wikijs-url ${invite.wikijsUrl} --site-id ${invite.siteId} --token-env WIKIJS_TOKEN --dkg-url http://127.0.0.1:9200 --dkg-token-env DKG_TOKEN --context-graph "${invite.contextGraphId}" --graph-slug ${invite.graphSlug}${peerFlag}${sgFlags} --live`,
    `4. If DKG graph membership is pending approval, print my agentAddress/peerId so the team host can approve me, then run: wikijs-dkg rehydrate`,
    `5. Wire the printed MCP config (both wikijs-dkg mcp --stdio and native Wiki.js ${invite.wikijsUrl}/_mcp) into my coding agent so we can brainstorm in DKG Working Memory / ${invite.mountRoot}/<subgraph>/drafts/ (subgraphs: ${sgList}), promote drafts by publishing or moving to plans/handoffs/decisions, and keep everything synced alongside GitHub.`
  ].join('\n')
}

function buildMcpSnippet(configPath: string, wikijsUrl: string): Record<string, unknown> {
  const cleanUrl = wikijsUrl.replace(/\/+$/, '')
  return {
    mcpServers: {
      'wikijs-dkg': {
        command: 'wikijs-dkg',
        args: ['mcp', '--stdio', '--config', configPath],
        env: {
          WIKIJS_TOKEN: '${WIKIJS_TOKEN}',
          DKG_TOKEN: '${DKG_TOKEN}'
        }
      },
      'wikijs-native': {
        url: `${cleanUrl}/_mcp`
      }
    }
  }
}

/**
 * Team leader setup: validates Wiki.js + DKG Edge Node, optionally creates the
 * Context Graph and subgraphs, writes a collaborative `/dkg` mount config, and
 * emits a non-secret invite + ready-to-send prompt for teammates' coding agents.
 */
export async function runSetup(args: SetupArgs, io: CliIo): Promise<number> {
  if (existsSync(args.configPath) && !args.force) {
    const existing = loadConfig({ configPath: args.configPath })
    if (args.json) {
      io.out(JSON.stringify({ existing: true, configPath: args.configPath, mode: existing.mode }, null, 2))
    } else {
      io.out(`configuration already exists: ${args.configPath} (pass --force to overwrite)`)
    }
    return 0
  }

  const tokenEnv = credentialEnvName(
    '--token-env',
    args.tokenEnv ?? process.env.WIKIJS_TOKEN_ENV ?? 'WIKIJS_TOKEN'
  )
  const dkgTokenEnv = credentialEnvName(
    '--dkg-token-env',
    args.dkgTokenEnv ?? process.env.DKG_TOKEN_ENV ?? 'DKG_TOKEN'
  )
  const webhookTokenEnv =
    args.webhookTokenEnv === undefined && process.env.WIKIJS_WEBHOOK_TOKEN_ENV === undefined
      ? undefined
      : credentialEnvName(
          '--webhook-token-env',
          args.webhookTokenEnv ?? process.env.WIKIJS_WEBHOOK_TOKEN_ENV!
        )

  const token = args.token ?? credentialFromEnv('Wiki.js token', tokenEnv, '--token')
  const dkgToken = args.dkgToken ?? credentialFromEnv('DKG token', dkgTokenEnv, '--dkg-token')
  const workspaceId = args.workspaceId ?? `urn:uuid:${randomUUID()}`
  const initialSlug = sanitizeMountSlug(
    args.graphSlug ?? (args.contextGraphId.split('/').at(-1) || args.contextGraphId)
  )

  // Validate URL/loopback/scope rules before issuing any HTTP request.
  parseConfig({
    dataDir: args.dataDir,
    mode: 'collaborative',
    inbound: { mode: 'dkg-mount', automaticPublishing: false },
    dryRun: !args.live,
    allowRemote: args.allowRemote,
    workspaces: [
      {
        workspaceId,
        contextGraphId: args.contextGraphId,
        namespaces: args.namespaces,
        excludePaths: args.excludePaths,
        mount: {
          root: '/dkg',
          graphSlug: initialSlug,
          ...(args.subgraphs.length > 0 ? { subgraphs: args.subgraphs } : {})
        },
        wikijs: {
          baseUrl: args.wikijsUrl,
          siteId: args.siteId ?? PLACEHOLDER_SITE_ID,
          token,
          ...(webhookTokenEnv === undefined ? {} : { webhookTokenEnv })
        },
        dkg: { baseUrl: args.dkgUrl, token: dkgToken }
      }
    ]
  })

  const siteId = await resolveSiteId({
    wikijsUrl: args.wikijsUrl,
    siteId: args.siteId,
    wikijsToken: token
  })

  const envChecks = await verifyWikiAndDkg({
    wikijsUrl: args.wikijsUrl,
    siteId,
    wikijsToken: token,
    dkgUrl: args.dkgUrl,
    dkgToken
  })

  let graphs = await envChecks.dkg.listContextGraphs()
  let graph = graphs.find(
    (entry) => entry.id === args.contextGraphId || entry.id.endsWith(`/${args.contextGraphId}`)
  )
  if (!graph && args.createContextGraphName) {
    await envChecks.dkg.createContextGraph({
      id: args.contextGraphId,
      name: args.createContextGraphName
    })
    graphs = await envChecks.dkg.listContextGraphs()
    graph = graphs.find(
      (entry) =>
        entry.id === args.contextGraphId ||
        entry.name === args.createContextGraphName ||
        entry.id.endsWith(`/${args.contextGraphId}`)
    )
  }
  if (!graph) {
    throw new Error(
      `context graph ${args.contextGraphId} is not known to the node; pass --create-context-graph <name> or choose from: ${
        graphs.map((entry) => entry.id).join(', ') || '(none)'
      }`
    )
  }

  const subgraphsToCreate =
    args.subgraphs.length > 0
      ? args.subgraphs
      : args.createContextGraphName
        ? ['plans', 'sessions']
        : []
  const createdSubgraphs: string[] = []
  for (const sg of subgraphsToCreate) {
    try {
      await envChecks.dkg.createSubGraph(graph.id, sg)
      createdSubgraphs.push(sg)
    } catch {
      // Idempotent setup: an existing subgraph is fine.
    }
  }

  const graphSlug = sanitizeMountSlug(args.graphSlug ?? (graph.id.split('/').at(-1) || graph.id))
  const config = parseConfig({
    dataDir: args.dataDir,
    mode: 'collaborative',
    inbound: { mode: 'dkg-mount', automaticPublishing: false },
    dryRun: !args.live,
    allowRemote: args.allowRemote,
    workspaces: [
      {
        workspaceId,
        contextGraphId: graph.id,
        namespaces: args.namespaces,
        excludePaths: args.excludePaths,
        mount: {
          root: '/dkg',
          graphSlug,
          ...(args.subgraphs.length > 0 ? { subgraphs: args.subgraphs } : {})
        },
        wikijs: {
          baseUrl: args.wikijsUrl,
          siteId,
          token,
          ...(webhookTokenEnv === undefined ? {} : { webhookTokenEnv })
        },
        dkg: { baseUrl: args.dkgUrl, token: dkgToken }
      }
    ]
  })

  writeSecureConfig(
    args.configPath,
    persistedConfig(config, {
      tokenEnv,
      dkgTokenEnv,
      ...(webhookTokenEnv === undefined ? {} : { webhookTokenEnv })
    })
  )
  registerWorkspaceStore(config)

  const mountRoot = mountRootPath(config.workspaces[0]!.mount!)
  const invite = {
    version: 1,
    wikijsUrl: args.wikijsUrl,
    siteId,
    contextGraphId: graph.id,
    graphSlug,
    mountRoot,
    subgraphs: config.workspaces[0]!.mount!.subgraphs,
    ...(envChecks.peerId === undefined ? {} : { curatorPeerId: envChecks.peerId })
  }
  const agentPrompt = buildTeammateAgentPrompt(invite)

  if (args.json) {
    io.out(
      JSON.stringify(
        {
          created: true,
          configPath: args.configPath,
          workspaceId,
          contextGraphId: graph.id,
          mountRoot,
          createdSubgraphs,
          mode: config.mode,
          inboundMode: config.inbound.mode,
          dryRun: config.dryRun,
          invite,
          agentPrompt
        },
        null,
        2
      )
    )
  } else {
    io.out(`setup complete: ${args.configPath} (mode 0600)`)
    io.out(`context graph: ${graph.id} -> mounted at ${mountRoot}`)
    if (createdSubgraphs.length > 0) io.out(`created subgraphs: ${createdSubgraphs.join(', ')}`)
    io.out('next: run `wikijs-dkg sync` (or `wikijs-dkg serve`)')
    io.out('\n--- Teammate Coding-Agent Onboarding Prompt (no secrets included) ---')
    io.out(agentPrompt)
  }
  return 0
}

/**
 * Teammate onboarding: connects a developer's local DKG Edge Node + project Context
 * Graph + shared Wiki.js, optionally requests membership and re-hydrates active plans
 * and recent handoffs from `/dkg/<graphSlug>` right into local SWM.
 */
export async function runJoin(args: JoinArgs, io: CliIo): Promise<number> {
  if (existsSync(args.configPath) && !args.force) {
    const existing = loadConfig({ configPath: args.configPath })
    if (args.json) {
      io.out(JSON.stringify({ existing: true, configPath: args.configPath, mode: existing.mode }, null, 2))
    } else {
      io.out(`configuration already exists: ${args.configPath} (pass --force to overwrite)`)
    }
    return 0
  }

  const tokenEnv = credentialEnvName(
    '--token-env',
    args.tokenEnv ?? process.env.WIKIJS_TOKEN_ENV ?? 'WIKIJS_TOKEN'
  )
  const dkgTokenEnv = credentialEnvName(
    '--dkg-token-env',
    args.dkgTokenEnv ?? process.env.DKG_TOKEN_ENV ?? 'DKG_TOKEN'
  )
  const token = args.token ?? credentialFromEnv('Wiki.js token', tokenEnv, '--token')
  const dkgToken = args.dkgToken ?? credentialFromEnv('DKG token', dkgTokenEnv, '--dkg-token')
  const workspaceId = args.workspaceId ?? `urn:uuid:${randomUUID()}`
  const graphSlug = sanitizeMountSlug(
    args.graphSlug ?? (args.contextGraphId.split('/').at(-1) || args.contextGraphId)
  )

  // Validate URL/loopback/scope rules before issuing any HTTP request.
  parseConfig({
    dataDir: args.dataDir,
    mode: 'collaborative',
    inbound: { mode: 'dkg-mount', automaticPublishing: false },
    dryRun: !args.live,
    allowRemote: args.allowRemote,
    workspaces: [
      {
        workspaceId,
        contextGraphId: args.contextGraphId,
        namespaces: [],
        excludePaths: [],
        mount: {
          root: '/dkg',
          graphSlug,
          ...(args.subgraphs.length > 0 ? { subgraphs: args.subgraphs } : {})
        },
        wikijs: { baseUrl: args.wikijsUrl, siteId: args.siteId ?? PLACEHOLDER_SITE_ID, token },
        dkg: { baseUrl: args.dkgUrl, token: dkgToken }
      }
    ]
  })

  const siteId = await resolveSiteId({
    wikijsUrl: args.wikijsUrl,
    siteId: args.siteId,
    wikijsToken: token
  })

  const config = parseConfig({
    dataDir: args.dataDir,
    mode: 'collaborative',
    inbound: { mode: 'dkg-mount', automaticPublishing: false },
    dryRun: !args.live,
    allowRemote: args.allowRemote,
    workspaces: [
      {
        workspaceId,
        contextGraphId: args.contextGraphId,
        namespaces: [],
        excludePaths: [],
        mount: {
          root: '/dkg',
          graphSlug,
          ...(args.subgraphs.length > 0 ? { subgraphs: args.subgraphs } : {})
        },
        wikijs: { baseUrl: args.wikijsUrl, siteId, token },
        dkg: { baseUrl: args.dkgUrl, token: dkgToken }
      }
    ]
  })

  const envChecks = await verifyWikiAndDkg({
    wikijsUrl: args.wikijsUrl,
    siteId,
    wikijsToken: token,
    dkgUrl: args.dkgUrl,
    dkgToken
  })

  const graphs = await envChecks.dkg.listContextGraphs()
  const graph = graphs.find((entry) => entry.id === args.contextGraphId)
  let member = graph?.callerInvolved === true
  if (!member) {
    try {
      const participants = await envChecks.dkg.listParticipants(args.contextGraphId)
      member = participants.allowedAgents.some(
        (address) => address.toLowerCase() === envChecks.agentAddress.toLowerCase()
      )
    } catch {
      member = false
    }
  }

  let joinRequested = false
  if (!member && args.curatorPeerId && args.live) {
    try {
      const signed = await envChecks.dkg.signJoin(args.contextGraphId)
      await envChecks.dkg.requestJoin(args.contextGraphId, {
        delegation: signed.delegation ?? signed,
        curatorPeerId: args.curatorPeerId
      })
      joinRequested = true
    } catch {
      joinRequested = false
    }
  }

  writeSecureConfig(
    args.configPath,
    persistedConfig(config, { tokenEnv, dkgTokenEnv })
  )
  registerWorkspaceStore(config)

  let rehydratedPaths: string[] = []
  let rehydrateErrors: Array<{ path: string; message: string }> = []
  if (args.rehydrate && member && args.live) {
    const workspace = config.workspaces[0]!
    const store = openStore({
      dataDir: config.dataDir,
      filename: workspaceStoreFilename(workspace.workspaceId)
    })
    try {
      const result = await rehydrateMountToSwm({
        config,
        workspace,
        wiki: envChecks.wiki,
        dkg: envChecks.dkg,
        store,
        authorIdentity: envChecks.authorIdentity,
        dryRun: false
      })
      rehydratedPaths = result.rehydrated
      rehydrateErrors = result.errors
    } finally {
      store.close()
    }
  }

  const mcpConfig = buildMcpSnippet(args.configPath, args.wikijsUrl)
  const mountRoot = mountRootPath(config.workspaces[0]!.mount!)

  if (args.json) {
    io.out(
      JSON.stringify(
        {
          joined: true,
          configPath: args.configPath,
          workspaceId,
          contextGraphId: args.contextGraphId,
          mountRoot,
          member,
          joinRequested,
          agentAddress: envChecks.agentAddress,
          ...(envChecks.peerId === undefined ? {} : { peerId: envChecks.peerId }),
          rehydrated: rehydratedPaths,
          rehydrateErrors,
          mcpConfig
        },
        null,
        2
      )
    )
  } else {
    io.out(`joined workspace: ${args.configPath} (mode 0600)`)
    io.out(`context graph: ${args.contextGraphId} -> ${mountRoot}`)
    io.out(
      `membership: ${
        member
          ? 'active'
          : joinRequested
            ? `pending approval (ask curator to approve ${envChecks.agentAddress})`
            : `not yet a member (ask curator to invite/approve ${envChecks.agentAddress})`
      }`
    )
    if (rehydratedPaths.length > 0) {
      io.out(`rehydrated ${rehydratedPaths.length} active doc(s) into local SWM`)
    }
    io.out('\n--- Agent MCP Config (no secrets included) ---')
    io.out(JSON.stringify(mcpConfig, null, 2))
  }
  return rehydrateErrors.length > 0 ? 1 : 0
}

export async function runRehydrate(
  config: Config,
  args: RehydrateArgs,
  io: CliIo
): Promise<number> {
  const dryRun = config.dryRun || args.dryRun
  const selected =
    args.workspaceId === undefined
      ? config.workspaces
      : config.workspaces.filter((w) => w.workspaceId === args.workspaceId)
  if (selected.length === 0) {
    throw new Error(`Unknown workspace ${args.workspaceId}`)
  }

  const results: Array<{
    workspaceId: string
    contextGraphId: string
    dryRun: boolean
    rehydrated: string[]
    skipped: string[]
    localShared: number
    errors: Array<{ path: string; message: string }>
  }> = []

  for (const workspace of selected) {
    const wiki = new WikiJsClient({
      baseUrl: workspace.wikijs.baseUrl,
      siteId: workspace.wikijs.siteId,
      token: workspace.wikijs.token
    })
    await assertBridgeTokenScope(wiki)
    const dkg = new DkgClient({ baseUrl: workspace.dkg.baseUrl, token: workspace.dkg.token })
    const identity = await dkg.getAgentIdentity()
    const authorIdentity = identity.agentDid ?? `did:dkg:agent:${identity.agentAddress}`

    ensureDataDir(config.dataDir)
    const store = openStore({
      dataDir: config.dataDir,
      filename: workspaceStoreFilename(workspace.workspaceId)
    })
    try {
      const report = await rehydrateMountToSwm({
        config,
        workspace,
        wiki,
        dkg,
        store,
        authorIdentity,
        dryRun,
        all: args.all,
        ...(args.paths.length === 0 ? {} : { paths: args.paths })
      })
      results.push({
        workspaceId: workspace.workspaceId,
        contextGraphId: workspace.contextGraphId,
        ...report
      })
    } finally {
      store.close()
    }
  }

  if (args.json) {
    io.out(JSON.stringify({ dryRun, workspaces: results }, null, 2))
  } else {
    for (const r of results) {
      io.out(
        `rehydrate ${r.contextGraphId} (${r.dryRun ? 'dry-run' : 'live'}): rehydrated ${r.rehydrated.length}, skipped ${r.skipped.length}, localShared ${r.localShared}, errors ${r.errors.length}`
      )
    }
  }
  return results.some((r) => r.errors.length > 0) ? 1 : 0
}

/** Generate a non-secret invite + one-liner coding-agent prompt from an existing config. */
export async function runInvite(
  config: Config,
  args: InviteArgs,
  io: CliIo
): Promise<number> {
  const workspace =
    args.workspaceId === undefined
      ? config.workspaces[0]
      : config.workspaces.find((w) => w.workspaceId === args.workspaceId)
  if (!workspace) {
    throw new Error(`Unknown workspace ${args.workspaceId}`)
  }
  if (!workspace.mount) {
    throw new Error(
      `Workspace ${workspace.workspaceId} has no /dkg mount configured (requires mode: collaborative)`
    )
  }

  let curatorPeerId: string | undefined
  try {
    const dkg = new DkgClient({ baseUrl: workspace.dkg.baseUrl, token: workspace.dkg.token })
    const identity = await dkg.getAgentIdentity()
    if (identity.peerId) curatorPeerId = identity.peerId
    else {
      const status = await dkg.getStatus()
      if (typeof status.peerId === 'string') curatorPeerId = status.peerId
    }
  } catch {
    // Generating an invite remains usable even if the local DKG node is offline.
  }

  const invite = {
    version: 1,
    wikijsUrl: workspace.wikijs.baseUrl,
    siteId: workspace.wikijs.siteId,
    contextGraphId: workspace.contextGraphId,
    graphSlug: workspace.mount.graphSlug,
    mountRoot: mountRootPath(workspace.mount),
    subgraphs: workspace.mount.subgraphs,
    ...(curatorPeerId === undefined ? {} : { curatorPeerId })
  }
  const agentPrompt = buildTeammateAgentPrompt(invite)

  if (args.json) {
    io.out(JSON.stringify({ invite, agentPrompt }, null, 2))
  } else {
    io.out('--- Teammate Coding-Agent Onboarding Prompt (no secrets included) ---')
    io.out(agentPrompt)
  }
  return 0
}
