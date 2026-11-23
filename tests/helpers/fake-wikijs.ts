import { randomUUID } from 'node:crypto'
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
  /** Last writer; a human approval sets it to the reviewer. */
  editor?: string
  isLocked?: boolean
  isEditLocked?: boolean
}

export interface FakeSuggestion {
  id: string
  pageId: string
  content: string
  guestName?: string
  guestEmail?: string
  status: 'pending' | 'approved' | 'rejected'
  createdAt: string
  updatedAt: string
}

export interface RecordedRequest {
  method: string
  path: string
  query: string
  body?: unknown
}

export interface FakeWikiOptions {
  siteId: string
  permissions?: string[]
  authenticated?: boolean
  /** Return this status from `/_api/bootstrap` instead of a 200 body. */
  bootstrapStatus?: number
  version?: string
  pages: FakePage[]
  /** `GET .../suggestions/self` `canSubmit`; false simulates missing approval rules. */
  approvalRulesEnabled?: boolean
  /** Status returned by PUT suggestions/self, for ambiguous-write tests. */
  suggestionFailStatus?: number
  /** Persist the suggestion first, then return this failure status. */
  suggestionPersistThenFailStatus?: number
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
  pages: FakePage[]
  suggestions: Map<string, FakeSuggestion>
  /** Simulate a human approving in Wiki.js; the bridge never calls this. */
  approveSuggestion(submissionId: string, reviewerName: string): FakeSuggestion
  /** Simulate a human rejecting in Wiki.js; the bridge never calls this. */
  rejectSuggestion(submissionId: string): FakeSuggestion
  setAuthenticated(authenticated: boolean): void
  setBootstrapStatus(status: number | undefined): void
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

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
  }
  if (chunks.length === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function canWrite(permissions: readonly string[]): boolean {
  return (
    permissions.includes('pages') ||
    permissions.includes('write:pages') ||
    permissions.includes('pages:write')
  )
}

export async function startFakeWikijs(options: FakeWikiOptions): Promise<FakeServer> {
  const requests: RecordedRequest[] = []
  const pages = [...options.pages].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const suggestions = new Map<string, FakeSuggestion>()
  const version = options.version ?? '3.5.0'
  const permissions = options.permissions ?? ['read:pages', 'write:pages']
  let authenticated = options.authenticated ?? true
  let bootstrapStatus = options.bootstrapStatus
  let writeSequence = 0

  const nextUpdatedAt = (): string =>
    new Date(Date.parse('2026-11-21T12:00:00.000Z') + writeSequence++ * 1_000).toISOString()

  const server = createServer(async (request: IncomingMessage, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const method = request.method ?? 'GET'
    const body =
      method === 'POST' || method === 'PATCH' || method === 'PUT'
        ? await readJsonBody(request)
        : undefined
    requests.push({
      method,
      path: url.pathname,
      query: url.search,
      ...(body === undefined ? {} : { body })
    })

    const siteId = options.siteId
    if (url.pathname === '/_api/bootstrap') {
      if (bootstrapStatus !== undefined) {
        send(response, bootstrapStatus, { statusCode: bootstrapStatus, error: 'Unauthorized' })
        return
      }
      send(response, 200, {
        site: { id: siteId, hostname: 'wiki.test', title: 'Test Wiki', isEnabled: true },
        flags: {},
        user: {
          authenticated,
          name: authenticated ? 'Bridge' : 'Guest',
          permissions: authenticated ? permissions : ['read:pages']
        },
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
      const pathFilter = url.searchParams.get('path')
      const normalize = (p: string): string => `/${p.replace(/^\/+/, '').replace(/\/+$/, '')}`
      const filtered = pathFilter
        ? pages.filter((p) => {
            const np = normalize(p.path)
            const nf = normalize(pathFilter)
            return np === nf || np.startsWith(`${nf}/`)
          })
        : pages
      filtered.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      send(response, 200, {
        results: filtered.slice(offset, offset + limit).map((page) => ({
          id: page.id,
          path: page.path,
          locale: page.locale,
          title: page.title,
          description: page.description,
          tags: page.tags,
          updatedAt: page.updatedAt
        })),
        totalHits: filtered.length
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

    const submissionMatch = url.pathname.match(
      new RegExp(`^/_api/sites/${siteId}/approvals/submissions/([^/]+)$`)
    )
    if (submissionMatch && method === 'GET') {
      const suggestion = suggestions.get(submissionMatch[1]!)
      const page = suggestion === undefined
        ? undefined
        : pages.find((entry) => entry.id === suggestion.pageId)
      if (!suggestion || !page) {
        send(response, 404, { statusCode: 404, error: 'Not Found', message: 'No such submission' })
        return
      }
      send(response, 200, {
        id: suggestion.id,
        createdAt: suggestion.createdAt,
        updatedAt: suggestion.updatedAt,
        isStale: false,
        content: suggestion.content,
        pageContent: page.content,
        patch: '',
        page: { id: page.id, path: page.path, title: page.title, locale: page.locale },
        author: { id: null, name: 'Bridge', email: '', isGuest: false }
      })
      return
    }

    const suggestionMatch = url.pathname.match(
      new RegExp(`^/_api/sites/${siteId}/pages/([^/]+)/suggestions/self$`)
    )
    if (suggestionMatch) {
      const page = pages.find((entry) => entry.id === suggestionMatch[1])
      if (!permissions.includes('approvals')) {
        send(response, 403, { statusCode: 403, error: 'Forbidden', message: 'Insufficient scope' })
        return
      }
      if (!page) {
        send(response, 404, { statusCode: 404, error: 'Not Found', message: 'No such page' })
        return
      }
      const existing = [...suggestions.values()].find(
        (entry) => entry.pageId === page.id && entry.status === 'pending'
      )
      if (method === 'GET') {
        send(response, 200, {
          canSubmit: options.approvalRulesEnabled !== false,
          isGuest: false,
          submission:
            existing === undefined ? null : { id: existing.id, updatedAt: existing.updatedAt },
          ...(url.searchParams.get('withContent') === 'true' && existing !== undefined
            ? { content: existing.content }
            : {})
        })
        return
      }
      if (method === 'PUT') {
        if (options.suggestionPersistThenFailStatus !== undefined) {
          const timestamp = nextUpdatedAt()
          const suggestion: FakeSuggestion = {
            id: existing?.id ?? randomUUID(),
            pageId: page.id,
            content: typeof body?.content === 'string' ? body.content : '',
            status: 'pending',
            createdAt: existing?.createdAt ?? timestamp,
            updatedAt: timestamp
          }
          suggestions.set(suggestion.id, suggestion)
          send(response, options.suggestionPersistThenFailStatus, {
            statusCode: options.suggestionPersistThenFailStatus,
            error: 'simulated lost suggestion response',
            message: 'simulated lost suggestion response'
          })
          return
        }
        if (options.suggestionFailStatus !== undefined) {
          send(response, options.suggestionFailStatus, {
            statusCode: options.suggestionFailStatus,
            error: 'simulated suggestion failure',
            message: 'simulated suggestion failure'
          })
          return
        }
        if (page.isEditLocked === true) {
          send(response, 423, {
            statusCode: 423,
            error: 'Locked',
            code: 'pageEditLocked',
            message: 'This page is locked for edits'
          })
          return
        }
        const timestamp = nextUpdatedAt()
        const suggestion: FakeSuggestion = {
          id: existing?.id ?? randomUUID(),
          pageId: page.id,
          content: typeof body?.content === 'string' ? body.content : '',
          ...(typeof body?.guestName === 'string' ? { guestName: body.guestName } : {}),
          ...(typeof body?.guestEmail === 'string' ? { guestEmail: body.guestEmail } : {}),
          status: 'pending',
          createdAt: existing?.createdAt ?? timestamp,
          updatedAt: timestamp
        }
        suggestions.set(suggestion.id, suggestion)
        send(response, 200, {
          ok: true,
          submission: { id: suggestion.id, updatedAt: suggestion.updatedAt }
        })
        return
      }
    }

    // Create is collection-level and POST-only; an existing path is a 409.
    if (url.pathname === `/_api/sites/${siteId}/pages` && method === 'POST') {
      if (!canWrite(permissions)) {
        send(response, 403, { statusCode: 403, error: 'Forbidden', message: 'Insufficient scope' })
        return
      }
      const path = typeof body?.path === 'string' ? body.path : undefined
      const locale = typeof body?.locale === 'string' ? body.locale : undefined
      const editor = typeof body?.editor === 'string' ? body.editor : undefined
      const render = typeof body?.render === 'string' ? body.render : undefined
      if (!path || !locale || !editor || render === undefined) {
        send(response, 400, {
          statusCode: 400,
          error: 'Bad Request',
          message: 'path, locale, editor and render are required'
        })
        return
      }
      if (pages.some((page) => page.path === path && page.locale === locale)) {
        send(response, 409, {
          statusCode: 409,
          error: 'Conflict',
          message: 'A page with that path already exists'
        })
        return
      }
      const created: FakePage = {
        id: randomUUID(),
        path,
        locale,
        title: typeof body?.title === 'string' ? body.title : path,
        description: typeof body?.description === 'string' ? body.description : '',
        content: typeof body?.content === 'string' ? body.content : '',
        tags: Array.isArray(body?.tags) ? (body.tags as string[]) : [],
        publishState: body?.publishState === 'draft' ? 'draft' : 'published',
        updatedAt: nextUpdatedAt()
      }
      pages.push(created)
      send(response, 200, { ok: true, message: 'Page created', page: created })
      return
    }

    const pageMatch = url.pathname.match(new RegExp(`^/_api/sites/${siteId}/pages/([^/]+)$`))
    if (pageMatch) {
      const page = pages.find((entry) => entry.id === pageMatch[1])

      if (method === 'PATCH') {
        if (!canWrite(permissions)) {
          send(response, 403, { statusCode: 403, error: 'Forbidden', message: 'Insufficient scope' })
          return
        }
        if (!page) {
          send(response, 404, { statusCode: 404, error: 'Not Found', message: 'No such page' })
          return
        }
        if (page.isEditLocked === true) {
          send(response, 423, {
            statusCode: 423,
            error: 'Locked',
            code: 'pageEditLocked',
            message: 'This page is locked for edits'
          })
          return
        }
        if (typeof body?.content === 'string') page.content = body.content
        if (typeof body?.title === 'string') page.title = body.title
        if (typeof body?.description === 'string') page.description = body.description
        if (Array.isArray(body?.tags)) page.tags = body.tags as string[]
        if (
          body?.publishState === 'draft' ||
          body?.publishState === 'published' ||
          body?.publishState === 'scheduled'
        ) {
          page.publishState = body.publishState
        }
        page.updatedAt = nextUpdatedAt()
        send(response, 200, { ok: true, message: 'Page updated', page })
        return
      }

      if (method === 'DELETE') {
        if (!canWrite(permissions)) {
          send(response, 403, { statusCode: 403, error: 'Forbidden', message: 'Insufficient scope' })
          return
        }
        if (!page) {
          send(response, 404, { statusCode: 404, error: 'Not Found', message: 'No such page' })
          return
        }
        pages.splice(pages.indexOf(page), 1)
        send(response, 200, { ok: true, message: 'Page deleted' })
        return
      }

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
  return {
    url,
    requests,
    pages,
    suggestions,
    approveSuggestion(submissionId, reviewerName) {
      const suggestion = suggestions.get(submissionId)
      if (!suggestion) throw new Error(`no suggestion ${submissionId}`)
      if (suggestion.status !== 'pending') throw new Error(`suggestion ${submissionId} is not pending`)
      const page = pages.find((entry) => entry.id === suggestion.pageId)
      if (!page) throw new Error(`no page ${suggestion.pageId}`)
      page.content = suggestion.content
      page.updatedAt = nextUpdatedAt()
      page.editor = reviewerName
      suggestion.status = 'approved'
      suggestion.updatedAt = page.updatedAt
      return suggestion
    },
    rejectSuggestion(submissionId) {
      const suggestion = suggestions.get(submissionId)
      if (!suggestion) throw new Error(`no suggestion ${submissionId}`)
      if (suggestion.status !== 'pending') throw new Error(`suggestion ${submissionId} is not pending`)
      suggestion.status = 'rejected'
      suggestion.updatedAt = nextUpdatedAt()
      return suggestion
    },
    setAuthenticated(value) {
      authenticated = value
    },
    setBootstrapStatus(status) {
      bootstrapStatus = status
    },
    close: () => close(server)
  }
}
