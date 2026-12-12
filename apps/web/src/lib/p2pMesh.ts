// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Zero-cost WebRTC P2P Realtime Mesh for OpenDKG Workspace (Wiki ↔ Sidekick ↔ Team).
 *
 * Uses `trystero/nostr` over free public Nostr signaling relays + free Cloudflare/Google STUN
 * so live group chat, typing indicators, handoffs, and workspace sync run directly peer-to-peer
 * with ZERO Cloudflare Worker quota usage and ZERO local DKG node requirement.
 */
import { joinRoom, type Room } from 'trystero'

export interface P2pThreatWarning {
  severity: 'low' | 'medium' | 'high' | 'critical'
  category: string
  indicator: string
  summary: string
}

export interface P2pChatPayload {
  id: string
  roomId: string
  senderId: string
  senderName: string
  senderHandle: string
  senderKind: 'human' | 'agent' | 'system'
  body: string
  createdAt: string
  replyToId?: string
  kind?: 'message' | 'handoff' | 'system'
  threatWarning?: P2pThreatWarning
}

export interface P2pPresencePayload {
  senderId: string
  senderName: string
  senderKind: 'human' | 'agent' | 'system'
  typing?: boolean
  ts: number
}

export interface P2pSyncSignal {
  kind: 'chat' | 'handoff' | 'task' | 'note' | 'page' | 'whiteboard'
  roomId: string
  entityId?: string
  senderId: string
  ts: number
}

export interface P2pRoomHandle {
  roomId: string
  getPeerCount: () => number
  sendChat: (msg: P2pChatPayload) => void
  sendPresence: (presence: P2pPresencePayload) => void
  sendSyncSignal: (signal: P2pSyncSignal) => void
  leave: () => void
}

export interface JoinP2pRoomOptions {
  roomId: string
  password?: string
  onChat?: (msg: P2pChatPayload, peerId: string) => void
  onPresence?: (presence: P2pPresencePayload, peerId: string) => void
  onSyncSignal?: (signal: P2pSyncSignal, peerId: string) => void
  onPeersChange?: (peerIds: string[]) => void
}

const OPENDKG_P2P_APP_ID = 'opendkg-realtime-v1'
const MAX_P2P_BODY_CHARS = 4000
const MAX_P2P_NAME_CHARS = 64
const PEER_RATE_WINDOW_MS = 10_000
const PEER_MAX_MSG_PER_WINDOW = 15

const SECRET_LEAK_RE =
  /(?:opd_[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----)/g

function sanitizeP2pText(raw: string, maxLen: number): string {
  // Strip ASCII control chars except newline and tab
  let cleaned = ''
  for (let i = 0; i < raw.length && cleaned.length < maxLen; i++) {
    const code = raw.charCodeAt(i)
    if (code === 9 || code === 10 || code >= 32) {
      cleaned += raw[i]
    }
  }
  return cleaned
}

const BLACKBOX_RULESET_URL = 'https://relay.opendkg.org/v1/blackbox/ruleset'
const BLACKBOX_CACHE_KEY = 'opendkg:blackbox-ruleset-cache:v1'
const BLACKBOX_CACHE_TTL_MS = 6 * 60 * 60 * 1000 // 6 hours
const RUNTIME_SHIELDS_URL = 'https://threatbridge-thin-relay.opendkg.workers.dev/v1/shields/manifest.json'
const RUNTIME_SHIELDS_CACHE_KEY = 'opendkg:runtime-shields-cache:v1'
const PINNED_P256_SPKI_B64 =
  'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE/CSVDGPRrkUd3NA4mXOJRwAOMtG7E0NP5L2D3Cgo3eTDu33WCf4QgEWhsseDjk+5VFKsUbhyEEALgYEIMaBEzA=='
const PROTECTED_INFRA_INDICATORS = new Set([
  'opendkg.org',
  'github.com',
  'cloudflare.com',
  'google.com',
  'telegram.org',
  '149.154.165.96'
])

interface CachedIndicator {
  indicator: string
  indicatorLower: string
  category: string
  severity: 'low' | 'medium' | 'high' | 'critical'
  summary: string
}

interface VerifiedShieldRule {
  id: string
  title: string
  category: string
  target: string
  severity: 'low' | 'medium' | 'high' | 'critical'
  matchSubstrings: string[]
}

let loadedIndicators: CachedIndicator[] = []
let loadedShieldRules: VerifiedShieldRule[] = []
let rulesetLoadStarted = false

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function derToP1363(der: Uint8Array): Uint8Array | null {
  if (der.length < 8 || der[0] !== 0x30) return null
  const seqLen = der[1] ?? 0
  let off = 2
  if (seqLen & 0x80) off = 2 + (seqLen & 0x7f)
  if (off + 2 >= der.length || der[off] !== 0x02) return null
  const rLen = der[off + 1]
  if (rLen === undefined || off + 2 + rLen > der.length) return null
  const rBytes = der.slice(off + 2, off + 2 + rLen)
  off += 2 + rLen
  if (off + 2 >= der.length || der[off] !== 0x02) return null
  const sLen = der[off + 1]
  if (sLen === undefined || off + 2 + sLen > der.length) return null
  const sBytes = der.slice(off + 2, off + 2 + sLen)
  const out = new Uint8Array(64)
  const rTrim = rBytes.length > 32 ? rBytes.slice(rBytes.length - 32) : rBytes
  const sTrim = sBytes.length > 32 ? sBytes.slice(sBytes.length - 32) : sBytes
  out.set(rTrim, 32 - rTrim.length)
  out.set(sTrim, 64 - sTrim.length)
  return out
}

async function verifyAndParseRuntimeShields(manifest: Record<string, unknown>): Promise<VerifiedShieldRule[]> {
  if (typeof crypto === 'undefined' || !crypto.subtle) return []
  const spkiB64 = typeof manifest.p256_spki_b64 === 'string' ? manifest.p256_spki_b64 : ''
  const sigB64 = typeof manifest.p256_sig_der_b64 === 'string' ? manifest.p256_sig_der_b64 : ''
  const payloadB64 = typeof manifest.payload_b64 === 'string' ? manifest.payload_b64 : ''
  if (spkiB64 !== PINNED_P256_SPKI_B64 || !sigB64 || !payloadB64) return []

  const payloadBytes = b64ToBytes(payloadB64)
  const rawSig = derToP1363(b64ToBytes(sigB64))
  if (!rawSig) return []

  const pubKey = await crypto.subtle.importKey(
    'spki',
    b64ToBytes(PINNED_P256_SPKI_B64).buffer as ArrayBuffer,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify']
  )
  const valid = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    pubKey,
    rawSig.buffer as ArrayBuffer,
    payloadBytes.buffer as ArrayBuffer
  )
  if (!valid) return []

  const parsed = JSON.parse(new TextDecoder().decode(payloadBytes)) as unknown
  if (!Array.isArray(parsed)) return []
  const rules: VerifiedShieldRule[] = []
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const target = typeof rec.target === 'string' ? rec.target : ''
    if (target !== 'mcp_config' && target !== 'process_cmdline') continue
    const subs = Array.isArray(rec.match_substrings)
      ? rec.match_substrings.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.toLowerCase())
      : []
    if (subs.length === 0) continue
    const sev =
      rec.severity === 'critical' || rec.severity === 'high' || rec.severity === 'medium' || rec.severity === 'low'
        ? rec.severity
        : 'high'
    rules.push({
      id: typeof rec.id === 'string' ? rec.id : 'shield',
      title: typeof rec.title === 'string' ? rec.title : 'ThreatBridge Shield',
      category: typeof rec.category === 'string' ? rec.category : 'security:ai_supply_chain',
      target,
      severity: sev,
      matchSubstrings: subs
    })
  }
  return rules
}

function parseIndicators(raw: unknown): CachedIndicator[] {
  if (!Array.isArray(raw)) return []
  const out: CachedIndicator[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const ind = typeof rec.indicator === 'string' ? rec.indicator.trim() : ''
    if (ind.length < 4 || PROTECTED_INFRA_INDICATORS.has(ind.toLowerCase())) continue
    const sev =
      rec.severity === 'critical' || rec.severity === 'high' || rec.severity === 'medium' || rec.severity === 'low'
        ? rec.severity
        : 'medium'
    out.push({
      indicator: ind,
      indicatorLower: ind.toLowerCase(),
      category: typeof rec.category === 'string' ? rec.category : 'ioc',
      severity: sev,
      summary: typeof rec.summary === 'string' && rec.summary.trim() ? rec.summary.trim() : 'Matched ThreatBridge indicator'
    })
  }
  return out
}

function ensureThreatBridgeRulesetLoaded(): void {
  if (rulesetLoadStarted || typeof window === 'undefined') return
  rulesetLoadStarted = true

  let cachedEtag: string | undefined
  try {
    const raw = window.localStorage.getItem(BLACKBOX_CACHE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as { fetchedAt?: number; etag?: string; indicators?: unknown }
      loadedIndicators = parseIndicators(parsed.indicators)
      cachedEtag = typeof parsed.etag === 'string' ? parsed.etag : undefined
      if (typeof parsed.fetchedAt === 'number' && Date.now() - parsed.fetchedAt < BLACKBOX_CACHE_TTL_MS && loadedIndicators.length > 0) {
        return
      }
    }
  } catch {
    // Ignore corrupt localStorage cache
  }

  if (typeof fetch !== 'function') return
  const headers: Record<string, string> = {}
  if (cachedEtag) headers['If-None-Match'] = cachedEtag

  void fetch(BLACKBOX_RULESET_URL, { headers })
    .then(async (res) => {
      if (res.status === 304) {
        try {
          const raw = window.localStorage.getItem(BLACKBOX_CACHE_KEY)
          if (raw) {
            const parsed = JSON.parse(raw) as Record<string, unknown>
            window.localStorage.setItem(BLACKBOX_CACHE_KEY, JSON.stringify({ ...parsed, fetchedAt: Date.now() }))
          }
        } catch {
          // ignore
        }
        return
      }
      if (!res.ok) return
      const data = (await res.json()) as { etag?: string; indicators?: unknown }
      const indicators = parseIndicators(data.indicators)
      if (indicators.length > 0) {
        loadedIndicators = indicators
        try {
          window.localStorage.setItem(
            BLACKBOX_CACHE_KEY,
            JSON.stringify({ fetchedAt: Date.now(), etag: data.etag, indicators: data.indicators })
          )
        } catch {
          // ignore storage quota errors
        }
      }
    })
    .catch(() => {
      // Offline or blocked — keep cached indicators silently
    })

  // Also load cryptographically signed (ECDSA P-256) ThreatBridge Runtime Shields (6h cache, 0 KV writes)
  let shieldsFresh = false
  try {
    const rawSh = window.localStorage.getItem(RUNTIME_SHIELDS_CACHE_KEY)
    if (rawSh) {
      const parsed = JSON.parse(rawSh) as { fetchedAt?: number; manifest?: Record<string, unknown> }
      if (parsed.manifest) {
        void verifyAndParseRuntimeShields(parsed.manifest).then((rules) => {
          if (rules.length > 0) loadedShieldRules = rules
        })
      }
      if (typeof parsed.fetchedAt === 'number' && Date.now() - parsed.fetchedAt < BLACKBOX_CACHE_TTL_MS && parsed.manifest) {
        shieldsFresh = true
      }
    }
  } catch {
    // Ignore corrupt localStorage cache
  }
  if (!shieldsFresh) {
    void fetch(RUNTIME_SHIELDS_URL)
      .then(async (res) => {
        if (!res.ok) return
        const manifest = (await res.json()) as Record<string, unknown>
        const rules = await verifyAndParseRuntimeShields(manifest)
        if (rules.length > 0) {
          loadedShieldRules = rules
          try {
            window.localStorage.setItem(
              RUNTIME_SHIELDS_CACHE_KEY,
              JSON.stringify({ fetchedAt: Date.now(), manifest })
            )
          } catch {
            // ignore storage quota errors
          }
        }
      })
      .catch(() => {
        // Offline or blocked — keep cached shields silently
      })
  }
}

export function scanP2pTextForThreats(text: string): P2pThreatWarning | undefined {
  const lower = text.toLowerCase()
  for (const rule of loadedShieldRules) {
    for (const needle of rule.matchSubstrings) {
      if (lower.includes(needle)) {
        return {
          severity: rule.severity,
          category: rule.category,
          indicator: `shield:${rule.id}`,
          summary: `${rule.title} (${needle})`
        }
      }
    }
  }
  for (const ind of loadedIndicators) {
    if (PROTECTED_INFRA_INDICATORS.has(ind.indicatorLower)) continue
    if (lower.includes(ind.indicatorLower)) {
      return {
        severity: ind.severity,
        category: ind.category,
        indicator: ind.indicator,
        summary: ind.summary
      }
    }
  }
  if (/javascript:\s*[^\s]+/i.test(text)) {
    return {
      severity: 'high',
      category: 'xss',
      indicator: 'javascript:',
      summary: 'Suspicious javascript: URI detected'
    }
  }
  return undefined
}

function redactOutboundSecrets(text: string): string {
  return text.replace(SECRET_LEAK_RE, '[REDACTED_SECRET]')
}

const FREE_RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ]
}

function isWebRtcAvailable(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.RTCPeerConnection !== 'undefined' &&
    typeof window.crypto !== 'undefined' &&
    typeof window.crypto.subtle !== 'undefined'
  )
}

export function joinOpenDkgP2pRoom(options: JoinP2pRoomOptions): P2pRoomHandle {
  const { roomId, password, onChat, onPresence, onSyncSignal, onPeersChange } = options

  if (!roomId.trim() || !isWebRtcAvailable()) {
    return {
      roomId,
      getPeerCount: () => 0,
      sendChat: () => {},
      sendPresence: () => {},
      sendSyncSignal: () => {},
      leave: () => {}
    }
  }

  let room: Room | null = null
  const peers = new Set<string>()
  const peerRates = new Map<string, { count: number; resetAt: number }>()
  let emitChat: ((data: P2pChatPayload) => void) | null = null
  let emitPresence: ((data: P2pPresencePayload) => void) | null = null
  let emitSync: ((data: P2pSyncSignal) => void) | null = null

  const allowPeerMessage = (peerId: string): boolean => {
    const now = Date.now()
    const bucket = peerRates.get(peerId)
    if (!bucket || bucket.resetAt <= now) {
      peerRates.set(peerId, { count: 1, resetAt: now + PEER_RATE_WINDOW_MS })
      return true
    }
    if (bucket.count >= PEER_MAX_MSG_PER_WINDOW) return false
    bucket.count += 1
    return true
  }

  try {
    ensureThreatBridgeRulesetLoaded()
    const derivedPassword = password?.trim() || `opendkg-room:${roomId}`
    room = joinRoom(
      {
        appId: OPENDKG_P2P_APP_ID,
        password: derivedPassword,
        rtcConfig: FREE_RTC_CONFIG
      },
      roomId
    )

    const chatAction = room.makeAction<P2pChatPayload>('odkg_chat')
    const presenceAction = room.makeAction<P2pPresencePayload>('odkg_pres')
    const syncAction = room.makeAction<P2pSyncSignal>('odkg_sync')

    emitChat = (msg) => {
      try {
        void chatAction.send({
          ...msg,
          body: redactOutboundSecrets(sanitizeP2pText(msg.body, MAX_P2P_BODY_CHARS)),
          senderName: sanitizeP2pText(msg.senderName, MAX_P2P_NAME_CHARS),
          senderHandle: sanitizeP2pText(msg.senderHandle, MAX_P2P_NAME_CHARS)
        })
      } catch {
        // Ignore transient peer channel errors.
      }
    }
    emitPresence = (p) => {
      try {
        void presenceAction.send(p)
      } catch {
        // Ignore transient presence errors.
      }
    }
    emitSync = (sig) => {
      try {
        void syncAction.send(sig)
      } catch {
        // Ignore transient sync errors.
      }
    }

    chatAction.onMessage((data, ctx) => {
      if (!allowPeerMessage(ctx.peerId)) return
      if (data && typeof data.id === 'string' && typeof data.body === 'string' && data.roomId === roomId) {
        const cleanBody = sanitizeP2pText(data.body, MAX_P2P_BODY_CHARS)
        const threat = scanP2pTextForThreats(cleanBody)
        const flaggedBody = threat
          ? `⚠️ [ThreatBridge Shield · ${threat.severity.toUpperCase()}: ${threat.summary}]\n${cleanBody}`
          : cleanBody
        const safeMsg: P2pChatPayload = {
          id: sanitizeP2pText(data.id, 128),
          roomId,
          senderId: sanitizeP2pText(String(data.senderId ?? ctx.peerId), 128),
          senderName: sanitizeP2pText(String(data.senderName ?? 'Teammate'), MAX_P2P_NAME_CHARS),
          senderHandle: sanitizeP2pText(String(data.senderHandle ?? '@peer'), MAX_P2P_NAME_CHARS),
          // Never allow remote peers to spoof privileged 'system' messages
          senderKind: data.senderKind === 'agent' ? 'agent' : 'human',
          body: flaggedBody,
          createdAt: typeof data.createdAt === 'string' ? data.createdAt.slice(0, 40) : new Date().toISOString(),
          kind: data.kind === 'handoff' ? 'handoff' : 'message',
          ...(threat ? { threatWarning: threat } : {})
        }
        onChat?.(safeMsg, ctx.peerId)
      }
    })

    presenceAction.onMessage((data, ctx) => {
      if (data && typeof data.senderId === 'string') {
        onPresence?.(data, ctx.peerId)
      }
    })

    syncAction.onMessage((data, ctx) => {
      if (data && typeof data.kind === 'string') {
        onSyncSignal?.(data, ctx.peerId)
      }
    })

    room.onPeerJoin((ctx) => {
      peers.add(ctx.peerId)
      onPeersChange?.(Array.from(peers))
    })

    room.onPeerLeave((ctx) => {
      peers.delete(ctx.peerId)
      onPeersChange?.(Array.from(peers))
    })
  } catch {
    // Gracefully degrade if WebRTC or signaling is blocked.
  }

  return {
    roomId,
    getPeerCount: () => peers.size,
    sendChat: (msg) => emitChat?.(msg),
    sendPresence: (presence) => emitPresence?.(presence),
    sendSyncSignal: (signal) => emitSync?.(signal),
    leave: () => {
      peers.clear()
      try {
        room?.leave()
      } catch {
        // Ignore cleanup errors.
      }
      room = null
    }
  }
}
