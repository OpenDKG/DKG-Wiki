// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, readFileSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  attachWebSocket,
  createApiServer,
  createEventBus,
  createMemoryOutboxHandlers,
  createObjectStorageFromEnv,
  isPublicForwardedRequest,
  startOutboxWorker
} from '@opendkg/api'
import {
  createAiSettingsStore,
  createDocumentStore,
  createFederationStore,
  createGithubStore,
  createIdentityStore,
  createLedgerStore,
  createMemoryStore,
  createNodeStore,
  createNotebookStore,
  createNoteStore,
  createProposalStore,
  createTaskStore,
  createTeamStore,
  createWhiteboardStore,
  migrate,
  type DbHandle
} from '@opendkg/db'
import {
  CloudflareRelayDkgAdapter,
  FakeDkgAdapter,
  FederationSyncEngine,
  GraphComputerClient,
  HttpDkgV10Adapter,
  MemoryService,
  loadOrCreateFederationIdentity,
  type DkgAdapter,
  type FederationNodeIdentity
} from '@opendkg/dkg-memory'
import { openFromUrl } from './init.js'

export interface ServeOptions {
  databaseUrl?: string
  host?: string
  port?: number
  webDir?: string
  githubSecret?: string
  corsOrigin?: string
  dkgUrl?: string
  dkgApiKey?: string
  dkgAdapter?: DkgAdapter
  workerIntervalMs?: number
  federationIdentity?: FederationNodeIdentity
  federationKeySecret?: string
  federationRelayToken?: string
  federationRelayAllowedHosts?: string[]
  allowInsecureFederationDev?: boolean
  publicUrl?: string
  publicAllowedHosts?: string[]
  publicMcpOnly?: boolean
}

export interface ServeHandle {
  url: string
  host: string
  port: number
  close(): Promise<void>
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8'
}

const DEFAULT_WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../web/dist')

function tryServeStatic(
  webRoot: string,
  pathname: string,
  headOnly: boolean,
  response: ServerResponse
): boolean {
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return false
  }

  const trimmed = decoded.replace(/^\/+/, '')
  const candidate = trimmed.length === 0 ? join(webRoot, 'index.html') : resolve(webRoot, trimmed)
  if (candidate !== webRoot && !candidate.startsWith(webRoot + sep)) {
    return false
  }

  let target: string | null = null
  if (existsSync(candidate) && statSync(candidate).isFile()) {
    target = candidate
  } else if (extname(trimmed) === '') {
    const indexPath = join(webRoot, 'index.html')
    if (existsSync(indexPath) && statSync(indexPath).isFile()) {
      target = indexPath
    }
  }

  if (!target) return false

  const ext = extname(target).toLowerCase()
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream'
  const body = readFileSync(target)
  const isAsset = target.startsWith(join(webRoot, 'assets') + sep)

  response.writeHead(200, {
    'content-type': contentType,
    'content-length': body.length,
    'cache-control': isAsset ? 'public, max-age=31536000, immutable' : 'no-cache'
  })
  response.end(headOnly ? undefined : body)
  return true
}

/** Probe database connectivity for `/readyz` health checks. */
export async function checkDatabaseReady(handle: DbHandle): Promise<boolean> {
  try {
    if (handle.dialect === 'sqlite') {
      handle.raw.prepare('SELECT 1').get()
    } else {
      await handle.pool.query('SELECT 1')
    }
    return true
  } catch {
    return false
  }
}

/**
 * Start the modular-monolith HTTP + WebSocket server, outbox worker, and
 * optional static SPA bundle (`apps/web/dist`) from a single command.
 */
export async function serve(options: ServeOptions = {}): Promise<ServeHandle> {
  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL ?? './opendkg.db'
  const host = options.host ?? process.env.HOST ?? '127.0.0.1'
  const port = options.port ?? Number(process.env.PORT ?? 3929)
  const webDir = resolve(options.webDir ?? process.env.OPENDKG_WEB_DIR ?? DEFAULT_WEB_DIR)
  const hasWebDist = existsSync(join(webDir, 'index.html'))

  const handle = openFromUrl(databaseUrl)
  await migrate(handle)

  const store = createNodeStore(handle)
  const identity = createIdentityStore(handle)
  const teams = createTeamStore(handle)
  const proposals = createProposalStore(handle)
  const tasks = createTaskStore(handle)
  const github = createGithubStore(handle)
  const ledger = createLedgerStore(handle)
  const notes = createNoteStore(handle)
  const memoryStore = createMemoryStore(handle)
  const federation = createFederationStore(handle)
  const notebooks = createNotebookStore(handle)
  const whiteboards = createWhiteboardStore(handle)
  const documents = createDocumentStore(handle)
  const aiSettings = createAiSettingsStore(handle)
  const storage = createObjectStorageFromEnv()
  const dkgUrl = options.dkgUrl ?? process.env.DKG_URL
  const dkgMode = (process.env.DKG_MODE ?? '').trim().toLowerCase()
  const relayDataDir = databaseUrl.startsWith('postgres')
    ? process.cwd()
    : dirname(resolve(databaseUrl.replace(/^file:/, '')))
  const adapter =
    options.dkgAdapter ??
    (dkgUrl
      ? new HttpDkgV10Adapter({
          baseUrl: dkgUrl,
          apiKey: options.dkgApiKey ?? process.env.DKG_API_KEY ?? process.env.DKG_TOKEN,
          apiMode: process.env.DKG_API_MODE === 'legacy' ? 'legacy' : 'v10-edge'
        })
      : dkgMode === 'local'
        ? new FakeDkgAdapter()
        : new CloudflareRelayDkgAdapter({
            relayUrl: process.env.DKG_RELAY_URL,
            apiKey: process.env.DKG_RELAY_TOKEN ?? process.env.DKG_API_KEY,
            encryptionKey: process.env.DKG_WORKSPACE_E2EE_KEY
          }))
  const memory = new MemoryService(memoryStore, adapter)
  const graphComputer = new GraphComputerClient({
    baseUrl: dkgUrl,
    authToken: options.dkgApiKey ?? process.env.DKG_API_KEY ?? process.env.DKG_TOKEN
  })
  const federationIdentity =
    options.federationIdentity ??
    (await loadOrCreateFederationIdentity({
      federation,
      nodeId: process.env.FEDERATION_NODE_ID ?? `node-${host}:${port}`,
      keySecret: options.federationKeySecret ?? process.env.FEDERATION_KEY_SECRET
    }))
  const federationEngine = new FederationSyncEngine({
    identity: federationIdentity,
    federation,
    nodeStore: store,
    memoryStore,
    memoryService: memory
  })
  const publicMcpOnly = options.publicMcpOnly ?? process.env.OPENDKG_PUBLIC_MCP_ONLY === 'true'
  const bus = createEventBus()

  const server = createApiServer({
    version: '0.0.0',
    store,
    identity,
    teams,
    proposals,
    tasks,
    github,
    ledger,
    notes,
    memory,
    memoryStore,
    federation,
    federationEngine,
    federationRelayToken: options.federationRelayToken ?? process.env.FEDERATION_RELAY_TOKEN,
    federationRelayAllowedHosts:
      options.federationRelayAllowedHosts ??
      (process.env.FEDERATION_RELAY_ALLOWED_HOSTS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    allowInsecureFederationDev:
      options.allowInsecureFederationDev ?? process.env.FEDERATION_ALLOW_INSECURE_DEV === 'true',
    publicUrl: options.publicUrl ?? process.env.OPENDKG_PUBLIC_URL,
    publicAllowedHosts:
      options.publicAllowedHosts ??
      (process.env.OPENDKG_PUBLIC_HOSTS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    publicMcpOnly,
    relayDataDir,
    initialDkgTransportMode: dkgUrl ? 'local-node' : 'cloud-relay',
    initialRelayUrl: process.env.DKG_RELAY_URL,
    notebooks,
    whiteboards,
    documents,
    aiSettings,
    storage,
    graphComputer,
    githubSecret: options.githubSecret ?? process.env.GITHUB_WEBHOOK_SECRET,
    corsOrigin: options.corsOrigin ?? process.env.CORS_ORIGIN,
    isReady: () => checkDatabaseReady(handle),
    bus
  })

  if (hasWebDist) {
    const [apiHandler] = server.listeners('request') as [
      (request: IncomingMessage, response: ServerResponse) => void
    ]
    if (apiHandler) {
      server.removeAllListeners('request')
      server.on('request', (request, response) => {
        if ((request.method === 'GET' || request.method === 'HEAD') && !(publicMcpOnly && isPublicForwardedRequest(request))) {
          const url = new URL(request.url ?? '/', 'http://localhost')
          if (
            url.pathname !== '/healthz' &&
            url.pathname !== '/readyz' &&
            url.pathname !== '/mcp' &&
            !url.pathname.startsWith('/api/') &&
            !url.pathname.startsWith('/.well-known/') &&
            !url.pathname.startsWith('/oauth/')
          ) {
            if (tryServeStatic(webDir, url.pathname, request.method === 'HEAD', response)) {
              return
            }
          }
        }
        apiHandler(request, response)
      })
    }
  }

  const ws = attachWebSocket({ server, store, identity, bus, whiteboards })
  const worker = startOutboxWorker({
    store,
    intervalMs: options.workerIntervalMs ?? 2_000,
    handlers: createMemoryOutboxHandlers({ store, memory }),
    strictConsumers: ['memory.publish'],
    onTick: async () => {
      await memory.retryPendingDeliveries()
      await memory.recoverExpiredSwm()
    }
  })

  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(port, host, () => {
        server.off('error', rejectListen)
        resolveListen()
      })
    })
  } catch (error) {
    worker.stop()
    await ws.close()
    await store.close()
    throw error
  }

  const address = server.address() as AddressInfo
  return {
    url: `http://${host}:${address.port}`,
    host,
    port: address.port,
    async close() {
      worker.stop()
      await worker.whenIdle()
      await ws.close()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      await store.close()
    }
  }
}
