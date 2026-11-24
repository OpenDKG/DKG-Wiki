import { z } from 'zod'

export const DKG_MIN_VERSION = '10.0.23'
export const DKG_RECOMMENDED_VERSION = '10.1.2'

export class DkgError extends Error {
  readonly status: number
  readonly code: string
  readonly retryable: boolean
  /** 503 share recovery metadata (`PROMOTE_RETRYABLE_FAILURE`). */
  readonly recoveryJobId: string | undefined
  readonly recoveryStatusUrl: string | undefined
  readonly partial: boolean | undefined
  readonly failedPhase: string | undefined
  /** `false` when a share response did not confirm the SWM layer. */
  readonly swmShared: boolean | undefined
  /** 400 `OVERSIZED_RDF_LITERAL` metadata. */
  readonly limitBytes: number | undefined
  readonly actualBytes: number | undefined

  constructor(args: {
    message: string
    status: number
    code: string
    retryable?: boolean
    recoveryJobId?: string
    recoveryStatusUrl?: string
    partial?: boolean
    failedPhase?: string
    swmShared?: boolean
    limitBytes?: number
    actualBytes?: number
  }) {
    super(args.message)
    this.name = 'DkgError'
    this.status = args.status
    this.code = args.code
    this.retryable = args.retryable ?? false
    this.recoveryJobId = args.recoveryJobId
    this.recoveryStatusUrl = args.recoveryStatusUrl
    this.partial = args.partial
    this.failedPhase = args.failedPhase
    this.swmShared = args.swmShared
    this.limitBytes = args.limitBytes
    this.actualBytes = args.actualBytes
  }
}

const recordSchema = z.record(z.string(), z.unknown())
const XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string'

function escapeWritableLiteral(value: string): string {
  return value.replace(/[\\"\n\r\t\u0000-\u001f\u007f]/g, (char) => {
    switch (char) {
      case '\\':
        return '\\\\'
      case '"':
        return '\\"'
      case '\n':
        return '\\n'
      case '\r':
        return '\\r'
      case '\t':
        return '\\t'
      default:
        return `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`
    }
  })
}

function serializeWritableTerm(term: DkgQuad['object']): string {
  if (typeof term === 'string') return term
  const quoted = `"${escapeWritableLiteral(term.value)}"`
  if (term.language) {
    if (!/^[A-Za-z0-9-]+$/.test(term.language)) {
      throw new Error(`Invalid RDF language tag: ${term.language}`)
    }
    return `${quoted}@${term.language}`
  }
  if (term.datatype && term.datatype !== XSD_STRING) {
    if (/[<>\s\u0000-\u001f\u007f]/.test(term.datatype)) {
      throw new Error(`Invalid RDF datatype IRI: ${term.datatype}`)
    }
    return `${quoted}^^<${term.datatype}>`
  }
  return quoted
}

function serializeWritableQuads(
  quads: DkgQuad[] | undefined
): Array<{ subject: string; predicate: string; object: string }> | undefined {
  if (quads === undefined) return undefined
  return quads.map((quad) => ({
    subject: quad.subject,
    predicate: quad.predicate,
    object: serializeWritableTerm(quad.object)
  }))
}

const dkgQuadObjectSchema = z.union([
  z.string(),
  z
    .object({
      value: z.string(),
      datatype: z.string().optional(),
      language: z.string().optional()
    })
    .passthrough()
])
const dkgQuadSchema = z
  .object({
    subject: z.string().min(1),
    predicate: z.string().min(1),
    object: dkgQuadObjectSchema
  })
  .passthrough()

/** `POST /api/knowledge-assets` and `GET /api/knowledge-assets/:name`. */
const kaStateSchema = z
  .object({
    name: z.string().min(1),
    contextGraphId: z.string().optional(),
    state: z.string().min(1).optional(),
    status: z.string().min(1).optional(),
    wmDraft: z.string().optional(),
    timestamps: z.record(z.string(), z.string()).optional(),
    operationIds: z.array(z.string()).optional(),
    rootEntities: z.array(z.unknown()).optional(),
    kcUalRefs: z.array(z.unknown()).optional(),
    /** Echoed by the fake and by owner-conflict lookups; not required from upstream. */
    revisionId: z.string().optional()
  })
  .passthrough()
  .refine((entry) => entry.state !== undefined || entry.status !== undefined, {
    message: 'Expected state or status in KA response'
  })
  .transform((entry) => ({
    ...entry,
    state: entry.state ?? entry.status!
  }))

const kaLayerSchema = z
  .object({
    name: z.string().min(1),
    contextGraphId: z.string().optional(),
    state: z.string().min(1).optional(),
    status: z.string().min(1).optional(),
    layer: z.enum(['wm', 'swm', 'vm']).optional(),
    /** The node may answer a quad array, N-Quads text, or a JSON-LD node array. */
    quads: z
      .union([
        z.string(),
        z.array(dkgQuadSchema),
        z.array(z.record(z.string(), z.unknown()))
      ])
      .optional()
  })
  .passthrough()
  .transform((entry) => ({
    ...entry,
    state: entry.state ?? entry.status ?? 'unknown'
  }))

/** `POST .../wm/finalize` (`10.0.27` may send numeric or string versions). */
const finalizeSchema = z
  .object({
    assertionUri: z.string().min(1),
    merkleRoot: z.string().min(1),
    authorAddress: z.string().min(1),
    schemeVersion: z.union([z.number(), z.string()]),
    chainId: z.string(),
    kav10Address: z.string(),
    eip712Digest: z.string(),
    kaUal: z.string(),
    assertionVersion: z.union([z.number(), z.string()])
  })
  .passthrough()

/** `POST .../swm/share` success: `201 swm-shared` or `207 wm-sealed` on 10.0.27. */
const shareResultSchema = z
  .object({
    state: z.string().optional(),
    status: z.string().optional(),
    ok: z.boolean().optional(),
    contextGraphId: z.string().optional(),
    kaName: z.string().optional(),
    jobId: z.string().optional(),
    localOnly: z.boolean().optional(),
    /** Only `true` confirms the SWM layer; anything else is a partial share. */
    swmShared: z.boolean().optional(),
    error: z.string().optional(),
    partial: z.boolean().optional(),
    failedPhase: z.string().optional(),
    retryable: z.boolean().optional(),
    recoveryJobId: z.string().optional(),
    recoveryStatusUrl: z.string().optional()
  })
  .passthrough()

/** `GET .../swm/share-jobs/:jobId`. */
const shareJobSchema = z
  .object({
    jobId: z.string().min(1),
    state: z.string().min(1),
    contextGraphId: z.string().optional(),
    kaName: z.string().optional(),
    failure: z.unknown().optional(),
    progress: z.unknown().optional()
  })
  .passthrough()
const statusSchema = z.object({ version: z.string().min(1) }).passthrough()
const identitySchema = z
  .object({
    agentAddress: z.string().min(1),
    agentDid: z.string().optional(),
    name: z.string().optional(),
    peerId: z.string().optional()
  })
  .passthrough()
const listSchema = z.object({ contextGraphs: z.array(recordSchema) }).passthrough()

const subGraphItemSchema = z
  .object({
    name: z.string().min(1),
    uri: z.string().optional(),
    description: z.string().optional(),
    createdBy: z.string().optional(),
    createdAt: z.string().optional(),
    entityCount: z.number().int().nonnegative().optional(),
    tripleCount: z.number().int().nonnegative().optional()
  })
  .passthrough()

const subGraphListSchema = z
  .object({
    contextGraphId: z.string().min(1).optional(),
    subGraphs: z.array(subGraphItemSchema)
  })
  .passthrough()

const subGraphCreateSchema = z
  .object({
    created: z.string().min(1),
    contextGraphId: z.string().min(1)
  })
  .passthrough()

/** `POST /api/chat` (confirmed): body-free coordination text, capped at 256 KiB. */
const chatSendSchema = z
  .object({
    ok: z.boolean().optional(),
    messageId: z.string().optional(),
    id: z.string().optional()
  })
  .passthrough()

const chatMessageSchema = z
  .object({
    id: z.string().min(1),
    /** Sender identity: `from`/`peer` on the node's inbox rows, `peerId` on 10.0.27. */
    peerId: z.string().min(1).optional(),
    from: z.string().min(1).optional(),
    peer: z.string().min(1).optional(),
    direction: z.string().optional(),
    ts: z.number().nonnegative(),
    text: z.string()
  })
  .passthrough()

/** `GET /api/messages` — the shape recorded in `messages.json`. */
const messagesSchema = z.object({ messages: z.array(chatMessageSchema) }).passthrough()

const agentsSchema = z.object({ agents: z.array(recordSchema) }).passthrough()

export type DkgChatMessage = z.infer<typeof chatMessageSchema>
export type DkgChatSendResult = z.infer<typeof chatSendSchema>
export type DkgAgentEntry = Record<string, unknown>

/** The agent identity that sent an inbox row, across node versions. */
export function chatSender(message: DkgChatMessage): string | undefined {
  return message.from ?? message.peer ?? message.peerId
}

/** `SMALL_BODY_BYTES` on 10.0.27; a larger request answers 413. */
export const DKG_CHAT_BODY_LIMIT_BYTES = 256 * 1024

export type DkgStatus = z.infer<typeof statusSchema>
export type DkgAgentIdentity = z.infer<typeof identitySchema>
export type DkgKaState = z.infer<typeof kaStateSchema>
export type DkgKaLayer = z.infer<typeof kaLayerSchema>
export type DkgFinalizeResult = z.infer<typeof finalizeSchema>
export type DkgShareResult = z.infer<typeof shareResultSchema>
export type DkgShareJob = z.infer<typeof shareJobSchema>

export interface DkgContextGraph {
  id: string
  name: string
  subscribed: boolean | undefined
  callerInvolved: boolean | undefined
  joinState: string | undefined
  raw: Record<string, unknown>
}

export interface DkgSubGraph {
  name: string
  uri: string | undefined
  description: string | undefined
  createdBy: string | undefined
  createdAt: string | undefined
  entityCount: number | undefined
  tripleCount: number | undefined
  raw: Record<string, unknown>
}

export interface DkgSubGraphCreateResult {
  created: string
  contextGraphId: string
}

export interface DkgQuad {
  subject: string
  predicate: string
  object: string | { value: string; datatype?: string; language?: string }
}

export interface DkgQueryInput {
  sparql: string
  contextGraphId: string
  view?: 'working-memory' | 'shared-working-memory' | 'verifiable-memory'
  semantics?: 'per-asset' | 'merged'
  agentAddress?: string
  graphSuffix?: string
  subGraphName?: string
  assertionName?: string
  includeSharedMemory?: boolean
}

export interface DkgClientOptions {
  baseUrl: string
  token: string
  timeoutMs?: number
}

export interface DkgEvent {
  event: string
  id: string | undefined
  data: unknown
}

/** Numeric dotted comparison; a prerelease sorts below its release. */
export function compareVersions(left: string, right: string): number {
  const parse = (raw: string): { parts: number[]; prerelease: boolean } => {
    const [core = '', ...rest] = raw.replace(/^v/, '').split('-')
    const parts = core.split('.').map((part) => Number.parseInt(part, 10) || 0)
    return { parts, prerelease: rest.length > 0 }
  }
  const a = parse(left)
  const b = parse(right)
  const length = Math.max(a.parts.length, b.parts.length)
  for (let index = 0; index < length; index += 1) {
    const delta = (a.parts[index] ?? 0) - (b.parts[index] ?? 0)
    if (delta !== 0) return delta > 0 ? 1 : -1
  }
  if (a.prerelease === b.prerelease) return 0
  return a.prerelease ? -1 : 1
}

export function checkDkgVersion(version: string): {
  ok: boolean
  version: string
  warning: string | undefined
} {
  if (compareVersions(version, DKG_MIN_VERSION) < 0) {
    return {
      ok: false,
      version,
      warning: `DKG ${version} is below the required ${DKG_MIN_VERSION}`
    }
  }
  if (compareVersions(version, DKG_RECOMMENDED_VERSION) < 0) {
    return {
      ok: true,
      version,
      warning: `DKG ${version} is supported; recovery-binding fixes land in ${DKG_RECOMMENDED_VERSION}`
    }
  }
  return { ok: true, version, warning: undefined }
}

export class DkgClient {
  readonly #baseUrl: string
  readonly #token: string
  readonly #timeoutMs: number

  constructor(options: DkgClientOptions) {
    this.#baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.#token = options.token
    this.#timeoutMs = options.timeoutMs ?? 20_000
  }

  async getStatus(): Promise<DkgStatus> {
    return this.#request('GET', '/api/status', statusSchema)
  }

  async getAgentIdentity(): Promise<DkgAgentIdentity> {
    return this.#request('GET', '/api/agent/identity', identitySchema)
  }

  async listContextGraphs(): Promise<DkgContextGraph[]> {
    const body = await this.#request('GET', '/api/context-graph/list', listSchema)
    return body.contextGraphs.map((raw) => {
      const id =
        typeof raw.id === 'string'
          ? raw.id
          : typeof raw.contextGraphId === 'string'
            ? raw.contextGraphId
            : undefined
      if (!id) {
        throw new DkgError({
          message: 'Context graph entry has no id',
          status: 200,
          code: 'INVALID_RESPONSE'
        })
      }
      return {
        id,
        name: typeof raw.name === 'string' ? raw.name : id,
        subscribed: typeof raw.subscribed === 'boolean' ? raw.subscribed : undefined,
        callerInvolved:
          typeof raw.callerInvolved === 'boolean' ? raw.callerInvolved : undefined,
        joinState: typeof raw.joinState === 'string' ? raw.joinState : undefined,
        raw
      }
    })
  }

  async createContextGraph(input: {
    name: string
    id?: string
    description?: string
  }): Promise<Record<string, unknown>> {
    return this.#request('POST', '/api/context-graph/create', recordSchema, compact(input))
  }

  async inviteContextGraph(input: {
    contextGraphId: string
    peerId: string
  }): Promise<Record<string, unknown>> {
    return this.#request('POST', '/api/context-graph/invite', recordSchema, compact(input))
  }

  async signJoin(contextGraphId: string): Promise<Record<string, unknown>> {
    return this.#request(
      'POST',
      `/api/context-graph/${encodeURIComponent(contextGraphId)}/sign-join`,
      recordSchema,
      {}
    )
  }

  async requestJoin(
    contextGraphId: string,
    input: { delegation: unknown; curatorPeerId?: string; agentName?: string; reRequest?: boolean }
  ): Promise<Record<string, unknown>> {
    return this.#request(
      'POST',
      `/api/context-graph/${encodeURIComponent(contextGraphId)}/request-join`,
      recordSchema,
      compact(input)
    )
  }

  async approveJoin(
    contextGraphId: string,
    agentAddress: string
  ): Promise<Record<string, unknown>> {
    return this.#request(
      'POST',
      `/api/context-graph/${encodeURIComponent(contextGraphId)}/approve-join`,
      recordSchema,
      { agentAddress }
    )
  }

  async rejectJoin(
    contextGraphId: string,
    agentAddress: string
  ): Promise<Record<string, unknown>> {
    return this.#request(
      'POST',
      `/api/context-graph/${encodeURIComponent(contextGraphId)}/reject-join`,
      recordSchema,
      { agentAddress }
    )
  }

  async subscribeContextGraph(contextGraphId: string): Promise<Record<string, unknown>> {
    return this.#request('POST', '/api/context-graph/subscribe', recordSchema, {
      contextGraphId
    })
  }

  async listSubGraphs(contextGraphId: string): Promise<DkgSubGraph[]> {
    const body = await this.#request('GET', '/api/sub-graph/list', subGraphListSchema, undefined, {
      contextGraphId
    })
    return body.subGraphs.map((raw) => ({
      name: raw.name,
      uri: raw.uri,
      description: raw.description,
      createdBy: raw.createdBy,
      createdAt: raw.createdAt,
      entityCount: raw.entityCount,
      tripleCount: raw.tripleCount,
      raw
    }))
  }

  async createSubGraph(
    contextGraphId: string,
    subGraphName: string
  ): Promise<DkgSubGraphCreateResult> {
    const body = await this.#request('POST', '/api/sub-graph/create', subGraphCreateSchema, {
      contextGraphId,
      subGraphName
    })
    return {
      created: body.created,
      contextGraphId: body.contextGraphId
    }
  }

  async listParticipants(contextGraphId: string): Promise<{
    contextGraphId: string
    allowedAgents: string[]
    raw: Record<string, unknown>
  }> {
    const raw = await this.#request(
      'GET',
      `/api/context-graph/${encodeURIComponent(contextGraphId)}/participants`,
      recordSchema
    )
    const agents = Array.isArray(raw.allowedAgents) ? raw.allowedAgents : []
    return {
      contextGraphId,
      allowedAgents: agents.flatMap((entry) => {
        if (typeof entry === 'string') return [entry]
        if (entry && typeof entry === 'object') {
          const address = (entry as Record<string, unknown>).agentAddress ?? (entry as Record<string, unknown>).address
          return typeof address === 'string' ? [address] : []
        }
        return []
      }),
      raw
    }
  }

  async createKnowledgeAsset(input: {
    contextGraphId: string
    name: string
    subGraphName?: string
    quads?: DkgQuad[]
    finalize?: boolean
    alsoShareSwm?: boolean
  }): Promise<DkgKaState> {
    return this.#request(
      'POST',
      '/api/knowledge-assets',
      kaStateSchema,
      compact({ ...input, quads: serializeWritableQuads(input.quads) })
    )
  }

  async getKnowledgeAsset(name: string, contextGraphId: string): Promise<DkgKaState> {
    return this.#request(
      'GET',
      `/api/knowledge-assets/${encodeURIComponent(name)}`,
      kaStateSchema,
      undefined,
      { contextGraphId }
    )
  }

  async getKnowledgeAssetLayer(
    name: string,
    layer: 'wm' | 'swm' | 'vm',
    contextGraphId: string
  ): Promise<DkgKaLayer> {
    return this.#request(
      'GET',
      `/api/knowledge-assets/${encodeURIComponent(name)}/${layer}`,
      kaLayerSchema,
      undefined,
      { contextGraphId }
    )
  }

  async writeWm(
    name: string,
    input: { contextGraphId: string; quads: DkgQuad[]; subGraphName?: string }
  ): Promise<Record<string, unknown>> {
    return this.#request(
      'POST',
      `/api/knowledge-assets/${encodeURIComponent(name)}/wm/write`,
      recordSchema,
      compact({ ...input, quads: serializeWritableQuads(input.quads) })
    )
  }

  async finalizeWm(
    name: string,
    input: { contextGraphId: string; subGraphName?: string }
  ): Promise<DkgFinalizeResult> {
    return this.#request(
      'POST',
      `/api/knowledge-assets/${encodeURIComponent(name)}/wm/finalize`,
      finalizeSchema,
      compact(input)
    )
  }

  async pullFromWm(
    name: string,
    input: {
      contextGraphId: string
      layer: 'swm' | 'vm'
      onConflict?: 'reject' | 'replace'
      subGraphName?: string
    }
  ): Promise<Record<string, unknown>> {
    return this.#request(
      'POST',
      `/api/knowledge-assets/${encodeURIComponent(name)}/wm/pull-from`,
      recordSchema,
      compact(input)
    )
  }

  async discardWm(
    name: string,
    input: { contextGraphId: string; subGraphName?: string }
  ): Promise<Record<string, unknown>> {
    return this.#request(
      'POST',
      `/api/knowledge-assets/${encodeURIComponent(name)}/wm/discard`,
      recordSchema,
      compact(input)
    )
  }

  async shareSwm(
    name: string,
    input: { contextGraphId: string; subGraphName?: string }
  ): Promise<DkgShareResult> {
    const result = await this.#request(
      'POST',
      `/api/knowledge-assets/${encodeURIComponent(name)}/swm/share`,
      shareResultSchema,
      compact(input)
    )
    // Only an explicit `swmShared: true` proves the SWM layer; never infer it from `ok`/`state`.
    if (result.swmShared !== true) {
      throw new DkgError({
        message: result.error ?? `SWM share of ${name} was not confirmed`,
        status: 207,
        code: result.partial === true ? 'SWM_SHARE_PARTIAL' : 'SWM_NOT_SHARED',
        retryable: result.retryable === true || result.partial === true,
        ...optional('partial', result.partial),
        ...optional('failedPhase', result.failedPhase),
        ...optional('swmShared', result.swmShared),
        ...optional('recoveryJobId', result.recoveryJobId),
        ...optional('recoveryStatusUrl', result.recoveryStatusUrl)
      })
    }
    return result
  }

  async getShareJob(jobId: string): Promise<DkgShareJob> {
    return this.#request(
      'GET',
      `/api/knowledge-assets/swm/share-jobs/${encodeURIComponent(jobId)}`,
      shareJobSchema
    )
  }

  async querySparql(input: DkgQueryInput): Promise<Record<string, unknown>> {
    return this.#request('POST', '/api/query', recordSchema, compact(input))
  }

  async sendChat(input: {
    to: string
    text: string
    contextGraphId?: string
  }): Promise<DkgChatSendResult> {
    const body = compact(input)
    const bytes = Buffer.byteLength(JSON.stringify(body), 'utf8')
    if (bytes > DKG_CHAT_BODY_LIMIT_BYTES) {
      throw new DkgError({
        message: `chat body is ${bytes} bytes, over the ${DKG_CHAT_BODY_LIMIT_BYTES}-byte cap`,
        status: 413,
        code: 'PAYLOAD_TOO_LARGE'
      })
    }
    return this.#request('POST', '/api/chat', chatSendSchema, body)
  }

  async readMessages(
    query: {
      peer?: string
      since?: number
      sinceId?: string
      direction?: 'in' | 'out' | 'both'
      order?: 'asc' | 'desc'
      limit?: number
    } = {}
  ): Promise<z.infer<typeof messagesSchema>> {
    return this.#request('GET', '/api/messages', messagesSchema, undefined, query)
  }

  async listAgents(): Promise<DkgAgentEntry[]> {
    const body = await this.#request('GET', '/api/agents', agentsSchema)
    return body.agents
  }

  async *connectEventsSse(signal?: AbortSignal): AsyncGenerator<DkgEvent> {
    const response = await fetch(`${this.#baseUrl}/api/events`, {
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${this.#token}`
      },
      ...(signal ? { signal } : {})
    })
    if (!response.ok || !response.body) {
      throw new DkgError({
        message: `DKG event stream answered ${response.status}`,
        status: response.status,
        code: 'HTTP_ERROR',
        retryable: response.status >= 500
      })
    }

    const decoder = new TextDecoder()
    let buffer = ''
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk as Uint8Array, { stream: true })
      let boundary = nextFrameBoundary(buffer)
      while (boundary) {
        const block = buffer.slice(0, boundary.index)
        buffer = buffer.slice(boundary.index + boundary.length)
        const event = parseSseBlock(block)
        if (event) yield event
        boundary = nextFrameBoundary(buffer)
      }
    }
  }

  async #request<T extends z.ZodType>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    schema: T,
    body?: unknown,
    query?: Record<string, string | number | boolean | undefined>
  ): Promise<z.infer<T>> {
    const url = new URL(`${this.#baseUrl}${path}`)
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value))
    }

    let response: Response
    try {
      response = await fetch(url, {
        method,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${this.#token}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.#timeoutMs)
      })
    } catch (error) {
      throw new DkgError({
        message: `DKG request failed: ${(error as Error).message}`,
        status: 0,
        code: 'NETWORK_ERROR',
        retryable: true
      })
    }

    const text = await response.text()
    const parsed = parseJson(text)

    if (!response.ok) {
      const raw = (parsed ?? {}) as Record<string, unknown>
      throw new DkgError({
        message: typeof raw.error === 'string' ? raw.error : `DKG answered ${response.status}`,
        status: response.status,
        code: typeof raw.code === 'string' ? raw.code : 'HTTP_ERROR',
        retryable: raw.retryable === true || response.status === 429 || response.status >= 500,
        ...optional('recoveryJobId', stringField(raw, 'recoveryJobId')),
        ...optional('recoveryStatusUrl', stringField(raw, 'recoveryStatusUrl')),
        ...optional('partial', booleanField(raw, 'partial')),
        ...optional('failedPhase', stringField(raw, 'failedPhase')),
        ...optional('limitBytes', numberField(raw, 'limitBytes')),
        ...optional('actualBytes', numberField(raw, 'actualBytes'))
      })
    }

    const result = schema.safeParse(parsed)
    if (!result.success) {
      throw new DkgError({
        message: `Unexpected DKG response: ${result.error.issues
          .map((issue) => issue.path.join('.'))
          .join(', ')}`,
        status: response.status,
        code: 'INVALID_RESPONSE'
      })
    }
    // 207 Multi-Status is a partial share on 10.0.27, never a success.
    if (response.status === 207) {
      const raw = result.data as Record<string, unknown>
      throw new DkgError({
        message: typeof raw.error === 'string' ? raw.error : 'DKG answered 207: share is partial',
        status: 207,
        code: typeof raw.code === 'string' ? raw.code : 'SWM_SHARE_PARTIAL',
        retryable: raw.retryable === true || raw.partial === true,
        ...optional('partial', booleanField(raw, 'partial')),
        ...optional('failedPhase', stringField(raw, 'failedPhase')),
        ...optional('swmShared', booleanField(raw, 'swmShared')),
        ...optional('recoveryJobId', stringField(raw, 'recoveryJobId')),
        ...optional('recoveryStatusUrl', stringField(raw, 'recoveryStatusUrl'))
      })
    }
    return result.data
  }
}

function nextFrameBoundary(buffer: string): { index: number; length: number } | undefined {
  const crlf = buffer.indexOf('\r\n\r\n')
  const lf = buffer.indexOf('\n\n')
  if (crlf >= 0 && (lf < 0 || crlf < lf)) return { index: crlf, length: 4 }
  if (lf >= 0) return { index: lf, length: 2 }
  return undefined
}

function parseSseBlock(block: string): DkgEvent | undefined {
  let event = 'message'
  let id: string | undefined
  const data: string[] = []

  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '')
    if (field === 'event') event = value
    else if (field === 'id') id = value
    else if (field === 'data') data.push(value)
  }

  if (data.length === 0 && event === 'message') return undefined
  const raw = data.join('\n')
  return { event, id, data: parseJson(raw) ?? raw }
}

function compact<T extends object>(input: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined))
}

function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V }
}

function stringField(raw: Record<string, unknown>, key: string): string | undefined {
  const value = raw[key]
  return typeof value === 'string' ? value : undefined
}

function numberField(raw: Record<string, unknown>, key: string): number | undefined {
  const value = raw[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function booleanField(raw: Record<string, unknown>, key: string): boolean | undefined {
  const value = raw[key]
  return typeof value === 'boolean' ? value : undefined
}

function parseJson(text: string): unknown {
  if (text === '') return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
