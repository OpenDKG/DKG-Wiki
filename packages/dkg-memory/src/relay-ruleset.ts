// SPDX-License-Identifier: GPL-3.0-or-later
import fs from 'node:fs'
import path from 'node:path'
import { assertSafeRelayUrl, DEFAULT_WIKI_RELAY_URL } from './relay-adapter.js'

export type RelayGuardSeverity = 'low' | 'medium' | 'high' | 'critical'

export interface CachedBlackboxIndicator {
  indicator: string
  indicatorType: string
  category: string
  severity: RelayGuardSeverity
  summary: string
}

export interface CachedBlackboxRuleset {
  version: string
  etag?: string
  updatedAt: string
  fetchedAt: string
  source: string
  verifiedRulesCount: number
  downloadedTriples?: number
  graphAssets?: number
  indicators: CachedBlackboxIndicator[]
}

export interface RelayRulesetGuardFinding {
  ruleId: string
  category: string
  severity: RelayGuardSeverity
  message: string
  engine: 'umanitek_blackbox'
  excerpt: string
}

export interface RelayRulesetSyncOptions {
  dataDir?: string
  relayUrl?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

const CACHE_FILENAME = 'blackbox-ruleset-cache.json'

function normalizeSeverity(raw: unknown): RelayGuardSeverity {
  const s = String(raw ?? 'medium').trim().toLowerCase()
  if (s === 'low' || s === 'medium' || s === 'high' || s === 'critical') return s
  return 'medium'
}

/**
 * Lightweight Umanitek Blackbox Thin-Layer client for DKG-Wiki.
 *
 * Syncs verified ruleset snapshots from `https://relay.opendkg.org/v1/blackbox/ruleset`
 * (with automatic fallback to `/v1/health` + `/v1/findings` on Relay v1.1.x) using
 * ETag conditional GETs and caches them locally in `<dataDir>/blackbox-ruleset-cache.json`
 * so protection works offline with zero Python or local Blackbox daemon required.
 */
export class RelayRulesetSync {
  private relayUrl: string
  private readonly cachePath?: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private snapshot: CachedBlackboxRuleset | null = null

  constructor(options: RelayRulesetSyncOptions = {}) {
    this.relayUrl = assertSafeRelayUrl(options.relayUrl || DEFAULT_WIKI_RELAY_URL)
    this.cachePath = options.dataDir ? path.join(options.dataDir, CACHE_FILENAME) : undefined
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? 8_000
    this.loadCacheFromDisk()
  }

  public getRelayUrl(): string {
    return this.relayUrl
  }

  public setRelayUrl(rawUrl: string): void {
    this.relayUrl = assertSafeRelayUrl(rawUrl || DEFAULT_WIKI_RELAY_URL)
  }

  private loadCacheFromDisk(): void {
    if (!this.cachePath || !fs.existsSync(this.cachePath)) return
    try {
      const parsed = JSON.parse(fs.readFileSync(this.cachePath, 'utf8')) as CachedBlackboxRuleset
      if (parsed && Array.isArray(parsed.indicators)) {
        this.snapshot = parsed
      }
    } catch {
      // Ignore corrupt cache; next sync refreshes it.
    }
  }

  private saveCacheToDisk(snapshot: CachedBlackboxRuleset): void {
    if (!this.cachePath) return
    try {
      fs.mkdirSync(path.dirname(this.cachePath), { recursive: true })
      const tmp = `${this.cachePath}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), 'utf8')
      fs.renameSync(tmp, this.cachePath)
    } catch {
      // Best-effort disk cache.
    }
  }

  public getSnapshot(): CachedBlackboxRuleset | null {
    return this.snapshot
  }

  public async syncNow(): Promise<{ ok: boolean; updated: boolean; rulesCount: number; error?: string }> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const headers: Record<string, string> = {
        accept: 'application/json',
        'user-agent': 'DKG-Wiki/1.0'
      }
      if (this.snapshot?.etag) {
        headers['if-none-match'] = this.snapshot.etag
      }

      const res = await this.fetchImpl(`${this.relayUrl}/v1/blackbox/ruleset`, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: controller.signal
      })

      if (res.status === 304 && this.snapshot) {
        const refreshed: CachedBlackboxRuleset = {
          ...this.snapshot,
          fetchedAt: new Date().toISOString()
        }
        this.snapshot = refreshed
        this.saveCacheToDisk(refreshed)
        return { ok: true, updated: false, rulesCount: refreshed.verifiedRulesCount }
      }

      if (!res.ok) {
        if (res.status === 404) {
          return await this.syncFromAxiomEndpoints(controller.signal)
        }
        return {
          ok: false,
          updated: false,
          rulesCount: this.snapshot?.verifiedRulesCount ?? 0,
          error: `HTTP ${res.status}`
        }
      }

      const body = (await res.json()) as Record<string, unknown>
      const rawList = Array.isArray(body.indicators) ? body.indicators : []
      const indicators: CachedBlackboxIndicator[] = []
      for (const item of rawList) {
        if (!item || typeof item !== 'object') continue
        const row = item as Record<string, unknown>
        const indicator = String(row.indicator ?? '').trim()
        if (!indicator || indicator.length < 4) continue
        indicators.push({
          indicator,
          indicatorType: String(row.indicatorType ?? 'domain').trim(),
          category: String(row.category ?? 'community_threat').trim(),
          severity: normalizeSeverity(row.severity),
          summary: String(row.summary ?? `Matched verified OpenDKG Relay indicator: ${indicator}`).trim()
        })
      }

      const etag = res.headers.get('etag') ?? (typeof body.etag === 'string' ? body.etag : undefined)
      const next: CachedBlackboxRuleset = {
        version: typeof body.version === 'string' ? body.version : '2.0.0',
        ...(etag ? { etag } : {}),
        updatedAt: typeof body.updatedAt === 'string' ? body.updatedAt : new Date().toISOString(),
        fetchedAt: new Date().toISOString(),
        source: typeof body.source === 'string' ? body.source : 'OpenDKG Relay',
        verifiedRulesCount:
          typeof body.verifiedRulesCount === 'number' ? body.verifiedRulesCount : indicators.length,
        indicators
      }
      this.snapshot = next
      this.saveCacheToDisk(next)
      return { ok: true, updated: true, rulesCount: next.verifiedRulesCount }
    } catch (err) {
      return {
        ok: false,
        updated: false,
        rulesCount: this.snapshot?.verifiedRulesCount ?? 0,
        error: err instanceof Error ? err.message : String(err)
      }
    } finally {
      clearTimeout(timer)
    }
  }

  private async syncFromAxiomEndpoints(
    signal: AbortSignal
  ): Promise<{ ok: boolean; updated: boolean; rulesCount: number; error?: string }> {
    const reqHeaders = {
      accept: 'application/json',
      'user-agent': 'DKG-Wiki/1.0'
    }
    const [healthRes, findingsRes] = await Promise.all([
      this.fetchImpl(`${this.relayUrl}/v1/health`, {
        method: 'GET',
        headers: reqHeaders,
        redirect: 'error',
        signal
      }),
      this.fetchImpl(`${this.relayUrl}/v1/findings?limit=500`, {
        method: 'GET',
        headers: reqHeaders,
        redirect: 'error',
        signal
      })
    ])

    if (!healthRes.ok && !findingsRes.ok) {
      return {
        ok: false,
        updated: false,
        rulesCount: this.snapshot?.verifiedRulesCount ?? 0,
        error: `Relay HTTP ${healthRes.status}/${findingsRes.status}`
      }
    }

    const healthBody = healthRes.ok
      ? ((await healthRes.json().catch(() => ({}))) as Record<string, unknown>)
      : {}
    const findingsBody = findingsRes.ok
      ? ((await findingsRes.json().catch(() => ({}))) as Record<string, unknown>)
      : {}

    const stats =
      healthBody.networkStats && typeof healthBody.networkStats === 'object'
        ? (healthBody.networkStats as Record<string, unknown>)
        : undefined

    const rawItems = Array.isArray(findingsBody.items) ? findingsBody.items : []
    const indicators: CachedBlackboxIndicator[] = []
    for (const item of rawItems) {
      if (!item || typeof item !== 'object') continue
      const row = item as Record<string, unknown>
      const indicator = String(row.indicator ?? '').trim()
      if (!indicator || indicator.length < 4) continue
      indicators.push({
        indicator,
        indicatorType: String(row.indicator_type ?? row.indicatorType ?? 'domain').trim(),
        category: String(row.category ?? 'community_threat').trim(),
        severity: normalizeSeverity(row.severity),
        summary: String(row.summary ?? `Verified OpenDKG Relay indicator: ${indicator}`).trim()
      })
    }

    const verifiedRulesCount =
      typeof stats?.verifiedRules === 'number' && stats.verifiedRules > 0
        ? stats.verifiedRules
        : indicators.length

    const next: CachedBlackboxRuleset = {
      version: typeof healthBody.version === 'string' ? healthBody.version : '1.1.0',
      updatedAt:
        typeof stats?.syncedAtUtc === 'string' ? stats.syncedAtUtc : new Date().toISOString(),
      fetchedAt: new Date().toISOString(),
      source: 'OpenDKG Relay (OriginTrail DKG + Umanitek Blackbox)',
      verifiedRulesCount,
      ...(typeof stats?.downloadedTriples === 'number'
        ? { downloadedTriples: stats.downloadedTriples }
        : {}),
      ...(typeof stats?.graphAssets === 'number' ? { graphAssets: stats.graphAssets } : {}),
      indicators
    }
    this.snapshot = next
    this.saveCacheToDisk(next)
    return { ok: true, updated: true, rulesCount: next.verifiedRulesCount }
  }

  /**
   * Checks a text payload locally against the cached verified ruleset.
   * Zero outbound network calls during scanning (privacy-preserving).
   */
  public matchText(text: string): RelayRulesetGuardFinding[] {
    if (!this.snapshot || this.snapshot.indicators.length === 0 || !text) return []
    const lower = text.toLowerCase()
    const findings: RelayRulesetGuardFinding[] = []
    for (const item of this.snapshot.indicators) {
      const needle = item.indicator.toLowerCase()
      if (needle.length >= 4 && lower.includes(needle)) {
        findings.push({
          ruleId: `relay-bb-${item.indicatorType}`,
          category: 'dangerous_command',
          severity: item.severity,
          message: item.summary || `Matched verified threat indicator (${item.indicator})`,
          engine: 'umanitek_blackbox',
          excerpt: item.indicator
        })
        if (findings.length >= 5) break
      }
    }
    return findings
  }
}
