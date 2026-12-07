// SPDX-License-Identifier: GPL-3.0-or-later
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PrincipalRow } from '@opendkg/db'
import { isValidHarnessId, type AiHarnessController, type HarnessId } from '../ai-harnesses.js'
import { asRecord, optionalString, readJsonBody, sendJson, sendProblem } from '../http.js'

export async function handleAiHarnessRoutes(input: {
  request: IncomingMessage
  response: ServerResponse
  url: URL
  principal: PrincipalRow | null
  harnessController: AiHarnessController
}): Promise<boolean> {
  const { request, response, url, principal, harnessController } = input

  if (url.pathname === '/api/v1/ai/harnesses' && request.method === 'GET') {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }
    const state = await harnessController.getState()
    sendJson(response, 200, state)
    return true
  }

  if (
    url.pathname === '/api/v1/ai/harnesses/selection' &&
    (request.method === 'PATCH' || request.method === 'PUT')
  ) {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }
    if (principal.kind !== 'human') {
      sendProblem(response, 403, 'human_required', 'Only human principals may change AI harness selection')
      return true
    }
    try {
      const body = asRecord(await readJsonBody(request))
      const rawHarness = body.activeHarnessId
      let activeHarnessId: HarnessId | null | undefined
      if (rawHarness === null) {
        activeHarnessId = null
      } else if (rawHarness !== undefined) {
        if (!isValidHarnessId(rawHarness)) {
          sendProblem(response, 400, 'invalid_harness_id', 'Unsupported AI harness identifier')
          return true
        }
        activeHarnessId = rawHarness
      }
      const rawModel = body.selectedModel
      const selectedModel =
        rawModel === null ? null : typeof rawModel === 'string' ? rawModel : undefined
      const next = await harnessController.updateSelection({
        ...(activeHarnessId !== undefined ? { activeHarnessId } : {}),
        ...(selectedModel !== undefined ? { selectedModel } : {})
      })
      sendJson(response, 200, next)
    } catch (err) {
      sendProblem(response, 400, 'invalid_harness_selection', err instanceof Error ? err.message : String(err))
    }
    return true
  }

  if (url.pathname === '/api/v1/ai/harnesses/connect' && request.method === 'POST') {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }
    if (principal.kind !== 'human') {
      sendProblem(response, 403, 'human_required', 'Only human principals may register MCP harness configs')
      return true
    }
    try {
      const body = asRecord(await readJsonBody(request))
      const harnessId = optionalString(body, 'harnessId')
      if (!isValidHarnessId(harnessId)) {
        sendProblem(response, 400, 'invalid_harness_id', 'Valid harnessId is required')
        return true
      }
      const authHeader = request.headers.authorization
      const bearerToken =
        typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
          ? authHeader.slice('Bearer '.length).trim()
          : undefined
      const result = harnessController.connectMcp(harnessId, bearerToken)
      sendJson(response, result.ok ? 200 : 400, result)
    } catch (err) {
      sendProblem(response, 400, 'harness_connect_failed', err instanceof Error ? err.message : String(err))
    }
    return true
  }

  return false
}
