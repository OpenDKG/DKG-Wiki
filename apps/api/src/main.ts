import {
  createGithubStore,
  createIdentityStore,
  createLedgerStore,
  createNodeStore,
  createNoteStore,
  createProposalStore,
  createTaskStore,
  createTeamStore,
  migrate,
  openPgDatabase,
  openSqliteDatabase,
  type DbHandle
} from '@opendkg/db'
import { createApiServer } from './server.js'
import { startOutboxWorker } from './worker.js'
import { attachWebSocket, createEventBus } from './ws.js'

const port = Number(process.env.PORT ?? 3929)
const host = process.env.HOST ?? '127.0.0.1'
const databaseUrl = process.env.DATABASE_URL ?? './opendkg.db'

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
  githubSecret: process.env.GITHUB_WEBHOOK_SECRET,
  corsOrigin: process.env.CORS_ORIGIN,
  isReady: async () => true,
  bus
})

const ws = attachWebSocket({ server, store, identity, bus })
const worker = startOutboxWorker({ store, intervalMs: 2_000 })

server.listen(port, host, () => {
  console.log(`opendkg api listening on http://${host}:${port}`)
})

async function shutdown(): Promise<void> {
  worker.stop()
  await ws.close()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await store.close()
  process.exit(0)
}

process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
