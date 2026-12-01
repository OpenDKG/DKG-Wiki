// SPDX-License-Identifier: GPL-3.0-or-later
import type { IncomingMessage, ServerResponse } from 'node:http'
import { LLM_EGRESS_POLICIES, type AiSettingsStore, type ByokKeyMeta, type LlmEgressPolicy, type PrincipalRow } from '@opendkg/db'
import type { Action } from '@opendkg/identity'
import { AiRuntimeError, type AiPrincipal, type AiRuntime } from '../ai-runtime.js'

/**
 * Workspace/module AI data-egress policy, consent and BYOK key management (ADR-0019).
 *
 *   GET    /api/v1/ai/settings?workspaceId=&moduleId=   read disclosure + settings (never secrets)
 *   PUT    /api/v1/ai/settings                          set workspace/module `llm_egress_policy` (+ consent)
 *   PUT    /api/v1/ai/byok                              store an encrypted BYOK key
 *   DELETE /api/v1/ai/byok?workspaceId=&scope=          delete a BYOK key
 *
 * Mutations are human-only: agent/MCP principals can never read, write or delete BYOK keys.
 */
export interface AiSettingsRouteContext {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly segments: readonly string[]
  readonly principal: PrincipalRow | null
  readonly aiRuntime: AiRuntime
  readonly aiSettings: AiSettingsStore | null
  readonly denied: (action: Action, workspaceId: string, moduleId?: string | null) => Promise<boolean>
  readonly verifyHierarchy: (workspaceId: string, projectId?: string, moduleId?: string | null) => Promise<boolean>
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
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error('body_must_be_object')
  return body as Record<string, unknown>
}

function publicKeyMeta(meta: ByokKeyMeta | null) {
  return meta ? { configured: true, provider: meta.provider, model: meta.model, updatedAt: meta.updatedAt } : null
}

function isPolicy(value: unknown): value is LlmEgressPolicy {
  return typeof value === 'string' && (LLM_EGRESS_POLICIES as readonly string[]).includes(value)
}

export async function handleAiSettingsRoutes(ctx: AiSettingsRouteContext): Promise<boolean> {
  const { request, response, url, segments, principal, sendJson, sendProblem } = ctx
  if (segments[2] !== 'ai' || segments.length !== 4) return false
  const resource = segments[3]
  if (resource !== 'settings' && resource !== 'byok') return false
  if (!principal) {
    sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
    return true
  }
  const actor: AiPrincipal = { id: principal.id, kind: principal.kind }

  const requireHuman = (): boolean => {
    if (principal.kind === 'human') return true
    sendProblem(response, 403, 'human_required', 'Only a human principal can change AI egress settings or BYOK keys')
    return false
  }

  async function describe(workspaceId: string, moduleId: string | null) {
    const [ai, keys, ws, mod] = await Promise.all([
      ctx.aiRuntime.resolve({ workspaceId, moduleId, principal: actor }),
      ctx.aiRuntime.describeKeys(workspaceId, actor),
      ctx.aiSettings?.getWorkspaceSettings(workspaceId) ?? null,
      moduleId ? (ctx.aiSettings?.getModuleSettings(moduleId) ?? null) : null
    ])
    return {
      workspaceId,
      moduleId,
      workspacePolicy: ai.disclosure.workspacePolicy,
      modulePolicy: ai.disclosure.modulePolicy,
      egressPolicy: ai.disclosure.egressPolicy,
      consentRecorded: ai.disclosure.consentRecorded,
      consentRecordedAt: ws?.consentRecordedAt ?? null,
      moduleUpdatedAt: mod?.updatedAt ?? null,
      disclosure: ai.disclosure,
      byok: {
        enabled: ctx.aiRuntime.byokEnabled,
        workspace: publicKeyMeta(keys.workspace),
        user: publicKeyMeta(keys.user)
      }
    }
  }

  if (resource === 'settings' && request.method === 'GET') {
    const workspaceId = url.searchParams.get('workspaceId')
    const moduleId = url.searchParams.get('moduleId') || null
    if (!workspaceId) {
      sendProblem(response, 400, 'missing_workspaceId', 'workspaceId is required')
      return true
    }
    if (await ctx.denied('read', workspaceId, moduleId)) return true
    if (!(await ctx.verifyHierarchy(workspaceId, undefined, moduleId))) return true
    sendJson(response, 200, await describe(workspaceId, moduleId))
    return true
  }

  if (resource === 'settings' && request.method === 'PUT') {
    if (!requireHuman()) return true
    const settings = ctx.aiSettings
    if (!settings) {
      sendProblem(response, 503, 'not_configured', 'AI settings store unavailable')
      return true
    }
    const body = asObject(await ctx.readJsonBody(request))
    const workspaceId = body.workspaceId
    if (typeof workspaceId !== 'string' || !workspaceId) {
      sendProblem(response, 400, 'missing_workspaceId', 'workspaceId is required')
      return true
    }
    const moduleId = typeof body.moduleId === 'string' && body.moduleId ? body.moduleId : null

    if (moduleId) {
      // A module override can only narrow the workspace policy (effective = intersection).
      if (await ctx.denied('maintain', workspaceId, moduleId)) return true
      if (!(await ctx.verifyHierarchy(workspaceId, undefined, moduleId))) return true
      if (body.consent !== undefined) {
        sendProblem(response, 400, 'consent_is_workspace_level', 'Consent is recorded at workspace level only')
        return true
      }
      if (body.llmEgressPolicy === null) {
        await settings.clearModuleSettings(moduleId)
      } else if (isPolicy(body.llmEgressPolicy)) {
        await settings.setModuleSettings({ moduleId, llmEgressPolicy: body.llmEgressPolicy, updatedBy: principal.id })
      } else {
        sendProblem(response, 400, 'invalid_llmEgressPolicy', `llmEgressPolicy must be one of ${LLM_EGRESS_POLICIES.join(', ')} or null`)
        return true
      }
    } else {
      if (await ctx.denied('admin', workspaceId)) return true
      if (!isPolicy(body.llmEgressPolicy)) {
        sendProblem(response, 400, 'invalid_llmEgressPolicy', `llmEgressPolicy must be one of ${LLM_EGRESS_POLICIES.join(', ')}`)
        return true
      }
      if (body.consent !== undefined && typeof body.consent !== 'boolean') {
        sendProblem(response, 400, 'invalid_consent', 'consent must be a boolean')
        return true
      }
      if (body.consent === true && body.llmEgressPolicy !== 'byok_approved') {
        sendProblem(response, 400, 'consent_requires_byok_approved', 'Consent only applies to the byok_approved policy')
        return true
      }
      await settings.setWorkspaceSettings({
        workspaceId,
        llmEgressPolicy: body.llmEgressPolicy,
        recordConsent: body.consent === true,
        updatedBy: principal.id
      })
    }
    sendJson(response, 200, await describe(workspaceId, moduleId))
    return true
  }

  if (resource === 'byok' && (request.method === 'PUT' || request.method === 'DELETE')) {
    if (!requireHuman()) return true
    const isPut = request.method === 'PUT'
    const body = isPut ? asObject(await ctx.readJsonBody(request)) : null
    const workspaceId = isPut ? body!.workspaceId : url.searchParams.get('workspaceId')
    const scope = isPut ? body!.scope : url.searchParams.get('scope')
    if (typeof workspaceId !== 'string' || !workspaceId) {
      sendProblem(response, 400, 'missing_workspaceId', 'workspaceId is required')
      return true
    }
    if (scope !== 'workspace' && scope !== 'user') {
      sendProblem(response, 400, 'invalid_scope', "scope must be 'workspace' or 'user'")
      return true
    }
    // A shared key is workspace administration; a personal key only needs write access.
    if (await ctx.denied(scope === 'workspace' ? 'admin' : 'write', workspaceId)) return true

    try {
      if (isPut) {
        const apiKey = body!.apiKey
        const provider = body!.provider
        if (typeof apiKey !== 'string' || typeof provider !== 'string') {
          sendProblem(response, 400, 'invalid_byok', 'provider and apiKey are required strings')
          return true
        }
        const meta = await ctx.aiRuntime.saveKey({
          workspaceId,
          scope,
          actor,
          provider,
          apiKey,
          model: typeof body!.model === 'string' ? body!.model : null,
          baseUrl: typeof body!.baseUrl === 'string' ? body!.baseUrl : null
        })
        sendJson(response, 200, { scope, ...publicKeyMeta(meta) })
      } else {
        const removed = await ctx.aiRuntime.removeKey({ workspaceId, scope, actor })
        sendJson(response, 200, { removed })
      }
    } catch (error) {
      if (error instanceof AiRuntimeError) {
        sendProblem(response, error.status, error.code, 'BYOK request rejected', error.message)
        return true
      }
      throw error
    }
    return true
  }

  sendProblem(response, 405, 'method_not_allowed', 'Method not allowed')
  return true
}
