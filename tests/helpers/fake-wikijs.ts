import { createServer, type IncomingMessage, type Server } from 'node:http'

export interface FakePage {
  id: string
  path: string
  locale: string
  title: string
  description: string
  content: string
  tags: string[]
  publishState: 'published' | 'draft' | 'scheduled'
  updatedAt: string
  isLocked?: boolean
  isEditLocked?: boolean
}

export interface RecordedRequest {
  method: string
  path: string
  query: string
}

export interface FakeWikiOptions {
  siteId: string
  permissions?: string[]
  version?: string
  pages: FakePage[]
  /** Page ids the search lists but a direct read answers 404 for. */
  notFoundOnGet?: string[]
  deleted?: Array<{
    versionId: string
    pageId: string
    path: string
    locale: string
    title: string
    deletedAt: string
  }>
}

export interface FakeServer {
  url: string
  requests: RecordedRequest[]
  close(): Promise<void>
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        reject(new Error('server did not bind a port'))
        return
      }
      resolve(`http://127.0.0.1:${address.port}`)
    })
  })
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  )
}

function send(response: import('node:http').ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload)
  })
  response.end(payload)
}

export async function startFakeWikijs(options: FakeWikiOptions): Promise<FakeServer> {
  const requests: RecordedRequest[] = []
  const pages = [...options.pages].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const version = options.version ?? '3.5.0'
  const permissions = options.permissions ?? ['read:pages', 'write:pages']

  const server = createServer(async (request: IncomingMessage, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    requests.push({
      method: request.method ?? 'GET',
      path: url.pathname,
      query: url.search
    })

    const siteId = options.siteId
    if (url.pathname === '/_api/bootstrap') {
      send(response, 200, {
        site: { id: siteId, hostname: 'wiki.test', title: 'Test Wiki', isEnabled: true },
        flags: {},
        user: { authenticated: true, name: 'Bridge', permissions },
        locales: [{ code: 'en', name: 'English' }]
      })
      return
    }
    if (url.pathname === '/_api/json') {
      send(response, 200, { openapi: '3.1.0', info: { title: 'Wiki.js API', version } })
      return
    }
    if (url.pathname === '/_api/documentation/json') {
      send(response, 404, { message: 'Not Found' })
      return
    }
    if (url.pathname === `/_api/sites/${siteId}`) {
      send(response, 200, { id: siteId, hostname: 'wiki.test', title: 'Test Wiki', isEnabled: true })
      return
    }
    if (url.pathname === `/_api/sites/${siteId}/pages/search`) {
      const limit = Number(url.searchParams.get('limit') ?? 10)
      const offset = Number(url.searchParams.get('offset') ?? 0)
      send(response, 200, {
        results: pages.slice(offset, offset + limit).map((page) => ({
          id: page.id,
          path: page.path,
          locale: page.locale,
          title: page.title,
          description: page.description,
          tags: page.tags,
          updatedAt: page.updatedAt
        })),
        totalHits: pages.length
      })
      return
    }
    if (url.pathname === `/_api/sites/${siteId}/pages/deleted`) {
      send(response, 200, options.deleted ?? [])
      return
    }
    if (url.pathname === `/_api/sites/${siteId}/tree`) {
      send(
        response,
        200,
        pages.map((page) => ({
          id: page.id,
          type: 'page',
          folderPath: page.path.split('/').slice(0, -1).join('/'),
          fileName: page.path.split('/').at(-1),
          title: page.title,
          tags: page.tags,
          updatedAt: page.updatedAt
        }))
      )
      return
    }

    const suggestionMatch = url.pathname.match(
      new RegExp(`^/_api/sites/${siteId}/pages/([^/]+)/suggestions/self$`)
    )
    if (suggestionMatch && request.method === 'PUT') {
      send(response, 200, {
        ok: true,
        submission: {
          id: '99999999-9999-4999-8999-999999999999',
          updatedAt: '2026-11-21T12:30:00.000Z'
        }
      })
      return
    }

    const pageMatch = url.pathname.match(
      new RegExp(`^/_api/sites/${siteId}/pages/([^/]+)$`)
    )
    if (pageMatch) {
      const page = pages.find((entry) => entry.id === pageMatch[1])
      const hidden = (options.notFoundOnGet ?? []).includes(pageMatch[1]!)
      if (!page || hidden) {
        send(response, 404, { statusCode: 404, error: 'Not Found', message: 'No such page' })
        return
      }
      const { content, ...rest } = page
      send(response, 200, {
        ...rest,
        ...(page.isLocked === true ? {} : { content }),
        isLocked: page.isLocked ?? false,
        isEditLocked: page.isEditLocked ?? false
      })
      return
    }

    const historyMatch = url.pathname.match(
      new RegExp(`^/_api/sites/${siteId}/pages/([^/]+)/history$`)
    )
    if (historyMatch) {
      send(response, 200, [])
      return
    }

    send(response, 404, { statusCode: 404, error: 'Not Found', message: 'Unhandled route' })
  })

  const url = await listen(server)
  return { url, requests, close: () => close(server) }
}
