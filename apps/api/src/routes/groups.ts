// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { NodeStore, PrincipalRow } from '@opendkg/db'
import type { Action } from '@opendkg/identity'
import { discoverLocalSidekickConnection, type SidekickBridgeState } from './sidekick.js'

export interface GroupMessageRecord {
  id: string
  authorId: string
  authorName: string
  authorKind: 'human' | 'agent' | 'system'
  body: string
  createdAt: string
  pinned?: boolean
  reactions?: Record<string, string[]>
}

export interface GroupMemberRecord {
  id: string
  displayName: string
  kind: 'human' | 'agent' | 'system'
  role?: string
}

export interface GroupSummaryRecord {
  id: string
  source: 'workspace' | 'sidekick'
  name: string
  description: string
  topic?: string
  inviteCode?: string
  memberCount: number
  messageCount: number
  updatedAt: string
}

export interface GroupRouteContext {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly segments: readonly string[]
  readonly principal: PrincipalRow | null
  readonly store: NodeStore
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

function asObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error('body_must_be_object')
  }
  return body as Record<string, unknown>
}

function skHeaders(token: string | null): Record<string, string> {
  const h: Record<string, string> = { 'content-type': 'application/json' }
  if (token) h['authorization'] = `Bearer ${token}`
  return h
}

async function skFetch(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs = 3500
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

function nodeToWorkspaceGroup(node: {
  id: string
  title: string
  body: string
  updatedAt: string
  meta: Readonly<Record<string, unknown>>
}): GroupSummaryRecord {
  const grp = (node.meta.group ?? {}) as Record<string, unknown>
  const messages = Array.isArray(grp.messages) ? (grp.messages as GroupMessageRecord[]) : []
  const members = Array.isArray(grp.members) ? (grp.members as GroupMemberRecord[]) : []
  return {
    id: node.id,
    source: 'workspace',
    name: node.title,
    description: node.body,
    topic: typeof grp.topic === 'string' ? grp.topic : '',
    memberCount: Math.max(1, members.length),
    messageCount: messages.length,
    updatedAt: node.updatedAt
  }
}

export async function handleGroupRoutes(ctx: GroupRouteContext): Promise<boolean> {
  const { request, response, url, segments, principal, store, bridgeState, sendJson, sendProblem } = ctx
  if (segments[0] !== 'api' || segments[1] !== 'v1' || segments[2] !== 'groups') return false

  if (!principal) {
    sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
    return true
  }

  const fetchImpl = ctx.fetchFn ?? fetch
  if (!bridgeState.manualOverride) {
    discoverLocalSidekickConnection(bridgeState)
  }

  // GET /api/v1/groups?workspaceId=...
  if (segments.length === 3 && request.method === 'GET') {
    const workspaceId = url.searchParams.get('workspaceId')
    if (!workspaceId) {
      sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
      return true
    }
    if (await ctx.denied('read', workspaceId, null)) return true

    // 1. Native workspace groups
    const listed = await store.list({ workspaceId, type: 'note', limit: 200 })
    const wsGroups: GroupSummaryRecord[] = listed
      .filter((n) => n.meta?.kind === 'opendkg_group')
      .map(nodeToWorkspaceGroup)

    // 2. Live Sidekick groups (if Sidekick daemon is reachable)
    let sidekickReachable = false
    const skGroups: GroupSummaryRecord[] = []
    try {
      const res = await skFetch(fetchImpl, `${bridgeState.url}/api/groups`, {
        method: 'GET',
        headers: skHeaders(bridgeState.token)
      })
      if (res.ok) {
        sidekickReachable = true
        const data = (await res.json()) as { groups?: Array<Record<string, unknown>> }
        for (const g of data.groups ?? []) {
          const id = typeof g.id === 'string' ? g.id : ''
          if (!id) continue
          const members = Array.isArray(g.members) ? g.members : []
          skGroups.push({
            id,
            source: 'sidekick',
            name: typeof g.name === 'string' ? g.name : 'Sidekick Group',
            description: typeof g.description === 'string' ? g.description : '',
            topic: typeof g.topic === 'string' ? g.topic : '',
            inviteCode: typeof g.inviteCode === 'string' ? g.inviteCode : undefined,
            memberCount: Math.max(1, members.length),
            messageCount: typeof g.messageCount === 'number' ? g.messageCount : 0,
            updatedAt: typeof g.updatedAt === 'string' ? g.updatedAt : new Date().toISOString()
          })
        }
      }
    } catch {
      // Sidekick offline — serve workspace groups cleanly
    }

    sendJson(response, 200, {
      sidekickReachable,
      items: [...skGroups, ...wsGroups]
    })
    return true
  }

  // POST /api/v1/groups
  if (segments.length === 3 && request.method === 'POST') {
    const body = asObject(await ctx.readJsonBody(request))
    const target = body.source === 'sidekick' ? 'sidekick' : 'workspace'
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : 'New Group'
    const description = typeof body.description === 'string' ? body.description.trim() : ''
    const topic = typeof body.topic === 'string' ? body.topic.trim() : ''

    if (target === 'sidekick') {
      try {
        const res = await skFetch(fetchImpl, `${bridgeState.url}/api/groups`, {
          method: 'POST',
          headers: skHeaders(bridgeState.token),
          body: JSON.stringify({ name, description })
        })
        if (!res.ok) {
          const txt = await res.text().catch(() => '')
          sendProblem(response, 502, 'sidekick_error', `Sidekick returned HTTP ${res.status}: ${txt.slice(0, 120)}`)
          return true
        }
        const data = (await res.json()) as { group?: Record<string, unknown> }
        const g = data.group ?? {}
        sendJson(response, 201, {
          id: String(g.id ?? ''),
          source: 'sidekick',
          name: String(g.name ?? name),
          description: String(g.description ?? description),
          inviteCode: typeof g.inviteCode === 'string' ? g.inviteCode : undefined,
          memberCount: Array.isArray(g.members) ? g.members.length : 1,
          messageCount: 0,
          updatedAt: new Date().toISOString()
        } satisfies GroupSummaryRecord)
        return true
      } catch (err) {
        sendProblem(response, 502, 'sidekick_offline', err instanceof Error ? err.message : 'Sidekick daemon offline')
        return true
      }
    }

    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
    const projectId = typeof body.projectId === 'string' ? body.projectId : ''
    if (!workspaceId || !projectId) {
      sendProblem(response, 400, 'invalid_body', 'workspaceId and projectId are required')
      return true
    }
    if (await ctx.denied('write', workspaceId, null)) return true

    const created = await store.create({
      type: 'note',
      workspaceId,
      projectId,
      moduleId: typeof body.moduleId === 'string' ? body.moduleId : null,
      key: `group/${randomUUID().slice(0, 8)}`,
      title: name,
      body: description,
      status: 'active',
      createdBy: principal.id,
      meta: {
        kind: 'opendkg_group',
        group: {
          topic,
          members: [
            {
              id: principal.id,
              displayName: principal.displayName,
              kind: principal.kind,
              role: 'owner'
            }
          ],
          messages: [
            {
              id: `msg_${randomUUID().slice(0, 8)}`,
              authorId: principal.id,
              authorName: principal.displayName,
              authorKind: principal.kind,
              body: `Created group #${name}. Humans and AI agents can collaborate here and turn any message into a Task, Wiki Page, or Whiteboard sticky.`,
              createdAt: new Date().toISOString(),
              pinned: true,
              reactions: {}
            }
          ]
        }
      }
    })
    sendJson(response, 201, nodeToWorkspaceGroup(created))
    return true
  }

  if (segments.length < 4) return false
  const groupId = decodeURIComponent(segments[3]!)
  const sourceParam = url.searchParams.get('source')

  // GET /api/v1/groups/:id/messages
  if (segments.length === 5 && segments[4] === 'messages' && request.method === 'GET') {
    if (sourceParam === 'sidekick') {
      try {
        const [msgRes, grpRes] = await Promise.all([
          skFetch(fetchImpl, `${bridgeState.url}/api/groups/${encodeURIComponent(groupId)}/messages`, {
            method: 'GET',
            headers: skHeaders(bridgeState.token)
          }),
          skFetch(fetchImpl, `${bridgeState.url}/api/groups/${encodeURIComponent(groupId)}`, {
            method: 'GET',
            headers: skHeaders(bridgeState.token)
          }).catch(() => null)
        ])
        if (!msgRes.ok) {
          sendProblem(response, 502, 'sidekick_error', `Sidekick returned HTTP ${msgRes.status}`)
          return true
        }
        const msgData = (await msgRes.json()) as { messages?: Array<Record<string, unknown>> }
        const grpData = grpRes && grpRes.ok ? ((await grpRes.json()) as { group?: Record<string, unknown> }) : null
        const rawMembers = Array.isArray(grpData?.group?.members)
          ? (grpData!.group!.members as Array<Record<string, unknown>>)
          : []
        const members: GroupMemberRecord[] = rawMembers.map((m) => ({
          id: String(m.actorId ?? m.id ?? ''),
          displayName: String(m.displayName ?? m.handle ?? 'Member'),
          kind: m.kind === 'agent' ? 'agent' : 'human',
          role: typeof m.role === 'string' ? m.role : 'member'
        }))
        const messages: GroupMessageRecord[] = (msgData.messages ?? []).map((m) => ({
          id: String(m.id ?? randomUUID()),
          authorId: String(m.senderActorId ?? m.authorId ?? 'unknown'),
          authorName: String(m.senderHandle ?? m.senderName ?? m.authorName ?? 'Member'),
          authorKind: m.senderKind === 'agent' || m.authorKind === 'agent' ? 'agent' : 'human',
          body: String(m.body ?? m.content ?? ''),
          createdAt: String(m.createdAt ?? new Date().toISOString()),
          pinned: Boolean(m.pinned),
          reactions:
            m.reactions && typeof m.reactions === 'object' ? (m.reactions as Record<string, string[]>) : {}
        }))
        sendJson(response, 200, {
          groupId,
          source: 'sidekick',
          inviteCode: typeof grpData?.group?.inviteCode === 'string' ? grpData.group.inviteCode : undefined,
          members,
          messages
        })
        return true
      } catch (err) {
        sendProblem(response, 502, 'sidekick_offline', err instanceof Error ? err.message : 'Sidekick offline')
        return true
      }
    }

    const node = await store.get(groupId)
    if (!node || node.deletedAt !== null || node.meta?.kind !== 'opendkg_group') {
      sendProblem(response, 404, 'not_found', 'Group not found')
      return true
    }
    if (await ctx.denied('read', node.workspaceId, node.moduleId)) return true
    const grp = (node.meta.group ?? {}) as Record<string, unknown>
    sendJson(response, 200, {
      groupId: node.id,
      source: 'workspace',
      members: Array.isArray(grp.members) ? grp.members : [],
      messages: Array.isArray(grp.messages) ? grp.messages : []
    })
    return true
  }

  // POST /api/v1/groups/:id/messages
  if (segments.length === 5 && segments[4] === 'messages' && request.method === 'POST') {
    const body = asObject(await ctx.readJsonBody(request))
    const text = typeof body.body === 'string' ? body.body.trim() : ''
    if (!text) {
      sendProblem(response, 400, 'invalid_body', 'body is required')
      return true
    }
    const targetSource = body.source === 'sidekick' || sourceParam === 'sidekick' ? 'sidekick' : 'workspace'

    if (targetSource === 'sidekick') {
      try {
        const res = await skFetch(fetchImpl, `${bridgeState.url}/api/groups/${encodeURIComponent(groupId)}/messages`, {
          method: 'POST',
          headers: skHeaders(bridgeState.token),
          body: JSON.stringify({ body: text })
        })
        if (!res.ok) {
          const errTxt = await res.text().catch(() => '')
          sendProblem(response, 502, 'sidekick_error', `Sidekick returned HTTP ${res.status}: ${errTxt.slice(0, 120)}`)
          return true
        }
        const data = (await res.json()) as { message?: Record<string, unknown> }
        const m = data.message ?? {}
        sendJson(response, 201, {
          message: {
            id: String(m.id ?? randomUUID()),
            authorId: String(m.senderActorId ?? principal.id),
            authorName: String(m.senderHandle ?? principal.displayName),
            authorKind: principal.kind,
            body: String(m.body ?? text),
            createdAt: String(m.createdAt ?? new Date().toISOString()),
            pinned: false,
            reactions: {}
          } satisfies GroupMessageRecord
        })
        return true
      } catch (err) {
        sendProblem(response, 502, 'sidekick_offline', err instanceof Error ? err.message : 'Sidekick offline')
        return true
      }
    }

    const node = await store.get(groupId)
    if (!node || node.deletedAt !== null || node.meta?.kind !== 'opendkg_group') {
      sendProblem(response, 404, 'not_found', 'Group not found')
      return true
    }
    if (await ctx.denied('write', node.workspaceId, node.moduleId)) return true
    const grp = (node.meta.group ?? {}) as Record<string, unknown>
    const prevMsgs = Array.isArray(grp.messages) ? (grp.messages as GroupMessageRecord[]) : []
    const prevMembers = Array.isArray(grp.members) ? (grp.members as GroupMemberRecord[]) : []
    const hasMember = prevMembers.some((m) => m.id === principal.id)
    const nextMembers = hasMember
      ? prevMembers
      : [
          ...prevMembers,
          { id: principal.id, displayName: principal.displayName, kind: principal.kind, role: 'member' }
        ]
    const msg: GroupMessageRecord = {
      id: `msg_${randomUUID().slice(0, 8)}`,
      authorId: principal.id,
      authorName: principal.displayName,
      authorKind: principal.kind,
      body: text,
      createdAt: new Date().toISOString(),
      pinned: false,
      reactions: {}
    }

    await store.update({
      id: node.id,
      expectedVersion: node.version,
      authorPrincipalId: principal.id,
      patch: {
        meta: {
          ...node.meta,
          kind: 'opendkg_group',
          group: {
            ...grp,
            members: nextMembers,
            messages: [...prevMsgs, msg].slice(-400)
          }
        }
      }
    })
    sendJson(response, 201, { message: msg })
    return true
  }

  // POST /api/v1/groups/:id/messages/:msgId/react or /pin
  if (
    segments.length === 7 &&
    segments[4] === 'messages' &&
    (segments[6] === 'react' || segments[6] === 'pin') &&
    request.method === 'POST'
  ) {
    const msgId = decodeURIComponent(segments[5]!)
    const action = segments[6]!
    const body = (await ctx.readJsonBody(request).catch(() => ({}))) as Record<string, unknown>
    const targetSource = body.source === 'sidekick' || sourceParam === 'sidekick' ? 'sidekick' : 'workspace'

    if (targetSource === 'sidekick') {
      const endpoint =
        action === 'pin'
          ? `${bridgeState.url}/api/groups/${encodeURIComponent(groupId)}/messages/${encodeURIComponent(msgId)}/pin`
          : `${bridgeState.url}/api/groups/${encodeURIComponent(groupId)}/messages/${encodeURIComponent(msgId)}/reactions`
      try {
        const res = await skFetch(fetchImpl, endpoint, {
          method: 'POST',
          headers: skHeaders(bridgeState.token),
          body: JSON.stringify(action === 'react' ? { emoji: body.emoji ?? '👍' } : {})
        })
        sendJson(response, res.ok ? 200 : 502, { ok: res.ok })
        return true
      } catch (err) {
        sendProblem(response, 502, 'sidekick_offline', err instanceof Error ? err.message : 'Sidekick offline')
        return true
      }
    }

    const node = await store.get(groupId)
    if (!node || node.deletedAt !== null || node.meta?.kind !== 'opendkg_group') {
      sendProblem(response, 404, 'not_found', 'Group not found')
      return true
    }
    if (await ctx.denied('write', node.workspaceId, node.moduleId)) return true
    const grp = (node.meta.group ?? {}) as Record<string, unknown>
    const prevMsgs = Array.isArray(grp.messages) ? (grp.messages as GroupMessageRecord[]) : []
    const nextMsgs = prevMsgs.map((m) => {
      if (m.id !== msgId) return m
      if (action === 'pin') return { ...m, pinned: !m.pinned }
      const emoji = typeof body.emoji === 'string' && body.emoji.trim() ? body.emoji.trim() : '👍'
      const curReactions = { ...(m.reactions ?? {}) }
      const actors = new Set(curReactions[emoji] ?? [])
      if (actors.has(principal.id)) actors.delete(principal.id)
      else actors.add(principal.id)
      curReactions[emoji] = [...actors]
      return { ...m, reactions: curReactions }
    })

    await store.update({
      id: node.id,
      expectedVersion: node.version,
      authorPrincipalId: principal.id,
      patch: {
        meta: {
          ...node.meta,
          kind: 'opendkg_group',
          group: { ...grp, messages: nextMsgs }
        }
      }
    })
    sendJson(response, 200, { ok: true })
    return true
  }

  return false
}
