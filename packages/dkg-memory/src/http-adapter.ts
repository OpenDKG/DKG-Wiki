// SPDX-License-Identifier: GPL-3.0-or-later
import type { DkgAdapter } from './adapter.js'
import { extractContentFromQuads, serializeRevisionToQuads } from './rdf.js'

export interface HttpDkgV10AdapterOptions {
  baseUrl: string
  apiKey?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
  epochsNum?: number
  blockchain?: string
}

interface DkgPublishResponse {
  dkgRef?: string
  ual?: string
  UAL?: string
  ref?: string
}

interface DkgAssetResponse {
  content?: string
  public?: string | string[]
  private?: string | string[]
  assertion?: {
    public?: string | string[]
    private?: string | string[]
  }
}

function collectQuads(value: string | string[] | undefined): string[] {
  if (!value) return []
  return Array.isArray(value) ? value : value.split(/\r?\n/)
}

function extractAssetContent(data: DkgAssetResponse | null): { content: string } | null {
  if (!data) return null
  if (typeof data.content === 'string') return { content: data.content }

  const lines = [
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
  return data.dkgRef ?? data.ual ?? data.UAL ?? data.ref
}

/**
 * Real DKG V10 HTTP adapter implementing `DkgAdapter` over `fetch`.
 * Serializes revision bodies into deterministic chunked Assertion N-Quads.
 */
export class HttpDkgV10Adapter implements DkgAdapter {
  private readonly baseUrl: string
  private readonly apiKey?: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly epochsNum: number
  private readonly blockchain?: string

  constructor(options: HttpDkgV10AdapterOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.apiKey = options.apiKey
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? 30_000
    this.epochsNum = options.epochsNum ?? 2
    this.blockchain = options.blockchain
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    allow404 = false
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
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`DKG V10 HTTP ${response.status} on ${method} ${path}${detail ? `: ${detail}` : ''}`)
    }
    if (response.status === 204) return null
    return (await response.json()) as T
  }

  async putWorking(input: {
    revisionId: string
    content: string
    nodeId?: string
    workspaceId?: string
    subgraph?: string
  }): Promise<{ dkgRef: string }> {
    const quads = serializeRevisionToQuads({
      revisionId: input.revisionId,
      nodeId: input.nodeId ?? 'unknown',
      workspaceId: input.workspaceId ?? 'default',
      subgraph: input.subgraph ?? 'working-memory',
      content: input.content
    })
    const res = await this.request<DkgPublishResponse>('POST', '/v1/working-memory', {
      revisionId: input.revisionId,
      content: input.content,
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
    const quads = serializeRevisionToQuads({
      revisionId: input.revisionId,
      nodeId: input.nodeId ?? 'unknown',
      workspaceId: input.workspaceId ?? 'default',
      subgraph: input.subgraph,
      content: input.content
    })
    const res = await this.request<DkgPublishResponse>('POST', '/v1/swm/share', {
      revisionId: input.revisionId,
      subgraph: input.subgraph,
      peers: input.peers,
      content: input.content,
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
    const quads = serializeRevisionToQuads({
      revisionId: input.revisionId,
      nodeId: input.nodeId ?? 'unknown',
      workspaceId: input.workspaceId ?? 'default',
      subgraph: input.subgraph,
      content: input.content
    })
    const res = await this.request<DkgPublishResponse>('POST', '/v1/archive/publish', {
      revisionId: input.revisionId,
      subgraph: input.subgraph,
      content: input.content,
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
    const res = await this.request<DkgAssetResponse>(
      'GET',
      `/v1/assets/${encodeURIComponent(revisionId)}`,
      undefined,
      true
    )
    return extractAssetContent(res)
  }

  async fetchArchive(revisionId: string): Promise<{ content: string } | null> {
    const res = await this.request<DkgAssetResponse>(
      'GET',
      `/v1/archive/${encodeURIComponent(revisionId)}`,
      undefined,
      true
    )
    return extractAssetContent(res)
  }
}
