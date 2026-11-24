import { createApiServer } from './server.js'

const port = Number(process.env.PORT ?? 3929)
const host = process.env.HOST ?? '127.0.0.1'

const server = createApiServer({
  version: '0.0.0',
  listNodes: () => []
})

server.listen(port, host, () => {
  console.log(`opendkg api listening on http://${host}:${port}`)
})
