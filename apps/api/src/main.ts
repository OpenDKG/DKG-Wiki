import {
  createNodeStore,
  migrate,
  openPgDatabase,
  openSqliteDatabase,
  type DbHandle
} from '@opendkg/db'
import { createApiServer } from './server.js'

const port = Number(process.env.PORT ?? 3929)
const host = process.env.HOST ?? '127.0.0.1'
const databaseUrl = process.env.DATABASE_URL ?? './opendkg.db'

const handle: DbHandle = databaseUrl.startsWith('postgres')
  ? openPgDatabase(databaseUrl)
  : openSqliteDatabase(databaseUrl.replace(/^file:/, ''))

await migrate(handle)
const store = createNodeStore(handle)

const server = createApiServer({
  version: '0.0.0',
  store,
  isReady: async () => true
})

server.listen(port, host, () => {
  console.log(`opendkg api listening on http://${host}:${port}`)
})

async function shutdown(): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await store.close()
  process.exit(0)
}

process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
