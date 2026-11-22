import { afterEach, describe, expect, it, vi } from 'vitest'
import { WikiJsClient, WikiJsError } from '../../src/adapters/wikijs/client.js'
import { fixture, jsonResponse } from '../helpers/fixtures.js'

const siteId = '0f8fad5b-d9cb-469f-a165-70867728950e'
const pageId = '11111111-1111-4111-8111-111111111111'
const client = () =>
  new WikiJsClient({ baseUrl: 'https://wiki.example.org/', siteId, token: 'x'.repeat(40) })

interface Recorded {
  url: URL
  method: string
  headers: Headers
  body: unknown
}

function stub(handler: (request: Recorded) => Response): Recorded[] {
  const calls: Recorded[] = []
  vi.stubGlobal('fetch', async (input: URL | string, init: RequestInit = {}) => {
    const request: Recorded = {
      url: new URL(String(input)),
      method: init.method ?? 'GET',
      headers: new Headers(init.headers),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    }
    calls.push(request)
    return handler(request)
  })
  return calls
}

afterEach(() => vi.unstubAllGlobals())

describe('Wiki.js 3.5.0 contract', () => {
  it('reads bootstrap, site info and API version', async () => {
    const calls = stub((request) => {
      if (request.url.pathname === '/_api/bootstrap') return jsonResponse(fixture('wikijs-3.5.0', 'bootstrap.json'))
      if (request.url.pathname === `/_api/sites/${siteId}`) return jsonResponse(fixture('wikijs-3.5.0', 'site-info.json'))
      if (request.url.pathname === '/_api/json') return jsonResponse(fixture('wikijs-3.5.0', 'openapi.json'))
      return jsonResponse({ message: 'unexpected' }, 404)
    })

    const wiki = client()
    expect((await wiki.getBootstrap()).site.hostname).toBe('wiki.example.org')
    expect((await wiki.getSiteInfo()).id).toBe(siteId)
    expect(await wiki.getApiVersion()).toBe('3.5.0')
    expect(calls.some((call) => call.url.pathname === '/_api/json')).toBe(true)
    expect(calls.every((call) => call.method === 'GET')).toBe(true)
  })

  it('retries /_api/json without Authorization when Wiki.js 3.5.0 rejects a PAT with 403', async () => {
    const calls = stub((request) => {
      if (request.url.pathname === '/_api/json') {
        if (request.headers.get('authorization')) {
          return jsonResponse({ message: 'This endpoint cannot be used with a personal access token.' }, 403)
        }
        return jsonResponse(fixture('wikijs-3.5.0', 'openapi.json'))
      }
      return jsonResponse({ message: 'unexpected' }, 404)
    })

    expect(await client().getApiVersion()).toBe('3.5.0')
    expect(calls).toHaveLength(2)
    expect(calls[0]!.headers.get('authorization')).toBe(`Bearer ${'x'.repeat(40)}`)
    expect(calls[1]!.headers.get('authorization')).toBeNull()
  })

  it('reads a page with content and searches with updatedAt ordering', async () => {
    const calls = stub((request) => {
      if (request.url.pathname.endsWith('/pages/search')) {
        return jsonResponse(fixture('wikijs-3.5.0', 'page-search.json'))
      }
      if (request.url.pathname.endsWith(`/pages/${pageId}`)) {
        return jsonResponse(fixture('wikijs-3.5.0', 'page-get.json'))
      }
      return jsonResponse({ message: 'unexpected' }, 404)
    })

    const page = await client().getPageById(pageId)
    expect(page.content).toContain('# Onboarding')
    expect(calls[0]!.url.searchParams.get('withContent')).toBe('true')

    const results = await client().searchPages({ limit: 25, offset: 50 })
    expect(results).toHaveLength(1)
    const search = calls[1]!.url
    expect(search.searchParams.get('orderBy')).toBe('updatedAt')
    expect(search.searchParams.get('orderByDirection')).toBe('desc')
    expect(search.searchParams.get('limit')).toBe('25')
    expect(search.searchParams.get('offset')).toBe('50')
  })

  it('lists tree pages, history and deleted pages', async () => {
    const calls = stub((request) => {
      if (request.url.pathname.endsWith('/tree')) return jsonResponse(fixture('wikijs-3.5.0', 'page-tree.json'))
      if (request.url.pathname.endsWith('/history')) return jsonResponse(fixture('wikijs-3.5.0', 'page-history.json'))
      if (request.url.pathname.endsWith('/pages/deleted')) return jsonResponse(fixture('wikijs-3.5.0', 'page-deleted.json'))
      return jsonResponse({ message: 'unexpected' }, 404)
    })

    const wiki = client()
    expect(await wiki.listTreePages({ depth: 1 })).toHaveLength(1)
    expect(await wiki.getPageHistory(pageId)).toHaveLength(1)
    const deleted = await wiki.getDeletedPages('en')
    expect(deleted).toHaveLength(1)
    expect(deleted[0]).toMatchObject({
      pageId,
      versionId: '88888888-8888-4888-8888-888888888888',
      icon: '',
      editor: 'markdown'
    })
    expect(calls[0]!.url.searchParams.get('types')).toBe('page')
    expect(calls[2]!.url.searchParams.get('locale')).toBe('en')
  })

  it('uses PATCH for updates and the documented write routes for the rest', async () => {
    const calls = stub((request) => {
      if (request.method === 'PATCH') return jsonResponse(fixture('wikijs-3.5.0', 'page-patch-200.json'))
      if (request.method === 'POST' && request.url.pathname.endsWith('/pages')) {
        return jsonResponse(fixture('wikijs-3.5.0', 'page-create-200.json'))
      }
      if (request.method === 'POST' && request.url.pathname.endsWith('/restore')) {
        return jsonResponse(fixture('wikijs-3.5.0', 'page-patch-200.json'))
      }
      if (request.method === 'PUT' && request.url.pathname.endsWith('/suggestions/self')) {
        return jsonResponse(fixture('wikijs-3.5.0', 'suggestion-create.json'))
      }
      if (request.method === 'PUT' && request.url.pathname.endsWith('/path')) {
        return jsonResponse(fixture('wikijs-3.5.0', 'page-patch-200.json'))
      }
      return jsonResponse({ message: 'unexpected' }, 404)
    })

    const wiki = client()
    await wiki.updatePage(pageId, { content: '# New' })
    await wiki.createPage({
      path: 'docs/new',
      locale: 'en',
      title: 'New',
      content: '# New',
      editor: 'markdown'
    })
    await wiki.movePage(pageId, { path: 'docs/moved' })
    await wiki.restorePage(pageId, { versionId: '88888888-8888-4888-8888-888888888888' })
    const suggestion = await wiki.createSuggestion(pageId, { content: '# Edit' })

    expect(calls.map((call) => call.method)).toEqual(['PATCH', 'POST', 'PUT', 'POST', 'PUT'])
    expect(calls[0]!.url.pathname).toBe(`/_api/sites/${siteId}/pages/${pageId}`)
    expect(calls[1]!.url.pathname).toBe(`/_api/sites/${siteId}/pages`)
    expect(calls[2]!.url.pathname).toBe(`/_api/sites/${siteId}/pages/${pageId}/path`)
    expect(calls[3]!.url.pathname).toBe(`/_api/sites/${siteId}/pages/${pageId}/restore`)
    expect(calls[4]!.url.pathname).toBe(`/_api/sites/${siteId}/pages/${pageId}/suggestions/self`)
    expect(suggestion.submission.id).toBe('99999999-9999-4999-8999-999999999999')
    expect(calls[4]!.body).toEqual({ content: '# Edit' })
    expect(calls[0]!.body).toEqual({ content: '# New' })
  })

  it('maps 401, 403, 404, 409 and 423 to typed errors', async () => {
    for (const status of [401, 403, 404, 409]) {
      stub(() => jsonResponse({ message: `status ${status}` }, status))
      await expect(client().getPageById(pageId)).rejects.toMatchObject({
        name: 'WikiJsError',
        status
      })
    }

    stub(() => jsonResponse(fixture('wikijs-3.5.0', 'page-patch-423.json'), 423))
    const error = await client()
      .updatePage(pageId, { content: 'x' })
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(WikiJsError)
    expect(error).toMatchObject({
      code: 'PAGE_EDIT_LOCKED',
      wikiCode: 'pageEditLocked',
      status: 423,
      retryable: false
    })
  })

  it('rejects an unexpected response shape', async () => {
    stub(() => jsonResponse({ unexpected: true }))
    await expect(client().getSiteInfo()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  })

  it('rejects a bare search array instead of the 3.5.0 envelope', async () => {
    stub(() => jsonResponse([]))
    await expect(client().searchPages()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  })
})
