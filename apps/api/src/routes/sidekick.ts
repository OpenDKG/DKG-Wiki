// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import * as Y from 'yjs'
import type { NodeStore, PrincipalRow, WhiteboardStore } from '@opendkg/db'
import type { Action } from '@opendkg/identity'

export const DEFAULT_SIDEKICK_URL = 'http://127.0.0.1:43110'
const MAX_SIDEKICK_TITLE_CHARS = 72
const MAX_SIDEKICK_STICKY_CHARS = 180
const MAX_SIDEKICK_BODY_CHARS = 320
const MAX_SIDEKICK_TAGS = 4
const MAX_SYNC_PUSHBACK_BATCH = 5

/**
 * Condenses Wiki content before sending it to DKG Sidekick so the lightweight
 * floating companion never receives bulky documents, code blocks, or long dumps.
 */
export function compactForSidekick(input: {
  mode: 'note' | 'sticky' | 'plan' | 'reminder' | 'handoff'
  title: string
  body: string
  tags?: string[]
  wikiLink?: string
}): { title: string; body: string; tags: string[]; compacted: boolean; originalLength: number } {
  const originalLength = input.body.length
  const cleanTitle = input.title
    .replace(/^#+\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
  const title =
    cleanTitle.length > MAX_SIDEKICK_TITLE_CHARS
      ? `${cleanTitle.slice(0, MAX_SIDEKICK_TITLE_CHARS - 1).trimEnd()}…`
      : cleanTitle || 'Wiki Item'

  // Strip fenced code blocks, markdown images, and heavy formatting for quick glance
  const stripped = input.body
    .replace(/```[\s\S]*?```/g, '[code snippet]')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, '[image]')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  const maxChars = input.mode === 'sticky' ? MAX_SIDEKICK_STICKY_CHARS : MAX_SIDEKICK_BODY_CHARS
  let compacted = cleanTitle.length > MAX_SIDEKICK_TITLE_CHARS || stripped.length > maxChars || stripped.length !== originalLength
  let body = stripped
  if (body.length > maxChars) {
    body = `${body.slice(0, maxChars - 1).trimEnd()}…`
    compacted = true
  }
  if (input.mode === 'sticky') {
    const lines = body.split('\n').filter((l) => l.trim().length > 0)
    if (lines.length > 3) {
      body = `${lines.slice(0, 3).join('\n')}…`
      compacted = true
    }
  }
  if (compacted && input.wikiLink) {
    body = `${body}\n↗ Full in Wiki: ${input.wikiLink}`
  }

  const tags = Array.from(
    new Set(
      (input.tags ?? ['from-wiki'])
        .map((t) => t.trim().slice(0, 24))
        .filter(Boolean)
    )
  ).slice(0, MAX_SIDEKICK_TAGS)

  return { title, body, tags, compacted, originalLength }
}

export interface SidekickBridgeState {
  url: string
  token: string | null
  manualOverride?: boolean
  autoPairedFrom?: string | null
}

function appLocalDataDir(id: string): string {
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), id)
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', id)
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), id)
}

function isPidAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    return code === 'EPERM' ? false : false
  }
}

/**
 * Auto-discovers a locally running DKG Sidekick daemon from its official
 * OS-user-private `connection.json` file so users never have to copy-paste
 * bearer tokens across installs/restarts on the same machine.
 */
export function discoverLocalSidekickConnection(
  state: SidekickBridgeState
): { url: string; token: string; source: string } | null {
  if (state.manualOverride) return null
  const candidates = Array.from(
    new Set(
      [
        process.env.DKG_MINI_CONNECTION_FILE?.trim()
          ? path.resolve(process.env.DKG_MINI_CONNECTION_FILE.trim())
          : null,
        process.env.DKG_MINI_DATA_DIR?.trim()
          ? path.join(path.resolve(process.env.DKG_MINI_DATA_DIR.trim()), 'connection.json')
          : null,
        path.join(appLocalDataDir('org.opendkg.sidekick'), 'connection.json'),
        path.join(os.homedir(), '.dkg-mini', 'connection.json'),
        path.join(appLocalDataDir('org.origintrail.dkgmini'), 'connection.json')
      ].filter((p): p is string => Boolean(p))
    )
  )

  let best: { url: string; token: string; source: string; updatedAt: string; alive: boolean } | null = null
  for (const file of candidates) {
    try {
      const raw = fs.readFileSync(file, 'utf8')
      const parsed = JSON.parse(raw) as {
        url?: unknown
        token?: unknown
        pid?: unknown
        updatedAt?: unknown
      }
      if (typeof parsed.url !== 'string' || typeof parsed.token !== 'string' || !parsed.token.trim()) {
        continue
      }
      const normalizedUrl = validateSidekickUrl(parsed.url)
      const alive = isPidAlive(parsed.pid)
      const updatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : ''
      if (
        !best ||
        (alive && !best.alive) ||
        (alive === best.alive && updatedAt > best.updatedAt)
      ) {
        best = {
          url: normalizedUrl,
          token: parsed.token.trim(),
          source: file,
          updatedAt,
          alive
        }
      }
    } catch {
      // Missing or unreadable candidate — skip
    }
  }

  if (best) {
    state.url = best.url
    state.token = best.token
    state.autoPairedFrom = best.source
    return { url: best.url, token: best.token, source: best.source }
  }
  return null
}

export interface SidekickRouteContext {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly segments: readonly string[]
  readonly principal: PrincipalRow | null
  readonly store: NodeStore
  readonly whiteboards?: WhiteboardStore
  readonly bridgeState: SidekickBridgeState
  readonly fetchFn?: typeof fetch
  readonly denied: (action: Action, workspaceId: string, moduleId?: string | null) => Promise<boolean>
  readonly sendJson: (response: ServerResponse, status: number, body: unknown) => void
  readonly sendProblem: (
    response: ServerResponse,
    status: number,
    code: string,
    title: string,
    detail?: string
  ) => void
  readonly readJsonBody: (request: IncomingMessage) => Promise<unknown>
}

export interface SidekickChatActionResult {
  tool: 'search' | 'create_note' | 'create_task' | 'create_page' | 'pin_whiteboard' | 'push_sidekick'
  label: string
  ok: boolean
  nodeId?: string
  sidekickItemId?: string
  detail?: string
}

function asObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error('body_must_be_object')
  }
  return body as Record<string, unknown>
}

function validateSidekickUrl(raw: string): string {
  const parsed = new URL(raw.trim())
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Sidekick URL must use http or https')
  }
  const host = parsed.hostname.toLowerCase()
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1'
  if (parsed.protocol === 'http:' && !isLoopback) {
    throw new Error('HTTP Sidekick URL is only allowed on localhost/127.0.0.1; use HTTPS for remote endpoints')
  }
  return parsed.toString().replace(/\/+$/, '')
}

function sidekickHeaders(token: string | null): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (token) headers['authorization'] = `Bearer ${token}`
  return headers
}

function mapWikiTypeToSidekickMode(nodeType: string): 'note' | 'sticky' | 'plan' | 'reminder' | 'handoff' {
  switch (nodeType) {
    case 'task':
      return 'plan'
    case 'handoff':
      return 'handoff'
    default:
      return 'note'
  }
}

function mapSidekickModeToWikiType(mode: string): 'note' | 'task' | 'handoff' {
  switch (mode) {
    case 'plan':
    case 'reminder':
      return 'task'
    case 'handoff':
      return 'handoff'
    default:
      return 'note'
  }
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  targetUrl: string,
  init: RequestInit,
  timeoutMs = 3500
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetchImpl(targetUrl, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function checkSidekickHealth(state: SidekickBridgeState, fetchImpl: typeof fetch) {
  const checkedAt = new Date().toISOString()
  try {
    const res = await fetchWithTimeout(fetchImpl, `${state.url}/api/health`, {
      method: 'GET',
      headers: sidekickHeaders(state.token)
    })
    if (!res.ok) {
      return {
        url: state.url,
        reachable: false,
        hasToken: Boolean(state.token),
        lastError: `Sidekick returned HTTP ${res.status}`,
        checkedAt
      }
    }
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
    return {
      url: state.url,
      reachable: true,
      hasToken: Boolean(state.token),
      version: typeof data.version === 'string' ? data.version : undefined,
      checkedAt
    }
  } catch (err) {
    return {
      url: state.url,
      reachable: false,
      hasToken: Boolean(state.token),
      lastError: err instanceof Error ? err.message : 'Unable to reach Sidekick daemon',
      checkedAt
    }
  }
}

async function pushItemToSidekick(
  state: SidekickBridgeState,
  fetchImpl: typeof fetch,
  input: {
    existingItemId?: string | null
    mode: 'note' | 'sticky' | 'plan' | 'reminder' | 'handoff'
    title: string
    body: string
    tags?: string[]
    dueAt?: string
    wikiLink?: string
  }
): Promise<{
  ok: boolean
  item?: Record<string, unknown>
  itemId?: string
  compacted?: boolean
  error?: string
}> {
  const compact = compactForSidekick({
    mode: input.mode,
    title: input.title,
    body: input.body,
    tags: input.tags,
    wikiLink: input.wikiLink
  })
  try {
    if (input.existingItemId) {
      const res = await fetchWithTimeout(
        fetchImpl,
        `${state.url}/api/items/${encodeURIComponent(input.existingItemId)}`,
        {
          method: 'PATCH',
          headers: sidekickHeaders(state.token),
          body: JSON.stringify({
            title: compact.title,
            body: compact.body,
            tags: compact.tags,
            ...(input.dueAt ? { dueAt: input.dueAt } : {})
          })
        }
      )
      if (res.ok) {
        const item = (await res.json().catch(() => ({}))) as Record<string, unknown>
        return {
          ok: true,
          item,
          itemId: typeof item.id === 'string' ? item.id : input.existingItemId,
          compacted: compact.compacted
        }
      }
    }

    const res = await fetchWithTimeout(fetchImpl, `${state.url}/api/items`, {
      method: 'POST',
      headers: sidekickHeaders(state.token),
      body: JSON.stringify({
        mode: input.mode,
        title: compact.title,
        body: compact.body,
        tags: compact.tags,
        ...(input.dueAt ? { dueAt: input.dueAt } : {})
      })
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      return { ok: false, error: `Sidekick returned HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ''}` }
    }
    const raw = (await res.json().catch(() => ({}))) as Record<string, unknown>
    const item = (raw.item && typeof raw.item === 'object' ? raw.item : raw) as Record<string, unknown>
    return {
      ok: true,
      item,
      itemId: typeof item.id === 'string' ? item.id : undefined,
      compacted: compact.compacted
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Failed to reach Sidekick daemon' }
  }
}

export async function handleSidekickRoutes(ctx: SidekickRouteContext): Promise<boolean> {
  const { request, response, segments, principal, store, whiteboards, bridgeState, sendJson, sendProblem } = ctx
  if (segments[0] !== 'api' || segments[1] !== 'v1' || segments[2] !== 'sidekick') return false

  if (!principal) {
    sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
    return true
  }

  const fetchImpl = ctx.fetchFn ?? fetch

  // Auto-discover local Sidekick connection.json (survives reinstalls/restarts with zero manual token entry)
  if (!bridgeState.manualOverride) {
    discoverLocalSidekickConnection(bridgeState)
  }

  // GET /api/v1/sidekick/status
  if (segments.length === 4 && segments[3] === 'status' && request.method === 'GET') {
    const status = await checkSidekickHealth(bridgeState, fetchImpl)
    sendJson(response, 200, {
      ...status,
      autoPaired: Boolean(bridgeState.autoPairedFrom && !bridgeState.manualOverride)
    })
    return true
  }

  // PATCH /api/v1/sidekick/settings
  if (segments.length === 4 && segments[3] === 'settings' && request.method === 'PATCH') {
    const body = asObject(await ctx.readJsonBody(request))
    if (body.autoDiscover === true) {
      bridgeState.manualOverride = false
      discoverLocalSidekickConnection(bridgeState)
    } else {
      if (typeof body.url === 'string' && body.url.trim()) {
        try {
          bridgeState.url = validateSidekickUrl(body.url)
          bridgeState.manualOverride = true
        } catch (err) {
          sendProblem(response, 400, 'invalid_url', err instanceof Error ? err.message : 'Invalid Sidekick URL')
          return true
        }
      }
      if (body.clearToken === true) {
        bridgeState.token = null
        bridgeState.manualOverride = true
      } else if (typeof body.token === 'string' && body.token.trim()) {
        bridgeState.token = body.token.trim()
        bridgeState.manualOverride = true
      }
    }
    const status = await checkSidekickHealth(bridgeState, fetchImpl)
    sendJson(response, 200, {
      ...status,
      autoPaired: Boolean(bridgeState.autoPairedFrom && !bridgeState.manualOverride)
    })
    return true
  }

  // POST /api/v1/sidekick/push (Wiki -> Sidekick)
  if (segments.length === 4 && segments[3] === 'push' && request.method === 'POST') {
    const body = asObject(await ctx.readJsonBody(request))
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
    const nodeId = typeof body.nodeId === 'string' ? body.nodeId : ''

    let title = typeof body.title === 'string' ? body.title.trim() : ''
    let itemBody = typeof body.body === 'string' ? body.body : ''
    let mode =
      body.mode === 'note' ||
      body.mode === 'sticky' ||
      body.mode === 'plan' ||
      body.mode === 'reminder' ||
      body.mode === 'handoff'
        ? body.mode
        : ('note' as 'note' | 'sticky' | 'plan' | 'reminder' | 'handoff')
    let existingSidekickId: string | null = null
    let linkedNode: Awaited<ReturnType<NodeStore['get']>> = null

    if (nodeId) {
      linkedNode = await store.get(nodeId)
      if (!linkedNode || linkedNode.deletedAt !== null) {
        sendProblem(response, 404, 'not_found', 'Workspace node not found')
        return true
      }
      if (await ctx.denied('read', linkedNode.workspaceId, linkedNode.moduleId)) return true
      title = title || linkedNode.title || linkedNode.key
      itemBody = itemBody || linkedNode.body || title
      if (!body.mode) mode = mapWikiTypeToSidekickMode(linkedNode.type)
      existingSidekickId =
        typeof linkedNode.meta.sidekickItemId === 'string'
          ? linkedNode.meta.sidekickItemId
          : typeof linkedNode.meta.sourceId === 'string'
            ? linkedNode.meta.sourceId
            : null
    } else {
      if (workspaceId && (await ctx.denied('read', workspaceId, null))) return true
      if (!title && !itemBody) {
        sendProblem(response, 400, 'invalid_body', 'Either nodeId or title/body is required')
        return true
      }
      title = title || itemBody.slice(0, 80)
    }

    const tags = Array.isArray(body.tags)
      ? body.tags.filter((t): t is string => typeof t === 'string')
      : ['from-wiki']

    const wikiOrigin = `http://${request.headers.host || '127.0.0.1:3929'}`
    const wikiLink = linkedNode
      ? linkedNode.type === 'page'
        ? `${wikiOrigin}/p/${encodeURIComponent(linkedNode.key)}`
        : linkedNode.type === 'task'
          ? `${wikiOrigin}/board`
          : `${wikiOrigin}/notes`
      : undefined

    const dueAt = typeof body.dueAt === 'string' && body.dueAt.trim() ? body.dueAt.trim() : undefined

    const pushed = await pushItemToSidekick(bridgeState, fetchImpl, {
      existingItemId: existingSidekickId,
      mode,
      title,
      body: itemBody,
      tags,
      dueAt,
      wikiLink
    })
    if (!pushed.ok) {
      sendJson(response, 502, { ok: false, sidekickUrl: bridgeState.url, error: pushed.error })
      return true
    }

    if (linkedNode && pushed.itemId) {
      await store
        .update({
          id: linkedNode.id,
          expectedVersion: linkedNode.version,
          authorPrincipalId: principal.id,
          patch: {
            meta: {
              ...linkedNode.meta,
              sidekickItemId: pushed.itemId,
              lastPushedToSidekickAt: new Date().toISOString()
            }
          }
        })
        .catch(() => undefined)
    }

    const auditWs = linkedNode?.workspaceId ?? workspaceId
    if (auditWs) {
      await store
        .recordEvent({
          workspaceId: auditWs,
          type: 'sidekick.pushed',
          principalId: principal.id,
          nodeId: linkedNode?.id ?? null,
          payload: {
            sidekickItemId: pushed.itemId ?? null,
            mode,
            title
          }
        })
        .catch(() => undefined)
    }

    sendJson(response, 200, {
      ok: true,
      sidekickUrl: bridgeState.url,
      sidekickItemId: pushed.itemId,
      compacted: Boolean(pushed.compacted),
      item: pushed.item
    })
    return true
  }

  // POST /api/v1/sidekick/pull or /api/v1/sidekick/sync (Sidekick <-> Wiki)
  if (
    segments.length === 4 &&
    (segments[3] === 'pull' || segments[3] === 'sync') &&
    request.method === 'POST'
  ) {
    const isTwoWay = segments[3] === 'sync'
    const body = asObject(await ctx.readJsonBody(request))
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
    const projectId = typeof body.projectId === 'string' ? body.projectId : ''
    const moduleId = typeof body.moduleId === 'string' ? body.moduleId : null
    if (!workspaceId || !projectId) {
      sendProblem(response, 400, 'invalid_body', 'workspaceId and projectId are required')
      return true
    }
    if (await ctx.denied('write', workspaceId, moduleId)) return true

    let pulled = 0
    let updated = 0
    let pushedBack = 0
    let pullError: string | undefined

    try {
      const res = await fetchWithTimeout(fetchImpl, `${bridgeState.url}/api/items`, {
        method: 'GET',
        headers: sidekickHeaders(bridgeState.token)
      })
      if (!res.ok) {
        sendJson(response, 502, {
          ok: false,
          error: `Sidekick returned HTTP ${res.status}`,
          pulled: 0,
          updated: 0,
          pushedBack: 0
        })
        return true
      }
      const raw = (await res.json()) as unknown
      const items = Array.isArray(raw)
        ? raw
        : typeof raw === 'object' && raw !== null && Array.isArray((raw as { items?: unknown }).items)
          ? ((raw as { items: unknown[] }).items)
          : []

      const existingNodes = await store.list({ workspaceId, limit: 500 })
      const bySidekickId = new Map<string, (typeof existingNodes)[number]>()
      for (const n of existingNodes) {
        const sid =
          typeof n.meta.sidekickItemId === 'string'
            ? n.meta.sidekickItemId
            : typeof n.meta.sourceId === 'string'
              ? n.meta.sourceId
              : null
        if (sid) bySidekickId.set(sid, n)
      }

      for (const rawItem of items) {
        if (!rawItem || typeof rawItem !== 'object') continue
        const rec = rawItem as Record<string, unknown>
        const sid = typeof rec.id === 'string' ? rec.id : ''
        if (!sid) continue
        const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : 'Sidekick Capture'
        const itemBody = typeof rec.body === 'string' ? rec.body : ''
        const mode = typeof rec.mode === 'string' ? rec.mode : 'note'
        const wikiType = mapSidekickModeToWikiType(mode)
        const tags = Array.isArray(rec.tags) ? rec.tags.filter((t): t is string => typeof t === 'string') : []

        const existing = bySidekickId.get(sid)
        if (existing) {
          const itemUpdatedAt = typeof rec.updatedAt === 'string' ? rec.updatedAt : ''
          if (isTwoWay && pushedBack < MAX_SYNC_PUSHBACK_BATCH && existing.updatedAt > itemUpdatedAt && itemUpdatedAt) {
            const pushed = await pushItemToSidekick(bridgeState, fetchImpl, {
              existingItemId: sid,
              mode: mapWikiTypeToSidekickMode(existing.type),
              title: existing.title,
              body: existing.body,
              tags
            })
            if (pushed.ok) pushedBack += 1
          } else if (existing.title !== title || existing.body !== itemBody) {
            await store.update({
              id: existing.id,
              expectedVersion: existing.version,
              authorPrincipalId: principal.id,
              patch: {
                title,
                body: itemBody,
                meta: {
                  ...existing.meta,
                  sourceType: 'dkg-mini',
                  sourceId: sid,
                  sidekickItemId: sid,
                  tags
                }
              }
            })
            updated += 1
          }
        } else {
          await store.create({
            type: wikiType,
            workspaceId,
            projectId,
            moduleId,
            key: `sidekick/${sid.slice(0, 12)}-${randomUUID().slice(0, 4)}`,
            title,
            body: itemBody,
            status: wikiType === 'task' ? 'backlog' : wikiType === 'handoff' ? 'sent' : 'active',
            createdBy: principal.id,
            meta: {
              sourceType: 'dkg-mini',
              sourceId: sid,
              sidekickItemId: sid,
              tags,
              ...(wikiType === 'handoff' ? { toPrincipalId: principal.id, blockers: [], nextSteps: [] } : {})
            }
          })
          pulled += 1
        }
      }
    } catch (err) {
      pullError = err instanceof Error ? err.message : 'Unable to reach Sidekick daemon'
    }

    if (pullError) {
      sendJson(response, 502, { ok: false, error: pullError, pulled, updated, pushedBack })
      return true
    }

    sendJson(response, 200, {
      ok: true,
      mode: isTwoWay ? 'two-way' : 'pull',
      pulled,
      updated,
      pushedBack
    })
    return true
  }

  // POST /api/v1/sidekick/chat (Advanced Sidekick Assistant Chat bound to Wiki tools)
  if (segments.length === 4 && segments[3] === 'chat' && request.method === 'POST') {
    const body = asObject(await ctx.readJsonBody(request))
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
    const projectId = typeof body.projectId === 'string' ? body.projectId : ''
    const moduleId = typeof body.moduleId === 'string' ? body.moduleId : null
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
    const enabledTools = new Set<string>(
      Array.isArray(body.tools)
        ? body.tools.filter((t): t is string => typeof t === 'string')
        : ['search', 'create_note', 'create_task', 'create_page', 'pin_whiteboard', 'push_sidekick']
    )

    if (!workspaceId || !prompt) {
      sendProblem(response, 400, 'invalid_body', 'workspaceId and prompt are required')
      return true
    }
    if (await ctx.denied('read', workspaceId, moduleId)) return true

    const executedActions: SidekickChatActionResult[] = []
    const lower = prompt.toLowerCase()

    // 1. Always gather relevant workspace context when `search` tool is enabled
    let contextNodes: Array<{ id: string; type: string; key: string; title: string; status: string }> = []
    if (enabledTools.has('search')) {
      const searchTerms = prompt.replace(/^\/(search|task|note|wiki|board|sidekick)\s*/i, '').trim()
      const matches = searchTerms
        ? await store.search({ workspaceId, q: searchTerms.slice(0, 80), limit: 8 }).catch(() => [])
        : []
      const fallback = matches.length > 0 ? matches : (await store.list({ workspaceId, limit: 8 }))
      contextNodes = fallback.slice(0, 6).map((n) => ({
        id: n.id,
        type: n.type,
        key: n.key,
        title: n.title || n.key,
        status: n.status
      }))
      executedActions.push({
        tool: 'search',
        label: `Searched workspace (${contextNodes.length} relevant item${contextNodes.length === 1 ? '' : 's'})`,
        ok: true
      })
    }

    // 2. Execute explicit slash-command or intent-matched Wiki tools
    const canWrite = projectId && !(await ctx.denied('write', workspaceId, moduleId).catch(() => true))

    if (canWrite && enabledTools.has('create_task') && (lower.startsWith('/task ') || lower.startsWith('create task'))) {
      const taskTitle = prompt.replace(/^(\/task|create task:?)\s*/i, '').trim() || 'New Task from Sidekick Chat'
      const created = await store.create({
        type: 'task',
        workspaceId,
        projectId,
        moduleId,
        key: `task/chat-${randomUUID().slice(0, 6)}`,
        title: taskTitle.slice(0, 120),
        body: `Created via Sidekick Chat by ${principal.displayName}.`,
        status: 'backlog',
        createdBy: principal.id,
        meta: { acceptanceCriteria: ['Created from Sidekick Assistant Chat'] }
      })
      executedActions.push({
        tool: 'create_task',
        label: `Created Task "${created.title}"`,
        ok: true,
        nodeId: created.id
      })
    }

    if (canWrite && enabledTools.has('create_note') && (lower.startsWith('/note ') || lower.startsWith('create note'))) {
      const noteText = prompt.replace(/^(\/note|create note:?)\s*/i, '').trim() || 'Quick Note'
      const created = await store.create({
        type: 'note',
        workspaceId,
        projectId,
        moduleId,
        key: `note/chat-${randomUUID().slice(0, 6)}`,
        title: noteText.slice(0, 80),
        body: noteText,
        status: 'active',
        createdBy: principal.id,
        meta: { sourceType: 'sidekick-chat', tags: ['sidekick-chat'] }
      })
      executedActions.push({
        tool: 'create_note',
        label: `Saved Note "${created.title}"`,
        ok: true,
        nodeId: created.id
      })
    }

    if (canWrite && enabledTools.has('create_page') && (lower.startsWith('/wiki ') || lower.startsWith('draft wiki'))) {
      const pageTitle = prompt.replace(/^(\/wiki|draft wiki:?)\s*/i, '').trim() || 'Draft Page'
      const slug =
        pageTitle
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 36) || 'draft'
      const created = await store.create({
        type: 'page',
        workspaceId,
        projectId,
        moduleId,
        key: `wiki/${slug}-${randomUUID().slice(0, 4)}`,
        title: pageTitle.slice(0, 120),
        body: `# ${pageTitle}\n\nDrafted from Sidekick Chat.\n`,
        status: 'draft',
        createdBy: principal.id,
        meta: {}
      })
      executedActions.push({
        tool: 'create_page',
        label: `Drafted Wiki Page "${created.title}"`,
        ok: true,
        nodeId: created.id
      })
    }

    if (canWrite && whiteboards && enabledTools.has('pin_whiteboard') && lower.startsWith('/board ')) {
      const stickyText = prompt.replace(/^\/board\s*/i, '').trim() || 'Idea from Sidekick Chat'
      const boards = await whiteboards.listWhiteboards(workspaceId, moduleId ?? undefined)
      const targetBoard = boards[0]
      if (targetBoard) {
        const state = await whiteboards.getState(targetBoard.id)
        const doc = new Y.Doc()
        try {
          if (state?.stateBase64) {
            const bytes = Uint8Array.from(Buffer.from(state.stateBase64, 'base64'))
            if (bytes.length > 0) Y.applyUpdate(doc, bytes)
          }
          const prevSv = Y.encodeStateVector(doc)
          const elId = `el_${randomUUID().slice(0, 8)}`
          const now = new Date().toISOString()
          doc.transact(() => {
            doc.getMap<Record<string, unknown>>('elements').set(elId, {
              id: elId,
              kind: 'sticky',
              x: 160 + Math.floor(Math.random() * 140),
              y: 140 + Math.floor(Math.random() * 100),
              w: 200,
              h: 120,
              text: stickyText,
              fill: '#e9d5ff',
              stroke: '#9333ea',
              fontSize: 'md',
              createdBy: principal.id,
              createdByName: principal.displayName,
              createdByKind: principal.kind,
              createdAt: now,
              updatedBy: principal.id,
              updatedByName: principal.displayName,
              updatedByKind: principal.kind,
              updatedAt: now
            })
            doc.getArray<string>('order').push([elId])
          })
          const delta = Y.encodeStateAsUpdate(doc, prevSv)
          await whiteboards.appendUpdate({
            whiteboardId: targetBoard.id,
            updateBase64: Buffer.from(delta).toString('base64'),
            authorPrincipalId: principal.id
          })
          executedActions.push({
            tool: 'pin_whiteboard',
            label: `Pinned sticky to Whiteboard "${targetBoard.title}"`,
            ok: true,
            nodeId: targetBoard.nodeId
          })
        } finally {
          doc.destroy()
        }
      }
    }

    if (enabledTools.has('push_sidekick') && (lower.startsWith('/sidekick ') || lower.startsWith('/remind '))) {
      const isReminder = lower.startsWith('/remind ')
      const msg = prompt.replace(/^\/(sidekick|remind)\s*/i, '').trim()
      const dueAt = isReminder ? new Date(Date.now() + 3_600_000).toISOString() : undefined
      const pushed = await pushItemToSidekick(bridgeState, fetchImpl, {
        mode: isReminder ? 'reminder' : 'note',
        title: msg.slice(0, 72),
        body: msg,
        tags: isReminder ? ['reminder', 'from-wiki'] : ['from-wiki-chat'],
        dueAt
      })
      executedActions.push({
        tool: 'push_sidekick',
        label: pushed.ok
          ? isReminder
            ? 'Sent reminder to DKG Sidekick'
            : 'Sent to DKG Sidekick'
          : `Sidekick unreachable (${pushed.error ?? 'offline'})`,
        ok: pushed.ok,
        sidekickItemId: pushed.itemId
      })
    }

    // 3. Try live Sidekick AI Assist if reachable; otherwise provide crisp grounded workspace response
    let reply = ''
    let usedSidekickAi = false
    let provider = 'workspace-local'

    const contextSummary = contextNodes
      .map((n) => `- [${n.type}] ${n.title} (${n.status})`)
      .join('\n')

    try {
      const aiRes = await fetchWithTimeout(
        fetchImpl,
        `${bridgeState.url}/api/ai/assist`,
        {
          method: 'POST',
          headers: sidekickHeaders(bridgeState.token),
          body: JSON.stringify({
            mode: 'note',
            prompt,
            context: contextSummary
              ? `OpenDKG Workspace Context:\n${contextSummary}\n\nExecuted Wiki Tools:\n${executedActions.map((a) => `- ${a.label}`).join('\n')}`
              : undefined
          })
        },
        6000
      )
      if (aiRes.ok) {
        const aiData = (await aiRes.json().catch(() => ({}))) as Record<string, unknown>
        const candidate =
          typeof aiData.body === 'string' && aiData.body.trim()
            ? aiData.body.trim()
            : typeof aiData.reply === 'string' && aiData.reply.trim()
              ? aiData.reply.trim()
              : typeof aiData.draft === 'string' && aiData.draft.trim()
                ? aiData.draft.trim()
                : ''
        if (candidate) {
          reply = candidate
          usedSidekickAi = true
          provider = typeof aiData.provider === 'string' ? `sidekick:${aiData.provider}` : 'sidekick-ai'
        }
      }
    } catch {
      // Sidekick daemon offline — fall back cleanly to grounded local response
    }

    if (!reply) {
      const actionLines = executedActions
        .filter((a) => a.tool !== 'search')
        .map((a) => `• ${a.label}`)
      if (actionLines.length > 0) {
        reply = `Done:\n${actionLines.join('\n')}`
      } else if (contextNodes.length > 0) {
        reply = `Found ${contextNodes.length} relevant workspace item(s):\n${contextSummary}\n\nTip: Use /task, /note, /wiki, /board, or /sidekick to execute Wiki & Sidekick tools directly.`
      } else {
        reply =
          'No matching items yet. Try `/task <title>`, `/note <text>`, `/wiki <title>`, `/board <sticky>`, or `/sidekick <message>` to run workspace tools.'
      }
    }

    sendJson(response, 200, {
      reply,
      provider,
      usedSidekickAi,
      citations: contextNodes,
      executedActions
    })
    return true
  }

  return false
}
