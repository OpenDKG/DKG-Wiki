import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { clearTimeout, setTimeout } from 'node:timers'
import type { Logger } from 'pino'
import type { Config, WorkspaceConfig } from '../config/index.js'
import { DkgClient } from '../adapters/dkg/client.js'
import { WikiJsClient } from '../adapters/wikijs/client.js'
import { WikiScopeError, assertBridgeTokenScope } from '../adapters/wikijs/scope.js'
import { collectWorkspaceStatuses, type WorkspaceStatusEntry } from '../cli/workspace.js'
import { workspaceStoreFilename } from '../cli/paths.js'
import { assertLoopbackBindHost, isLoopbackRequest } from '../mcp/server.js'
import { runSync } from '../cli/sync.js'
import { logger as defaultLogger } from '../logger.js'
import { openStore, type Store } from '../storage/store.js'
import { assertCurrentMembership, MembershipError } from '../sync/membership.js'
import {
  createWebhookHandler,
  type WebhookPayload,
  type WebhookTokenRoute
} from '../sync/webhook.js'

export const DEFAULT_SERVICE_PORT = 3928

export interface ServiceOptions {
  host?: string
  port?: number
  /** Can only add planning; `config.dryRun || dryRun` remains authoritative. */
  dryRun?: boolean
  logger?: Logger
  /** Test/observability hook; the summary never contains page text or URLs. */
  onCycle?: (summary: CycleSummary) => void
}

export interface CycleSummary {
  startedAt: string
  finishedAt: string
  ok: boolean
  workspaceIds: string[]
  code?: string
}

export interface ServiceHandle {
  url: string
  port: number
  close(): Promise<void>
}

type ServiceState = 'starting' | 'ready' | 'degraded' | 'stopping'

interface CycleRecord {
  startedAt: string
  finishedAt: string
  ok: boolean
  code?: string
}

interface StatusBody {
  state: ServiceState
  mode: string
  inboundMode: string
  effectiveDryRun: boolean
  plannerOnly: boolean
  active: boolean
  cycles: number
  failedCycles: number
  lastCycle?: CycleRecord
  workspaces: WorkspaceStatusEntry[]
  statusError?: string
}

const SILENT_IO = { out: (_line: string): void => undefined, err: (_line: string): void => undefined }

/**
 * One Mode A bridge process: serialized cycles, loopback-only HTTP, content-free
 * status. It composes `runSync`; it does not add another write path.
 */
export async function startService(
  config: Config,
  options: ServiceOptions = {}
): Promise<ServiceHandle> {
  const host = options.host ?? '127.0.0.1'
  assertLoopbackBindHost(host)

  const tokenRoutes = webhookTokenRoutes(config)
  const stores = new Map<string, Store>()
  const log = options.logger ?? defaultLogger
  const dryRunFlag = options.dryRun === true

  let state: ServiceState = 'starting'
  let stopping = false
  let running = false
  let cycles = 0
  let failedCycles = 0
  let lastCycle: CycleRecord | undefined
  let timer: NodeJS.Timeout | undefined
  let activeCycle: Promise<void> | undefined
  let closing: Promise<void> | undefined
  const lastRunAt = new Map<string, number>()
  const workspaceReady = new Map<string, boolean>()
  const pendingWorkspaceIds = new Set<string>()

  const effectiveDryRun = (): boolean => config.dryRun || dryRunFlag

  const storeFor = (workspace: WorkspaceConfig): Store => {
    const existing = stores.get(workspace.workspaceId)
    if (existing) return existing
    const store = openStore({
      dataDir: config.dataDir,
      filename: workspaceStoreFilename(workspace.workspaceId)
    })
    stores.set(workspace.workspaceId, store)
    return store
  }

  const trigger = (workspaceId: string): void => {
    if (stopping) return
    pendingWorkspaceIds.add(workspaceId)
    // A wakeup while a cycle runs is coalesced into one follow-up cycle.
    if (!running) arm()
  }

  const webhook =
    tokenRoutes === undefined
      ? undefined
      : createWebhookHandler({
          tokenRoutes,
          workspaces: config.workspaces,
          storeFor,
          onEvent: (payload: WebhookPayload, workspace: WorkspaceConfig) => {
            // The body is only a hint; the cycle re-reads the page over authenticated REST.
            trigger(workspace.workspaceId)
            void payload
          }
        })

  const selectWorkspaces = (now: number): WorkspaceConfig[] => {
    if (pendingWorkspaceIds.size > 0) {
      const ids = new Set(pendingWorkspaceIds)
      pendingWorkspaceIds.clear()
      return config.workspaces.filter((workspace) => ids.has(workspace.workspaceId))
    }
    return config.workspaces.filter((workspace) => {
      const previous = lastRunAt.get(workspace.workspaceId)
      return previous === undefined || now - previous >= workspace.pollIntervalMs
    })
  }

  const nextDelay = (now: number): number => {
    if (pendingWorkspaceIds.size > 0) return 0
    let delay = Number.POSITIVE_INFINITY
    for (const workspace of config.workspaces) {
      const previous = lastRunAt.get(workspace.workspaceId)
      if (previous === undefined) return 0
      delay = Math.min(delay, Math.max(0, previous + workspace.pollIntervalMs - now))
    }
    return Number.isFinite(delay) ? delay : 0
  }

  const arm = (): void => {
    if (stopping) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void runCycle()
    }, nextDelay(Date.now()))
  }

  const preflight = async (workspaces: readonly WorkspaceConfig[]): Promise<string | undefined> => {
    for (const workspace of workspaces) {
      const wiki = new WikiJsClient({
        baseUrl: workspace.wikijs.baseUrl,
        siteId: workspace.wikijs.siteId,
        token: workspace.wikijs.token
      })
      try {
        await assertBridgeTokenScope(wiki)
      } catch (error) {
        return error instanceof WikiScopeError ? error.code : 'TOKEN_SCOPE_UNAVAILABLE'
      }
      const dkg = new DkgClient({ baseUrl: workspace.dkg.baseUrl, token: workspace.dkg.token })
      try {
        await assertCurrentMembership(dkg, workspace)
      } catch (error) {
        return error instanceof MembershipError ? error.code : 'MEMBERSHIP_UNAVAILABLE'
      }
    }
    return undefined
  }

  const executeCycle = async (): Promise<void> => {
    const startedAt = new Date().toISOString()
    const selected = selectWorkspaces(Date.now())
    const workspaceIds = selected.map((workspace) => workspace.workspaceId)
    let ok = false
    let code: string | undefined
    try {
      if (selected.length === 0) {
        ok = true
        code = 'NO_WORK_DUE'
      } else {
        const blocked = effectiveDryRun() ? undefined : await preflight(selected)
        if (blocked !== undefined) {
          code = blocked
        } else {
          const result = await runSync(
            config,
            {
              dryRun: dryRunFlag,
              direction: 'both',
              json: false,
              workspaceIds,
              shouldStop: () => stopping
            },
            SILENT_IO
          )
          ok = result === 0
          if (!ok) code = 'CYCLE_INCOMPLETE'
        }
      }
    } catch {
      code = 'CYCLE_FAILED'
    }

    for (const id of workspaceIds) {
      lastRunAt.set(id, Date.now())
      workspaceReady.set(id, ok)
    }
    cycles += 1
    if (!ok) failedCycles += 1
    const record: CycleRecord = {
      startedAt,
      finishedAt: new Date().toISOString(),
      ok,
      ...(code === undefined ? {} : { code })
    }
    lastCycle = record
    const allReady = workspaceReady.size > 0 && [...workspaceReady.values()].every(Boolean)
    if (!stopping) state = ok && allReady ? 'ready' : 'degraded'
    if (!ok) log.warn({ code, workspaces: workspaceIds.length }, 'service cycle not ready')
    options.onCycle?.({
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      ok,
      workspaceIds,
      ...(code === undefined ? {} : { code })
    })
  }

  const runCycle = async (): Promise<void> => {
    if (stopping || running) return
    running = true
    activeCycle = executeCycle()
    try {
      await activeCycle
    } finally {
      running = false
      activeCycle = undefined
      arm()
    }
  }

  const send = (response: ServerResponse, status: number, body: unknown): void => {
    const payload = JSON.stringify(body)
    response.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
      Connection: 'close'
    })
    response.end(payload)
  }

  const statusBody = (): StatusBody => {
    let workspaces: WorkspaceStatusEntry[] = []
    let statusError: string | undefined
    try {
      workspaces = collectWorkspaceStatuses(config)
    } catch {
      statusError = 'STATUS_UNAVAILABLE'
    }
    return {
      state,
      mode: config.mode,
      inboundMode: config.inbound.mode,
      effectiveDryRun: effectiveDryRun(),
      plannerOnly: effectiveDryRun(),
      active: running,
      cycles,
      failedCycles,
      ...(lastCycle === undefined ? {} : { lastCycle }),
      workspaces,
      ...(statusError === undefined ? {} : { statusError })
    }
  }

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (!isLoopbackRequest(request)) {
      send(response, 403, { error: 'forbidden' })
      return
    }
    if (stopping) {
      send(response, 503, { error: 'stopping' })
      return
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/webhook') {
      if (webhook === undefined) {
        send(response, 404, { error: 'not found' })
        return
      }
      await webhook(request, response)
      return
    }
    if (request.method !== 'GET') {
      send(response, 405, { error: 'method not allowed' })
      return
    }
    if (url.pathname === '/healthz') {
      send(response, 200, { status: 'ok' })
      return
    }
    if (url.pathname === '/readyz') {
      const ready = state === 'ready'
      send(response, ready ? 200 : 503, {
        ready,
        state,
        plannerOnly: effectiveDryRun()
      })
      return
    }
    if (url.pathname === '/status') {
      send(response, 200, statusBody())
      return
    }
    send(response, 404, { error: 'not found' })
  }

  const httpServer: Server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) send(response, 500, { error: 'internal error' })
      else response.end()
    })
  })

  try {
    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', reject)
      httpServer.listen(options.port ?? DEFAULT_SERVICE_PORT, host, () => resolve())
    })
  } catch (error) {
    httpServer.close(() => undefined)
    throw error
  }

  const address = httpServer.address()
  if (address === null || typeof address === 'string') {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    throw new Error('service did not bind a port')
  }
  const hostPart = host === '::1' ? '[::1]' : host

  arm()

  return {
    url: `http://${hostPart}:${address.port}`,
    port: address.port,
    close: (): Promise<void> => {
      if (closing !== undefined) return closing
      closing = (async () => {
        stopping = true
        state = 'stopping'
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        pendingWorkspaceIds.clear()
        const serverClosed = new Promise<void>((resolve) => {
          httpServer.close(() => resolve())
        })
        httpServer.closeIdleConnections()
        // A running cycle observes `stopping` between work items and awaits any
        // already-issued request; only then are stores closed.
        if (activeCycle !== undefined) await activeCycle
        await serverClosed
        for (const store of stores.values()) store.close()
        stores.clear()
      })()
      return closing
    }
  }
}

/**
 * Group configured webhook tokens by workspace. A token authorizes only its group;
 * two groups for the same workspace or two groups sharing a token are refused by
 * the handler as ambiguous.
 */
function webhookTokenRoutes(config: Config): readonly WebhookTokenRoute[] | undefined {
  const byToken = new Map<string, WorkspaceConfig[]>()
  for (const workspace of config.workspaces) {
    const token = workspace.wikijs.webhookToken
    if (token === undefined) continue
    const group = byToken.get(token)
    if (group) group.push(workspace)
    else byToken.set(token, [workspace])
  }
  if (byToken.size === 0) return undefined
  return [...byToken.entries()].map(([token, workspaces]) => ({ token, workspaces }))
}
