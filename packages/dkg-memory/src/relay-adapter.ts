// SPDX-License-Identifier: GPL-3.0-or-later
import crypto from 'node:crypto'
import type { DkgAdapter } from './adapter.js'
import { redactSensitiveContent } from './http-adapter.js'

export const DEFAULT_WIKI_RELAY_URL = 'https://relay.opendkg.org'
const E2EE_PREFIX = 'e2ee:aes256gcm:v1:'

export type DkgTransportMode = 'cloud-relay' | 'byo-remote' | 'local-node'

export interface RelayHealthSnapshot {
  ok: boolean
  relayUrl: string
  service?: string
  version?: string
  findingsCount?: number
  verifiedRules?: number
  downloadedTriples?: number
  graphAssets?: number
  contextGraphId?: string
  checkedAt: string
  error?: string
}

export interface CloudflareRelayDkgAdapterOptions {
  /** Base URL of the OpenDKG Cloudflare Relay (default `https://relay.opendkg.org`). */
  relayUrl?: string
  /** Optional bearer token for private relay deployments. */
  apiKey?: string
  /**
   * Optional workspace passphrase/key for client-side AES-256-GCM encryption.
   * When set, all SWM and archive payloads are encrypted locally before leaving the machine
   * so the Cloudflare Relay only sees opaque ciphertext (zero-knowledge).
   */
  encryptionKey?: string
  /** Optional fetch implementation override for tests. */
  fetchImpl?: typeof fetch
  /** Request timeout in milliseconds (default 10000). */
  timeoutMs?: number
}

export function assertSafeRelayUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim())
  const isLoopback =
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === 'localhost' ||
    parsed.hostname === '::1' ||
    parsed.hostname === '[::1]'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error(`OpenDKG Relay URL must use https:// (or loopback http:// for dev): ${rawUrl}`)
  }
  return parsed.toString().replace(/\/+$/, '')
}

function deriveAesKey(passphrase: string): Buffer {
  return crypto.createHash('sha256').update(`opendkg-wiki-e2ee-v1:${passphrase}`, 'utf8').digest()
}

export function encryptWikiPayload(plaintext: string, passphrase: string): string {
  const key = deriveAesKey(passphrase)
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  const packed = Buffer.concat([iv, tag, ct]).toString('base64')
  return `${E2EE_PREFIX}${packed}`
}

export function decryptWikiPayload(payload: string, passphrase: string): string {
  if (!payload.startsWith(E2EE_PREFIX)) return payload
  const buf = Buffer.from(payload.slice(E2EE_PREFIX.length), 'base64')
  if (buf.length < 28) throw new Error('Corrupt E2EE wiki payload')
  const iv = buf.subarray(0, 12)
  const tag = buf.subarray(12, 28)
  const ct = buf.subarray(28)
  const key = deriveAesKey(passphrase)
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
}

/**
 * Lightweight Cloudflare Relay adapter implementing {@link DkgAdapter} for DKG-Wiki.
 *
 * Enables zero-Docker, zero-local-node team SWM sync, signed ACKs, and opt-in DKG archive
 * anchoring via `https://relay.opendkg.org/v1/wiki/*`, with optional client-side E2EE.
 */
export class CloudflareRelayDkgAdapter implements DkgAdapter {
  public readonly relayUrl: string
  private readonly apiKey?: string
  private readonly encryptionKey?: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly localWorking = new Map<string, string>()
  private lastHealth: RelayHealthSnapshot | null = null

  constructor(options: CloudflareRelayDkgAdapterOptions = {}) {
    this.relayUrl = assertSafeRelayUrl(options.relayUrl || DEFAULT_WIKI_RELAY_URL)
    this.apiKey = options.apiKey?.trim() || undefined
    this.encryptionKey = options.encryptionKey?.trim() || undefined
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? 10_000
  }

  public getLastHealth(): RelayHealthSnapshot | null {
    return this.lastHealth
  }

  public async checkHealth(): Promise<RelayHealthSnapshot> {
    const checkedAt = new Date().toISOString()
    try {
      const res = await this.requestJson('/v1/health')
      if (!res.ok || res.data.ok !== true) {
        this.lastHealth = {
          ok: false,
          relayUrl: this.relayUrl,
          checkedAt,
          error: `HTTP ${res.status}`
        }
        return this.lastHealth
      }
      const stats =
        res.data.networkStats && typeof res.data.networkStats === 'object'
          ? (res.data.networkStats as Record<string, unknown>)
          : undefined
      this.lastHealth = {
        ok: true,
        relayUrl: this.relayUrl,
        service: typeof res.data.service === 'string' ? res.data.service : 'opendkg-relay',
        version: typeof res.data.version === 'string' ? res.data.version : undefined,
        findingsCount: typeof res.data.findingsCount === 'number' ? res.data.findingsCount : 0,
        verifiedRules: typeof stats?.verifiedRules === 'number' ? stats.verifiedRules : undefined,
        downloadedTriples:
          typeof stats?.downloadedTriples === 'number' ? stats.downloadedTriples : undefined,
        graphAssets: typeof stats?.graphAssets === 'number' ? stats.graphAssets : undefined,
        contextGraphId: typeof stats?.contextGraphId === 'string' ? stats.contextGraphId : undefined,
        checkedAt
      }
      return this.lastHealth
    } catch (err) {
      this.lastHealth = {
        ok: false,
        relayUrl: this.relayUrl,
        checkedAt,
        error: err instanceof Error ? err.message : String(err)
      }
      return this.lastHealth
    }
  }

  private encodeOutbound(content: string): string {
    if (this.encryptionKey) {
      return encryptWikiPayload(content, this.encryptionKey)
    }
    return redactSensitiveContent(content)
  }

  private decodeInbound(content: string): string {
    if (this.encryptionKey && content.startsWith(E2EE_PREFIX)) {
      return decryptWikiPayload(content, this.encryptionKey)
    }
    return content
  }

  private async requestJson(
    path: string,
    init: { method?: string; body?: unknown } = {}
  ): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const headers: Record<string, string> = {
        accept: 'application/json',
        'user-agent': 'DKG-Wiki/1.0'
      }
      if (this.apiKey) {
        headers.authorization = `Bearer ${this.apiKey}`
      }
      let serialized: string | undefined
      if (init.body !== undefined) {
        headers['content-type'] = 'application/json'
        serialized = JSON.stringify(init.body)
      }

      const res = await this.fetchImpl(`${this.relayUrl}${path}`, {
        method: init.method ?? 'GET',
        headers,
        body: serialized,
        redirect: 'error',
        signal: controller.signal
      })

      const text = await res.text()
      let data: Record<string, unknown> = {}
      if (text.trim()) {
        try {
          const parsed = JSON.parse(text) as unknown
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            data = parsed as Record<string, unknown>
          }
        } catch {
          data = {}
        }
      }
      return { ok: res.ok, status: res.status, data }
    } finally {
      clearTimeout(timer)
    }
  }

  /** Private Working Memory drafts stay local on-device until explicitly shared to SWM. */
  async putWorking(input: {
    revisionId: string
    content: string
    nodeId?: string
    workspaceId?: string
    subgraph?: string
  }): Promise<{ dkgRef: string }> {
    this.localWorking.set(input.revisionId, input.content)
    return { dkgRef: `wm://${input.revisionId}` }
  }

  async shareToSwm(input: {
    revisionId: string
    content: string
    subgraph: string
    peers: string[]
    nodeId?: string
    workspaceId?: string
  }): Promise<{ dkgRef: string }> {
    const wireContent = this.encodeOutbound(input.content)
    const res = await this.requestJson(
      `/v1/wiki/swm/${encodeURIComponent(input.subgraph)}/${encodeURIComponent(input.revisionId)}`,
      {
        method: 'PUT',
        body: {
          content: wireContent,
          peers: input.peers,
          nodeId: input.nodeId,
          workspaceId: input.workspaceId
        }
      }
    )
    if (!res.ok) {
      throw new Error(String(res.data.error ?? `Relay SWM share failed (HTTP ${res.status})`))
    }
    return {
      dkgRef:
        typeof res.data.dkgRef === 'string'
          ? res.data.dkgRef
          : `swm://${input.subgraph}/${input.revisionId}`
    }
  }

  async archive(input: {
    revisionId: string
    content: string
    subgraph: string
    nodeId?: string
    workspaceId?: string
  }): Promise<{ dkgRef: string }> {
    const wireContent = this.encodeOutbound(input.content)
    const res = await this.requestJson(
      `/v1/wiki/archive/${encodeURIComponent(input.subgraph)}/${encodeURIComponent(input.revisionId)}`,
      {
        method: 'POST',
        body: {
          content: wireContent,
          nodeId: input.nodeId,
          workspaceId: input.workspaceId
        }
      }
    )
    if (!res.ok) {
      throw new Error(String(res.data.error ?? `Relay archive failed (HTTP ${res.status})`))
    }
    return {
      dkgRef:
        typeof res.data.dkgRef === 'string'
          ? res.data.dkgRef
          : `ual://opendkg-relay/${input.subgraph}/${input.revisionId}`
    }
  }

  async fetch(revisionId: string): Promise<{ content: string } | null> {
    const local = this.localWorking.get(revisionId)
    if (local !== undefined) return { content: local }
    const res = await this.requestJson(`/v1/wiki/swm/${encodeURIComponent(revisionId)}`)
    if (!res.ok || typeof res.data.content !== 'string') return null
    return { content: this.decodeInbound(res.data.content) }
  }

  async fetchArchive(revisionId: string): Promise<{ content: string } | null> {
    const res = await this.requestJson(`/v1/wiki/archive/${encodeURIComponent(revisionId)}`)
    if (!res.ok || typeof res.data.content !== 'string') return null
    return { content: this.decodeInbound(res.data.content) }
  }

  async submitAck(input: {
    subgraph: string
    revisionId: string
    peerId: string
    signature: string
  }): Promise<boolean> {
    const res = await this.requestJson('/v1/wiki/acks', {
      method: 'POST',
      body: input
    })
    return res.ok
  }

  async listAcks(
    subgraph: string,
    revisionId: string
  ): Promise<Array<{ peerId: string; signature: string; receivedAt: string }>> {
    const qs = new URLSearchParams({ subgraph, revisionId }).toString()
    const res = await this.requestJson(`/v1/wiki/acks?${qs}`)
    if (!res.ok || !Array.isArray(res.data.acks)) return []
    return res.data.acks as Array<{ peerId: string; signature: string; receivedAt: string }>
  }
}
