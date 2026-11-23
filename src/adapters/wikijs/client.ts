import { z } from 'zod'

const siteInfoSchema = z
  .object({
    id: z.uuid(),
    hostname: z.string(),
    title: z.string().optional(),
    isEnabled: z.boolean().optional()
  })
  .passthrough()

export const wikiPageSchema = z
  .object({
    id: z.uuid(),
    path: z.string(),
    locale: z.string(),
    title: z.string(),
    description: z.string().nullable().optional(),
    content: z.string().optional(),
    contentType: z.string().optional(),
    editor: z.string().optional(),
    publishState: z.string().optional(),
    isEditLocked: z.boolean().optional(),
    isLocked: z.boolean().optional(),
    tags: z.array(z.string()).optional(),
    createdAt: z.iso.datetime().optional(),
    updatedAt: z.iso.datetime().optional()
  })
  .passthrough()

export const pageSearchResultSchema = z
  .object({
    id: z.uuid(),
    path: z.string(),
    locale: z.string(),
    title: z.string(),
    description: z.string().nullable().optional(),
    icon: z.string().nullable().optional(),
    tags: z.array(z.string()).optional(),
    createdAt: z.iso.datetime().optional(),
    updatedAt: z.iso.datetime().optional()
  })
  .passthrough()

/** Wiki.js 3.5.0 answers `{ results, totalHits }`, not a bare array. */
export const pageSearchResponseSchema = z
  .object({
    results: z.array(pageSearchResultSchema),
    totalHits: z.number().int().nonnegative()
  })
  .passthrough()

export const treePageSchema = z
  .object({
    id: z.uuid(),
    type: z.literal('page'),
    folderPath: z.string().optional(),
    fileName: z.string().optional(),
    title: z.string().optional(),
    tags: z.array(z.string()).optional(),
    updatedAt: z.iso.datetime().optional()
  })
  .passthrough()

export const pageHistoryEntrySchema = z
  .object({
    id: z.uuid(),
    action: z.string(),
    versionDate: z.iso.datetime(),
    path: z.string(),
    title: z.string(),
    author: z
      .object({ id: z.uuid().nullable().optional(), name: z.string() })
      .passthrough()
      .optional()
  })
  .passthrough()

export const bootstrapSchema = z
  .object({
    site: siteInfoSchema,
    flags: z.record(z.string(), z.boolean()).optional(),
    user: z
      .object({
        authenticated: z.boolean(),
        name: z.string().optional(),
        permissions: z.array(z.string()).optional()
      })
      .passthrough()
      .optional()
  })
  .passthrough()

export const deletedPageSchema = z
  .object({
    versionId: z.uuid(),
    pageId: z.uuid(),
    path: z.string(),
    locale: z.string(),
    title: z.string(),
    icon: z.string().optional(),
    editor: z.string().optional(),
    deletedAt: z.iso.datetime(),
    deletedBy: z
      .object({ id: z.uuid().nullable().optional(), name: z.string() })
      .passthrough()
      .optional()
  })
  .passthrough()

export const pageWriteResultSchema = z
  .object({
    ok: z.boolean(),
    message: z.string().optional(),
    page: wikiPageSchema.optional()
  })
  .passthrough()

export const suggestionResultSchema = z
  .object({
    ok: z.boolean(),
    submission: z.object({ id: z.uuid(), updatedAt: z.iso.datetime() }).passthrough()
  })
  .passthrough()

/** `GET .../suggestions/self`: whether this caller may suggest, and their open one. */
export const ownSuggestionSchema = z
  .object({
    canSubmit: z.boolean(),
    isGuest: z.boolean().optional(),
    submission: z
      .object({ id: z.uuid(), updatedAt: z.iso.datetime() })
      .passthrough()
      .nullable()
      .optional(),
    content: z.string().optional()
  })
  .passthrough()

/** `GET .../approvals/submissions/:id`: the reviewer's view; the bridge only reads. */
export const submissionDetailSchema = z
  .object({
    id: z.uuid(),
    createdAt: z.iso.datetime().optional(),
    updatedAt: z.iso.datetime().optional(),
    isStale: z.boolean().optional(),
    content: z.string().optional(),
    pageContent: z.string().optional(),
    patch: z.string().optional(),
    page: z
      .object({ id: z.uuid(), path: z.string(), title: z.string(), locale: z.string() })
      .passthrough()
      .optional(),
    author: z
      .object({
        id: z.uuid().nullable().optional(),
        name: z.string(),
        email: z.string().optional(),
        isGuest: z.boolean().optional()
      })
      .passthrough()
      .optional()
  })
  .passthrough()

const apiVersionSchema = z
  .object({ info: z.object({ version: z.string() }).passthrough() })
  .passthrough()

export type WikiPage = z.infer<typeof wikiPageSchema>
export type PageSearchResult = z.infer<typeof pageSearchResultSchema>
export type TreePage = z.infer<typeof treePageSchema>
export type PageHistoryEntry = z.infer<typeof pageHistoryEntrySchema>
export type DeletedPage = z.infer<typeof deletedPageSchema>
export type OwnSuggestion = z.infer<typeof ownSuggestionSchema>
export type SubmissionDetail = z.infer<typeof submissionDetailSchema>
export type Bootstrap = z.infer<typeof bootstrapSchema>
export type SiteInfo = z.infer<typeof siteInfoSchema>

export type WikiJsErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'PAGE_EDIT_LOCKED'
  | 'HTTP_ERROR'
  | 'INVALID_RESPONSE'
  | 'NETWORK_ERROR'

export class WikiJsError extends Error {
  readonly status: number
  readonly code: WikiJsErrorCode
  readonly wikiCode: string | undefined
  readonly retryable: boolean

  constructor(args: {
    message: string
    status: number
    code: WikiJsErrorCode
    wikiCode?: string
    retryable?: boolean
  }) {
    super(args.message)
    this.name = 'WikiJsError'
    this.status = args.status
    this.code = args.code
    this.wikiCode = args.wikiCode
    this.retryable = args.retryable ?? false
  }
}

export interface WikiJsClientOptions {
  baseUrl: string
  siteId: string
  token: string
  timeoutMs?: number
}

export interface SearchPagesOptions {
  query?: string
  path?: string
  locales?: string
  limit?: number
  offset?: number
  orderBy?: 'relevancy' | 'id' | 'path' | 'title' | 'createdAt' | 'updatedAt'
  orderByDirection?: 'asc' | 'desc'
}

export interface ListTreePagesOptions {
  locale?: string
  parentPath?: string
  limit?: number
  offset?: number
  depth?: number
}

export interface CreatePageInput {
  path: string
  locale: string
  title: string
  content: string
  editor: string
  description?: string
  publishState?: 'draft' | 'published' | 'scheduled'
  tags?: string[]
  /** Sanitized HTML; Wiki.js 3.5.0 stores an empty body when a create omits it. */
  render?: string
}

export interface UpdatePageInput {
  content?: string
  title?: string
  description?: string
  tags?: string[]
  publishState?: 'draft' | 'published' | 'scheduled'
  render?: string
}

export interface MovePageInput {
  path: string
  locale?: string
  title?: string
  updateLinks?: boolean
}

export interface RestorePageInput {
  versionId: string
  render?: string
  path?: string
  locale?: string
  title?: string
}

export interface SuggestionInput {
  content: string
  guestName?: string
  guestEmail?: string
}

const defaultTimeoutMs = 15_000

export class WikiJsClient {
  readonly #baseUrl: string
  readonly #siteId: string
  readonly #token: string
  readonly #timeoutMs: number

  constructor(options: WikiJsClientOptions) {
    this.#baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.#siteId = options.siteId
    this.#token = options.token
    this.#timeoutMs = options.timeoutMs ?? defaultTimeoutMs
  }

  async getBootstrap(): Promise<Bootstrap> {
    return this.#get('/bootstrap', bootstrapSchema)
  }

  async getSiteInfo(): Promise<SiteInfo> {
    return this.#get(`/sites/${this.#siteId}`, siteInfoSchema)
  }

  /** `info.version` from the OpenAPI document at `/_api/json`. */
  async getApiVersion(): Promise<string> {
    try {
      const document = await this.#get('/json', apiVersionSchema)
      return document.info.version
    } catch (error) {
      // Wiki.js 3.5.0 rejects PATs on `/_api/json` (`publicAccess` is unset), while
      // allowing unauthenticated reads of the OpenAPI document.
      if (error instanceof WikiJsError && error.status === 403) {
        const document = await this.#request(
          new URL(`${this.#baseUrl}/_api/json`),
          { method: 'GET' },
          apiVersionSchema,
          false
        )
        return document.info.version
      }
      throw error
    }
  }

  async getPageById(pageId: string, options: { locale?: string } = {}): Promise<WikiPage> {
    // A password-locked page answers without `content` but with `isLocked: true`; the
    // caller must evaluate the privacy flags before requiring a body.
    return this.#get(`/sites/${this.#siteId}/pages/${pageId}`, wikiPageSchema, {
      withContent: 'true',
      ...options
    })
  }

  async searchPages(options: SearchPagesOptions = {}): Promise<PageSearchResult[]> {
    const response = await this.#get(
      `/sites/${this.#siteId}/pages/search`,
      pageSearchResponseSchema,
      {
        orderBy: options.orderBy ?? 'updatedAt',
        orderByDirection: options.orderByDirection ?? 'desc',
        ...options
      }
    )
    return response.results
  }

  async listTreePages(options: ListTreePagesOptions = {}): Promise<TreePage[]> {
    return this.#get(`/sites/${this.#siteId}/tree`, z.array(treePageSchema), {
      types: 'page',
      ...options
    })
  }

  async getPageHistory(pageId: string): Promise<PageHistoryEntry[]> {
    return this.#get(
      `/sites/${this.#siteId}/pages/${pageId}/history`,
      z.array(pageHistoryEntrySchema)
    )
  }

  async getDeletedPages(locale: string): Promise<DeletedPage[]> {
    return this.#get(`/sites/${this.#siteId}/pages/deleted`, z.array(deletedPageSchema), {
      locale
    })
  }

  async createPage(input: CreatePageInput): Promise<z.infer<typeof pageWriteResultSchema>> {
    return this.#send(
      'POST',
      `/sites/${this.#siteId}/pages`,
      pageWriteResultSchema,
      compact(input)
    )
  }

  async updatePage(
    pageId: string,
    input: UpdatePageInput
  ): Promise<z.infer<typeof pageWriteResultSchema>> {
    return this.#send(
      'PATCH',
      `/sites/${this.#siteId}/pages/${pageId}`,
      pageWriteResultSchema,
      compact(input)
    )
  }

  async movePage(
    pageId: string,
    input: MovePageInput
  ): Promise<z.infer<typeof pageWriteResultSchema>> {
    return this.#send(
      'PUT',
      `/sites/${this.#siteId}/pages/${pageId}/path`,
      pageWriteResultSchema,
      compact(input)
    )
  }

  /** 3.5.0 `DELETE /_api/sites/:siteId/pages/:id`; a tombstone needs no body. */
  async deletePage(pageId: string): Promise<z.infer<typeof pageWriteResultSchema>> {
    const url = new URL(`${this.#baseUrl}/_api/sites/${this.#siteId}/pages/${pageId}`)
    return this.#request(url, { method: 'DELETE' }, pageWriteResultSchema)
  }

  async restorePage(
    pageId: string,
    input: RestorePageInput
  ): Promise<z.infer<typeof pageWriteResultSchema>> {
    return this.#send(
      'POST',
      `/sites/${this.#siteId}/pages/${pageId}/restore`,
      pageWriteResultSchema,
      compact(input)
    )
  }

  /** Read-only: the caller's own open suggestion. Never approves or rejects. */
  async getOwnSuggestion(
    pageId: string,
    options: { withContent?: boolean } = {}
  ): Promise<OwnSuggestion> {
    return this.#get(
      `/sites/${this.#siteId}/pages/${pageId}/suggestions/self`,
      ownSuggestionSchema,
      options.withContent === undefined ? {} : { withContent: options.withContent }
    )
  }

  /** Read-only submission status; the bridge never calls approve or reject. */
  async getSubmission(submissionId: string): Promise<SubmissionDetail> {
    return this.#get(
      `/sites/${this.#siteId}/approvals/submissions/${submissionId}`,
      submissionDetailSchema
    )
  }

  async createSuggestion(
    pageId: string,
    input: SuggestionInput
  ): Promise<z.infer<typeof suggestionResultSchema>> {
    return this.#send(
      'PUT',
      `/sites/${this.#siteId}/pages/${pageId}/suggestions/self`,
      suggestionResultSchema,
      compact(input)
    )
  }

  async #get<T extends z.ZodType>(
    path: string,
    schema: T,
    query: Record<string, string | number | boolean | undefined> = {}
  ): Promise<z.infer<T>> {
    const url = new URL(`${this.#baseUrl}/_api${path}`)
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value))
    }
    return this.#request(url, { method: 'GET' }, schema)
  }

  async #send<T extends z.ZodType>(
    method: 'POST' | 'PATCH' | 'PUT',
    path: string,
    schema: T,
    body: unknown
  ): Promise<z.infer<T>> {
    const url = new URL(`${this.#baseUrl}/_api${path}`)
    return this.#request(
      url,
      {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      },
      schema
    )
  }

  async #request<T extends z.ZodType>(
    url: URL,
    init: RequestInit,
    schema: T,
    includeAuth = true
  ): Promise<z.infer<T>> {
    let response: Response
    try {
      response = await fetch(url, {
        ...init,
        headers: {
          Accept: 'application/json',
          ...(includeAuth ? { Authorization: `Bearer ${this.#token}` } : {}),
          ...(init.headers as Record<string, string> | undefined)
        },
        signal: AbortSignal.timeout(this.#timeoutMs)
      })
    } catch (error) {
      throw new WikiJsError({
        message: `Wiki.js request failed: ${(error as Error).message}`,
        status: 0,
        code: 'NETWORK_ERROR',
        retryable: true
      })
    }

    const text = await response.text()
    const parsedBody = parseJson(text)

    if (!response.ok) {
      const body = parsedBody as Record<string, unknown> | undefined
      const wikiCode = typeof body?.code === 'string' ? body.code : undefined
      throw new WikiJsError({
        message: typeof body?.message === 'string' ? body.message : `Wiki.js answered ${response.status}`,
        status: response.status,
        code: errorCodeForStatus(response.status),
        ...(wikiCode ? { wikiCode } : {}),
        retryable: response.status === 429 || response.status >= 500
      })
    }

    const result = schema.safeParse(parsedBody)
    if (!result.success) {
      throw new WikiJsError({
        message: `Unexpected Wiki.js response: ${result.error.issues
          .map((issue) => issue.path.join('.'))
          .join(', ')}`,
        status: response.status,
        code: 'INVALID_RESPONSE'
      })
    }
    return result.data
  }
}

function compact<T extends object>(input: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined))
}

function parseJson(text: string): unknown {
  if (text === '') return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function errorCodeForStatus(status: number): WikiJsErrorCode {
  switch (status) {
    case 401:
      return 'UNAUTHORIZED'
    case 403:
      return 'FORBIDDEN'
    case 404:
      return 'NOT_FOUND'
    case 409:
      return 'CONFLICT'
    case 423:
      return 'PAGE_EDIT_LOCKED'
    default:
      return 'HTTP_ERROR'
  }
}
