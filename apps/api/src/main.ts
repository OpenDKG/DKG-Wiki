// SPDX-License-Identifier: GPL-3.0-or-later
import { dirname, resolve } from 'node:path'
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
  openPgDatabase,
  openSqliteDatabase,
  type DbHandle
} from '@opendkg/db'
import {
  CloudflareRelayDkgAdapter,
  FakeDkgAdapter,
  FederationSyncEngine,
  GraphComputerClient,
  HttpDkgV10Adapter,
  MemoryService,
  loadOrCreateFederationIdentity
} from '@opendkg/dkg-memory'
import { createMemoryOutboxHandlers } from './routes/memory.js'
import { resolveDatabaseUrl } from './paths.js'
import { createApiServer } from './server.js'
import { createObjectStorageFromEnv } from './storage.js'
import { startOutboxWorker } from './worker.js'
import { attachWebSocket, createEventBus } from './ws.js'

const port = Number(process.env.PORT ?? 3929)
const host = process.env.HOST ?? '127.0.0.1'
const databaseUrl = resolveDatabaseUrl(process.env.DATABASE_URL)
const relayDataDir = databaseUrl.startsWith('postgres')
  ? process.cwd()
  : dirname(resolve(databaseUrl.replace(/^file:/, '')))

const handle: DbHandle = databaseUrl.startsWith('postgres')
  ? openPgDatabase(databaseUrl)
  : openSqliteDatabase(databaseUrl.replace(/^file:/, ''))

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

const dkgMode = (process.env.DKG_MODE ?? '').trim().toLowerCase()
const adapter =
  process.env.DKG_URL || dkgMode === 'v10-edge'
    ? new HttpDkgV10Adapter({
        baseUrl: process.env.DKG_URL ?? 'http://127.0.0.1:9200',
        apiKey: process.env.DKG_API_KEY ?? process.env.DKG_TOKEN
      })
    : dkgMode === 'local'
      ? new FakeDkgAdapter()
      : new CloudflareRelayDkgAdapter({
          relayUrl: process.env.DKG_RELAY_URL,
          apiKey: process.env.DKG_RELAY_TOKEN ?? process.env.DKG_API_KEY,
          encryptionKey: process.env.DKG_WORKSPACE_E2EE_KEY
        })
const memory = new MemoryService(memoryStore, adapter)
const graphComputer = new GraphComputerClient({
  baseUrl: process.env.DKG_URL,
  authToken: process.env.DKG_API_KEY ?? process.env.DKG_TOKEN
})
const federationIdentity = await loadOrCreateFederationIdentity({
  federation,
  nodeId: process.env.FEDERATION_NODE_ID ?? `node-${host}:${port}`,
  keySecret: process.env.FEDERATION_KEY_SECRET
})
const federationEngine = new FederationSyncEngine({
  identity: federationIdentity,
  federation,
  nodeStore: store,
  memoryStore,
  memoryService: memory
})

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
  federationRelayToken: process.env.FEDERATION_RELAY_TOKEN,
  federationRelayAllowedHosts: (process.env.FEDERATION_RELAY_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  allowInsecureFederationDev: process.env.FEDERATION_ALLOW_INSECURE_DEV === 'true',
  relayDataDir,
  publicUrl: process.env.OPENDKG_PUBLIC_URL,
  publicAllowedHosts: (process.env.OPENDKG_PUBLIC_HOSTS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  publicMcpOnly: process.env.OPENDKG_PUBLIC_MCP_ONLY === 'true',
  initialDkgTransportMode: process.env.DKG_URL ? 'local-node' : 'cloud-relay',
  initialRelayUrl: process.env.DKG_RELAY_URL,
  notebooks,
  whiteboards,
  documents,
  aiSettings,
  storage,
  graphComputer,
  githubSecret: process.env.GITHUB_WEBHOOK_SECRET,
  corsOrigin: process.env.CORS_ORIGIN,
  isReady: async () => true,
  bus
})

const ws = attachWebSocket({ server, store, identity, bus, whiteboards })
const worker = startOutboxWorker({
  store,
  intervalMs: 2_000,
  handlers: createMemoryOutboxHandlers({ store, memory }),
  strictConsumers: ['memory.publish'],
  onTick: async () => {
    await memory.retryPendingDeliveries()
    await memory.recoverExpiredSwm()
  }
})

server.listen(port, host, () => {
  console.log(`opendkg api listening on http://${host}:${port}`)
})

async function shutdown(): Promise<void> {
  worker.stop()
  await worker.whenIdle()
  await ws.close()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await store.close()
  process.exit(0)
}

process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
