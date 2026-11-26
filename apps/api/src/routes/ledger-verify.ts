// SPDX-License-Identifier: GPL-3.0-or-later
import { sendJson, sendProblem, type RouteContext } from '../http.js'

/** Handles `GET /api/v1/ledger/verify?workspaceId=...`. */
export async function handleLedgerVerify(ctx: RouteContext): Promise<boolean> {
  const { request, response, url, segments, options, denied } = ctx
  const isV1 = segments[0] === 'api' && segments[1] === 'v1'
  if (
    !isV1 ||
    segments[2] !== 'ledger' ||
    segments[3] !== 'verify' ||
    segments.length !== 4 ||
    request.method !== 'GET'
  ) {
    return false
  }

  const workspaceId = url.searchParams.get('workspaceId')
  if (!workspaceId) {
    sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
    return true
  }
  if (await denied('read', workspaceId)) return true

  const result = await options.ledger.verifyChain(workspaceId)
  sendJson(response, 200, { workspaceId, ...result })
  return true
}
