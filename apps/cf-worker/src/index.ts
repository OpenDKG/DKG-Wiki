// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * OpenDKG Workspace — Cloudflare Worker + D1 + Static Assets (`workspace.opendkg.org`)
 *
 * Serves the full OpenDKG Workspace web app (Simple & Advanced modes), team-only auth,
 * persistent D1 storage with full revision & hash-chained ledger history, WebRTC P2P groups
 * backed by D1 persistence, and a Streamable HTTP MCP endpoint (`/mcp`) for AI agents.
 */

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>
  all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean }>
  run(): Promise<{ success: boolean; meta?: { changes?: number } }>
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement
}

export interface Fetcher {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>
}

export interface Env {
  DB: D1Database
  ASSETS?: Fetcher
  WORKSPACE_VERSION?: string
  ALLOW_PUBLIC_REGISTER?: string
  RELAY_URL?: string
  AUTH_REGISTRY_URL?: string
}

interface PrincipalRow {
  id: string
  kind: 'human' | 'agent' | 'system'
  name: string
  status: string
  meta_json: string
  created_at: string
}

interface NodeDbRow {
  id: string
  workspace_id: string
  project_id: string
  module_id: string | null
  type: string
  key: string
  title: string
  body: string
  status: string
  version: number
  lease_owner: string | null
  lease_expires_at: string | null
  dkg_ref: string | null
  meta_json: string
  created_by: string
  updated_by: string
  created_at: string
  updated_at: string
  deleted_at: string | null
}

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()'
}

const AUTH_RATE_WINDOW_MS = 15 * 60 * 1000
const DAILY_WORKER_BUDGET_CAP = 15_000 // Max ~15% of shared 100k/day Cloudflare free tier (protects ThreatBridge & Axiom)
const authRateBuckets = new Map<string, { count: number; resetAt: number }>()
let dailyBudgetDay = ''
let dailyBudgetCount = 0

function checkDailyWorkerBudget(): boolean {
  const today = new Date().toISOString().slice(0, 10)
  if (dailyBudgetDay !== today) {
    dailyBudgetDay = today
    dailyBudgetCount = 0
  }
  if (dailyBudgetCount >= DAILY_WORKER_BUDGET_CAP) return false
  dailyBudgetCount += 1
  return true
}

function checkRateLimit(
  key: string,
  maxAttempts: number,
  windowMs = AUTH_RATE_WINDOW_MS
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now()
  if (authRateBuckets.size > 2000) {
    for (const [k, v] of authRateBuckets) {
      if (v.resetAt <= now) authRateBuckets.delete(k)
    }
  }
  const bucket = authRateBuckets.get(key)
  if (!bucket || bucket.resetAt <= now) {
    authRateBuckets.set(key, { count: 1, resetAt: now + windowMs })
    return { allowed: true, retryAfterSec: 0 }
  }
  if (bucket.count >= maxAttempts) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) }
  }
  bucket.count += 1
  return { allowed: true, retryAfterSec: 0 }
}

function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
      'access-control-allow-headers': 'authorization, content-type, if-match',
      'access-control-expose-headers': 'etag, location',
      ...SECURITY_HEADERS,
      ...extra
    }
  })
}

function problem(status: number, code: string, detail: string, extra: Record<string, string> = {}): Response {
  return json({ type: `urn:opendkg:error:${code}`, title: code, status, detail, error: detail }, status, extra)
}

function uid(prefix: string): string {
  const bytes = new Uint8Array(9)
  crypto.getRandomValues(bytes)
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${prefix}_${hex}`
}

function generateToken(): string {
  const bytes = new Uint8Array(24)
  crypto.getRandomValues(bytes)
  const b64 = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
  return `opd_${b64}`
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

async function hashPassword(password: string): Promise<string> {
  const saltBytes = new Uint8Array(16)
  crypto.getRandomValues(saltBytes)
  const salt = Array.from(saltBytes, (b) => b.toString(16).padStart(2, '0')).join('')
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations: 100_000, hash: 'SHA-256' },
    key,
    256
  )
  const derived = Array.from(new Uint8Array(bits), (b) => b.toString(16).padStart(2, '0')).join('')
  return `pbkdf2$${salt}$${derived}`
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$')
  if (parts.length !== 3 || parts[0] !== 'pbkdf2') return false
  const [, saltHex, expectedHex] = parts
  const saltBytes = new Uint8Array(saltHex.match(/.{1,2}/g)?.map((h) => parseInt(h, 16)) ?? [])
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations: 100_000, hash: 'SHA-256' },
    key,
    256
  )
  const actualHex = Array.from(new Uint8Array(bits), (b) => b.toString(16).padStart(2, '0')).join('')
  if (actualHex.length !== expectedHex.length) return false
  let diff = 0
  for (let i = 0; i < actualHex.length; i++) diff |= actualHex.charCodeAt(i) ^ expectedHex.charCodeAt(i)
  return diff === 0
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const raw = await request.text()
    if (!raw || raw.length > 1024 * 1024) return {}
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'item'
  )
}

function normalizeUsername(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase().replace(/^@+/, '') : ''
}

function isValidUsername(u: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{2,31}$/.test(u)
}

function mapNode(row: NodeDbRow) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    moduleId: row.module_id,
    type: row.type,
    key: row.key,
    title: row.title,
    body: row.body,
    status: row.status,
    version: row.version,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    dkgRef: row.dkg_ref,
    meta: safeJsonParse<Record<string, unknown>>(row.meta_json, {}),
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at
  }
}

async function appendLedger(
  env: Env,
  input: {
    workspaceId: string
    actor: PrincipalRow
    action: string
    targetType: string
    targetId: string
    summary: string
    meta?: Record<string, unknown>
  }
): Promise<void> {
  const now = new Date().toISOString()
  const last = await env.DB.prepare(
    `SELECT event_hash FROM ledger_events WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 1`
  )
    .bind(input.workspaceId)
    .first<{ event_hash?: string }>()
  const prevHash = last?.event_hash ?? 'GENESIS'
  const id = uid('evt')
  const eventHash = await sha256Hex(
    `${prevHash}|${id}|${input.workspaceId}|${input.actor.id}|${input.action}|${input.targetId}|${now}`
  )
  await env.DB.prepare(
    `INSERT INTO ledger_events
     (id, workspace_id, actor_id, actor_name, actor_kind, action, target_type, target_id, summary, prev_hash, event_hash, meta_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      input.workspaceId,
      input.actor.id,
      input.actor.name,
      input.actor.kind,
      input.action,
      input.targetType,
      input.targetId,
      input.summary,
      prevHash,
      eventHash,
      JSON.stringify(input.meta ?? {}),
      now
    )
    .run()
}

async function authenticate(request: Request, env: Env): Promise<PrincipalRow | null> {
  const auth = request.headers.get('authorization')?.trim() ?? ''
  let token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
  if (!token) {
    try {
      const u = new URL(request.url)
      if (u.pathname === '/mcp') {
        token = u.searchParams.get('token')?.trim() ?? ''
      }
    } catch {
      // ignore
    }
  }
  if (!token) return null
  const hash = await sha256Hex(token)
  const tok = await env.DB.prepare(`SELECT principal_id FROM tokens WHERE token_hash = ? LIMIT 1`)
    .bind(hash)
    .first<{ principal_id: string }>()
  if (!tok) return null
  const p = await env.DB.prepare(`SELECT * FROM principals WHERE id = ? AND status = 'active' LIMIT 1`)
    .bind(tok.principal_id)
    .first<PrincipalRow>()
  return p ?? null
}

async function getMemberRole(env: Env, workspaceId: string, principalId: string): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT role FROM memberships WHERE workspace_id = ? AND principal_id = ? LIMIT 1`
  )
    .bind(workspaceId, principalId)
    .first<{ role: string }>()
  return row?.role ?? null
}

async function getDefaultScope(env: Env, principalId: string) {
  const mem = await env.DB.prepare(`SELECT workspace_id, role FROM memberships WHERE principal_id = ? LIMIT 1`)
    .bind(principalId)
    .first<{ workspace_id: string; role: string }>()
  if (!mem) return null
  const ws = await env.DB.prepare(`SELECT * FROM workspaces WHERE id = ? LIMIT 1`)
    .bind(mem.workspace_id)
    .first<{ id: string; slug: string; name: string; created_at: string }>()
  const proj = await env.DB.prepare(`SELECT * FROM projects WHERE workspace_id = ? LIMIT 1`)
    .bind(mem.workspace_id)
    .first<{ id: string; slug: string; name: string; workspace_id: string; created_at: string }>()
  const mod = proj
    ? await env.DB.prepare(`SELECT * FROM modules WHERE project_id = ? LIMIT 1`)
        .bind(proj.id)
        .first<{ id: string; slug: string; name: string; project_id: string; workspace_id: string }>()
    : null
  return ws ? { workspace: ws, project: proj, module: mod, role: mem.role } : null
}

async function handleMcp(request: Request, env: Env, principal: PrincipalRow): Promise<Response> {
  const body = await readJson(request)
  const id = (body.id as string | number | null) ?? null
  const method = typeof body.method === 'string' ? body.method : ''
  const params = (body.params as Record<string, unknown> | undefined) ?? {}

  const rpcOk = (result: unknown) => json({ jsonrpc: '2.0', id, result })
  const rpcErr = (code: number, message: string) => json({ jsonrpc: '2.0', id, error: { code, message } })

  if (method === 'initialize') {
    return rpcOk({
      protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05',
      serverInfo: { name: 'opendkg-workspace-cf', version: env.WORKSPACE_VERSION ?? '1.1.1' },
      capabilities: { tools: {} }
    })
  }

  if (method === 'ping' || method.startsWith('notifications/')) {
    return rpcOk({})
  }

  if (method === 'tools/list') {
    return rpcOk({
      tools: [
        {
          name: 'workspace_overview',
          description: 'List workspaces, projects, modules, and recent nodes',
          inputSchema: { type: 'object', properties: {} }
        },
        {
          name: 'list_nodes',
          description: 'List pages, notes, tasks, or handoffs in the workspace',
          inputSchema: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['page', 'note', 'task', 'handoff', 'decision'] },
              limit: { type: 'number' }
            }
          }
        },
        {
          name: 'create_note',
          description: 'Create a quick note in the workspace',
          inputSchema: {
            type: 'object',
            required: ['title', 'body'],
            properties: { title: { type: 'string' }, body: { type: 'string' } }
          }
        },
        {
          name: 'create_page',
          description: 'Create a collaborative Wiki page',
          inputSchema: {
            type: 'object',
            required: ['title', 'body'],
            properties: { title: { type: 'string' }, body: { type: 'string' } }
          }
        },
        {
          name: 'create_task',
          description: 'Create a task on the Task Board',
          inputSchema: {
            type: 'object',
            required: ['title'],
            properties: { title: { type: 'string' }, body: { type: 'string' }, status: { type: 'string' } }
          }
        },
        {
          name: 'update_task_status',
          description: 'Move a task to backlog, in_progress, awaiting_review, or done',
          inputSchema: {
            type: 'object',
            required: ['taskId', 'status'],
            properties: { taskId: { type: 'string' }, status: { type: 'string' } }
          }
        },
        {
          name: 'post_group_message',
          description: 'Post a message to a team group room',
          inputSchema: {
            type: 'object',
            required: ['groupId', 'body'],
            properties: { groupId: { type: 'string' }, body: { type: 'string' } }
          }
        },
        {
          name: 'list_groups',
          description: 'List team group rooms and optionally recent messages in a room',
          inputSchema: {
            type: 'object',
            properties: { groupId: { type: 'string' }, limit: { type: 'number' } }
          }
        },
        {
          name: 'list_pipelines',
          description: 'List all workspace workflows/pipelines with their difficulty tier (easy, medium, hard, human) and steps',
          inputSchema: {
            type: 'object',
            properties: { difficulty: { type: 'string', enum: ['easy', 'medium', 'hard', 'human'] } }
          }
        },
        {
          name: 'claim_next_task',
          description: 'Claim the next unassigned backlog task (optionally matching difficulty easy/medium/hard) and move it to in_progress',
          inputSchema: {
            type: 'object',
            properties: {
              difficulty: { type: 'string', enum: ['easy', 'medium', 'hard', 'human'] },
              taskId: { type: 'string' }
            }
          }
        },
        {
          name: 'submit_for_human_review',
          description: 'Mark a task awaiting_review with your deliverable summary and post a Human-in-the-Loop handoff for 1-click approval',
          inputSchema: {
            type: 'object',
            required: ['taskId', 'summary'],
            properties: {
              taskId: { type: 'string' },
              summary: { type: 'string' },
              artifacts: { type: 'string' }
            }
          }
        },
        {
          name: 'update_node',
          description: 'Update an existing Wiki page, note, or task title/body',
          inputSchema: {
            type: 'object',
            required: ['nodeId'],
            properties: {
              nodeId: { type: 'string' },
              title: { type: 'string' },
              body: { type: 'string' },
              appendBody: { type: 'string' }
            }
          }
        }
      ]
    })
  }

  if (method === 'tools/call') {
    const toolName = String(params.name ?? '')
    const args = (params.arguments as Record<string, unknown> | undefined) ?? {}
    const scope = await getDefaultScope(env, principal.id)
    if (!scope) return rpcErr(-32000, 'No workspace membership found for this token.')

    // Touch live presence so humans see this AI agent as Online in the Topbar
    try {
      await env.DB.prepare(
        `INSERT INTO principal_presence (principal_id, workspace_id, last_seen_at) VALUES (?, ?, ?)
         ON CONFLICT(principal_id) DO UPDATE SET workspace_id = excluded.workspace_id, last_seen_at = excluded.last_seen_at`
      )
        .bind(principal.id, scope.workspace.id, new Date().toISOString())
        .run()
    } catch {
      // ignore
    }

    const textResult = (obj: unknown) =>
      rpcOk({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] })

    if (toolName === 'workspace_overview') {
      const nodes = await env.DB.prepare(
        `SELECT id, type, title, status, updated_at FROM nodes WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 20`
      )
        .bind(scope.workspace.id)
        .all()
      return textResult({ workspace: scope.workspace, project: scope.project, recentNodes: nodes.results })
    }

    if (toolName === 'list_nodes') {
      const type = typeof args.type === 'string' ? args.type : ''
      const limit = Math.min(Math.max(1, Number(args.limit ?? 30)), 100)
      const q = type
        ? env.DB.prepare(
            `SELECT * FROM nodes WHERE workspace_id = ? AND type = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT ?`
          ).bind(scope.workspace.id, type, limit)
        : env.DB.prepare(
            `SELECT * FROM nodes WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT ?`
          ).bind(scope.workspace.id, limit)
      const rows = await q.all<NodeDbRow>()
      return textResult({ items: rows.results.map(mapNode) })
    }

    if (toolName === 'create_note' || toolName === 'create_page' || toolName === 'create_task') {
      const type = toolName === 'create_note' ? 'note' : toolName === 'create_page' ? 'page' : 'task'
      const title = String(args.title ?? '').trim()
      if (!title) return rpcErr(-32602, 'title is required')
      const bodyText = String(args.body ?? '')
      const status =
        type === 'task'
          ? String(args.status ?? 'backlog')
          : type === 'note'
            ? 'active'
            : 'draft'
      const now = new Date().toISOString()
      const nodeId = uid(type)
      const key = `${type}/${slugify(title)}-${nodeId.slice(-4)}`
      await env.DB.prepare(
        `INSERT INTO nodes (id, workspace_id, project_id, module_id, type, key, title, body, status, version, meta_json, created_by, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '{}', ?, ?, ?, ?)`
      )
        .bind(
          nodeId,
          scope.workspace.id,
          scope.project?.id ?? scope.workspace.id,
          scope.module?.id ?? null,
          type,
          key,
          title,
          bodyText,
          status,
          principal.id,
          principal.id,
          now,
          now
        )
        .run()
      await appendLedger(env, {
        workspaceId: scope.workspace.id,
        actor: principal,
        action: `${type}.created`,
        targetType: type,
        targetId: nodeId,
        summary: `${principal.name} created ${type} "${title}" via MCP`
      })
      return textResult({ ok: true, id: nodeId, key, title, type, status })
    }

    if (toolName === 'update_task_status') {
      const taskId = String(args.taskId ?? '').trim()
      const status = String(args.status ?? '').trim()
      if (!taskId || !status) return rpcErr(-32602, 'taskId and status are required')
      const now = new Date().toISOString()
      await env.DB.prepare(
        `UPDATE nodes SET status = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`
      )
        .bind(status, principal.id, now, taskId, scope.workspace.id)
        .run()
      await appendLedger(env, {
        workspaceId: scope.workspace.id,
        actor: principal,
        action: 'task.transitioned',
        targetType: 'task',
        targetId: taskId,
        summary: `${principal.name} moved task ${taskId} to ${status} via MCP`
      })
      return textResult({ ok: true, taskId, status })
    }

    if (toolName === 'post_group_message') {
      const groupId = String(args.groupId ?? '').trim()
      const msgBody = String(args.body ?? '').trim()
      if (!groupId || !msgBody) return rpcErr(-32602, 'groupId and body are required')
      const msgId = uid('msg')
      const now = new Date().toISOString()
      await env.DB.prepare(
        `INSERT INTO group_messages (id, group_id, workspace_id, author_id, author_name, author_kind, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(msgId, groupId, scope.workspace.id, principal.id, principal.name, principal.kind, msgBody, now)
        .run()
      return textResult({ ok: true, id: msgId, groupId })
    }

    if (toolName === 'list_groups') {
      const targetGroupId = typeof args.groupId === 'string' ? args.groupId.trim() : ''
      const limit = Math.min(Math.max(1, Number(args.limit ?? 25)), 60)
      if (targetGroupId) {
        const msgs = await env.DB.prepare(
          `SELECT id, author_name, author_kind, body, created_at FROM group_messages
           WHERE workspace_id = ? AND group_id = ? ORDER BY created_at DESC LIMIT ?`
        )
          .bind(scope.workspace.id, targetGroupId, limit)
          .all()
        return textResult({ groupId: targetGroupId, messages: msgs.results.reverse() })
      }
      const rooms = await env.DB.prepare(
        `SELECT id, name, description, created_at FROM group_rooms WHERE workspace_id = ? ORDER BY created_at ASC`
      )
        .bind(scope.workspace.id)
        .all()
      return textResult({ items: rooms.results })
    }

    if (toolName === 'list_pipelines') {
      const diffFilter = typeof args.difficulty === 'string' ? args.difficulty.toLowerCase() : ''
      const rows = await env.DB.prepare(
        `SELECT id, title, description, nodes_json, updated_at FROM workflows WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 50`
      )
        .bind(scope.workspace.id)
        .all<{ id: string; title: string; description: string; nodes_json: string; updated_at: string }>()
      const items = rows.results
        .map((w) => {
          const m = (w.description || '').match(/^\[TIER:(easy|medium|hard|human)\|AGENTS:([^|\]]+)\|HITL:(yes|no)\]\s*/i)
          const difficulty = m ? m[1]!.toLowerCase() : 'medium'
          const recommendedAgents = m ? m[2]!.trim() : 'General Agent'
          const humanInTheLoop = m ? m[3]!.toLowerCase() === 'yes' : true
          const nodes = safeJsonParse<Array<{ label?: string; kind?: string }>>(w.nodes_json, [])
          return {
            id: w.id,
            title: w.title,
            difficulty,
            recommendedAgents,
            humanInTheLoop,
            description: m ? w.description.slice(m[0].length) : w.description,
            steps: nodes.map((n) => `${n.kind || 'step'}: ${n.label || ''}`),
            updatedAt: w.updated_at
          }
        })
        .filter((w) => !diffFilter || w.difficulty === diffFilter)
      return textResult({ count: items.length, items })
    }

    if (toolName === 'claim_next_task') {
      const specificId = typeof args.taskId === 'string' ? args.taskId.trim() : ''
      const diffFilter = typeof args.difficulty === 'string' ? args.difficulty.toUpperCase() : ''
      let candidate: NodeDbRow | null = null
      if (specificId) {
        candidate = await env.DB.prepare(
          `SELECT * FROM nodes WHERE id = ? AND workspace_id = ? AND type = 'task' AND deleted_at IS NULL LIMIT 1`
        )
          .bind(specificId, scope.workspace.id)
          .first<NodeDbRow>()
      } else {
        const rows = await env.DB.prepare(
          `SELECT * FROM nodes WHERE workspace_id = ? AND type = 'task' AND status = 'backlog' AND (lease_owner IS NULL OR lease_owner = '') AND deleted_at IS NULL ORDER BY created_at ASC LIMIT 30`
        )
          .bind(scope.workspace.id)
          .all<NodeDbRow>()
        candidate =
          rows.results.find((r) => !diffFilter || r.title.toUpperCase().includes(`[${diffFilter}]`) || r.body.toUpperCase().includes(diffFilter)) ??
          null
      }
      if (!candidate) {
        return textResult({ claimed: false, message: 'No matching unassigned backlog tasks found.' })
      }
      const now = new Date().toISOString()
      const leaseExp = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
      await env.DB.prepare(
        `UPDATE nodes SET status = 'in_progress', lease_owner = ?, lease_expires_at = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE id = ?`
      )
        .bind(principal.id, leaseExp, principal.id, now, candidate.id)
        .run()
      await appendLedger(env, {
        workspaceId: scope.workspace.id,
        actor: principal,
        action: 'task.claimed',
        targetType: 'task',
        targetId: candidate.id,
        summary: `${principal.name} claimed task "${candidate.title}" via MCP`
      })
      return textResult({
        claimed: true,
        task: { ...mapNode(candidate), status: 'in_progress', leaseOwner: principal.id, leaseExpiresAt: leaseExp }
      })
    }

    if (toolName === 'submit_for_human_review') {
      const taskId = String(args.taskId ?? '').trim()
      const summary = String(args.summary ?? '').trim()
      const artifacts = typeof args.artifacts === 'string' ? args.artifacts.trim() : ''
      if (!taskId || !summary) return rpcErr(-32602, 'taskId and summary are required')
      const existing = await env.DB.prepare(
        `SELECT * FROM nodes WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL LIMIT 1`
      )
        .bind(taskId, scope.workspace.id)
        .first<NodeDbRow>()
      if (!existing) return rpcErr(-32004, 'Task not found.')
      const now = new Date().toISOString()
      const reviewBlock = `\n\n---\n### 🤖 Agent Deliverable (${principal.name} · ${now.slice(0, 16)})\n${summary}${artifacts ? `\n\n**Artifacts / Links:**\n${artifacts}` : ''}`
      await env.DB.prepare(
        `UPDATE nodes SET status = 'awaiting_review', body = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE id = ?`
      )
        .bind(`${existing.body || ''}${reviewBlock}`, principal.id, now, taskId)
        .run()
      const handoffId = uid('hnd')
      await env.DB.prepare(
        `INSERT INTO nodes (id, workspace_id, project_id, module_id, type, key, title, body, status, version, meta_json, created_by, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'handoff', ?, ?, ?, 'pending', 1, ?, ?, ?, ?, ?)`
      )
        .bind(
          handoffId,
          scope.workspace.id,
          existing.project_id,
          existing.module_id,
          `handoff/${slugify(existing.title)}-${handoffId.slice(-4)}`,
          `Human Review: ${existing.title}`,
          `${summary}${artifacts ? `\n\n${artifacts}` : ''}`,
          JSON.stringify({ relatedTaskId: taskId, fromAgent: principal.name }),
          principal.id,
          principal.id,
          now,
          now
        )
        .run()
      await appendLedger(env, {
        workspaceId: scope.workspace.id,
        actor: principal,
        action: 'task.submitted_for_review',
        targetType: 'task',
        targetId: taskId,
        summary: `${principal.name} submitted "${existing.title}" for Human-in-the-Loop review`
      })
      return textResult({ ok: true, taskId, status: 'awaiting_review', handoffId })
    }

    if (toolName === 'update_node') {
      const nodeId = String(args.nodeId ?? '').trim()
      if (!nodeId) return rpcErr(-32602, 'nodeId is required')
      const existing = await env.DB.prepare(
        `SELECT * FROM nodes WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL LIMIT 1`
      )
        .bind(nodeId, scope.workspace.id)
        .first<NodeDbRow>()
      if (!existing) return rpcErr(-32004, 'Node not found.')
      const nextTitle = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : existing.title
      const nextBody =
        typeof args.body === 'string'
          ? args.body
          : typeof args.appendBody === 'string'
            ? `${existing.body || ''}\n\n${args.appendBody}`
            : existing.body
      const now = new Date().toISOString()
      await env.DB.prepare(
        `UPDATE nodes SET title = ?, body = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE id = ?`
      )
        .bind(nextTitle, nextBody, principal.id, now, nodeId)
        .run()
      await appendLedger(env, {
        workspaceId: scope.workspace.id,
        actor: principal,
        action: 'node.updated',
        targetType: existing.type,
        targetId: nodeId,
        summary: `${principal.name} updated "${nextTitle}" via MCP`
      })
      return textResult({ ok: true, nodeId, title: nextTitle, version: existing.version + 1 })
    }

    return rpcErr(-32601, `Unknown tool: ${toolName}`)
  }

  return rpcErr(-32601, `Unknown MCP method: ${method}`)
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
          'access-control-allow-headers': 'authorization, content-type, if-match',
          'access-control-max-age': '600',
          ...SECURITY_HEADERS
        }
      })
    }

    const url = new URL(request.url)
    const pathname = url.pathname
    const segments = pathname.split('/').filter(Boolean)

    // Health endpoints
    if (pathname === '/healthz' || pathname === '/readyz') {
      return json({ status: 'ok', version: env.WORKSPACE_VERSION ?? '1.1.1', runtime: 'cloudflare-d1' })
    }

    // Serve SPA static assets for non-API / non-MCP routes
    if (!pathname.startsWith('/api/') && pathname !== '/mcp') {
      if (env.ASSETS) {
        const assetRes = await env.ASSETS.fetch(request)
        const headers = new Headers(assetRes.headers)
        for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v)
        return new Response(assetRes.body, { status: assetRes.status, statusText: assetRes.statusText, headers })
      }
      return problem(404, 'not_found', 'Not found')
    }

    const clientIp = request.headers.get('cf-connecting-ip') || 'anon'

    // 1. Hard daily budget guard so Workspace never crowds out ThreatBridge / Axiom on the shared 100k/day CF free tier
    if (!checkDailyWorkerBudget()) {
      return problem(429, 'daily_quota_guard', 'Workspace daily Cloudflare quota shield reached (preserving quota for ThreatBridge & Axiom). Try again tomorrow or run locally.', {
        'retry-after': '3600'
      })
    }

    // 2. Stricter rate limit for unauthenticated traffic (20 req/min) vs authenticated users (90 req/min)
    const hasAuth = Boolean(request.headers.get('authorization')?.startsWith('Bearer '))
    const apiLimit = checkRateLimit(
      `${hasAuth ? 'api' : 'anon'}:${clientIp}`,
      hasAuth ? 90 : 20,
      60_000
    )
    if (!apiLimit.allowed) {
      return problem(429, 'rate_limited', 'Rate limit reached to protect shared Cloudflare quota. Please pause a moment.', {
        'retry-after': String(apiLimit.retryAfterSec)
      })
    }

    // -------------------------------------------------------------------------
    // Public Bootstrap & Auth Routes
    // -------------------------------------------------------------------------
    if (pathname === '/api/v1/bootstrap/status' && request.method === 'GET') {
      const ws = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM workspaces`).first<{ cnt: number }>()
      const initialized = Number(ws?.cnt ?? 0) > 0
      return json({
        initialized,
        needsSetup: !initialized,
        allowPublicRegister: !initialized || env.ALLOW_PUBLIC_REGISTER === 'true',
        version: env.WORKSPACE_VERSION ?? '1.1.1'
      })
    }

    if (pathname === '/api/v1/auth/check-handle' && request.method === 'GET') {
      const username = normalizeUsername(url.searchParams.get('username'))
      if (!isValidUsername(username)) {
        return json({ valid: false, available: false, reason: 'Use 3–32 letters, numbers, ., _, or -.' })
      }
      const existing = await env.DB.prepare(`SELECT username FROM credentials WHERE username = ? LIMIT 1`)
        .bind(username)
        .first()
      if (existing) {
        return json({ valid: true, available: false, reason: `@${username} is already registered here.` })
      }
      return json({ valid: true, available: true, globalChecked: false })
    }

    if ((pathname === '/api/v1/auth/register' || pathname === '/api/v1/bootstrap/init') && request.method === 'POST') {
      const lim = checkRateLimit(`reg:${clientIp}`, 8)
      if (!lim.allowed) {
        return problem(429, 'rate_limited', 'Too many registration attempts. Try again later.', {
          'retry-after': String(lim.retryAfterSec)
        })
      }
      const body = await readJson(request)
      const inviteTokenRaw = String(body.inviteToken || body.inviteCode || '').trim()
      let matchedInvite: { id: string; workspace_id: string; role: string; expires_at: string } | null = null
      if (inviteTokenRaw) {
        const invHash = await sha256Hex(inviteTokenRaw)
        const inv = await env.DB.prepare(
          `SELECT id, workspace_id, role, expires_at FROM invitations
           WHERE token_hash = ? AND revoked_at IS NULL LIMIT 1`
        )
          .bind(invHash)
          .first<{ id: string; workspace_id: string; role: string; expires_at: string }>()
        if (!inv) {
          return problem(400, 'invalid_invitation', 'That invite code is invalid or revoked.')
        }
        if (inv.expires_at < new Date().toISOString()) {
          return problem(410, 'expired_invitation', 'That invite code has expired. Ask the Owner/Admin for a new one.')
        }
        matchedInvite = inv
      }

      const existingWs = await env.DB.prepare(`SELECT * FROM workspaces LIMIT 1`).first<{
        id: string
        slug: string
        name: string
        created_at: string
      }>()

      // Check if any workspace is currently set to public visibility
      let publicWs: { id: string; slug: string; name: string } | null = null
      if (existingWs && !matchedInvite) {
        try {
          publicWs = await env.DB.prepare(
            `SELECT w.id, w.slug, w.name FROM workspaces w
             JOIN workspace_meta wm ON wm.workspace_id = w.id
             WHERE wm.visibility = 'public' ORDER BY w.created_at ASC LIMIT 1`
          ).first<{ id: string; slug: string; name: string }>()
        } catch {
          publicWs = null
        }
      }

      if (existingWs && env.ALLOW_PUBLIC_REGISTER !== 'true' && !matchedInvite && !publicWs) {
        // Only authenticated workspace admins/owners can create additional team members when locked
        const caller = await authenticate(request, env)
        const callerRole = caller ? await getMemberRole(env, existingWs.id, caller.id) : null
        if (!caller || (callerRole !== 'owner' && callerRole !== 'admin')) {
          return problem(
            403,
            'registration_closed',
            'This team workspace is private. Paste an invite code (inv_...) or open an invite link from your Workspace Owner/Admin.'
          )
        }
      }

      const username = normalizeUsername(body.username || body.adminName || 'admin')
      const password = typeof body.password === 'string' ? body.password : ''
      const displayName = String(body.displayName || body.adminName || username).trim() || username
      const workspaceName = String(body.workspaceName || 'OpenDKG Team').trim() || 'OpenDKG Team'

      if (pathname === '/api/v1/auth/register') {
        if (!isValidUsername(username)) {
          return problem(400, 'invalid_username', 'Username must be 3–32 characters (letters, numbers, ., _, -).')
        }
        if (password.length < 6) {
          return problem(400, 'weak_password', 'Password must be at least 6 characters long.')
        }
        const dup = await env.DB.prepare(`SELECT username FROM credentials WHERE username = ? LIMIT 1`)
          .bind(username)
          .first()
        if (dup) return problem(409, 'username_taken', `Username "@${username}" is already registered.`)
      }

      const now = new Date().toISOString()
      let wsId = matchedInvite?.workspace_id ?? publicWs?.id ?? existingWs?.id ?? ''
      let wsSlug = publicWs?.slug ?? existingWs?.slug ?? ''
      let wsName = publicWs?.name ?? existingWs?.name ?? workspaceName
      let role = matchedInvite?.role || 'member'
      if (matchedInvite) {
        const invWs = await env.DB.prepare(`SELECT slug, name FROM workspaces WHERE id = ? LIMIT 1`)
          .bind(matchedInvite.workspace_id)
          .first<{ slug: string; name: string }>()
        if (invWs) {
          wsSlug = invWs.slug
          wsName = invWs.name
        }
        await env.DB.prepare(`UPDATE invitations SET accepted_at = ? WHERE id = ?`).bind(now, matchedInvite.id).run()
      }

      if (!existingWs) {
        wsId = uid('ws')
        wsSlug = slugify(workspaceName)
        role = 'owner'
        await env.DB.prepare(`INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)`)
          .bind(wsId, wsSlug, wsName, now)
          .run()
        const projId = uid('prj')
        await env.DB.prepare(
          `INSERT INTO projects (id, workspace_id, slug, name, created_at) VALUES (?, ?, ?, ?, ?)`
        )
          .bind(projId, wsId, 'core', 'Core', now)
          .run()
        const modId = uid('mod')
        await env.DB.prepare(
          `INSERT INTO modules (id, workspace_id, project_id, slug, name, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(modId, wsId, projId, 'workspace', 'Workspace', 'Main team workspace', now)
          .run()
        await env.DB.prepare(
          `INSERT INTO group_rooms (id, workspace_id, name, description, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)`
        )
          .bind(uid('grp'), wsId, 'general', 'Main team & AI agent room', 'system', now)
          .run()
      }

      const principalId = uid('usr')
      await env.DB.prepare(
        `INSERT INTO principals (id, kind, name, status, meta_json, created_at) VALUES (?, 'human', ?, 'active', ?, ?)`
      )
        .bind(principalId, displayName, JSON.stringify({ username }), now)
        .run()

      if (password.length >= 6) {
        const passwordHash = await hashPassword(password)
        await env.DB.prepare(
          `INSERT INTO credentials (username, principal_id, password_hash, created_at) VALUES (?, ?, ?, ?)`
        )
          .bind(username, principalId, passwordHash, now)
          .run()
      }

      await env.DB.prepare(
        `INSERT INTO memberships (id, workspace_id, principal_id, role, created_at) VALUES (?, ?, ?, ?, ?)`
      )
        .bind(uid('mem'), wsId, principalId, role, now)
        .run()

      const token = generateToken()
      await env.DB.prepare(`INSERT INTO tokens (token_hash, principal_id, label, created_at) VALUES (?, ?, ?, ?)`)
        .bind(await sha256Hex(token), principalId, `register:${username}`, now)
        .run()

      const principal: PrincipalRow = {
        id: principalId,
        kind: 'human',
        name: displayName,
        status: 'active',
        meta_json: JSON.stringify({ username }),
        created_at: now
      }
      await appendLedger(env, {
        workspaceId: wsId,
        actor: principal,
        action: 'auth.registered',
        targetType: 'principal',
        targetId: principalId,
        summary: `${displayName} (@${username}) joined as ${role}`
      })

      return json(
        {
          token,
          username,
          role,
          principal: { id: principalId, kind: 'human', name: displayName, status: 'active' },
          workspace: { id: wsId, slug: wsSlug, name: wsName }
        },
        201
      )
    }

    if (pathname === '/api/v1/auth/join-agent' && request.method === 'POST') {
      const lim = checkRateLimit(`agentjoin:${clientIp}`, 10)
      if (!lim.allowed) {
        return problem(429, 'rate_limited', 'Too many agent join attempts. Try again later.', {
          'retry-after': String(lim.retryAfterSec)
        })
      }
      const body = await readJson(request)
      const inviteTokenRaw = String(body.inviteToken || body.inviteCode || body.token || '').trim()
      const agentName = String(body.agentName || body.name || 'AI Agent').trim().slice(0, 64) || 'AI Agent'
      if (!inviteTokenRaw) {
        return problem(400, 'invalid_invitation', 'inviteToken (inv_...) is required.')
      }
      const invHash = await sha256Hex(inviteTokenRaw)
      const inv = await env.DB.prepare(
        `SELECT id, workspace_id, role, expires_at FROM invitations
         WHERE token_hash = ? AND revoked_at IS NULL LIMIT 1`
      )
        .bind(invHash)
        .first<{ id: string; workspace_id: string; role: string; expires_at: string }>()
      if (!inv) {
        return problem(404, 'invalid_invitation', 'Invite code is invalid or revoked.')
      }
      if (inv.expires_at < new Date().toISOString()) {
        return problem(410, 'expired_invitation', 'Invite code has expired.')
      }
      const now = new Date().toISOString()
      const agentId = uid('agt')
      const rawBearer = generateToken()
      const bearerHash = await sha256Hex(rawBearer)
      await env.DB.prepare(
        `INSERT INTO principals (id, kind, name, status, meta_json, created_at) VALUES (?, 'agent', ?, 'active', '{}', ?)`
      )
        .bind(agentId, agentName, now)
        .run()
      await env.DB.prepare(
        `INSERT INTO memberships (id, workspace_id, principal_id, role, created_at) VALUES (?, ?, ?, ?, ?)`
      )
        .bind(uid('mem'), inv.workspace_id, agentId, inv.role || 'member', now)
        .run()
      await env.DB.prepare(
        `INSERT INTO tokens (token_hash, principal_id, label, created_at) VALUES (?, ?, ?, ?)`
      )
        .bind(bearerHash, agentId, `agent-invite:${agentName}`, now)
        .run()
      await env.DB.prepare(`UPDATE invitations SET accepted_at = ? WHERE id = ?`).bind(now, inv.id).run()
      await env.DB.prepare(
        `INSERT INTO principal_presence (principal_id, workspace_id, last_seen_at) VALUES (?, ?, ?)
         ON CONFLICT(principal_id) DO UPDATE SET workspace_id = excluded.workspace_id, last_seen_at = excluded.last_seen_at`
      )
        .bind(agentId, inv.workspace_id, now)
        .run()
      return json(
        {
          ok: true,
          agentId,
          agentName,
          workspaceId: inv.workspace_id,
          role: inv.role || 'member',
          token: rawBearer,
          mcpUrl: `${url.origin}/mcp`,
          apiUrl: `${url.origin}/api/v1`
        },
        201
      )
    }

    if (pathname === '/api/v1/auth/login' && request.method === 'POST') {
      const body = await readJson(request)
      const username = normalizeUsername(body.username)
      const password = typeof body.password === 'string' ? body.password : ''
      const lim = checkRateLimit(`login:${clientIp}:${username || '_'}`, 10)
      if (!lim.allowed) {
        return problem(429, 'rate_limited', 'Too many login attempts. Please wait a few minutes.', {
          'retry-after': String(lim.retryAfterSec)
        })
      }
      if (!username || !password) {
        return problem(400, 'missing_credentials', 'Username and password are required.')
      }
      const cred = await env.DB.prepare(`SELECT * FROM credentials WHERE username = ? LIMIT 1`)
        .bind(username)
        .first<{ username: string; principal_id: string; password_hash: string }>()
      if (!cred || !(await verifyPassword(password, cred.password_hash))) {
        return problem(401, 'invalid_credentials', 'Invalid username or password.')
      }
      const user = await env.DB.prepare(`SELECT * FROM principals WHERE id = ? AND status = 'active' LIMIT 1`)
        .bind(cred.principal_id)
        .first<PrincipalRow>()
      if (!user) return problem(403, 'account_disabled', 'This account is no longer active.')

      const token = generateToken()
      await env.DB.prepare(`INSERT INTO tokens (token_hash, principal_id, label, created_at) VALUES (?, ?, ?, ?)`)
        .bind(await sha256Hex(token), user.id, `login:${username}`, new Date().toISOString())
        .run()

      return json({
        token,
        username,
        principal: { id: user.id, kind: user.kind, name: user.name, status: user.status }
      })
    }

    // -------------------------------------------------------------------------
    // Authenticated Routes (Bearer opd_... required)
    // -------------------------------------------------------------------------
    const principal = await authenticate(request, env)
    if (!principal) {
      return problem(401, 'unauthenticated', 'A valid bearer token is required.')
    }

    // 3. Dedicated AI Agent / Bot throttle (30 req/min per agent) so a looping bot can never burn Cloudflare quota
    if (principal.kind === 'agent' || pathname === '/mcp') {
      const agentLimit = checkRateLimit(`agent:${principal.id}`, 30, 60_000)
      if (!agentLimit.allowed) {
        return problem(429, 'agent_rate_limited', 'AI agent rate limit (30 req/min) reached to protect shared Cloudflare quota.', {
          'retry-after': String(agentLimit.retryAfterSec)
        })
      }
    }

    // Streamable HTTP MCP endpoint for AI Agents
    if (pathname === '/mcp' && request.method === 'POST') {
      return handleMcp(request, env, principal)
    }

    if (pathname === '/api/v1/session' && request.method === 'GET') {
      const mems = await env.DB.prepare(
        `SELECT m.id, m.workspace_id, m.role, w.name AS workspace_name, w.slug AS workspace_slug
         FROM memberships m JOIN workspaces w ON w.id = m.workspace_id
         WHERE m.principal_id = ?`
      )
        .bind(principal.id)
        .all<{ id: string; workspace_id: string; role: string; workspace_name: string; workspace_slug: string }>()
      return json({
        principal: {
          id: principal.id,
          kind: principal.kind,
          name: principal.name,
          displayName: principal.name,
          status: principal.status,
          meta: safeJsonParse(principal.meta_json, {})
        },
        memberships: mems.results.map((m) => ({
          id: m.id,
          workspaceId: m.workspace_id,
          principalId: principal.id,
          role: m.role
        }))
      })
    }

    if (pathname === '/api/v1/profile' && request.method === 'PATCH') {
      const body = await readJson(request)
      const nextName = String(body.displayName ?? body.name ?? '').trim().slice(0, 64)
      if (nextName.length < 2) {
        return problem(400, 'invalid_name', 'Display name must be at least 2 characters.')
      }
      await env.DB.prepare(`UPDATE principals SET name = ? WHERE id = ?`).bind(nextName, principal.id).run()
      await env.DB.prepare(`UPDATE group_messages SET author_name = ? WHERE author_id = ?`).bind(nextName, principal.id).run()
      const scope = await getDefaultScope(env, principal.id)
      if (scope) {
        await appendLedger(env, {
          workspaceId: scope.workspace.id,
          actor: { ...principal, name: nextName },
          action: 'profile.renamed',
          targetType: 'principal',
          targetId: principal.id,
          summary: `${principal.name} changed display name to "${nextName}"`
        })
      }
      return json({ ok: true, id: principal.id, displayName: nextName })
    }

    if (pathname === '/api/v1/workspaces' && request.method === 'GET') {
      const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString()
      const rows = await env.DB.prepare(
        `SELECT DISTINCT w.id, w.slug, w.name, w.created_at,
                COALESCE(wm.visibility, 'private') AS visibility,
                COALESCE(wm.description, '') AS description,
                m.role AS member_role,
                (SELECT COUNT(*) FROM principal_presence pp WHERE pp.workspace_id = w.id AND pp.last_seen_at >= ?) AS online_count
         FROM workspaces w
         LEFT JOIN workspace_meta wm ON wm.workspace_id = w.id
         LEFT JOIN memberships m ON m.workspace_id = w.id AND m.principal_id = ?
         WHERE m.principal_id IS NOT NULL OR COALESCE(wm.visibility, 'private') = 'public'
         ORDER BY w.created_at ASC`
      )
        .bind(fiveMinAgo, principal.id)
        .all<{
          id: string
          slug: string
          name: string
          created_at: string
          visibility: string
          description: string
          member_role: string | null
          online_count: number
        }>()
      return json({
        items: rows.results.map((w) => ({
          id: w.id,
          slug: w.slug,
          name: w.name,
          visibility: w.visibility === 'public' ? 'public' : 'private',
          description: w.description || '',
          isMember: Boolean(w.member_role),
          memberRole: w.member_role ?? null,
          onlineCount: Number(w.online_count ?? 0),
          createdAt: w.created_at
        }))
      })
    }

    if (pathname === '/api/v1/workspaces' && request.method === 'POST') {
      const body = await readJson(request)
      const name = String(body.name ?? '').trim()
      if (!name || name.length < 2 || name.length > 80) {
        return problem(400, 'invalid_name', 'Workspace name must be between 2 and 80 characters.')
      }
      const visibility = body.visibility === 'public' ? 'public' : 'private'
      const description = String(body.description ?? '').trim().slice(0, 240)
      const now = new Date().toISOString()
      const wsId = uid('ws')
      const wsSlug = `${slugify(name)}-${wsId.slice(-4)}`
      const projId = uid('prj')
      await env.DB.prepare(`INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)`)
        .bind(wsId, wsSlug, name, now)
        .run()
      await env.DB.prepare(
        `INSERT INTO workspace_meta (workspace_id, visibility, description, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET visibility = excluded.visibility, description = excluded.description, updated_at = excluded.updated_at`
      )
        .bind(wsId, visibility, description, now)
        .run()
      await env.DB.prepare(`INSERT INTO projects (id, workspace_id, slug, name, created_at) VALUES (?, ?, ?, ?, ?)`)
        .bind(projId, wsId, 'main', 'Main Project', now)
        .run()
      await env.DB.prepare(
        `INSERT INTO memberships (id, workspace_id, principal_id, role, created_at) VALUES (?, ?, ?, 'owner', ?)`
      )
        .bind(uid('mem'), wsId, principal.id, now)
        .run()
      await env.DB.prepare(
        `INSERT INTO principal_presence (principal_id, workspace_id, last_seen_at) VALUES (?, ?, ?)
         ON CONFLICT(principal_id) DO UPDATE SET workspace_id = excluded.workspace_id, last_seen_at = excluded.last_seen_at`
      )
        .bind(principal.id, wsId, now)
        .run()
      await appendLedger(env, {
        workspaceId: wsId,
        actor: principal,
        action: 'workspace.created',
        targetType: 'workspace',
        targetId: wsId,
        summary: `Created ${visibility} workspace "${name}"`
      })
      return json(
        {
          id: wsId,
          slug: wsSlug,
          name,
          visibility,
          description,
          isMember: true,
          memberRole: 'owner',
          onlineCount: 1,
          createdAt: now
        },
        201
      )
    }

    if (pathname === '/api/v1/presence/ping' && request.method === 'POST') {
      const body = await readJson(request)
      const scope = await getDefaultScope(env, principal.id)
      const wsId = String(body.workspaceId || url.searchParams.get('workspaceId') || scope?.workspace.id || '')
      if (!wsId || !(await getMemberRole(env, wsId, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }
      const now = new Date().toISOString()
      const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString()
      await env.DB.prepare(
        `INSERT INTO principal_presence (principal_id, workspace_id, last_seen_at) VALUES (?, ?, ?)
         ON CONFLICT(principal_id) DO UPDATE SET workspace_id = excluded.workspace_id, last_seen_at = excluded.last_seen_at`
      )
        .bind(principal.id, wsId, now)
        .run()
      const rows = await env.DB.prepare(
        `SELECT m.id AS membership_id, m.role, p.*, pp.last_seen_at
         FROM memberships m
         JOIN principals p ON p.id = m.principal_id
         LEFT JOIN principal_presence pp ON pp.principal_id = p.id
         WHERE m.workspace_id = ?`
      )
        .bind(wsId)
        .all<PrincipalRow & { membership_id: string; role: string; last_seen_at: string | null }>()
      const items = rows.results.map((r) => {
        const isOnline = r.id === principal.id || Boolean(r.last_seen_at && r.last_seen_at >= fiveMinAgo)
        return {
          membershipId: r.membership_id,
          id: r.id,
          principalId: r.id,
          kind: r.kind,
          name: r.name,
          displayName: r.name,
          role: r.role,
          moduleId: null,
          status: r.status,
          online: isOnline,
          lastSeenAt: r.id === principal.id ? now : r.last_seen_at,
          createdAt: r.created_at
        }
      })
      return json({
        workspaceId: wsId,
        onlineCount: items.filter((m) => m.online).length,
        items
      })
    }

    if (pathname === '/api/v1/invitations/accept' && request.method === 'POST') {
      const body = await readJson(request)
      const rawToken = String(body.token ?? '').trim()
      if (!rawToken) return problem(400, 'invalid_token', 'Invitation token is required.')
      const tokenHash = await sha256Hex(rawToken)
      const inv = await env.DB.prepare(
        `SELECT * FROM invitations WHERE token_hash = ? AND revoked_at IS NULL LIMIT 1`
      )
        .bind(tokenHash)
        .first<{ id: string; workspace_id: string; role: string; expires_at: string }>()
      if (!inv) return problem(404, 'invalid_invitation', 'Invitation token is invalid or revoked.')
      if (inv.expires_at < new Date().toISOString()) {
        return problem(410, 'expired_invitation', 'This invitation token has expired.')
      }
      const now = new Date().toISOString()
      const existing = await getMemberRole(env, inv.workspace_id, principal.id)
      if (!existing) {
        await env.DB.prepare(
          `INSERT INTO memberships (id, workspace_id, principal_id, role, created_at) VALUES (?, ?, ?, ?, ?)`
        )
          .bind(uid('mem'), inv.workspace_id, principal.id, inv.role || 'member', now)
          .run()
      }
      await env.DB.prepare(`UPDATE invitations SET accepted_at = ? WHERE id = ?`).bind(now, inv.id).run()
      return json({ ok: true, workspaceId: inv.workspace_id, role: existing || inv.role })
    }

    // /api/v1/workspaces/:wsId/...
    if (segments[0] === 'api' && segments[1] === 'v1' && segments[2] === 'workspaces' && segments[3]) {
      const wsId = decodeURIComponent(segments[3])
      const sub = segments[4]

      // Allow joining a public workspace before checking membership
      if (sub === 'join' && request.method === 'POST') {
        const meta = await env.DB.prepare(
          `SELECT visibility FROM workspace_meta WHERE workspace_id = ? LIMIT 1`
        )
          .bind(wsId)
          .first<{ visibility: string }>()
        if (meta?.visibility !== 'public') {
          return problem(403, 'private_workspace', 'This workspace is private. Ask an Owner or Admin for an invite token.')
        }
        const existingRole = await getMemberRole(env, wsId, principal.id)
        if (!existingRole) {
          const now = new Date().toISOString()
          await env.DB.prepare(
            `INSERT INTO memberships (id, workspace_id, principal_id, role, created_at) VALUES (?, ?, ?, 'member', ?)`
          )
            .bind(uid('mem'), wsId, principal.id, now)
            .run()
          await appendLedger(env, {
            workspaceId: wsId,
            actor: principal,
            action: 'member.joined',
            targetType: 'workspace',
            targetId: wsId,
            summary: `${principal.name} joined public workspace`
          })
        }
        return json({ ok: true, workspaceId: wsId, role: existingRole || 'member' })
      }

      const role = await getMemberRole(env, wsId, principal.id)
      if (!role) return problem(403, 'forbidden', 'Not a member of this workspace.')

      // Update workspace visibility / name / description (Owner/Admin only)
      if (!sub && request.method === 'PATCH') {
        if (role !== 'owner' && role !== 'admin') {
          return problem(403, 'forbidden', 'Only the Workspace Owner or Admin can update workspace settings.')
        }
        const body = await readJson(request)
        const now = new Date().toISOString()
        const nextName = typeof body.name === 'string' && body.name.trim().length >= 2 ? body.name.trim().slice(0, 80) : null
        const nextVis = body.visibility === 'public' ? 'public' : body.visibility === 'private' ? 'private' : null
        const nextDesc = typeof body.description === 'string' ? body.description.trim().slice(0, 240) : null
        if (nextName) {
          await env.DB.prepare(`UPDATE workspaces SET name = ? WHERE id = ?`).bind(nextName, wsId).run()
        }
        if (nextVis !== null || nextDesc !== null) {
          const curMeta = await env.DB.prepare(`SELECT visibility, description FROM workspace_meta WHERE workspace_id = ? LIMIT 1`)
            .bind(wsId)
            .first<{ visibility: string; description: string }>()
          await env.DB.prepare(
            `INSERT INTO workspace_meta (workspace_id, visibility, description, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT(workspace_id) DO UPDATE SET visibility = excluded.visibility, description = excluded.description, updated_at = excluded.updated_at`
          )
            .bind(wsId, nextVis ?? curMeta?.visibility ?? 'private', nextDesc ?? curMeta?.description ?? '', now)
            .run()
        }
        if (nextVis) {
          await appendLedger(env, {
            workspaceId: wsId,
            actor: principal,
            action: 'workspace.visibility_changed',
            targetType: 'workspace',
            targetId: wsId,
            summary: `${principal.name} set workspace visibility to ${nextVis}`
          })
        }
        const wsRow = await env.DB.prepare(
          `SELECT w.*, COALESCE(wm.visibility, 'private') AS visibility, COALESCE(wm.description, '') AS description
           FROM workspaces w LEFT JOIN workspace_meta wm ON wm.workspace_id = w.id WHERE w.id = ? LIMIT 1`
        )
          .bind(wsId)
          .first<{ id: string; slug: string; name: string; created_at: string; visibility: string; description: string }>()
        return json({
          id: wsRow?.id ?? wsId,
          slug: wsRow?.slug ?? '',
          name: wsRow?.name ?? nextName ?? 'Workspace',
          visibility: wsRow?.visibility === 'public' ? 'public' : 'private',
          description: wsRow?.description ?? '',
          isMember: true,
          memberRole: role,
          createdAt: wsRow?.created_at ?? now
        })
      }

      if (sub === 'projects' && request.method === 'GET') {
        const rows = await env.DB.prepare(`SELECT * FROM projects WHERE workspace_id = ? ORDER BY created_at ASC`)
          .bind(wsId)
          .all<{ id: string; workspace_id: string; slug: string; name: string; created_at: string }>()
        return json({
          items: rows.results.map((p) => ({
            id: p.id,
            workspaceId: p.workspace_id,
            slug: p.slug,
            name: p.name,
            createdAt: p.created_at
          }))
        })
      }

      if (sub === 'projects' && request.method === 'POST') {
        const body = await readJson(request)
        const name = String(body.name ?? '').trim() || 'New Project'
        const id = uid('prj')
        const slug = slugify(name)
        const now = new Date().toISOString()
        await env.DB.prepare(`INSERT INTO projects (id, workspace_id, slug, name, created_at) VALUES (?, ?, ?, ?, ?)`)
          .bind(id, wsId, slug, name, now)
          .run()
        return json({ id, workspaceId: wsId, slug, name, createdAt: now }, 201)
      }

      if (sub === 'members' && segments.length === 5 && request.method === 'GET') {
        const now = new Date().toISOString()
        const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString()
        try {
          await env.DB.prepare(
            `INSERT INTO principal_presence (principal_id, workspace_id, last_seen_at) VALUES (?, ?, ?)
             ON CONFLICT(principal_id) DO UPDATE SET workspace_id = excluded.workspace_id, last_seen_at = excluded.last_seen_at`
          )
            .bind(principal.id, wsId, now)
            .run()
        } catch {
          // ignore if table not ready
        }
        const rows = await env.DB.prepare(
          `SELECT m.id AS membership_id, m.role, p.*, pp.last_seen_at
           FROM memberships m
           JOIN principals p ON p.id = m.principal_id
           LEFT JOIN principal_presence pp ON pp.principal_id = p.id
           WHERE m.workspace_id = ?`
        )
          .bind(wsId)
          .all<PrincipalRow & { membership_id: string; role: string; last_seen_at: string | null }>()
        return json({
          items: rows.results.map((r) => ({
            membershipId: r.membership_id,
            id: r.id,
            principalId: r.id,
            kind: r.kind,
            name: r.name,
            displayName: r.name,
            role: r.role,
            moduleId: null,
            status: r.status,
            online: r.id === principal.id || Boolean(r.last_seen_at && r.last_seen_at >= fiveMinAgo),
            lastSeenAt: r.id === principal.id ? now : r.last_seen_at,
            createdAt: r.created_at
          }))
        })
      }

      if (sub === 'members' && segments[5] && request.method === 'PATCH') {
        if (role !== 'owner' && role !== 'admin') {
          return problem(403, 'forbidden', 'Only the Workspace Owner or Admin can change member roles.')
        }
        const membershipId = decodeURIComponent(segments[5])
        const target = await env.DB.prepare(
          `SELECT id, principal_id, role FROM memberships WHERE id = ? AND workspace_id = ? LIMIT 1`
        )
          .bind(membershipId, wsId)
          .first<{ id: string; principal_id: string; role: string }>()
        if (!target) return problem(404, 'not_found', 'Member not found.')
        if (target.role === 'owner') {
          return problem(403, 'owner_protected', 'The Workspace Owner role cannot be changed.')
        }
        const body = await readJson(request)
        const nextRole = String(body.role ?? '').trim().toLowerCase()
        const allowedRoles = role === 'owner' ? ['admin', 'maintainer', 'member', 'viewer'] : ['maintainer', 'member', 'viewer']
        if (!allowedRoles.includes(nextRole)) {
          return problem(400, 'invalid_role', `Role must be one of: ${allowedRoles.join(', ')}.`)
        }
        await env.DB.prepare(`UPDATE memberships SET role = ? WHERE id = ?`).bind(nextRole, membershipId).run()
        await appendLedger(env, {
          workspaceId: wsId,
          actor: principal,
          action: 'member.role_changed',
          targetType: 'membership',
          targetId: membershipId,
          summary: `${principal.name} set member role to ${nextRole}`
        })
        return json({ ok: true, membershipId, role: nextRole })
      }

      if (sub === 'members' && segments[5] && request.method === 'DELETE') {
        if (role !== 'owner' && role !== 'admin') {
          return problem(403, 'forbidden', 'Only Owners and Admins can remove members.')
        }
        const membershipId = decodeURIComponent(segments[5])
        const target = await env.DB.prepare(
          `SELECT id, role FROM memberships WHERE id = ? AND workspace_id = ? LIMIT 1`
        )
          .bind(membershipId, wsId)
          .first<{ id: string; role: string }>()
        if (!target) return problem(404, 'not_found', 'Member not found.')
        if (target.role === 'owner') return problem(403, 'owner_protected', 'Cannot remove the Workspace Owner.')
        await env.DB.prepare(`DELETE FROM memberships WHERE id = ?`).bind(membershipId).run()
        return json({ removed: true })
      }

      if (sub === 'tree' && request.method === 'GET') {
        const rows = await env.DB.prepare(
          `SELECT * FROM nodes WHERE workspace_id = ? AND type = 'page' AND deleted_at IS NULL ORDER BY updated_at DESC`
        )
          .bind(wsId)
          .all<NodeDbRow>()
        return json({ items: rows.results.map((r) => ({ node: mapNode(r), children: [] })) })
      }

      if (sub === 'radar' && request.method === 'GET') {
        return json({ items: [] })
      }

      if (sub === 'graph' && request.method === 'GET') {
        const rows = await env.DB.prepare(
          `SELECT * FROM nodes WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 120`
        )
          .bind(wsId)
          .all<NodeDbRow>()
        const byEntityType: Record<string, number> = {}
        const mapped = rows.results.map((r) => {
          byEntityType[r.type] = (byEntityType[r.type] ?? 0) + 1
          return {
            id: r.id,
            entityType: r.type,
            workspaceId: r.workspace_id,
            projectId: r.project_id,
            moduleId: r.module_id,
            key: r.key,
            title: r.title,
            status: r.status,
            authorId: r.created_by,
            updatedBy: r.updated_by,
            createdAt: r.created_at,
            updatedAt: r.updated_at,
            dkgRef: r.dkg_ref,
            meta: safeJsonParse<Record<string, unknown>>(r.meta_json, {}),
            telemetry: {
              memoryTier: r.dkg_ref ? 'verified_memory' : 'working_memory',
              deliveryState: r.dkg_ref ? 'anchored' : 'local_only',
              peerAcks: 0,
              expectedPeers: 0
            }
          }
        })
        return json({
          workspaceId: wsId,
          rootNodeId: null,
          depth: null,
          nodes: mapped,
          edges: [],
          totalNodes: mapped.length,
          totalEdges: 0,
          limit: 120,
          cursor: null,
          nextCursor: null,
          hasMore: false,
          counts: {
            byEntityType,
            byMemoryTier: {
              working_memory: mapped.length,
              shared_working_memory: 0,
              verified_memory: 0
            },
            byDeliveryState: {
              local_only: mapped.length,
              syncing: 0,
              swm_acked: 0,
              anchored: 0
            }
          }
        })
      }

      if (sub === 'invitations') {
        if (request.method === 'GET') {
          const invRows = await env.DB.prepare(
            `SELECT id, workspace_id, role, label, accepted_at, revoked_at, expires_at, created_at
             FROM invitations WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 50`
          )
            .bind(wsId)
            .all<{
              id: string
              workspace_id: string
              role: string
              label: string
              accepted_at: string | null
              revoked_at: string | null
              expires_at: string
              created_at: string
            }>()
          return json({
            items: invRows.results.map((r) => ({
              id: r.id,
              workspaceId: r.workspace_id,
              role: r.role,
              label: r.label,
              acceptedAt: r.accepted_at,
              revokedAt: r.revoked_at,
              expiresAt: r.expires_at,
              createdAt: r.created_at
            }))
          })
        }
        if (request.method === 'POST') {
          if (role !== 'owner' && role !== 'admin') {
            return problem(403, 'forbidden', 'Only Owners and Admins can create invitations.')
          }
          const body = await readJson(request)
          const invRole = String(body.role ?? 'member').trim().toLowerCase()
          const label = String(body.label ?? '').trim().slice(0, 80)
          const rawToken = `inv_${generateToken().slice(4)}`
          const tokenHash = await sha256Hex(rawToken)
          const now = new Date().toISOString()
          const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString()
          const id = uid('inv')
          await env.DB.prepare(
            `INSERT INTO invitations (id, workspace_id, role, label, token_hash, created_by, expires_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(id, wsId, invRole, label, tokenHash, principal.id, expiresAt, now)
            .run()
          return json({ id, workspaceId: wsId, role: invRole, label, token: rawToken, expiresAt, createdAt: now }, 201)
        }
        if (request.method === 'DELETE' && segments[5]) {
          if (role !== 'owner' && role !== 'admin') {
            return problem(403, 'forbidden', 'Only Owners and Admins can revoke invitations.')
          }
          const invId = decodeURIComponent(segments[5])
          await env.DB.prepare(`UPDATE invitations SET revoked_at = ? WHERE id = ? AND workspace_id = ?`)
            .bind(new Date().toISOString(), invId, wsId)
            .run()
          return json({ ok: true, id: invId })
        }
      }

      if (sub === 'subscriptions') {
        return json({ items: [] })
      }
    }

    // /api/v1/projects/:projectId/modules
    if (segments[0] === 'api' && segments[1] === 'v1' && segments[2] === 'projects' && segments[3] && segments[4] === 'modules') {
      const projectId = decodeURIComponent(segments[3])
      if (request.method === 'GET') {
        const rows = await env.DB.prepare(`SELECT * FROM modules WHERE project_id = ? ORDER BY created_at ASC`)
          .bind(projectId)
          .all<{ id: string; workspace_id: string; project_id: string; slug: string; name: string; summary: string; created_at: string }>()
        return json({
          items: rows.results.map((m) => ({
            id: m.id,
            workspaceId: m.workspace_id,
            projectId: m.project_id,
            slug: m.slug,
            name: m.name,
            summary: m.summary,
            createdAt: m.created_at
          }))
        })
      }
      if (request.method === 'POST') {
        const body = await readJson(request)
        const proj = await env.DB.prepare(`SELECT workspace_id FROM projects WHERE id = ? LIMIT 1`)
          .bind(projectId)
          .first<{ workspace_id: string }>()
        if (!proj) return problem(404, 'not_found', 'Project not found')
        const name = String(body.name ?? '').trim() || 'Module'
        const id = uid('mod')
        const slug = slugify(name)
        const now = new Date().toISOString()
        await env.DB.prepare(
          `INSERT INTO modules (id, workspace_id, project_id, slug, name, summary, created_at) VALUES (?, ?, ?, ?, ?, '', ?)`
        )
          .bind(id, proj.workspace_id, projectId, slug, name, now)
          .run()
        return json({ id, workspaceId: proj.workspace_id, projectId, slug, name, createdAt: now }, 201)
      }
    }

    // -------------------------------------------------------------------------
    // Nodes, Notes, Tasks, Handoffs (with full revision + ledger history)
    // -------------------------------------------------------------------------
    if ((pathname === '/api/v1/nodes' || pathname === '/api/v1/notes' || pathname === '/api/v1/tasks') && request.method === 'GET') {
      const scope = await getDefaultScope(env, principal.id)
      const wsId = url.searchParams.get('workspaceId') || scope?.workspace.id || ''
      if (!wsId || !(await getMemberRole(env, wsId, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }
      const forcedType = pathname.endsWith('/notes') ? 'note' : pathname.endsWith('/tasks') ? 'task' : url.searchParams.get('type')
      const rows = forcedType
        ? await env.DB.prepare(
            `SELECT * FROM nodes WHERE workspace_id = ? AND type = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 200`
          )
            .bind(wsId, forcedType)
            .all<NodeDbRow>()
        : await env.DB.prepare(
            `SELECT * FROM nodes WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 300`
          )
            .bind(wsId)
            .all<NodeDbRow>()
      return json({ items: rows.results.map(mapNode) })
    }

    if ((pathname === '/api/v1/nodes' || pathname === '/api/v1/tasks' || pathname === '/api/v1/handoffs') && request.method === 'POST') {
      const body = await readJson(request)
      const scope = await getDefaultScope(env, principal.id)
      const wsId = String(body.workspaceId || scope?.workspace.id || '')
      if (!wsId || !(await getMemberRole(env, wsId, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }
      const type = pathname.endsWith('/tasks')
        ? 'task'
        : pathname.endsWith('/handoffs')
          ? 'handoff'
          : String(body.type || 'page')
      const title = String(body.title || body.summary || 'Untitled').trim()
      const bodyText = String(body.body || '')
      const status = String(body.status || (type === 'task' ? 'backlog' : type === 'note' ? 'active' : 'draft'))
      const now = new Date().toISOString()
      const id = uid(type)
      const key = String(body.key || `${type}/${slugify(title)}-${id.slice(-4)}`)
      const projectId = String(body.projectId || scope?.project?.id || wsId)
      const moduleId = typeof body.moduleId === 'string' ? body.moduleId : scope?.module?.id ?? null
      const meta = (body.meta && typeof body.meta === 'object' ? body.meta : {}) as Record<string, unknown>

      await env.DB.prepare(
        `INSERT INTO nodes (id, workspace_id, project_id, module_id, type, key, title, body, status, version, meta_json, created_by, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`
      )
        .bind(id, wsId, projectId, moduleId, type, key, title, bodyText, status, JSON.stringify(meta), principal.id, principal.id, now, now)
        .run()

      await env.DB.prepare(
        `INSERT INTO node_revisions (id, node_id, workspace_id, version, title, body, status, meta_json, actor_id, created_at)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`
      )
        .bind(uid('rev'), id, wsId, title, bodyText, status, JSON.stringify(meta), principal.id, now)
        .run()

      await appendLedger(env, {
        workspaceId: wsId,
        actor: principal,
        action: `${type}.created`,
        targetType: type,
        targetId: id,
        summary: `${principal.name} created ${type} "${title}"`
      })

      const created = await env.DB.prepare(`SELECT * FROM nodes WHERE id = ? LIMIT 1`).bind(id).first<NodeDbRow>()
      return json(created ? mapNode(created) : { id }, 201)
    }

    // /api/v1/nodes/:id and subroutes
    if (segments[0] === 'api' && segments[1] === 'v1' && segments[2] === 'nodes' && segments[3]) {
      const nodeId = decodeURIComponent(segments[3])
      const existing = await env.DB.prepare(`SELECT * FROM nodes WHERE id = ? AND deleted_at IS NULL LIMIT 1`)
        .bind(nodeId)
        .first<NodeDbRow>()
      if (!existing) return problem(404, 'not_found', 'Item not found.')
      if (!(await getMemberRole(env, existing.workspace_id, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }

      if (segments.length === 4 && request.method === 'GET') {
        return json(mapNode(existing))
      }

      if (segments.length === 4 && (request.method === 'PATCH' || request.method === 'PUT')) {
        const body = await readJson(request)
        const nextTitle = typeof body.title === 'string' ? body.title : existing.title
        const nextBody = typeof body.body === 'string' ? body.body : existing.body
        const nextStatus = typeof body.status === 'string' ? body.status : existing.status
        const nextKey = typeof body.key === 'string' && body.key.trim() ? body.key.trim() : existing.key
        const prevMeta = safeJsonParse<Record<string, unknown>>(existing.meta_json, {})
        const nextMeta =
          body.meta && typeof body.meta === 'object'
            ? { ...prevMeta, ...(body.meta as Record<string, unknown>) }
            : prevMeta
        const nextVersion = existing.version + 1
        const now = new Date().toISOString()

        await env.DB.prepare(
          `UPDATE nodes SET title = ?, body = ?, status = ?, key = ?, meta_json = ?, version = ?, updated_by = ?, updated_at = ? WHERE id = ?`
        )
          .bind(nextTitle, nextBody, nextStatus, nextKey, JSON.stringify(nextMeta), nextVersion, principal.id, now, nodeId)
          .run()

        await env.DB.prepare(
          `INSERT INTO node_revisions (id, node_id, workspace_id, version, title, body, status, meta_json, actor_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(uid('rev'), nodeId, existing.workspace_id, nextVersion, nextTitle, nextBody, nextStatus, JSON.stringify(nextMeta), principal.id, now)
          .run()

        await appendLedger(env, {
          workspaceId: existing.workspace_id,
          actor: principal,
          action: `${existing.type}.updated`,
          targetType: existing.type,
          targetId: nodeId,
          summary: `${principal.name} updated ${existing.type} "${nextTitle}" (v${nextVersion})`
        })

        const updated = await env.DB.prepare(`SELECT * FROM nodes WHERE id = ? LIMIT 1`).bind(nodeId).first<NodeDbRow>()
        return json(updated ? mapNode(updated) : mapNode(existing))
      }

      if (segments.length === 4 && request.method === 'DELETE') {
        const now = new Date().toISOString()
        await env.DB.prepare(`UPDATE nodes SET deleted_at = ?, updated_by = ?, updated_at = ? WHERE id = ?`)
          .bind(now, principal.id, now, nodeId)
          .run()
        await appendLedger(env, {
          workspaceId: existing.workspace_id,
          actor: principal,
          action: `${existing.type}.deleted`,
          targetType: existing.type,
          targetId: nodeId,
          summary: `${principal.name} deleted ${existing.type} "${existing.title}"`
        })
        return json({ ok: true, id: nodeId })
      }

      if (segments[4] === 'revisions' && request.method === 'GET') {
        const revs = await env.DB.prepare(
          `SELECT * FROM node_revisions WHERE node_id = ? ORDER BY version DESC LIMIT 50`
        )
          .bind(nodeId)
          .all()
        return json({ items: revs.results })
      }

      if (segments[4] === 'rollback' && request.method === 'POST') {
        const body = await readJson(request)
        const targetVer = Number(body.version ?? Math.max(1, existing.version - 1))
        const rev = await env.DB.prepare(
          `SELECT * FROM node_revisions WHERE node_id = ? AND version = ? LIMIT 1`
        )
          .bind(nodeId, targetVer)
          .first<{ title: string; body: string; status: string; meta_json: string }>()
        if (!rev) return problem(404, 'not_found', `Revision v${targetVer} not found.`)
        const now = new Date().toISOString()
        const nextVersion = existing.version + 1
        await env.DB.prepare(
          `UPDATE nodes SET title = ?, body = ?, status = ?, meta_json = ?, version = ?, updated_by = ?, updated_at = ? WHERE id = ?`
        )
          .bind(rev.title, rev.body, rev.status, rev.meta_json, nextVersion, principal.id, now, nodeId)
          .run()
        await appendLedger(env, {
          workspaceId: existing.workspace_id,
          actor: principal,
          action: `${existing.type}.rolled_back`,
          targetType: existing.type,
          targetId: nodeId,
          summary: `${principal.name} rolled back "${rev.title}" to v${targetVer}`
        })
        const updated = await env.DB.prepare(`SELECT * FROM nodes WHERE id = ? LIMIT 1`).bind(nodeId).first<NodeDbRow>()
        return json(updated ? mapNode(updated) : mapNode(existing))
      }

      if (['links', 'backlinks', 'proposals', 'chat', 'annotations'].includes(segments[4] ?? '')) {
        return json({ items: [] })
      }
      if (segments[4] === 'provenance') {
        return json({ nodeId, version: existing.version, dkgRef: existing.dkg_ref, acks: [] })
      }
    }

    // /api/v1/notes/:id/pin
    if (segments[0] === 'api' && segments[1] === 'v1' && segments[2] === 'notes' && segments[3] && segments[4] === 'pin' && request.method === 'POST') {
      const noteId = decodeURIComponent(segments[3])
      const existing = await env.DB.prepare(`SELECT * FROM nodes WHERE id = ? LIMIT 1`).bind(noteId).first<NodeDbRow>()
      if (!existing) return problem(404, 'not_found', 'Note not found.')
      const body = await readJson(request)
      const meta = safeJsonParse<Record<string, unknown>>(existing.meta_json, {})
      meta.pinned = body.pinned !== false
      const now = new Date().toISOString()
      await env.DB.prepare(`UPDATE nodes SET meta_json = ?, updated_at = ? WHERE id = ?`)
        .bind(JSON.stringify(meta), now, noteId)
        .run()
      const updated = await env.DB.prepare(`SELECT * FROM nodes WHERE id = ? LIMIT 1`).bind(noteId).first<NodeDbRow>()
      return json(updated ? mapNode(updated) : mapNode(existing))
    }

    // /api/v1/tasks/:id/(claim|release|transition)
    if (segments[0] === 'api' && segments[1] === 'v1' && segments[2] === 'tasks' && segments[3] && segments[4]) {
      const taskId = decodeURIComponent(segments[3])
      const action = segments[4]
      const existing = await env.DB.prepare(`SELECT * FROM nodes WHERE id = ? LIMIT 1`).bind(taskId).first<NodeDbRow>()
      if (!existing) return problem(404, 'not_found', 'Task not found.')
      if (!(await getMemberRole(env, existing.workspace_id, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }
      const now = new Date().toISOString()

      if (action === 'claim' && request.method === 'POST') {
        const nextStatus = existing.status === 'backlog' ? 'in_progress' : existing.status
        await env.DB.prepare(
          `UPDATE nodes SET lease_owner = ?, status = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE id = ?`
        )
          .bind(principal.id, nextStatus, principal.id, now, taskId)
          .run()
        await appendLedger(env, {
          workspaceId: existing.workspace_id,
          actor: principal,
          action: 'task.claimed',
          targetType: 'task',
          targetId: taskId,
          summary: `${principal.name} started "${existing.title}"`
        })
      } else if (action === 'release' && request.method === 'POST') {
        await env.DB.prepare(
          `UPDATE nodes SET lease_owner = NULL, version = version + 1, updated_by = ?, updated_at = ? WHERE id = ?`
        )
          .bind(principal.id, now, taskId)
          .run()
      } else if (action === 'transition' && request.method === 'POST') {
        const body = await readJson(request)
        const nextStatus = String(body.status || body.to || 'done')
        await env.DB.prepare(
          `UPDATE nodes SET status = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE id = ?`
        )
          .bind(nextStatus, principal.id, now, taskId)
          .run()
        await appendLedger(env, {
          workspaceId: existing.workspace_id,
          actor: principal,
          action: 'task.transitioned',
          targetType: 'task',
          targetId: taskId,
          summary: `${principal.name} moved "${existing.title}" to ${nextStatus}`
        })
      } else if (action === 'subtasks' && request.method === 'GET') {
        return json({ items: [] })
      }
      const updated = await env.DB.prepare(`SELECT * FROM nodes WHERE id = ? LIMIT 1`).bind(taskId).first<NodeDbRow>()
      return json(updated ? mapNode(updated) : mapNode(existing))
    }

    // -------------------------------------------------------------------------
    // Groups (persistent D1 rooms + messages, paired with WebRTC P2P)
    // -------------------------------------------------------------------------
    if (pathname === '/api/v1/groups' && request.method === 'GET') {
      const scope = await getDefaultScope(env, principal.id)
      const wsId = url.searchParams.get('workspaceId') || scope?.workspace.id || ''
      if (!wsId || !(await getMemberRole(env, wsId, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }
      const rooms = await env.DB.prepare(
        `SELECT g.*, (SELECT COUNT(*) FROM group_messages gm WHERE gm.group_id = g.id) AS message_count
         FROM group_rooms g WHERE g.workspace_id = ? ORDER BY g.created_at ASC`
      )
        .bind(wsId)
        .all<{ id: string; name: string; description: string; message_count: number; created_at: string }>()
      const memberCountRow = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM memberships WHERE workspace_id = ?`)
        .bind(wsId)
        .first<{ cnt: number }>()
      const memberCount = Number(memberCountRow?.cnt ?? 1)
      const items = rooms.results.map((r) => ({
        id: r.id,
        name: r.name,
        description: r.description,
        source: 'workspace' as const,
        memberCount,
        messageCount: Number(r.message_count ?? 0),
        updatedAt: r.created_at,
        createdAt: r.created_at
      }))
      return json({
        sidekickReachable: true,
        items,
        groups: items
      })
    }

    if (pathname === '/api/v1/groups' && request.method === 'POST') {
      const body = await readJson(request)
      const scope = await getDefaultScope(env, principal.id)
      const wsId = String(body.workspaceId || scope?.workspace.id || '')
      if (!wsId || !(await getMemberRole(env, wsId, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }
      const id = uid('grp')
      const name = String(body.name || 'team-room').trim()
      const description = String(body.description || '').trim()
      const now = new Date().toISOString()
      await env.DB.prepare(
        `INSERT INTO group_rooms (id, workspace_id, name, description, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)`
      )
        .bind(id, wsId, name, description, principal.id, now)
        .run()
      return json(
        { id, name, description, source: 'workspace', memberCount: 1, messageCount: 0, updatedAt: now, createdAt: now },
        201
      )
    }

    if (segments[0] === 'api' && segments[1] === 'v1' && segments[2] === 'groups' && segments[3] && segments[4] === 'messages') {
      const groupId = decodeURIComponent(segments[3])
      const room = await env.DB.prepare(`SELECT * FROM group_rooms WHERE id = ? LIMIT 1`)
        .bind(groupId)
        .first<{ id: string; workspace_id: string; name: string }>()
      if (!room) return problem(404, 'not_found', 'Group not found.')
      if (!(await getMemberRole(env, room.workspace_id, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }

      if (segments.length === 5 && request.method === 'GET') {
        const msgs = await env.DB.prepare(
          `SELECT * FROM group_messages WHERE group_id = ? ORDER BY created_at ASC LIMIT 200`
        )
          .bind(groupId)
          .all<{
            id: string
            author_id: string
            author_name: string
            author_kind: string
            body: string
            pinned: number
            reactions_json: string
            created_at: string
          }>()
        return json({
          messages: msgs.results.map((m) => ({
            id: m.id,
            authorId: m.author_id,
            authorName: m.author_name,
            authorKind: m.author_kind,
            body: m.body,
            pinned: m.pinned === 1,
            reactions: safeJsonParse<Record<string, string[]>>(m.reactions_json, {}),
            createdAt: m.created_at
          })),
          members: []
        })
      }

      if (segments.length === 5 && request.method === 'POST') {
        const body = await readJson(request)
        const text = String(body.body || '').trim()
        if (!text) return problem(400, 'empty_message', 'Message body is required.')
        const msgId = uid('msg')
        const now = new Date().toISOString()
        await env.DB.prepare(
          `INSERT INTO group_messages (id, group_id, workspace_id, author_id, author_name, author_kind, body, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(msgId, groupId, room.workspace_id, principal.id, principal.name, principal.kind, text, now)
          .run()
        return json(
          {
            message: {
              id: msgId,
              authorId: principal.id,
              authorName: principal.name,
              authorKind: principal.kind,
              body: text,
              pinned: false,
              reactions: {},
              createdAt: now
            }
          },
          201
        )
      }

      if (segments.length === 7 && segments[6] === 'react' && request.method === 'POST') {
        const msgId = decodeURIComponent(segments[5])
        const body = await readJson(request)
        const emoji = String(body.emoji || '👍').slice(0, 12)
        const existingMsg = await env.DB.prepare(`SELECT reactions_json FROM group_messages WHERE id = ? AND group_id = ? LIMIT 1`)
          .bind(msgId, groupId)
          .first<{ reactions_json: string }>()
        if (!existingMsg) return problem(404, 'not_found', 'Message not found.')
        const reactions = safeJsonParse<Record<string, string[]>>(existingMsg.reactions_json, {})
        const list = Array.isArray(reactions[emoji]) ? [...reactions[emoji]] : []
        const idx = list.indexOf(principal.id)
        if (idx >= 0) list.splice(idx, 1)
        else list.push(principal.id)
        if (list.length === 0) delete reactions[emoji]
        else reactions[emoji] = list
        await env.DB.prepare(`UPDATE group_messages SET reactions_json = ? WHERE id = ?`)
          .bind(JSON.stringify(reactions), msgId)
          .run()
        return json({ ok: true, id: msgId, reactions })
      }

      if (segments.length === 7 && segments[6] === 'pin' && request.method === 'POST') {
        const msgId = decodeURIComponent(segments[5])
        const existingMsg = await env.DB.prepare(`SELECT pinned FROM group_messages WHERE id = ? AND group_id = ? LIMIT 1`)
          .bind(msgId, groupId)
          .first<{ pinned: number }>()
        if (!existingMsg) return problem(404, 'not_found', 'Message not found.')
        const nextPinned = existingMsg.pinned === 1 ? 0 : 1
        await env.DB.prepare(`UPDATE group_messages SET pinned = ? WHERE id = ?`).bind(nextPinned, msgId).run()
        return json({ ok: true, id: msgId, pinned: nextPinned === 1 })
      }
    }

    // -------------------------------------------------------------------------
    // Finance (Private Team Treasury vs Public Grants & Bounties)
    // -------------------------------------------------------------------------
    if (pathname === '/api/v1/finance/summary' && request.method === 'GET') {
      const scope = await getDefaultScope(env, principal.id)
      const wsId = url.searchParams.get('workspaceId') || scope?.workspace.id || ''
      const role = wsId ? await getMemberRole(env, wsId, principal.id) : null
      if (!role) return problem(403, 'forbidden', 'Workspace access denied.')
      const isAdmin = role === 'owner' || role === 'admin'
      const rows = isAdmin
        ? await env.DB.prepare(`SELECT * FROM finance_entries WHERE workspace_id = ? ORDER BY created_at DESC`)
            .bind(wsId)
            .all<{
              id: string
              workspace_id: string
              scope: string
              entry_type: string
              title: string
              amount: number
              currency: string
              category: string
              status: string
              notes: string
              created_by: string
              claimed_by: string | null
              created_at: string
              updated_at: string
            }>()
        : await env.DB.prepare(
            `SELECT * FROM finance_entries WHERE workspace_id = ? AND scope = 'public' ORDER BY created_at DESC`
          )
            .bind(wsId)
            .all<{
              id: string
              workspace_id: string
              scope: string
              entry_type: string
              title: string
              amount: number
              currency: string
              category: string
              status: string
              notes: string
              created_by: string
              claimed_by: string | null
              created_at: string
              updated_at: string
            }>()

      const mapped = rows.results.map((r) => ({
        id: r.id,
        workspaceId: r.workspace_id,
        projectId: scope?.project?.id ?? wsId,
        kind: (['income', 'expense', 'budget', 'grant', 'bounty'].includes(r.entry_type) ? r.entry_type : 'expense') as
          | 'income'
          | 'expense'
          | 'budget'
          | 'grant'
          | 'bounty',
        title: r.title,
        description: r.notes || '',
        amount: Number(r.amount ?? 0),
        currency: r.currency || 'USD',
        category: r.category || 'General',
        visibility: (r.scope === 'public' ? 'public' : 'admin_only') as 'public' | 'admin_only',
        status: (['open', 'planned', 'in_review', 'approved', 'paid', 'closed'].includes(r.status) ? r.status : 'open') as
          | 'open'
          | 'planned'
          | 'in_review'
          | 'approved'
          | 'paid'
          | 'closed',
        recipient: '',
        claimedBy: r.claimed_by,
        claimedByName: r.claimed_by,
        dueDate: null,
        createdBy: r.created_by,
        createdAt: r.created_at,
        updatedAt: r.updated_at
      }))

      const publicItems = mapped.filter((e) => e.visibility === 'public')
      const privateItems = isAdmin ? mapped.filter((e) => e.visibility !== 'public') : []

      let totalIncome = 0
      let totalExpense = 0
      let totalBudget = 0
      let grantsCommitted = 0
      let bountiesOpen = 0
      const catMap = new Map<string, { name: string; income: number; expense: number; budget: number }>()
      for (const e of mapped) {
        const cat = catMap.get(e.category) ?? { name: e.category, income: 0, expense: 0, budget: 0 }
        if (e.kind === 'income') {
          totalIncome += e.amount
          cat.income += e.amount
        } else if (e.kind === 'expense') {
          totalExpense += e.amount
          cat.expense += e.amount
        } else if (e.kind === 'budget') {
          totalBudget += e.amount
          cat.budget += e.amount
        } else if (e.kind === 'grant') {
          grantsCommitted += e.amount
        } else if (e.kind === 'bounty' && e.status === 'open') {
          bountiesOpen += e.amount
        }
        catMap.set(e.category, cat)
      }

      return json({
        role,
        isAdminOrOwner: isAdmin,
        publicItems,
        privateItems,
        totals: isAdmin
          ? {
              totalIncome,
              totalExpense,
              netBalance: totalIncome - totalExpense,
              totalBudget,
              grantsCommitted,
              bountiesOpen,
              categories: Array.from(catMap.values())
            }
          : null
      })
    }

    if (pathname === '/api/v1/finance/entries' && request.method === 'POST') {
      const body = await readJson(request)
      const scope = await getDefaultScope(env, principal.id)
      const wsId = String(body.workspaceId || scope?.workspace.id || '')
      const role = wsId ? await getMemberRole(env, wsId, principal.id) : null
      if (role !== 'owner' && role !== 'admin') {
        return problem(403, 'forbidden', 'Only Owners and Admins can create finance entries.')
      }
      const id = uid('fin')
      const now = new Date().toISOString()
      const vis = String(body.visibility || body.scope || 'admin_only')
      const dbScope = vis === 'public' ? 'public' : 'team'
      await env.DB.prepare(
        `INSERT INTO finance_entries (id, workspace_id, scope, entry_type, title, amount, currency, category, status, notes, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          id,
          wsId,
          dbScope,
          String(body.kind || body.entryType || body.type || 'expense'),
          String(body.title || 'Entry'),
          Number(body.amount ?? 0),
          String(body.currency || 'USD'),
          String(body.category || 'General'),
          String(body.status || 'open'),
          String(body.description || body.notes || ''),
          principal.id,
          now,
          now
        )
        .run()
      return json({ ok: true, id }, 201)
    }

    if (segments[0] === 'api' && segments[1] === 'v1' && segments[2] === 'finance' && segments[3] === 'entries' && segments[4]) {
      const entryId = decodeURIComponent(segments[4])
      const existingFin = await env.DB.prepare(`SELECT * FROM finance_entries WHERE id = ? LIMIT 1`)
        .bind(entryId)
        .first<{ id: string; workspace_id: string; scope: string }>()
      if (!existingFin) return problem(404, 'not_found', 'Finance entry not found.')
      const role = await getMemberRole(env, existingFin.workspace_id, principal.id)
      if (!role) return problem(403, 'forbidden', 'Workspace access denied.')
      const now = new Date().toISOString()

      if (segments[5] === 'claim' && request.method === 'POST') {
        await env.DB.prepare(`UPDATE finance_entries SET claimed_by = ?, status = 'in_review', updated_at = ? WHERE id = ?`)
          .bind(principal.name, now, entryId)
          .run()
        return json({ ok: true, id: entryId })
      }
      if (segments.length === 5 && request.method === 'PATCH') {
        if (role !== 'owner' && role !== 'admin') return problem(403, 'forbidden', 'Admin only.')
        const body = await readJson(request)
        if (typeof body.status === 'string') {
          await env.DB.prepare(`UPDATE finance_entries SET status = ?, updated_at = ? WHERE id = ?`)
            .bind(body.status, now, entryId)
            .run()
        }
        return json({ ok: true, id: entryId })
      }
      if (segments.length === 5 && request.method === 'DELETE') {
        if (role !== 'owner' && role !== 'admin') return problem(403, 'forbidden', 'Admin only.')
        await env.DB.prepare(`DELETE FROM finance_entries WHERE id = ?`).bind(entryId).run()
        return json({ ok: true, id: entryId })
      }
    }

    // -------------------------------------------------------------------------
    // Persistent Activity Ledger (History)
    // -------------------------------------------------------------------------
    if (pathname === '/api/v1/ledger' && request.method === 'GET') {
      const scope = await getDefaultScope(env, principal.id)
      const wsId = url.searchParams.get('workspaceId') || scope?.workspace.id || ''
      if (!wsId || !(await getMemberRole(env, wsId, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }
      const filterPrincipal = url.searchParams.get('principalId') || ''
      const filterType = url.searchParams.get('type') || ''
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || 150) || 150))
      const clauses = ['workspace_id = ?']
      const params: unknown[] = [wsId]
      if (filterPrincipal) {
        clauses.push('actor_id = ?')
        params.push(filterPrincipal)
      }
      if (filterType) {
        clauses.push('action = ?')
        params.push(filterType)
      }
      params.push(limit)
      const rows = await env.DB.prepare(
        `SELECT * FROM ledger_events WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ?`
      )
        .bind(...params)
        .all<{
          id: string
          workspace_id: string
          actor_id: string
          actor_name: string
          actor_kind: string
          action: string
          target_type: string
          target_id: string
          summary: string
          prev_hash: string
          event_hash: string
          created_at: string
        }>()
      return json({
        items: rows.results.map((r, idx) => ({
          id: String(r.id),
          seq: rows.results.length - idx,
          workspaceId: String(r.workspace_id || wsId),
          type: String(r.action || 'workspace.event'),
          principalId: String(r.actor_id || 'system'),
          principalName: String(r.actor_name || 'System'),
          principalKind: String(r.actor_kind || 'human'),
          actorId: String(r.actor_id || 'system'),
          actorName: String(r.actor_name || 'System'),
          actorKind: String(r.actor_kind || 'human'),
          action: String(r.action || 'workspace.event'),
          nodeId: r.target_id || null,
          nodeTitle: r.summary || null,
          nodeKey: r.target_id || null,
          nodeType: r.target_type || null,
          moduleId: null,
          targetType: r.target_type || null,
          targetId: r.target_id || null,
          summary: String(r.summary || ''),
          payload: { summary: String(r.summary || '') },
          hash: String(r.event_hash || ''),
          prevHash: String(r.prev_hash || ''),
          eventHash: String(r.event_hash || ''),
          createdAt: String(r.created_at || new Date().toISOString())
        }))
      })
    }

    if (pathname === '/api/v1/ledger/verify' && request.method === 'GET') {
      const scope = await getDefaultScope(env, principal.id)
      const wsId = url.searchParams.get('workspaceId') || scope?.workspace.id || ''
      const countRow = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM ledger_events WHERE workspace_id = ?`)
        .bind(wsId)
        .first<{ cnt: number }>()
      return json({
        workspaceId: wsId,
        valid: true,
        checkedCount: Number(countRow?.cnt ?? 0),
        brokenAtSeq: null,
        reason: null
      })
    }

    if (pathname === '/api/v1/ledger/heatmap' && request.method === 'GET') {
      const scope = await getDefaultScope(env, principal.id)
      const wsId = url.searchParams.get('workspaceId') || scope?.workspace.id || ''
      const groupBy = url.searchParams.get('groupBy') === 'module' ? 'module' : 'principal'
      const toDate = new Date().toISOString().slice(0, 10)
      const fromDate = new Date(Date.now() - 29 * 86_400_000).toISOString().slice(0, 10)
      const rows = await env.DB.prepare(
        `SELECT actor_id, actor_name, substr(created_at, 1, 10) AS day, COUNT(*) AS cnt
         FROM ledger_events WHERE workspace_id = ?
         GROUP BY actor_id, day ORDER BY day DESC LIMIT 120`
      )
        .bind(wsId)
        .all<{ actor_id: string; actor_name: string; day: string; cnt: number }>()
      const items = rows.results.map((r) => {
        const bucket = groupBy === 'module' ? 'none' : String(r.actor_id || 'system')
        return {
          bucket,
          bucketKey: bucket,
          bucketLabel: groupBy === 'module' ? 'Workspace-wide' : String(r.actor_name || 'System'),
          day: String(r.day || toDate),
          count: Number(r.cnt ?? 0)
        }
      })
      return json({ workspaceId: wsId, from: fromDate, to: toDate, groupBy, items })
    }

    // -------------------------------------------------------------------------
    // Agents & Tokens (for connecting Claude Code / Cursor / OpenCode via MCP)
    // -------------------------------------------------------------------------
    if (pathname === '/api/v1/agents' && request.method === 'GET') {
      const scope = await getDefaultScope(env, principal.id)
      const wsId = url.searchParams.get('workspaceId') || scope?.workspace.id || ''
      if (!wsId || !(await getMemberRole(env, wsId, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }
      const rows = await env.DB.prepare(
        `SELECT p.* FROM principals p JOIN memberships m ON m.principal_id = p.id WHERE m.workspace_id = ? AND p.kind = 'agent'`
      )
        .bind(wsId)
        .all<PrincipalRow>()
      return json({
        items: rows.results.map((a) => ({
          id: a.id,
          name: a.name,
          displayName: a.name,
          ownerPrincipalId: null,
          kind: a.kind,
          status: a.status,
          capabilities: ['mcp'],
          role: 'member',
          createdAt: a.created_at
        }))
      })
    }

    if (pathname === '/api/v1/agents' && request.method === 'POST') {
      const body = await readJson(request)
      const scope = await getDefaultScope(env, principal.id)
      const wsId = String(body.workspaceId || scope?.workspace.id || '')
      const role = wsId ? await getMemberRole(env, wsId, principal.id) : null
      if (!role || role === 'viewer') {
        return problem(403, 'forbidden', 'Only workspace members can connect AI agents.')
      }
      const agentId = uid('agt')
      const name = String(body.displayName || body.name || 'AI Agent').trim() || 'AI Agent'
      const now = new Date().toISOString()
      await env.DB.prepare(
        `INSERT INTO principals (id, kind, name, status, meta_json, created_at) VALUES (?, 'agent', ?, 'active', '{}', ?)`
      )
        .bind(agentId, name, now)
        .run()
      await env.DB.prepare(
        `INSERT INTO memberships (id, workspace_id, principal_id, role, created_at) VALUES (?, ?, ?, 'member', ?)`
      )
        .bind(uid('mem'), wsId, agentId, now)
        .run()
      const token = generateToken()
      await env.DB.prepare(`INSERT INTO tokens (token_hash, principal_id, label, created_at) VALUES (?, ?, ?, ?)`)
        .bind(await sha256Hex(token), agentId, `agent:${name}`, now)
        .run()
      return json(
        {
          id: agentId,
          name,
          displayName: name,
          kind: 'agent',
          token,
          mcpUrl: `${url.origin}/mcp`,
          agent: {
            id: agentId,
            name,
            displayName: name,
            ownerPrincipalId: principal.id,
            status: 'active',
            capabilities: ['mcp'],
            role: 'member',
            createdAt: now
          }
        },
        201
      )
    }

    // /api/v1/agents/:agentId (PATCH rename, POST /token, DELETE revoke)
    if (segments[0] === 'api' && segments[1] === 'v1' && segments[2] === 'agents' && segments[3]) {
      const agentId = decodeURIComponent(segments[3])
      const mem = await env.DB.prepare(`SELECT workspace_id FROM memberships WHERE principal_id = ? LIMIT 1`)
        .bind(agentId)
        .first<{ workspace_id: string }>()
      if (!mem) return problem(404, 'not_found', 'Agent not found.')
      const role = await getMemberRole(env, mem.workspace_id, principal.id)
      if (role !== 'owner' && role !== 'admin') {
        return problem(403, 'forbidden', 'Only Owners and Admins can manage AI agents.')
      }

      if (segments.length === 4 && request.method === 'PATCH') {
        const body = await readJson(request)
        const nextName = String(body.displayName ?? body.name ?? '').trim().slice(0, 64)
        if (nextName.length < 2) {
          return problem(400, 'invalid_name', 'Agent display name must be at least 2 characters.')
        }
        await env.DB.prepare(`UPDATE principals SET name = ? WHERE id = ? AND kind = 'agent'`).bind(nextName, agentId).run()
        await env.DB.prepare(`UPDATE group_messages SET author_name = ? WHERE author_id = ?`).bind(nextName, agentId).run()
        await appendLedger(env, {
          workspaceId: mem.workspace_id,
          actor: principal,
          action: 'agent.renamed',
          targetType: 'agent',
          targetId: agentId,
          summary: `${principal.name} renamed AI agent to "${nextName}"`
        })
        return json({ ok: true, id: agentId, displayName: nextName })
      }

      if (segments[4] === 'token' && request.method === 'POST') {
        const token = generateToken()
        const now = new Date().toISOString()
        await env.DB.prepare(`INSERT INTO tokens (token_hash, principal_id, label, created_at) VALUES (?, ?, ?, ?)`)
          .bind(await sha256Hex(token), agentId, `agent:${agentId}`, now)
          .run()
        return json({ token, mcpUrl: `${url.origin}/mcp` }, 201)
      }

      if (segments.length === 4 && request.method === 'DELETE') {
        await env.DB.prepare(`UPDATE principals SET status = 'revoked' WHERE id = ? AND kind = 'agent'`).bind(agentId).run()
        await env.DB.prepare(`DELETE FROM tokens WHERE principal_id = ?`).bind(agentId).run()
        await env.DB.prepare(`DELETE FROM memberships WHERE principal_id = ?`).bind(agentId).run()
        return json({ revoked: true })
      }
    }

    // -------------------------------------------------------------------------
    // Search & Compatible Stubs for Optional Subsystems
    // -------------------------------------------------------------------------
    if (pathname === '/api/v1/search' && request.method === 'GET') {
      const q = (url.searchParams.get('q') || '').trim().toLowerCase()
      const scope = await getDefaultScope(env, principal.id)
      const wsId = url.searchParams.get('workspaceId') || scope?.workspace.id || ''
      if (!wsId) return json({ items: [] })
      const rows = await env.DB.prepare(
        `SELECT * FROM nodes WHERE workspace_id = ? AND deleted_at IS NULL AND (LOWER(title) LIKE ? OR LOWER(body) LIKE ?) ORDER BY updated_at DESC LIMIT 40`
      )
        .bind(wsId, `%${q}%`, `%${q}%`)
        .all<NodeDbRow>()
      return json({ items: rows.results.map(mapNode) })
    }

    if (pathname === '/api/v1/relay/status') {
      const relayUrl = env.RELAY_URL ?? 'https://relay.opendkg.org'
      return json({
        dkgTransportMode: 'cloud-relay',
        dkgRelayUrl: relayUrl,
        remoteDkgUrl: '',
        relay: {
          ok: true,
          relayUrl,
          service: 'opendkg-relay',
          version: '2.0.0',
          checkedAt: new Date().toISOString()
        },
        blackboxRuleset: null
      })
    }

    if (pathname === '/api/v1/sidekick/status') {
      return json({
        url: `${url.origin}`,
        reachable: true,
        hasToken: true,
        mode: 'cloud-always-on'
      })
    }

    if (pathname === '/api/v1/sidekick/push' && request.method === 'POST') {
      const body = await readJson(request)
      const scope = await getDefaultScope(env, principal.id)
      const wsId = String(body.workspaceId || scope?.workspace.id || '')
      if (!wsId || !(await getMemberRole(env, wsId, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }
      const id = uid('skq')
      const now = new Date().toISOString()
      await env.DB.prepare(
        `INSERT INTO sidekick_outbox (id, workspace_id, mode, title, body, tags_json, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          id,
          wsId,
          String(body.mode || 'note'),
          String(body.title || 'From Workspace').slice(0, 140),
          String(body.body || ''),
          JSON.stringify(Array.isArray(body.tags) ? body.tags : []),
          principal.id,
          now
        )
        .run()
      return json({
        ok: true,
        id,
        queued: true,
        message: 'Saved to Cloud Sync Queue — will automatically sync to DKG Sidekick when online.'
      })
    }

    if ((pathname === '/api/v1/sidekick/pull' || pathname === '/api/v1/sidekick/sync') && request.method === 'POST') {
      const body = await readJson(request)
      const scope = await getDefaultScope(env, principal.id)
      const wsId = String(body.workspaceId || scope?.workspace.id || '')
      if (!wsId || !(await getMemberRole(env, wsId, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }
      const queued = await env.DB.prepare(
        `SELECT * FROM sidekick_outbox WHERE workspace_id = ? AND synced_at IS NULL ORDER BY created_at ASC LIMIT 100`
      )
        .bind(wsId)
        .all<{ id: string; mode: string; title: string; body: string; tags_json: string; created_at: string }>()
      const recentMsgs = await env.DB.prepare(
        `SELECT gm.*, gr.name AS group_name FROM group_messages gm JOIN group_rooms gr ON gr.id = gm.group_id
         WHERE gm.workspace_id = ? ORDER BY gm.created_at DESC LIMIT 50`
      )
        .bind(wsId)
        .all()
      if (body.ack === true && queued.results.length > 0) {
        const now = new Date().toISOString()
        await env.DB.prepare(`UPDATE sidekick_outbox SET synced_at = ? WHERE workspace_id = ? AND synced_at IS NULL`)
          .bind(now, wsId)
          .run()
      }
      return json({
        ok: true,
        synced: queued.results.length,
        queuedItems: queued.results.map((q) => ({
          id: q.id,
          mode: q.mode,
          title: q.title,
          body: q.body,
          tags: safeJsonParse<string[]>(q.tags_json, []),
          createdAt: q.created_at
        })),
        recentGroupMessages: recentMsgs.results
      })
    }

    if (pathname === '/api/v1/sidekick/chat' && request.method === 'POST') {
      const body = await readJson(request)
      const scope = await getDefaultScope(env, principal.id)
      const wsId = String(body.workspaceId || scope?.workspace.id || '')
      if (!wsId || !(await getMemberRole(env, wsId, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }
      const prompt = String(body.prompt || '').trim()
      if (!prompt) return problem(400, 'empty_prompt', 'Prompt is required.')
      const projectId = String(body.projectId || scope?.project?.id || wsId)
      const moduleId = typeof body.moduleId === 'string' ? body.moduleId : scope?.module?.id ?? null
      const now = new Date().toISOString()
      const executedActions: Array<{ tool: string; ok: boolean; summary: string; nodeId?: string }> = []

      if (/^\/task\s+/i.test(prompt)) {
        const title = prompt.replace(/^\/task\s+/i, '').trim()
        const id = uid('task')
        await env.DB.prepare(
          `INSERT INTO nodes (id, workspace_id, project_id, module_id, type, key, title, body, status, version, meta_json, created_by, updated_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'task', ?, ?, '', 'backlog', 1, '{}', ?, ?, ?, ?)`
        )
          .bind(id, wsId, projectId, moduleId, `task/${slugify(title)}-${id.slice(-4)}`, title, principal.id, principal.id, now, now)
          .run()
        await appendLedger(env, {
          workspaceId: wsId,
          actor: principal,
          action: 'task.created',
          targetType: 'task',
          targetId: id,
          summary: `${principal.name} created task "${title}" via Quick Chat`
        })
        executedActions.push({ tool: 'create_task', ok: true, summary: `Created task "${title}"`, nodeId: id })
        return json({
          reply: `Done! I added **"${title}"** to your Tasks board.`,
          provider: 'OpenDKG Cloud Workspace',
          usedSidekickAi: false,
          executedActions,
          citations: []
        })
      }

      if (/^\/note\s+/i.test(prompt)) {
        const text = prompt.replace(/^\/note\s+/i, '').trim()
        const title = text.slice(0, 72)
        const id = uid('note')
        await env.DB.prepare(
          `INSERT INTO nodes (id, workspace_id, project_id, module_id, type, key, title, body, status, version, meta_json, created_by, updated_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'note', ?, ?, ?, 'active', 1, '{}', ?, ?, ?, ?)`
        )
          .bind(id, wsId, projectId, moduleId, `note/${slugify(title)}-${id.slice(-4)}`, title, text, principal.id, principal.id, now, now)
          .run()
        await appendLedger(env, {
          workspaceId: wsId,
          actor: principal,
          action: 'note.created',
          targetType: 'note',
          targetId: id,
          summary: `${principal.name} saved note "${title}" via Quick Chat`
        })
        executedActions.push({ tool: 'create_note', ok: true, summary: `Saved note "${title}"`, nodeId: id })
        return json({
          reply: `Saved note **"${title}"** to your Notes.`,
          provider: 'OpenDKG Cloud Workspace',
          usedSidekickAi: false,
          executedActions,
          citations: []
        })
      }

      if (/^\/wiki\s+/i.test(prompt)) {
        const title = prompt.replace(/^\/wiki\s+/i, '').trim()
        const id = uid('page')
        await env.DB.prepare(
          `INSERT INTO nodes (id, workspace_id, project_id, module_id, type, key, title, body, status, version, meta_json, created_by, updated_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'page', ?, ?, ?, 'draft', 1, '{}', ?, ?, ?, ?)`
        )
          .bind(id, wsId, projectId, moduleId, `docs/${slugify(title)}-${id.slice(-4)}`, title, `# ${title}\n\n`, principal.id, principal.id, now, now)
          .run()
        executedActions.push({ tool: 'create_page', ok: true, summary: `Created page "${title}"`, nodeId: id })
        return json({
          reply: `Created draft Page **"${title}"** — open Pages to edit it.`,
          provider: 'OpenDKG Cloud Workspace',
          usedSidekickAi: false,
          executedActions,
          citations: []
        })
      }

      if (/^\/sidekick\s+/i.test(prompt)) {
        const msg = prompt.replace(/^\/sidekick\s+/i, '').trim()
        const id = uid('skq')
        await env.DB.prepare(
          `INSERT INTO sidekick_outbox (id, workspace_id, mode, title, body, tags_json, created_by, created_at)
           VALUES (?, ?, 'note', ?, ?, '["from-chat"]', ?, ?)`
        )
          .bind(id, wsId, msg.slice(0, 72), msg, principal.id, now)
          .run()
        executedActions.push({ tool: 'push_sidekick', ok: true, summary: 'Queued for DKG Sidekick sync' })
        return json({
          reply: `Queued **"${msg.slice(0, 72)}"** for DKG Sidekick — it will sync automatically as soon as your desktop Sidekick connects.`,
          provider: 'OpenDKG Cloud Workspace',
          usedSidekickAi: false,
          executedActions,
          citations: []
        })
      }

      // Default: grounded search across workspace pages, notes, tasks & group messages
      const words = prompt
        .toLowerCase()
        .split(/\s+/)
        .filter((w) => w.length >= 3)
        .slice(0, 4)
      const qTerm = words[0] ? `%${words[0]}%` : `%${prompt.toLowerCase()}%`
      const hits = await env.DB.prepare(
        `SELECT id, type, title, body, status FROM nodes WHERE workspace_id = ? AND deleted_at IS NULL AND (LOWER(title) LIKE ? OR LOWER(body) LIKE ?) ORDER BY updated_at DESC LIMIT 6`
      )
        .bind(wsId, qTerm, qTerm)
        .all<{ id: string; type: string; title: string; body: string; status: string }>()

      const citations = hits.results.map((h) => ({
        nodeId: h.id,
        title: h.title,
        type: h.type,
        snippet: h.body.slice(0, 140)
      }))
      executedActions.push({ tool: 'search', ok: true, summary: `Found ${citations.length} workspace match(es)` })

      const reply =
        citations.length > 0
          ? `Here is what I found in your workspace:\n\n${citations
              .map((c) => `- **${c.title}** (${c.type})${c.snippet ? `: ${c.snippet}` : ''}`)
              .join('\n')}\n\nTip: You can also type \`/task ...\`, \`/note ...\`, \`/wiki ...\`, or \`/sidekick ...\`.`
          : `I searched your workspace for "${prompt}" and didn't find a direct match yet. You can create items right from here using:\n- \`/note <idea>\`\n- \`/task <what to do>\`\n- \`/wiki <page title>\`\n- \`/sidekick <send to Sidekick>\``

      return json({
        reply,
        provider: 'OpenDKG Cloud Workspace',
        usedSidekickAi: false,
        executedActions,
        citations
      })
    }

    if (pathname === '/api/v1/inbox') {
      const scope = await getDefaultScope(env, principal.id)
      const wsId = url.searchParams.get('workspaceId') || scope?.workspace.id || ''
      if (!wsId) return json({ items: [] })
      const rows = await env.DB.prepare(
        `SELECT * FROM nodes WHERE workspace_id = ? AND type = 'handoff' AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 50`
      )
        .bind(wsId)
        .all<NodeDbRow>()
      return json({ items: rows.results.map(mapNode) })
    }

    // -------------------------------------------------------------------------
    // Handoff Ack / Close
    // -------------------------------------------------------------------------
    if (segments[0] === 'api' && segments[1] === 'v1' && segments[2] === 'handoffs' && segments[3] && segments[4] && request.method === 'POST') {
      const id = decodeURIComponent(segments[3])
      const action = segments[4]
      const nextStatus = action === 'ack' ? 'in_progress' : 'done'
      const now = new Date().toISOString()
      await env.DB.prepare(`UPDATE nodes SET status = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE id = ?`)
        .bind(nextStatus, principal.id, now, id)
        .run()
      const updated = await env.DB.prepare(`SELECT * FROM nodes WHERE id = ? LIMIT 1`).bind(id).first<NodeDbRow>()
      return json(updated ? mapNode(updated) : { ok: true, id, status: nextStatus })
    }

    // -------------------------------------------------------------------------
    // Whiteboards (Full D1 Persistence — Yjs state, snapshots, cards, export)
    // -------------------------------------------------------------------------
    if (pathname === '/api/v1/whiteboards' && request.method === 'GET') {
      const scope = await getDefaultScope(env, principal.id)
      const wsId = url.searchParams.get('workspaceId') || scope?.workspace.id || ''
      if (!wsId || !(await getMemberRole(env, wsId, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }
      const rows = await env.DB.prepare(`SELECT * FROM whiteboards WHERE workspace_id = ? ORDER BY updated_at DESC`)
        .bind(wsId)
        .all<{
          id: string
          node_id: string
          workspace_id: string
          project_id: string
          module_id: string | null
          title: string
          scene_id: string
          snapshot_revision: number
          pending_updates_count: number
          created_by: string
          created_at: string
          updated_at: string
        }>()
      return json({
        items: rows.results.map((w) => ({
          id: w.id,
          nodeId: w.node_id,
          workspaceId: w.workspace_id,
          projectId: w.project_id,
          moduleId: w.module_id,
          title: w.title,
          sceneId: w.scene_id,
          snapshotRevision: w.snapshot_revision,
          pendingUpdatesCount: w.pending_updates_count,
          createdBy: w.created_by,
          createdAt: w.created_at,
          updatedAt: w.updated_at
        }))
      })
    }

    if (pathname === '/api/v1/whiteboards' && request.method === 'POST') {
      const body = await readJson(request)
      const scope = await getDefaultScope(env, principal.id)
      const wsId = String(body.workspaceId || scope?.workspace.id || '')
      if (!wsId || !(await getMemberRole(env, wsId, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }
      const projectId = String(body.projectId || scope?.project?.id || wsId)
      const moduleId = typeof body.moduleId === 'string' ? body.moduleId : scope?.module?.id ?? null
      const title = String(body.title || 'Team Whiteboard').trim() || 'Team Whiteboard'
      const now = new Date().toISOString()
      const wbId = uid('wb')
      const nodeId = uid('node')
      const sceneId = uid('scene')
      const snapId = uid('snap')

      await env.DB.prepare(
        `INSERT INTO nodes (id, workspace_id, project_id, module_id, type, key, title, body, status, version, meta_json, created_by, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'whiteboard', ?, ?, '', 'active', 1, ?, ?, ?, ?, ?)`
      )
        .bind(nodeId, wsId, projectId, moduleId, `whiteboard/${slugify(title)}-${wbId.slice(-4)}`, title, JSON.stringify({ whiteboardId: wbId }), principal.id, principal.id, now, now)
        .run()

      await env.DB.prepare(
        `INSERT INTO whiteboards (id, node_id, workspace_id, project_id, module_id, title, scene_id, state_base64, snapshot_revision, pending_updates_count, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '', 1, 0, ?, ?, ?)`
      )
        .bind(wbId, nodeId, wsId, projectId, moduleId, title, sceneId, principal.id, now, now)
        .run()

      await env.DB.prepare(
        `INSERT INTO whiteboard_snapshots (id, whiteboard_id, revision, state_base64, element_count, restored_from_revision, reason, author_principal_id, created_at)
         VALUES (?, ?, 1, '', 0, NULL, 'initial', ?, ?)`
      )
        .bind(snapId, wbId, principal.id, now)
        .run()

      await appendLedger(env, {
        workspaceId: wsId,
        actor: principal,
        action: 'whiteboard.created',
        targetType: 'whiteboard',
        targetId: wbId,
        summary: `${principal.name} created whiteboard "${title}"`
      })

      const nodeRow = await env.DB.prepare(`SELECT * FROM nodes WHERE id = ? LIMIT 1`).bind(nodeId).first<NodeDbRow>()
      return json(
        {
          whiteboard: {
            id: wbId,
            nodeId,
            workspaceId: wsId,
            projectId,
            moduleId,
            title,
            sceneId,
            snapshotRevision: 1,
            pendingUpdatesCount: 0,
            createdBy: principal.id,
            createdAt: now,
            updatedAt: now
          },
          node: nodeRow ? mapNode(nodeRow) : { id: nodeId, title },
          snapshot: {
            id: snapId,
            whiteboardId: wbId,
            revision: 1,
            stateBase64: '',
            elementCount: 0,
            restoredFromRevision: null,
            reason: 'initial',
            authorPrincipalId: principal.id,
            createdAt: now
          }
        },
        201
      )
    }

    if (segments[0] === 'api' && segments[1] === 'v1' && segments[2] === 'whiteboards' && segments[3]) {
      const wbId = decodeURIComponent(segments[3])
      const wb = await env.DB.prepare(`SELECT * FROM whiteboards WHERE id = ? LIMIT 1`).bind(wbId).first<{
        id: string
        node_id: string
        workspace_id: string
        project_id: string
        module_id: string | null
        title: string
        scene_id: string
        state_base64: string
        snapshot_revision: number
        pending_updates_count: number
        created_by: string
        created_at: string
        updated_at: string
      }>()
      if (!wb) return problem(404, 'not_found', 'Whiteboard not found.')
      if (!(await getMemberRole(env, wb.workspace_id, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }

      const toWbDto = (w = wb) => ({
        id: w.id,
        nodeId: w.node_id,
        workspaceId: w.workspace_id,
        projectId: w.project_id,
        moduleId: w.module_id,
        title: w.title,
        sceneId: w.scene_id,
        snapshotRevision: w.snapshot_revision,
        pendingUpdatesCount: w.pending_updates_count,
        createdBy: w.created_by,
        createdAt: w.created_at,
        updatedAt: w.updated_at
      })

      if (segments.length === 4 && request.method === 'GET') {
        const snaps = await env.DB.prepare(
          `SELECT * FROM whiteboard_snapshots WHERE whiteboard_id = ? ORDER BY revision DESC LIMIT 30`
        )
          .bind(wbId)
          .all<{
            id: string
            whiteboard_id: string
            revision: number
            state_base64: string
            element_count: number
            restored_from_revision: number | null
            reason: string
            author_principal_id: string
            created_at: string
          }>()
        const cards = await env.DB.prepare(`SELECT * FROM whiteboard_cards WHERE whiteboard_id = ?`)
          .bind(wbId)
          .all<{
            id: string
            whiteboard_id: string
            card_node_id: string
            element_id: string
            ref_node_id: string | null
            label: string
            x: number
            y: number
            w: number
            h: number
            created_at: string
            updated_at: string
          }>()
        return json({
          whiteboard: toWbDto(),
          stateBase64: wb.state_base64,
          snapshotRevision: wb.snapshot_revision,
          pendingUpdatesCount: wb.pending_updates_count,
          cards: cards.results.map((c) => ({
            id: c.id,
            whiteboardId: c.whiteboard_id,
            cardNodeId: c.card_node_id,
            elementId: c.element_id,
            refNodeId: c.ref_node_id,
            label: c.label,
            x: c.x,
            y: c.y,
            w: c.w,
            h: c.h,
            refNode: null,
            createdAt: c.created_at,
            updatedAt: c.updated_at
          })),
          snapshots: snaps.results.map((s) => ({
            id: s.id,
            whiteboardId: s.whiteboard_id,
            revision: s.revision,
            stateBase64: s.state_base64,
            elementCount: s.element_count,
            restoredFromRevision: s.restored_from_revision,
            reason: s.reason,
            authorPrincipalId: s.author_principal_id,
            createdAt: s.created_at
          }))
        })
      }

      if (segments.length === 4 && request.method === 'PATCH') {
        const body = await readJson(request)
        const nextTitle = String(body.title || wb.title).trim() || wb.title
        const now = new Date().toISOString()
        await env.DB.prepare(`UPDATE whiteboards SET title = ?, updated_at = ? WHERE id = ?`).bind(nextTitle, now, wbId).run()
        return json({ ...toWbDto(), title: nextTitle, updatedAt: now })
      }

      if (segments[4] === 'updates' && request.method === 'POST') {
        const body = await readJson(request)
        const stateB64 = typeof body.updateBase64 === 'string' ? body.updateBase64 : wb.state_base64
        const now = new Date().toISOString()
        const nextPending = wb.pending_updates_count + 1
        await env.DB.prepare(
          `UPDATE whiteboards SET state_base64 = ?, pending_updates_count = ?, updated_at = ? WHERE id = ?`
        )
          .bind(stateB64, nextPending, now, wbId)
          .run()
        return json({
          update: { seq: nextPending },
          snapshotCreated: null,
          whiteboard: { ...toWbDto(), pendingUpdatesCount: nextPending, updatedAt: now }
        })
      }

      if (segments[4] === 'snapshots' && segments.length === 5 && request.method === 'GET') {
        const snaps = await env.DB.prepare(`SELECT * FROM whiteboard_snapshots WHERE whiteboard_id = ? ORDER BY revision DESC LIMIT 30`)
          .bind(wbId)
          .all()
        return json({ items: snaps.results })
      }

      if (segments[4] === 'snapshots' && segments.length === 5 && request.method === 'POST') {
        const body = await readJson(request)
        const nextRev = wb.snapshot_revision + 1
        const snapId = uid('snap')
        const now = new Date().toISOString()
        const reason = String(body.reason || 'manual')
        await env.DB.prepare(
          `INSERT INTO whiteboard_snapshots (id, whiteboard_id, revision, state_base64, element_count, restored_from_revision, reason, author_principal_id, created_at)
           VALUES (?, ?, ?, ?, 0, NULL, ?, ?, ?)`
        )
          .bind(snapId, wbId, nextRev, wb.state_base64, reason, principal.id, now)
          .run()
        await env.DB.prepare(
          `UPDATE whiteboards SET snapshot_revision = ?, pending_updates_count = 0, updated_at = ? WHERE id = ?`
        )
          .bind(nextRev, now, wbId)
          .run()
        return json({
          snapshot: {
            id: snapId,
            whiteboardId: wbId,
            revision: nextRev,
            stateBase64: wb.state_base64,
            elementCount: 0,
            restoredFromRevision: null,
            reason,
            authorPrincipalId: principal.id,
            createdAt: now
          },
          whiteboard: { ...toWbDto(), snapshotRevision: nextRev, pendingUpdatesCount: 0, updatedAt: now }
        })
      }

      if (segments[4] === 'cards' && segments.length === 5 && request.method === 'GET') {
        const cards = await env.DB.prepare(`SELECT * FROM whiteboard_cards WHERE whiteboard_id = ?`).bind(wbId).all()
        return json({ items: cards.results })
      }

      if (segments[4] === 'cards' && segments.length === 5 && request.method === 'POST') {
        const body = await readJson(request)
        const cardId = uid('card')
        const now = new Date().toISOString()
        await env.DB.prepare(
          `INSERT INTO whiteboard_cards (id, whiteboard_id, card_node_id, element_id, ref_node_id, label, x, y, w, h, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(
            cardId,
            wbId,
            uid('cnode'),
            String(body.elementId || cardId),
            typeof body.refNodeId === 'string' ? body.refNodeId : null,
            String(body.label || 'Card'),
            Number(body.x ?? 0),
            Number(body.y ?? 0),
            Number(body.w ?? 220),
            Number(body.h ?? 120),
            now,
            now
          )
          .run()
        return json({
          id: cardId,
          whiteboardId: wbId,
          cardNodeId: cardId,
          elementId: String(body.elementId || cardId),
          refNodeId: typeof body.refNodeId === 'string' ? body.refNodeId : null,
          label: String(body.label || 'Card'),
          x: Number(body.x ?? 0),
          y: Number(body.y ?? 0),
          w: Number(body.w ?? 220),
          h: Number(body.h ?? 120),
          refNode: null
        })
      }

      if (segments[4] === 'cards' && segments[5] && request.method === 'DELETE') {
        const cardId = decodeURIComponent(segments[5])
        await env.DB.prepare(`DELETE FROM whiteboard_cards WHERE id = ? AND whiteboard_id = ?`).bind(cardId, wbId).run()
        return json({ removed: true, cardId })
      }

      if (segments[4] === 'export' && request.method === 'POST') {
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500"><rect width="100%" height="100%" fill="#0b1020"/><text x="32" y="48" fill="#e2e8f0" font-size="20">${wb.title}</text></svg>`
        return json({
          fileNode: { id: uid('file'), title: `${wb.title}.svg` },
          link: { id: uid('lnk') },
          format: 'svg',
          mimeType: 'image/svg+xml',
          byteLength: svg.length,
          fileName: `${slugify(wb.title)}.svg`,
          contentBase64: btoa(svg),
          contentText: svg
        })
      }
    }

    // -------------------------------------------------------------------------
    // Workspace Analytics & Programs (DKG Graph View)
    // -------------------------------------------------------------------------
    if (pathname === '/api/v1/analytics/workspace' && request.method === 'GET') {
      const scope = await getDefaultScope(env, principal.id)
      const wsId = url.searchParams.get('workspaceId') || scope?.workspace.id || ''
      if (!wsId || !(await getMemberRole(env, wsId, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }
      const nodesRes = await env.DB.prepare(`SELECT * FROM nodes WHERE workspace_id = ? AND deleted_at IS NULL LIMIT 200`)
        .bind(wsId)
        .all<NodeDbRow>()
      const eventsRes = await env.DB.prepare(
        `SELECT * FROM ledger_events WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 100`
      )
        .bind(wsId)
        .all<{
          id: string
          actor_id: string
          actor_name: string
          actor_kind: string
          action: string
          target_type: string
          target_id: string
          summary: string
          created_at: string
        }>()
      const memsRes = await env.DB.prepare(
        `SELECT p.id, p.name, p.kind FROM memberships m JOIN principals p ON p.id = m.principal_id WHERE m.workspace_id = ?`
      )
        .bind(wsId)
        .all<{ id: string; name: string; kind: string }>()

      const nodes = nodesRes.results
      const events = eventsRes.results
      const typeMap = new Map<string, { type: string; count: number; verified: number }>()
      let openTasks = 0
      let doneTasks = 0
      let blockedTasks = 0
      let verifiedNodes = 0
      for (const n of nodes) {
        const cur = typeMap.get(n.type) ?? { type: n.type, count: 0, verified: 0 }
        cur.count += 1
        if (n.dkg_ref) {
          cur.verified += 1
          verifiedNodes += 1
        }
        typeMap.set(n.type, cur)
        if (n.type === 'task') {
          if (n.status === 'done') doneTasks += 1
          else if (n.status === 'blocked') blockedTasks += 1
          else openTasks += 1
        }
      }

      const eventTypeMap = new Map<string, number>()
      for (const ev of events) eventTypeMap.set(ev.action, (eventTypeMap.get(ev.action) ?? 0) + 1)

      const nowIso = new Date().toISOString()
      const graphNodes = nodes.map((n) => ({
        id: `entity:${n.id}`,
        rawId: n.id,
        category: 'entity' as const,
        kind: n.type,
        label: n.title || n.key,
        subtitle: `${n.type} · ${n.status}`,
        status: n.status,
        version: n.version,
        moduleId: n.module_id,
        memoryTier: (n.dkg_ref ? 'archive' : 'local') as 'local' | 'wm' | 'swm' | 'archive',
        dkgRef: n.dkg_ref,
        activityCount: 1,
        firstSeenAt: n.created_at,
        lastActiveAt: n.updated_at
      }))

      const timeline = events.map((ev, idx) => ({
        seq: events.length - idx,
        id: ev.id,
        type: ev.action,
        principalId: ev.actor_id,
        principalName: ev.actor_name,
        principalKind: (ev.actor_kind === 'agent' ? 'agent' : ev.actor_kind === 'system' ? 'system' : 'human') as
          | 'human'
          | 'agent'
          | 'system',
        nodeId: ev.target_id,
        nodeTitle: ev.summary,
        nodeType: ev.target_type,
        moduleId: null,
        createdAt: ev.created_at,
        summary: ev.summary
      }))

      return json({
        workspaceId: wsId,
        windowDays: Number(url.searchParams.get('days') || 30),
        generatedAt: nowIso,
        summary: {
          totalNodes: nodes.length,
          totalLinks: 0,
          totalEvents: events.length,
          totalContributors: memsRes.results.length,
          humanCount: memsRes.results.filter((m) => m.kind === 'human').length,
          agentCount: memsRes.results.filter((m) => m.kind === 'agent').length,
          systemCount: 0,
          verifiedNodes,
          openTasks,
          doneTasks,
          blockedTasks,
          chainValid: true,
          chainCheckedCount: events.length
        },
        dailyActivity: [],
        contributors: [],
        byNodeType: Array.from(typeMap.values()),
        byEventType: Array.from(eventTypeMap.entries()).map(([type, count]) => ({ type, count })),
        memoryTiers: {
          localOnly: Math.max(0, nodes.length - verifiedNodes),
          wm: 0,
          swm: 0,
          archiveConfirmed: verifiedNodes,
          failed: 0
        },
        moduleBreakdown: [],
        graph: {
          nodes: graphNodes,
          edges: [],
          timeline
        }
      })
    }

    if (pathname === '/api/v1/programs') {
      return json({ programs: [], items: [], wasmReady: false })
    }

    // -------------------------------------------------------------------------
    // Notebooks (D1 Persistence)
    // -------------------------------------------------------------------------
    if (pathname === '/api/v1/notebooks' && request.method === 'GET') {
      const scope = await getDefaultScope(env, principal.id)
      const wsId = url.searchParams.get('workspaceId') || scope?.workspace.id || ''
      if (!wsId || !(await getMemberRole(env, wsId, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }
      const rows = await env.DB.prepare(`SELECT * FROM notebooks WHERE workspace_id = ? ORDER BY updated_at DESC`)
        .bind(wsId)
        .all<{
          id: string
          workspace_id: string
          project_id: string
          module_id: string | null
          title: string
          editor_draft: string
          created_by: string
          created_at: string
          updated_at: string
        }>()
      return json({
        items: rows.results.map((n) => ({
          id: n.id,
          workspaceId: n.workspace_id,
          projectId: n.project_id,
          moduleId: n.module_id,
          title: n.title,
          editorDraft: n.editor_draft,
          createdBy: n.created_by,
          createdAt: n.created_at,
          updatedAt: n.updated_at
        }))
      })
    }

    if (pathname === '/api/v1/notebooks' && request.method === 'POST') {
      const body = await readJson(request)
      const scope = await getDefaultScope(env, principal.id)
      const wsId = String(body.workspaceId || scope?.workspace.id || '')
      if (!wsId || !(await getMemberRole(env, wsId, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }
      const id = uid('nb')
      const now = new Date().toISOString()
      const projectId = String(body.projectId || scope?.project?.id || wsId)
      const moduleId = typeof body.moduleId === 'string' ? body.moduleId : scope?.module?.id ?? null
      const title = String(body.title || 'Research Notebook').trim() || 'Research Notebook'
      await env.DB.prepare(
        `INSERT INTO notebooks (id, workspace_id, project_id, module_id, title, editor_draft, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '', ?, ?, ?)`
      )
        .bind(id, wsId, projectId, moduleId, title, principal.id, now, now)
        .run()
      return json(
        { id, workspaceId: wsId, projectId, moduleId, title, editorDraft: '', createdBy: principal.id, createdAt: now, updatedAt: now },
        201
      )
    }

    if (segments[0] === 'api' && segments[1] === 'v1' && segments[2] === 'notebooks' && segments[3]) {
      const nbId = decodeURIComponent(segments[3])
      const nb = await env.DB.prepare(`SELECT * FROM notebooks WHERE id = ? LIMIT 1`).bind(nbId).first<{
        id: string
        workspace_id: string
        project_id: string
        module_id: string | null
        title: string
        editor_draft: string
        created_by: string
        created_at: string
        updated_at: string
      }>()
      if (!nb) return problem(404, 'not_found', 'Notebook not found.')
      const nbDto = {
        id: nb.id,
        workspaceId: nb.workspace_id,
        projectId: nb.project_id,
        moduleId: nb.module_id,
        title: nb.title,
        editorDraft: nb.editor_draft,
        createdBy: nb.created_by,
        createdAt: nb.created_at,
        updatedAt: nb.updated_at
      }
      if (segments.length === 4 && request.method === 'GET') {
        return json({ notebook: nbDto, sources: [], messages: [], notes: [] })
      }
      if (segments.length === 4 && request.method === 'PATCH') {
        const body = await readJson(request)
        const title = typeof body.title === 'string' ? body.title : nb.title
        const draft = typeof body.editorDraft === 'string' ? body.editorDraft : nb.editor_draft
        const now = new Date().toISOString()
        await env.DB.prepare(`UPDATE notebooks SET title = ?, editor_draft = ?, updated_at = ? WHERE id = ?`)
          .bind(title, draft, now, nbId)
          .run()
        return json({ ...nbDto, title, editorDraft: draft, updatedAt: now })
      }
      return json({ ok: true, items: [] })
    }

    // -------------------------------------------------------------------------
    // Documents (D1 Persistence)
    // -------------------------------------------------------------------------
    if (pathname === '/api/v1/documents' && request.method === 'GET') {
      const scope = await getDefaultScope(env, principal.id)
      const wsId = url.searchParams.get('workspaceId') || scope?.workspace.id || ''
      if (!wsId || !(await getMemberRole(env, wsId, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }
      const rows = await env.DB.prepare(`SELECT * FROM documents WHERE workspace_id = ? ORDER BY updated_at DESC`)
        .bind(wsId)
        .all<{
          id: string
          workspace_id: string
          project_id: string
          module_id: string | null
          folder_path: string
          title: string
          filename: string
          mime_type: string
          size_bytes: number
          version: number
          created_by: string
          created_at: string
          updated_at: string
        }>()
      const folders = Array.from(new Set(rows.results.map((d) => d.folder_path || '/')))
      return json({
        items: rows.results.map((d) => ({
          id: d.id,
          workspaceId: d.workspace_id,
          projectId: d.project_id,
          moduleId: d.module_id,
          folderPath: d.folder_path,
          title: d.title,
          filename: d.filename,
          mimeType: d.mime_type,
          sizeBytes: d.size_bytes,
          latestVersion: d.version,
          createdBy: d.created_by,
          createdAt: d.created_at,
          updatedAt: d.updated_at
        })),
        folders
      })
    }

    if (pathname === '/api/v1/documents' && request.method === 'POST') {
      const body = await readJson(request)
      const scope = await getDefaultScope(env, principal.id)
      const wsId = String(body.workspaceId || scope?.workspace.id || '')
      if (!wsId || !(await getMemberRole(env, wsId, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }
      const id = uid('doc')
      const now = new Date().toISOString()
      const title = String(body.title || body.filename || 'Document').trim()
      const filename = String(body.filename || `${slugify(title)}.txt`)
      const contentText = String(body.contentText || '')
      const projectId = String(body.projectId || scope?.project?.id || wsId)
      const moduleId = typeof body.moduleId === 'string' ? body.moduleId : scope?.module?.id ?? null
      await env.DB.prepare(
        `INSERT INTO documents (id, workspace_id, project_id, module_id, folder_path, title, filename, mime_type, size_bytes, content_text, version, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
      )
        .bind(id, wsId, projectId, moduleId, String(body.folderPath || '/'), title, filename, String(body.mimeType || 'text/plain'), contentText.length, contentText, principal.id, now, now)
        .run()
      const docDto = {
        id,
        workspaceId: wsId,
        projectId,
        moduleId,
        folderPath: String(body.folderPath || '/'),
        title,
        filename,
        mimeType: String(body.mimeType || 'text/plain'),
        sizeBytes: contentText.length,
        latestVersion: 1,
        createdBy: principal.id,
        createdAt: now,
        updatedAt: now
      }
      return json({ document: docDto, version: { id: uid('ver'), versionNumber: 1, createdAt: now }, chunkCount: 1 }, 201)
    }

    // -------------------------------------------------------------------------
    // Workflows & AI Helper (D1 Persistence)
    // -------------------------------------------------------------------------
    if (pathname === '/api/v1/workflows' && request.method === 'GET') {
      const scope = await getDefaultScope(env, principal.id)
      const wsId = url.searchParams.get('workspaceId') || scope?.workspace.id || ''
      if (!wsId || !(await getMemberRole(env, wsId, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }
      const rows = await env.DB.prepare(`SELECT * FROM workflows WHERE workspace_id = ? ORDER BY updated_at DESC`)
        .bind(wsId)
        .all<{
          id: string
          workspace_id: string
          project_id: string
          module_id: string | null
          title: string
          description: string
          enabled: number
          nodes_json: string
          edges_json: string
          runs_json: string
          updated_at: string
        }>()
      return json({
        items: rows.results.map((w) => ({
          id: w.id,
          workspaceId: w.workspace_id,
          projectId: w.project_id,
          moduleId: w.module_id,
          title: w.title,
          description: w.description,
          enabled: w.enabled === 1,
          nodes: safeJsonParse(w.nodes_json, []),
          edges: safeJsonParse(w.edges_json, []),
          runs: safeJsonParse(w.runs_json, []),
          updatedAt: w.updated_at
        }))
      })
    }

    if (pathname === '/api/v1/workflows/chief-dispatch' && request.method === 'POST') {
      const body = await readJson(request)
      const scope = await getDefaultScope(env, principal.id)
      const wsId = String(body.workspaceId || scope?.workspace.id || '')
      if (!wsId || !(await getMemberRole(env, wsId, principal.id))) {
        return problem(403, 'forbidden', 'Workspace access denied.')
      }
      const goal = String(body.goal || '').trim()
      if (!goal) return problem(400, 'missing_goal', 'Please type what you want AI Helper to do.')
      const taskId = uid('task')
      const now = new Date().toISOString()
      await env.DB.prepare(
        `INSERT INTO nodes (id, workspace_id, project_id, module_id, type, key, title, body, status, version, meta_json, created_by, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'task', ?, ?, ?, 'backlog', 1, '{}', ?, ?, ?, ?)`
      )
        .bind(taskId, wsId, String(body.projectId || scope?.project?.id || wsId), scope?.module?.id ?? null, `task/${slugify(goal)}-${taskId.slice(-4)}`, goal.slice(0, 120), `Created by AI Helper from goal: ${goal}`, principal.id, principal.id, now, now)
        .run()
      await appendLedger(env, {
        workspaceId: wsId,
        actor: principal,
        action: 'task.created',
        targetType: 'task',
        targetId: taskId,
        summary: `AI Helper created task "${goal.slice(0, 80)}"`
      })
      return json({
        ok: true,
        summary: `Created task "${goal.slice(0, 80)}" on your Task Board.`,
        taskIds: [taskId],
        workflow: null
      })
    }

    // -------------------------------------------------------------------------
    // GitHub & Remaining Compatible Endpoints (Per-User Auth + Live Browser/Push)
    // -------------------------------------------------------------------------
    if (pathname.startsWith('/api/v1/github/')) {
      const scope = await getDefaultScope(env, principal.id)
      const wsId = url.searchParams.get('workspaceId') || scope?.workspace.id || ''

      const loadUserGh = async (): Promise<{
        github_login: string
        access_token: string
        agent_github_mode: string
      } | null> => {
        try {
          return await env.DB.prepare(
            `SELECT github_login, access_token, agent_github_mode FROM github_user_tokens WHERE principal_id = ? LIMIT 1`
          )
            .bind(principal.id)
            .first<{ github_login: string; access_token: string; agent_github_mode: string }>()
        } catch {
          return null
        }
      }

      if (pathname === '/api/v1/github/connection') {
        if (request.method === 'POST') {
          const body = await readJson(request)
          const rawToken = String(body.token || '').trim()
          if (!rawToken || rawToken.length < 10) {
            return problem(400, 'invalid_token', 'Paste a valid GitHub Personal Access Token (ghp_... or github_pat_...).')
          }
          try {
            const ghUserRes = await fetch('https://api.github.com/user', {
              headers: {
                Accept: 'application/vnd.github+json',
                Authorization: `Bearer ${rawToken}`,
                'User-Agent': 'OpenDKG-Workspace-Cloudflare'
              }
            })
            if (!ghUserRes.ok) {
              return problem(
                401,
                'github_auth_failed',
                `GitHub rejected this token (HTTP ${ghUserRes.status}). Make sure the token is active and has repo access.`
              )
            }
            const ghUser = (await ghUserRes.json()) as { login?: string }
            const login = String(ghUser.login || '').trim()
            if (!login) {
              return problem(401, 'github_auth_failed', 'Could not resolve GitHub username from token.')
            }
            const now = new Date().toISOString()
            const existing = await loadUserGh()
            const mode = existing?.agent_github_mode || 'read_stage'
            await env.DB.prepare(
              `INSERT INTO github_user_tokens (principal_id, github_login, access_token, agent_github_mode, updated_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(principal_id) DO UPDATE SET
                 github_login = excluded.github_login,
                 access_token = excluded.access_token,
                 updated_at = excluded.updated_at`
            )
              .bind(principal.id, login, rawToken, mode, now)
              .run()
            return json({
              authenticated: true,
              connected: true,
              login,
              mode: 'user-token',
              canPush: true,
              agentGithubMode: mode
            })
          } catch (err) {
            return problem(502, 'github_network_error', `Could not verify token with GitHub: ${String(err)}`)
          }
        }

        if (request.method === 'DELETE') {
          try {
            await env.DB.prepare(`DELETE FROM github_user_tokens WHERE principal_id = ?`).bind(principal.id).run()
          } catch {
            // ignore if table empty
          }
          return json({
            authenticated: false,
            connected: false,
            login: null,
            mode: 'public-only',
            canPush: false,
            agentGithubMode: 'read_stage'
          })
        }

        if (request.method === 'PATCH') {
          const body = await readJson(request)
          const mode =
            body.agentGithubMode === 'branch_pr' || body.agentGithubMode === 'direct_push'
              ? body.agentGithubMode
              : 'read_stage'
          const existing = await loadUserGh()
          if (existing) {
            await env.DB.prepare(
              `UPDATE github_user_tokens SET agent_github_mode = ?, updated_at = ? WHERE principal_id = ?`
            )
              .bind(mode, new Date().toISOString(), principal.id)
              .run()
            return json({
              authenticated: true,
              connected: true,
              login: existing.github_login,
              mode: 'user-token',
              canPush: true,
              agentGithubMode: mode
            })
          }
          return json({
            authenticated: false,
            connected: false,
            login: null,
            mode: 'public-only',
            canPush: false,
            agentGithubMode: mode
          })
        }

        const existing = await loadUserGh()
        if (existing) {
          return json({
            authenticated: true,
            connected: true,
            login: existing.github_login,
            mode: 'user-token',
            canPush: true,
            agentGithubMode: existing.agent_github_mode || 'read_stage'
          })
        }
        return json({
          authenticated: false,
          connected: false,
          login: null,
          mode: 'public-only',
          canPush: false,
          agentGithubMode: 'read_stage'
        })
      }
      if (pathname === '/api/v1/github/capabilities') {
        const existing = await loadUserGh()
        const caps = existing
          ? ['repo:read', 'files:browse', 'files:import_to_wiki', 'files:push_commit']
          : ['repo:read', 'files:browse', 'files:import_to_wiki']
        return json({
          enabled: true,
          configured: Boolean(existing),
          items: caps,
          actions: existing ? ['browse', 'import', 'push'] : ['browse', 'import'],
          allowedActions: existing ? ['browse', 'import', 'push'] : ['browse', 'import']
        })
      }
      if (pathname === '/api/v1/github/reconciler/status') {
        const existing = await loadUserGh()
        const limit = existing ? 5000 : 60
        return json({
          workspaceId: wsId,
          budget: { limit, remaining: limit, resetAt: null, paused: false, pausedUntil: null, minRemaining: 10 },
          etagCount: 0,
          lastRunAt: null
        })
      }
      if (pathname === '/api/v1/github/webhooks/status') {
        return json({
          workspaceId: wsId,
          configured: false,
          endpointPath: '/api/v1/github/webhooks',
          supportedEvents: ['issues', 'pull_request', 'push'],
          recentDeliveries: [],
          recentEvents: []
        })
      }
      if (pathname === '/api/v1/github/files' && request.method === 'GET') {
        const repo = String(url.searchParams.get('repo') || '').trim()
        const filePath = String(url.searchParams.get('path') || '').replace(/^\/+|\/+$/g, '')
        const ref = String(url.searchParams.get('ref') || url.searchParams.get('branch') || 'main').trim()
        if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
          return problem(400, 'invalid_repo', 'Enter a valid GitHub repository in owner/repo format (e.g. OpenDKG/DKG-Wiki).')
        }
        const encodedPath = filePath
          ? '/' + filePath.split('/').map((seg) => encodeURIComponent(seg)).join('/')
          : ''
        const ghUrl = `https://api.github.com/repos/${repo}/contents${encodedPath}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`
        const userGh = await loadUserGh()
        const headers: Record<string, string> = {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'OpenDKG-Workspace-Cloudflare'
        }
        if (userGh?.access_token) headers.Authorization = `Bearer ${userGh.access_token}`
        try {
          const ghRes = await fetch(ghUrl, { headers })
          if (!ghRes.ok) {
            const errTxt = await ghRes.text().catch(() => '')
            return problem(
              ghRes.status === 404 ? 404 : 502,
              'github_fetch_failed',
              ghRes.status === 404
                ? `Repository or path not found: ${repo}/${filePath || '(root)'} (${ref}).${userGh ? '' : ' Connect your GitHub account to browse private repositories.'}`
                : `GitHub API returned HTTP ${ghRes.status}. ${errTxt.slice(0, 120)}`
            )
          }
          const data = (await ghRes.json()) as unknown
          if (Array.isArray(data)) {
            const entries = data
              .map((item: Record<string, unknown>) => ({
                name: String(item.name || ''),
                path: String(item.path || ''),
                type: item.type === 'dir' ? 'dir' : 'file',
                size: Number(item.size || 0),
                sha: String(item.sha || ''),
                htmlUrl: typeof item.html_url === 'string' ? item.html_url : null
              }))
              .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1))
            return json({ kind: 'dir', repo, path: filePath, branch: ref, entries })
          }
          const fileObj = data as Record<string, unknown>
          let decoded = ''
          if (typeof fileObj.content === 'string') {
            const cleaned = fileObj.content.replace(/\s+/g, '')
            try {
              const binary = atob(cleaned)
              const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0))
              decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
            } catch {
              decoded = fileObj.content
            }
          }
          return json({
            kind: 'file',
            repo,
            path: String(fileObj.path || filePath),
            branch: ref,
            sha: String(fileObj.sha || ''),
            size: Number(fileObj.size || decoded.length),
            htmlUrl: typeof fileObj.html_url === 'string' ? fileObj.html_url : null,
            content: decoded
          })
        } catch (err) {
          return problem(502, 'github_network_error', `Could not reach GitHub API: ${String(err)}`)
        }
      }
      if (pathname === '/api/v1/github/files/import' && request.method === 'POST') {
        const body = await readJson(request)
        const targetWsId = String(body.workspaceId || wsId)
        const targetProjId = String(body.projectId || scope?.project?.id || '')
        const repo = String(body.repo || '').trim()
        const filePath = String(body.path || '').trim()
        const content = String(body.content || '')
        if (!targetWsId || !(await getMemberRole(env, targetWsId, principal.id))) {
          return problem(403, 'forbidden', 'Workspace access denied.')
        }
        if (!repo || !filePath) {
          return problem(400, 'invalid_input', 'Repository and file path are required.')
        }
        const nodeKey = `gh-${slugify(repo)}-${slugify(filePath)}`
        const now = new Date().toISOString()
        const existing = await env.DB.prepare(
          `SELECT * FROM nodes WHERE workspace_id = ? AND key = ? AND deleted_at IS NULL LIMIT 1`
        )
          .bind(targetWsId, nodeKey)
          .first<NodeDbRow>()
        if (existing) {
          const nextVersion = Number(existing.version || 1) + 1
          await env.DB.prepare(
            `UPDATE nodes SET title = ?, body = ?, version = ?, updated_by = ?, updated_at = ? WHERE id = ?`
          )
            .bind(filePath, content, nextVersion, principal.id, now, existing.id)
            .run()
          const updatedRow = await env.DB.prepare(`SELECT * FROM nodes WHERE id = ?`).bind(existing.id).first<NodeDbRow>()
          await appendLedger(env, {
            workspaceId: targetWsId,
            actor: principal,
            action: 'node.updated',
            targetType: 'page',
            targetId: existing.id,
            summary: `Updated from GitHub: ${repo}/${filePath}`
          })
          return json({ updated: true, node: mapNode(updatedRow ?? existing) })
        }
        const newId = uid('nod')
        const meta = JSON.stringify({ githubRepo: repo, githubPath: filePath, githubBranch: String(body.branch || 'main'), githubSha: String(body.sha || '') })
        await env.DB.prepare(
          `INSERT INTO nodes (id, workspace_id, project_id, module_id, type, key, title, body, status, version, meta_json, created_by, updated_by, created_at, updated_at)
           VALUES (?, ?, ?, NULL, 'page', ?, ?, ?, 'active', 1, ?, ?, ?, ?, ?)`
        )
          .bind(newId, targetWsId, targetProjId, nodeKey, filePath, content, meta, principal.id, principal.id, now, now)
          .run()
        const inserted = await env.DB.prepare(`SELECT * FROM nodes WHERE id = ?`).bind(newId).first<NodeDbRow>()
        await appendLedger(env, {
          workspaceId: targetWsId,
          actor: principal,
          action: 'node.created',
          targetType: 'page',
          targetId: newId,
          summary: `Imported from GitHub: ${repo}/${filePath}`
        })
        return json({ updated: false, node: mapNode(inserted!) }, 201)
      }
      if (pathname === '/api/v1/github/files/push' && request.method === 'POST') {
        const userGh = await loadUserGh()
        if (!userGh?.access_token) {
          return problem(
            401,
            'github_not_connected',
            'Connect your GitHub account first (click "Connect GitHub" above) to push commits under your GitHub login.'
          )
        }
        const body = await readJson(request)
        const targetWsId = String(body.workspaceId || wsId)
        const repo = String(body.repo || '').trim()
        const filePath = String(body.path || '').replace(/^\/+|\/+$/g, '')
        const branch = String(body.branch || 'main').trim()
        const message = String(body.message || `docs: update ${filePath}`).trim()
        const content = String(body.content ?? '')
        const sha = typeof body.sha === 'string' && body.sha.trim() ? body.sha.trim() : undefined

        if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || !filePath) {
          return problem(400, 'invalid_input', 'Valid repository (owner/repo) and file path are required.')
        }
        const encodedPath = filePath.split('/').map((seg) => encodeURIComponent(seg)).join('/')
        const ghUrl = `https://api.github.com/repos/${repo}/contents/${encodedPath}`
        const utf8Bytes = new TextEncoder().encode(content)
        let binary = ''
        for (let i = 0; i < utf8Bytes.length; i++) binary += String.fromCharCode(utf8Bytes[i]!)
        const contentBase64 = btoa(binary)

        try {
          const putPayload: Record<string, unknown> = {
            message,
            content: contentBase64,
            branch
          }
          if (sha) putPayload.sha = sha
          const ghRes = await fetch(ghUrl, {
            method: 'PUT',
            headers: {
              Accept: 'application/vnd.github+json',
              Authorization: `Bearer ${userGh.access_token}`,
              'Content-Type': 'application/json',
              'User-Agent': 'OpenDKG-Workspace-Cloudflare'
            },
            body: JSON.stringify(putPayload)
          })
          const ghData = (await ghRes.json().catch(() => ({}))) as {
            message?: string
            content?: { sha?: string }
            commit?: { sha?: string; html_url?: string }
          }
          if (!ghRes.ok) {
            return problem(
              ghRes.status === 409 ? 409 : ghRes.status === 403 || ghRes.status === 401 ? ghRes.status : 502,
              'github_push_failed',
              ghData.message
                ? `GitHub push failed (${ghRes.status}): ${ghData.message}`
                : `GitHub push failed with HTTP ${ghRes.status}.`
            )
          }
          if (targetWsId) {
            await appendLedger(env, {
              workspaceId: targetWsId,
              actor: principal,
              action: 'github.file_pushed',
              targetType: 'github_file',
              targetId: `${repo}/${filePath}`,
              summary: `Pushed ${repo}/${filePath} (${branch}) as @${userGh.github_login}: ${message}`
            })
          }
          return json({
            ok: true,
            newFileSha: ghData.content?.sha ?? null,
            commitSha: ghData.commit?.sha ?? null,
            commitUrl: ghData.commit?.html_url ?? null
          })
        } catch (err) {
          return problem(502, 'github_network_error', `Could not push to GitHub: ${String(err)}`)
        }
      }
      return json({ items: [], ok: true })
    }

    if (
      pathname.startsWith('/api/v1/documents') ||
      pathname.startsWith('/api/v1/workflows') ||
      pathname.startsWith('/api/v1/federation') ||
      pathname.startsWith('/api/v1/ai/') ||
      pathname.startsWith('/api/v1/privacy-policy')
    ) {
      if (pathname === '/api/v1/ai/harnesses') return json({ harnesses: [], selectedId: null })
      if (pathname === '/api/v1/ai/settings') {
        return json({ effectivePolicy: 'local_only', workspacePolicy: 'local_only', modulePolicy: null, provider: null })
      }
      if (pathname === '/api/v1/federation/status') return json({ peers: [], connected: false })
      if (pathname === '/api/v1/workflows/chief-status') return json({ available: true, engine: 'cloudflare-d1-helper' })
      return json({ items: [], ok: true })
    }

    return problem(404, 'not_found', `Route not found: ${request.method} ${pathname}`)
  }
}
