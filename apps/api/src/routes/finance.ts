// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { NodeStore, PrincipalRow, TeamStore } from '@opendkg/db'
import type { Action } from '@opendkg/identity'

export type FinanceEntryKind = 'income' | 'expense' | 'budget' | 'grant' | 'bounty'
export type FinanceVisibility = 'admin_only' | 'public'
export type FinanceStatus = 'open' | 'planned' | 'in_review' | 'approved' | 'paid' | 'closed'

export interface FinanceEntryDto {
  id: string
  workspaceId: string
  projectId: string
  kind: FinanceEntryKind
  title: string
  description: string
  amount: number
  currency: string
  category: string
  visibility: FinanceVisibility
  status: FinanceStatus
  recipient: string
  claimedBy: string | null
  claimedByName: string | null
  dueDate: string | null
  createdBy: string
  createdAt: string
  updatedAt: string
}

export interface FinanceRouteContext {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly segments: readonly string[]
  readonly principal: PrincipalRow | null
  readonly store: NodeStore
  readonly teams?: TeamStore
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

const VALID_KINDS = new Set<FinanceEntryKind>(['income', 'expense', 'budget', 'grant', 'bounty'])
const VALID_STATUSES = new Set<FinanceStatus>(['open', 'planned', 'in_review', 'approved', 'paid', 'closed'])

function asObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error('body_must_be_object')
  }
  return body as Record<string, unknown>
}

function nodeToEntry(node: {
  id: string
  workspaceId: string
  projectId: string
  title: string
  body: string
  status: string
  createdBy: string
  createdAt: string
  updatedAt: string
  meta: Readonly<Record<string, unknown>>
}): FinanceEntryDto {
  const f = (node.meta.finance ?? {}) as Record<string, unknown>
  const kind: FinanceEntryKind =
    typeof f.kind === 'string' && VALID_KINDS.has(f.kind as FinanceEntryKind)
      ? (f.kind as FinanceEntryKind)
      : 'expense'
  const visibility: FinanceVisibility = f.visibility === 'public' ? 'public' : 'admin_only'
  const status: FinanceStatus =
    typeof f.status === 'string' && VALID_STATUSES.has(f.status as FinanceStatus)
      ? (f.status as FinanceStatus)
      : 'open'
  return {
    id: node.id,
    workspaceId: node.workspaceId,
    projectId: node.projectId,
    kind,
    title: node.title,
    description: node.body,
    amount: typeof f.amount === 'number' && Number.isFinite(f.amount) ? f.amount : 0,
    currency: typeof f.currency === 'string' && f.currency.trim() ? f.currency.trim().toUpperCase() : 'USD',
    category: typeof f.category === 'string' && f.category.trim() ? f.category.trim() : 'General',
    visibility,
    status,
    recipient: typeof f.recipient === 'string' ? f.recipient : '',
    claimedBy: typeof f.claimedBy === 'string' ? f.claimedBy : null,
    claimedByName: typeof f.claimedByName === 'string' ? f.claimedByName : null,
    dueDate: typeof f.dueDate === 'string' ? f.dueDate : null,
    createdBy: node.createdBy,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt
  }
}

async function resolveCallerRole(
  ctx: FinanceRouteContext,
  workspaceId: string
): Promise<{ role: string; isAdminOrOwner: boolean }> {
  if (!ctx.principal) return { role: 'none', isAdminOrOwner: false }
  if (!ctx.teams) return { role: 'owner', isAdminOrOwner: ctx.principal.kind === 'human' }
  const members = await ctx.teams.listMembers(workspaceId).catch(() => [])
  const me = members.find((m) => m.principalId === ctx.principal!.id)
  const role = String(me?.role ?? 'viewer')
  const isAdminOrOwner = (role === 'owner' || role === 'admin') && ctx.principal.kind === 'human'
  return { role, isAdminOrOwner }
}

export async function handleFinanceRoutes(ctx: FinanceRouteContext): Promise<boolean> {
  const { request, response, url, segments, principal, store, sendJson, sendProblem } = ctx
  if (segments[0] !== 'api' || segments[1] !== 'v1' || segments[2] !== 'finance') {
    return false
  }
  if (!principal) {
    sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
    return true
  }

  // GET /api/v1/finance/summary?workspaceId=...
  if (segments.length === 4 && segments[3] === 'summary' && request.method === 'GET') {
    const workspaceId = url.searchParams.get('workspaceId') ?? ''
    if (!workspaceId) {
      sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
      return true
    }
    if (await ctx.denied('read', workspaceId)) return true

    const { role, isAdminOrOwner } = await resolveCallerRole(ctx, workspaceId)
    const nodes = await store.list({ workspaceId, type: 'note', limit: 300 })
    const allEntries = nodes
      .filter((n) => n.deletedAt === null && n.meta?.kind === 'opendkg_finance_entry')
      .map(nodeToEntry)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))

    const publicItems = allEntries.filter(
      (e) => e.visibility === 'public' && (e.kind === 'grant' || e.kind === 'bounty')
    )

    if (!isAdminOrOwner) {
      sendJson(response, 200, {
        role,
        isAdminOrOwner: false,
        publicItems,
        privateItems: [],
        totals: null
      })
      return true
    }

    let totalIncome = 0
    let totalExpense = 0
    let totalBudget = 0
    let grantsCommitted = 0
    let bountiesOpen = 0
    const byCategory = new Map<string, { income: number; expense: number; budget: number }>()

    for (const item of allEntries) {
      const cat = byCategory.get(item.category) ?? { income: 0, expense: 0, budget: 0 }
      if (item.kind === 'income') {
        totalIncome += item.amount
        cat.income += item.amount
      } else if (item.kind === 'expense') {
        totalExpense += item.amount
        cat.expense += item.amount
      } else if (item.kind === 'budget') {
        totalBudget += item.amount
        cat.budget += item.amount
      } else if (item.kind === 'grant') {
        grantsCommitted += item.amount
        if (item.status === 'paid') {
          totalExpense += item.amount
          cat.expense += item.amount
        }
      } else if (item.kind === 'bounty') {
        if (item.status === 'open' || item.status === 'in_review') bountiesOpen += item.amount
        if (item.status === 'paid') {
          totalExpense += item.amount
          cat.expense += item.amount
        }
      }
      byCategory.set(item.category, cat)
    }

    sendJson(response, 200, {
      role,
      isAdminOrOwner: true,
      publicItems,
      privateItems: allEntries,
      totals: {
        totalIncome,
        totalExpense,
        netBalance: totalIncome - totalExpense,
        totalBudget,
        grantsCommitted,
        bountiesOpen,
        categories: Array.from(byCategory.entries()).map(([name, vals]) => ({ name, ...vals }))
      }
    })
    return true
  }

  // POST /api/v1/finance/entries (Admin / Owner ONLY)
  if (segments.length === 4 && segments[3] === 'entries' && request.method === 'POST') {
    const body = asObject(await ctx.readJsonBody(request))
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
    const projectId = typeof body.projectId === 'string' ? body.projectId : ''
    const title = typeof body.title === 'string' ? body.title.trim() : ''
    const kind = typeof body.kind === 'string' && VALID_KINDS.has(body.kind as FinanceEntryKind)
      ? (body.kind as FinanceEntryKind)
      : null
    const amount = typeof body.amount === 'number' ? body.amount : Number(body.amount)

    if (!workspaceId || !projectId || !title || !kind || !Number.isFinite(amount) || amount < 0) {
      sendProblem(response, 400, 'invalid_body', 'workspaceId, projectId, title, valid kind, and non-negative amount are required')
      return true
    }

    const { isAdminOrOwner } = await resolveCallerRole(ctx, workspaceId)
    if (!isAdminOrOwner) {
      sendProblem(response, 403, 'admin_only', 'Only workspace Owners and Admins can create financial entries, grants, or bounties.')
      return true
    }

    const visibility: FinanceVisibility =
      body.visibility === 'public' && (kind === 'grant' || kind === 'bounty') ? 'public' : 'admin_only'
    const status: FinanceStatus =
      typeof body.status === 'string' && VALID_STATUSES.has(body.status as FinanceStatus)
        ? (body.status as FinanceStatus)
        : kind === 'grant' || kind === 'bounty'
          ? 'open'
          : 'paid'

    const created = await store.create({
      type: 'note',
      workspaceId,
      projectId,
      moduleId: null,
      key: `finance/${kind}-${randomUUID().slice(0, 8)}`,
      title,
      body: typeof body.description === 'string' ? body.description.trim() : '',
      status: 'active',
      createdBy: principal.id,
      meta: {
        kind: 'opendkg_finance_entry',
        finance: {
          kind,
          amount,
          currency: typeof body.currency === 'string' && body.currency.trim() ? body.currency.trim().toUpperCase() : 'USD',
          category: typeof body.category === 'string' && body.category.trim() ? body.category.trim() : 'General',
          visibility,
          status,
          recipient: typeof body.recipient === 'string' ? body.recipient.trim() : '',
          claimedBy: null,
          claimedByName: null,
          dueDate: typeof body.dueDate === 'string' && body.dueDate.trim() ? body.dueDate.trim() : null
        }
      }
    })

    sendJson(response, 201, nodeToEntry(created))
    return true
  }

  // Operations on /api/v1/finance/entries/:id
  if (segments.length >= 5 && segments[3] === 'entries') {
    const entryId = segments[4]!
    const existing = await store.get(entryId)
    if (!existing || existing.deletedAt !== null || existing.meta?.kind !== 'opendkg_finance_entry') {
      sendProblem(response, 404, 'not_found', 'Finance entry not found')
      return true
    }

    // POST /api/v1/finance/entries/:id/claim (Any workspace member can claim an open Public Grant or Bounty)
    if (segments.length === 6 && segments[5] === 'claim' && request.method === 'POST') {
      if (await ctx.denied('read', existing.workspaceId)) return true
      const cur = nodeToEntry(existing)
      if (cur.visibility !== 'public' || (cur.kind !== 'grant' && cur.kind !== 'bounty')) {
        sendProblem(response, 403, 'forbidden', 'Only public grants and bounties can be claimed.')
        return true
      }
      if (cur.status !== 'open') {
        sendProblem(response, 409, 'not_open', 'This grant/bounty is no longer open for claiming.')
        return true
      }
      const prevFin = (existing.meta.finance ?? {}) as Record<string, unknown>
      const updated = await store.update({
        id: existing.id,
        expectedVersion: existing.version,
        authorPrincipalId: principal.id,
        patch: {
          meta: {
            ...existing.meta,
            finance: {
              ...prevFin,
              status: 'in_review',
              claimedBy: principal.id,
              claimedByName: principal.displayName
            }
          }
        }
      })
      sendJson(response, 200, nodeToEntry(updated))
      return true
    }

    // PATCH / DELETE — Admin / Owner ONLY
    const { isAdminOrOwner } = await resolveCallerRole(ctx, existing.workspaceId)
    if (!isAdminOrOwner) {
      sendProblem(response, 403, 'admin_only', 'Only workspace Owners and Admins can modify or delete finance entries.')
      return true
    }

    if (segments.length === 5 && request.method === 'PATCH') {
      const body = asObject(await ctx.readJsonBody(request))
      const prevFin = (existing.meta.finance ?? {}) as Record<string, unknown>
      const nextStatus =
        typeof body.status === 'string' && VALID_STATUSES.has(body.status as FinanceStatus)
          ? (body.status as FinanceStatus)
          : prevFin.status
      const nextVis =
        body.visibility === 'public' || body.visibility === 'admin_only'
          ? body.visibility
          : prevFin.visibility
      const updated = await store.update({
        id: existing.id,
        expectedVersion: existing.version,
        authorPrincipalId: principal.id,
        patch: {
          title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : existing.title,
          body: typeof body.description === 'string' ? body.description : existing.body,
          meta: {
            ...existing.meta,
            finance: {
              ...prevFin,
              status: nextStatus,
              visibility: nextVis,
              amount: typeof body.amount === 'number' && Number.isFinite(body.amount) ? body.amount : prevFin.amount,
              recipient: typeof body.recipient === 'string' ? body.recipient.trim() : prevFin.recipient
            }
          }
        }
      })
      sendJson(response, 200, nodeToEntry(updated))
      return true
    }

    if (segments.length === 5 && request.method === 'DELETE') {
      await store.remove({
        id: existing.id,
        expectedVersion: existing.version,
        authorPrincipalId: principal.id
      })
      sendJson(response, 200, { ok: true, id: existing.id })
      return true
    }
  }

  return false
}
