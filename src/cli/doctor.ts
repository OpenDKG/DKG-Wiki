import { statSync } from 'node:fs'
import { isForbiddenWikiJsScope, type Config } from '../config/index.js'
import { checkDkgVersion, compareVersions, DkgClient } from '../adapters/dkg/client.js'
import { WikiJsClient } from '../adapters/wikijs/client.js'
import { isFederatedApplyAllowed } from '../domain/workspaces/policy.js'
import { openStore, ensureDataDir } from '../storage/store.js'
import { workspaceStoreFilename } from './paths.js'
import { table, type CliIo } from './io.js'

const NODE_MIN_VERSION = '22.13.0'
const WIKIJS_MIN_VERSION = '3.2.0'

export type CheckStatus = 'ok' | 'warn' | 'fail'

export interface DoctorCheck {
  name: string
  status: CheckStatus
  detail: string
}

export async function runDoctor(config: Config, io: CliIo, json: boolean): Promise<number> {
  const checks: DoctorCheck[] = []

  const apply = isFederatedApplyAllowed(config.mode, config.inbound.mode)
  checks.push({
    name: 'mode',
    status: 'ok',
    detail: `${config.mode} (inbound ${config.inbound.mode}; apply ${apply ? 'enabled' : 'disabled'}; automatic publishing off)`
  })

  // The two switches must agree; config validation already refuses the pair, so
  // this check exists to report the state an operator actually has.
  checks.push({
    name: 'inbound apply policy',
    status: 'ok',
    detail: apply
      ? 'federated wiki may apply revisions'
      : config.mode === 'federated'
        ? 'federated wiki is proposals-only'
        : 'shared/protected wiki never applies revisions'
  })

  checks.push(
    config.proposals.enabled || !config.proposals.routeInbound
      ? {
          name: 'proposals',
          status: 'ok',
          detail: config.proposals.enabled
            ? `enabled, max ${config.proposals.maxBytes} bytes, routeInbound ${config.proposals.routeInbound}`
            : 'disabled; inbound revisions are retained, not routed'
        }
      : {
          name: 'proposals',
          status: 'warn',
          detail: 'routeInbound is true while proposals.enabled is false; nothing will route'
        }
  )

  checks.push(
    !config.write.enabled
      ? { name: 'write policy', status: 'ok', detail: 'direct writes disabled' }
      : config.write.paths.length === 0
        ? {
            name: 'write policy',
            status: 'fail',
            detail: 'write.enabled is true but write.paths is empty; every write would be refused'
          }
        : {
            name: 'write policy',
            status: config.write.requireApprovalRules ? 'ok' : 'warn',
            detail: `enabled for ${config.write.paths.join(', ')}; approval rules ${
              config.write.requireApprovalRules ? 'required' : 'not required'
            }`
          }
  )

  checks.push(
    compareVersions(process.versions.node, NODE_MIN_VERSION) >= 0
      ? { name: 'node', status: 'ok', detail: `${process.versions.node} (>= ${NODE_MIN_VERSION})` }
      : {
          name: 'node',
          status: 'fail',
          detail: `${process.versions.node} is below ${NODE_MIN_VERSION}`
        }
  )

  try {
    ensureDataDir(config.dataDir)
    const mode = statSync(config.dataDir).mode & 0o777
    const store = openStore({
      dataDir: config.dataDir,
      filename: workspaceStoreFilename(config.workspaces[0]!.workspaceId)
    })
    const integrity = store.integrityCheck()
    const dbMode = statSync(store.dbPath).mode & 0o777
    store.close()
    checks.push({
      name: 'sqlite',
      status: mode === 0o700 && dbMode === 0o600 && integrity === 'ok' ? 'ok' : 'fail',
      detail: `${config.dataDir} mode ${mode.toString(8)}; db mode ${dbMode.toString(8)}; integrity ${integrity}`
    })
  } catch (error) {
    checks.push({
      name: 'sqlite',
      status: 'fail',
      detail: `data directory unusable: ${(error as Error).message}`
    })
  }

  const wikiChecked = new Set<string>()
  const dkgChecked = new Set<string>()

  for (const workspace of config.workspaces) {
    const wikiKey = `${workspace.wikijs.baseUrl}\u0000${workspace.wikijs.siteId}\u0000${workspace.wikijs.token}`
    if (!wikiChecked.has(wikiKey)) {
      wikiChecked.add(wikiKey)
      checks.push(...(await checkWiki(workspace.wikijs.baseUrl, workspace.wikijs.siteId, workspace.wikijs.token)))
    }

    const dkgKey = `${workspace.dkg.baseUrl}\u0000${workspace.dkg.token}`
    if (!dkgChecked.has(dkgKey)) {
      dkgChecked.add(dkgKey)
      checks.push(...(await checkDkg(workspace.dkg.baseUrl, workspace.dkg.token)))
    }
  }

  checks.push(...(await checkDkgMembership(config)))

  const ok = checks.every((check) => check.status !== 'fail')
  if (json) {
    io.out(JSON.stringify({ ok, checks }, null, 2))
  } else {
    io.out('wikijs-dkg doctor')
    for (const check of table(checks.map((check) => [check.status.toUpperCase(), check.name, check.detail]))) {
      io.out(check)
    }
    const failures = checks.filter((check) => check.status === 'fail').length
    io.out(`\n${ok ? 'doctor: ready' : `doctor: ${failures} check(s) failed`}`)
  }
  return ok ? 0 : 1
}

async function checkWiki(baseUrl: string, siteId: string, token: string): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = []
  const client = new WikiJsClient({ baseUrl, siteId, token })
  const label = baseUrl

  let bootstrap
  try {
    bootstrap = await client.getBootstrap()
  } catch (error) {
    checks.push({
      name: `wikijs ${label}`,
      status: 'fail',
      detail: `not reachable: ${(error as Error).message}`
    })
    return checks
  }

  checks.push({ name: `wikijs ${label}`, status: 'ok', detail: 'reachable, API answered' })

  const siteMatches = bootstrap.site.id === siteId
  checks.push({
    name: `wikijs site ${siteId}`,
    status: siteMatches ? 'ok' : 'fail',
    detail: siteMatches ? bootstrap.site.hostname : `bootstrap reports ${bootstrap.site.id}`
  })

  try {
    const version = await client.getApiVersion()
    checks.push(
      compareVersions(version, WIKIJS_MIN_VERSION) >= 0
        ? { name: `wikijs version ${label}`, status: 'ok', detail: `${version} (>= 3.2.0)` }
        : {
            name: `wikijs version ${label}`,
            status: 'fail',
            detail: `${version} is below ${WIKIJS_MIN_VERSION}`
          }
    )
  } catch (error) {
    checks.push({
      name: `wikijs version ${label}`,
      status: 'fail',
      detail: `cannot read version: ${(error as Error).message}`
    })
  }

  const permissions = bootstrap.user?.permissions ?? []
  const forbidden = permissions.filter(isForbiddenWikiJsScope)
  checks.push({
    name: `wikijs token ${label}`,
    status: bootstrap.user?.authenticated !== true || forbidden.length > 0 ? 'fail' : 'ok',
    detail:
      bootstrap.user?.authenticated !== true
        ? 'token was not accepted'
        : forbidden.length > 0
          ? `forbidden permission(s): ${forbidden.join(', ')}`
          : 'authenticated'
  })

  try {
    await client.searchPages({ limit: 1, orderBy: 'updatedAt' })
    checks.push({ name: `wikijs read ${label}`, status: 'ok', detail: 'pages are readable' })
  } catch (error) {
    checks.push({
      name: `wikijs read ${label}`,
      status: 'fail',
      detail: `page read probe failed: ${(error as Error).message}`
    })
  }
  return checks
}

async function checkDkg(baseUrl: string, token: string): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = []
  const client = new DkgClient({ baseUrl, token })
  try {
    const status = await client.getStatus()
    const version = checkDkgVersion(status.version)
    checks.push({
      name: `dkg ${baseUrl}`,
      status: version.ok ? (version.warning ? 'warn' : 'ok') : 'fail',
      detail: `version ${version.version}${version.warning ? ` (${version.warning})` : ''}`
    })
  } catch (error) {
    checks.push({
      name: `dkg ${baseUrl}`,
      status: 'fail',
      detail: `not reachable: ${(error as Error).message}`
    })
    return checks
  }

  try {
    const identity = await client.getAgentIdentity()
    checks.push({
      name: `dkg agent ${baseUrl}`,
      status: 'ok',
      detail: identity.agentDid ?? identity.agentAddress
    })
  } catch (error) {
    checks.push({
      name: `dkg agent ${baseUrl}`,
      status: 'fail',
      detail: `identity unavailable: ${(error as Error).message}`
    })
  }
  return checks
}

async function checkDkgMembership(config: Config): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = []
  const byEndpoint = new Map<string, { baseUrl: string; token: string }>()

  for (const workspace of config.workspaces) {
    byEndpoint.set(`${workspace.dkg.baseUrl}\u0000${workspace.dkg.token}`, {
      baseUrl: workspace.dkg.baseUrl,
      token: workspace.dkg.token
    })
  }

  for (const { baseUrl, token } of byEndpoint.values()) {
    const client = new DkgClient({ baseUrl, token })
    let identityAddress: string | undefined
    let graphs
    try {
      identityAddress = (await client.getAgentIdentity()).agentAddress
      graphs = await client.listContextGraphs()
    } catch {
      continue
    }
    for (const workspace of config.workspaces.filter(
      (item) => item.dkg.baseUrl === baseUrl && item.dkg.token === token
    )) {
      const graph = graphs.find((entry) => entry.id === workspace.contextGraphId)
      if (!graph) {
        checks.push({
          name: `dkg graph ${workspace.contextGraphId}`,
          status: 'fail',
          detail: 'context graph is not known to this node'
        })
        continue
      }
      const member = await isMember(client, workspace.contextGraphId, identityAddress, graph)
      checks.push({
        name: `dkg graph ${workspace.contextGraphId}`,
        status: member === true ? 'ok' : 'warn',
        detail: `${graph.name}${graph.subscribed ? ', subscribed' : ''}${member === true ? ', member' : ', join required'}`
      })
    }
  }
  return checks
}

async function isMember(
  client: DkgClient,
  contextGraphId: string,
  identityAddress: string | undefined,
  graph: { callerInvolved: boolean | undefined }
): Promise<boolean | undefined> {
  if (graph.callerInvolved === true) return true
  try {
    const participants = await client.listParticipants(contextGraphId)
    if (identityAddress && participants.allowedAgents.some((address) => address.toLowerCase() === identityAddress.toLowerCase())) {
      return true
    }
    return false
  } catch {
    return undefined
  }
}
