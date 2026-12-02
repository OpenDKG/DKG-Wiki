// SPDX-License-Identifier: GPL-3.0-or-later
import type { DkgAdapter } from './adapter.js'
import { extractContentFromQuads, serializeRevisionToQuads } from './rdf.js'

export type DkgHttpApiMode = 'legacy' | 'v10-edge'

export interface HttpDkgV10AdapterOptions {
  baseUrl: string
  apiKey?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
  epochsNum?: number
  blockchain?: string
  /**
   * HTTP wire dialect:
   * - `'v10-edge'`: Official OriginTrail DKG v10.1.2+ Edge Node `/api/*` endpoints
   *   (`/api/context-graph/create`, `/api/knowledge-assets`, `.../wm/write`, `.../wm/finalize`, `.../swm/share`, `.../wm/quads`).
   * - `'legacy'`: Legacy `/v1/*` bridge endpoints (default for backwards compatibility with existing callers/mocks).
   */
  apiMode?: DkgHttpApiMode
  /** Default DKG v10 Context Graph name when using `apiMode: 'v10-edge'`. */
  contextGraph?: string
  /** Round 1 scope guard: blocks on-chain VM archive writes in `v10-edge` mode unless explicitly opted in. */
  allowVmArchive?: boolean
}

interface DkgPublishResponse {
  dkgRef?: string
  ual?: string
  UAL?: string
  kaUal?: string
  ref?: string
}

interface DkgAssetResponse {
  content?: string
  quads?: string | string[]
  public?: string | string[]
  private?: string | string[]
  assertion?: {
    public?: string | string[]
    private?: string | string[]
  }
}

/**
 * Scrub workstation home paths, bearer/API tokens, and PEM key blocks before
 * serializing content into RDF N-Quads for DKG v10 Working / Shared Memory.
 */
export function redactSensitiveContent(input: string): string {
  return input
    .replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g, '<REDACTED_PEM>')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, 'Bearer <REDACTED_TOKEN>')
    .replace(/\b(?:opd_[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{20,})\b/g, '<REDACTED_TOKEN>')
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/g, '<USER_HOME>')
    .replace(/(?:\/Users\/|\/home\/)[^/\s"'`]+/g, '<USER_HOME>')
}

function normalizeAssetName(revisionId: string): string {
  const clean = revisionId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return clean.length > 0 ? `opendkg-${clean}` : 'opendkg-revision'
}

function normalizeGraphName(subgraph?: string, fallback = 'opendkg-workspace-memory'): string {
  if (!subgraph) return fallback
  const clean = subgraph
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return clean.length > 0 ? clean : fallback
}

function collectQuads(value: string | string[] | undefined): string[] {
  if (!value) return []
  return Array.isArray(value) ? value : value.split(/\r?\n/)
}

function extractAssetContent(data: DkgAssetResponse | null): { content: string } | null {
  if (!data) return null
  if (typeof data.content === 'string') return { content: data.content }

  const lines = [
    ...collectQuads(data.quads),
    ...collectQuads(data.assertion?.private),
    ...collectQuads(data.assertion?.public),
    ...collectQuads(data.private),
    ...collectQuads(data.public)
  ]
  if (lines.length === 0) return null
  const content = extractContentFromQuads(lines)
  return content === null ? null : { content }
}

function pickRef(data: DkgPublishResponse | null): string | undefined {
  if (!data) return undefined
  return data.dkgRef ?? data.kaUal ?? data.ual ?? data.UAL ?? data.ref
}

/**
 * Real DKG V10 HTTP adapter implementing `DkgAdapter` over `fetch`.
 * Supports both official OriginTrail DKG v10.1.2+ Edge Node `/api/*` routes
 * (`apiMode: 'v10-edge'`) and legacy `/v1/*` routes (`apiMode: 'legacy'`).
 */
export class HttpDkgV10Adapter implements DkgAdapter {
  private readonly baseUrl: string
  private readonly apiKey?: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly epochsNum: number
  private readonly blockchain?: string
  private readonly apiMode: DkgHttpApiMode
  private readonly defaultContextGraph: string
  private readonly allowVmArchive: boolean
  private readonly ensuredGraphs = new Set<string>()

  constructor(options: HttpDkgV10AdapterOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.apiKey = options.apiKey
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? 30_000
    this.epochsNum = options.epochsNum ?? 2
    this.blockchain = options.blockchain
    this.apiMode = options.apiMode ?? 'legacy'
    this.defaultContextGraph = options.contextGraph ?? 'opendkg-workspace-memory'
    this.allowVmArchive = options.allowVmArchive ?? false
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    allow404 = false,
    allow409 = false
  ): Promise<T | null> {
    const headers: Record<string, string> = {
      accept: 'application/json'
    }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`

    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(this.timeoutMs)
    })

    if (allow404 && response.status === 404) return null
    if (allow409 && response.status === 409) return null
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`DKG V10 HTTP ${response.status} on ${method} ${path}${detail ? `: ${detail}` : ''}`)
    }
    if (response.status === 204) return null
    return (await response.json()) as T
  }

  private async ensureContextGraph(name: string): Promise<void> {
    if (this.ensuredGraphs.has(name)) return
    const exists = await this.request<{ exists?: boolean }>(
      'GET',
      `/api/context-graph/exists?name=${encodeURIComponent(name)}`,
      undefined,
      true
    )
    if (!exists?.exists) {
      await this.request(
        'POST',
        '/api/context-graph/create',
        { name, accessPolicy: 1 },
        false,
        true
      )
    }
    this.ensuredGraphs.add(name)
  }

  async putWorking(input: {
    revisionId: string
    content: string
    nodeId?: string
    workspaceId?: string
    subgraph?: string
  }): Promise<{ dkgRef: string }> {
    const safeContent = redactSensitiveContent(input.content)

    if (this.apiMode === 'v10-edge') {
      const contextGraph = normalizeGraphName(input.subgraph, this.defaultContextGraph)
      const assetName = normalizeAssetName(input.revisionId)
      const quads = serializeRevisionToQuads({
        revisionId: input.revisionId,
        nodeId: input.nodeId ?? 'unknown',
        workspaceId: input.workspaceId ?? 'default',
        subgraph: contextGraph,
        content: safeContent
      })

      await this.ensureContextGraph(contextGraph)
      await this.request(
        'POST',
        '/api/knowledge-assets',
        { name: assetName, contextGraph },
        false,
        true
      )
      await this.request(
        'POST',
        `/api/knowledge-assets/${encodeURIComponent(assetName)}/wm/write`,
        {
          contextGraph,
          quads: [...quads.public, ...quads.private]
        }
      )
      const finalized = await this.request<DkgPublishResponse>(
        'POST',
        `/api/knowledge-assets/${encodeURIComponent(assetName)}/wm/finalize`,
        { contextGraph }
      )
      return { dkgRef: pickRef(finalized) ?? `wm://${contextGraph}/${assetName}` }
    }

    const quads = serializeRevisionToQuads({
      revisionId: input.revisionId,
      nodeId: input.nodeId ?? 'unknown',
      workspaceId: input.workspaceId ?? 'default',
      subgraph: input.subgraph ?? 'working-memory',
      content: safeContent
    })
    const res = await this.request<DkgPublishResponse>('POST', '/v1/working-memory', {
      revisionId: input.revisionId,
      content: safeContent,
      contentHash: quads.contentHash,
      assertion: { public: quads.public, private: quads.private },
      chunks: quads.chunks
    })
    return { dkgRef: pickRef(res) ?? `wm://${input.revisionId}` }
  }

  async shareToSwm(input: {
    revisionId: string
    content: string
    subgraph: string
    peers: string[]
    nodeId?: string
    workspaceId?: string
  }): Promise<{ dkgRef: string }> {
    const safeContent = redactSensitiveContent(input.content)

    if (this.apiMode === 'v10-edge') {
      const contextGraph = normalizeGraphName(input.subgraph, this.defaultContextGraph)
      const assetName = normalizeAssetName(input.revisionId)
      await this.putWorking({
        revisionId: input.revisionId,
        content: safeContent,
        nodeId: input.nodeId,
        workspaceId: input.workspaceId,
        subgraph: contextGraph
      })
      const shared = await this.request<DkgPublishResponse>(
        'POST',
        `/api/knowledge-assets/${encodeURIComponent(assetName)}/swm/share`,
        {
          contextGraph,
          entities: 'all',
          skipSeal: false
        }
      )
      return { dkgRef: pickRef(shared) ?? `swm://${contextGraph}/${assetName}` }
    }

    const quads = serializeRevisionToQuads({
      revisionId: input.revisionId,
      nodeId: input.nodeId ?? 'unknown',
      workspaceId: input.workspaceId ?? 'default',
      subgraph: input.subgraph,
      content: safeContent
    })
    const res = await this.request<DkgPublishResponse>('POST', '/v1/swm/share', {
      revisionId: input.revisionId,
      subgraph: input.subgraph,
      peers: input.peers,
      content: safeContent,
      contentHash: quads.contentHash,
      assertion: { public: quads.public, private: quads.private },
      chunks: quads.chunks
    })
    return { dkgRef: pickRef(res) ?? `swm://${input.subgraph}/${input.revisionId}` }
  }

  async archive(input: {
    revisionId: string
    content: string
    subgraph: string
    nodeId?: string
    workspaceId?: string
  }): Promise<{ dkgRef: string }> {
    const safeContent = redactSensitiveContent(input.content)

    if (this.apiMode === 'v10-edge') {
      if (!this.allowVmArchive) {
        throw new Error(
          'On-chain Verifiable Memory archive is disabled in v10-edge Round 1 mode (WM/SWM only); set allowVmArchive=true to opt in.'
        )
      }
      const contextGraph = normalizeGraphName(input.subgraph, this.defaultContextGraph)
      const assetName = normalizeAssetName(input.revisionId)
      const res = await this.request<DkgPublishResponse>(
        'POST',
        `/api/knowledge-assets/${encodeURIComponent(assetName)}/vm/publish`,
        {
          contextGraph,
          epochsNum: this.epochsNum,
          ...(this.blockchain ? { blockchain: this.blockchain } : {})
        }
      )
      const dkgRef = pickRef(res)
      if (!dkgRef) throw new Error('DKG V10 archive response missing dkgRef or UAL')
      return { dkgRef }
    }

    const quads = serializeRevisionToQuads({
      revisionId: input.revisionId,
      nodeId: input.nodeId ?? 'unknown',
      workspaceId: input.workspaceId ?? 'default',
      subgraph: input.subgraph,
      content: safeContent
    })
    const res = await this.request<DkgPublishResponse>('POST', '/v1/archive/publish', {
      revisionId: input.revisionId,
      subgraph: input.subgraph,
      content: safeContent,
      contentHash: quads.contentHash,
      epochsNum: this.epochsNum,
      ...(this.blockchain ? { blockchain: this.blockchain } : {}),
      assertion: { public: quads.public, private: quads.private },
      chunks: quads.chunks
    })
    const dkgRef = pickRef(res)
    if (!dkgRef) {
      throw new Error('DKG V10 archive response missing dkgRef or UAL')
    }
    return { dkgRef }
  }

  async fetch(revisionId: string): Promise<{ content: string } | null> {
    if (this.apiMode === 'v10-edge') {
      const assetName = normalizeAssetName(revisionId)
      const res = await this.request<DkgAssetResponse>(
        'GET',
        `/api/knowledge-assets/${encodeURIComponent(assetName)}/wm/quads`,
        undefined,
        true
      )
      return extractAssetContent(res)
    }

    const res = await this.request<DkgAssetResponse>(
      'GET',
      `/v1/assets/${encodeURIComponent(revisionId)}`,
      undefined,
      true
    )
    return extractAssetContent(res)
  }

  async fetchArchive(revisionId: string): Promise<{ content: string } | null> {
    if (this.apiMode === 'v10-edge') {
      return this.fetch(revisionId)
    }

    const res = await this.request<DkgAssetResponse>(
      'GET',
      `/v1/archive/${encodeURIComponent(revisionId)}`,
      undefined,
      true
    )
    return extractAssetContent(res)
  }
}
