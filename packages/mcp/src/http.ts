// SPDX-License-Identifier: GPL-3.0-or-later
import type { IncomingMessage, ServerResponse } from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { OpenDkgClient } from './client.js'
import { createMcpServer } from './server.js'

export interface McpHttpHandlerOptions {
  baseUrl: string
  token: string
  version?: string
  parsedBody?: unknown
  fetchImpl?: typeof fetch
}

/**
 * Handle one stateless Streamable HTTP MCP request (`POST`/`GET`/`DELETE /mcp`)
 * using the caller's already-authenticated bearer token and the shared tool surface.
 */
export async function handleMcpHttpRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: McpHttpHandlerOptions
): Promise<void> {
  if (request.method === 'POST') {
    const rawAccept = request.headers.accept
    const accept = Array.isArray(rawAccept) ? rawAccept.join(', ') : (rawAccept ?? '')
    if (!accept || accept.includes('*/*')) {
      request.headers.accept = 'application/json, text/event-stream'
    } else if (accept.includes('application/json') && !accept.includes('text/event-stream')) {
      request.headers.accept = `${accept}, text/event-stream`
    }
  }

  const client = new OpenDkgClient({
    baseUrl: options.baseUrl,
    token: options.token,
    fetchImpl: options.fetchImpl
  })
  const server = createMcpServer(client, options.version)
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  })

  let closed = false
  const cleanup = () => {
    if (closed) return
    closed = true
    void transport.close().catch(() => {})
    void server.close().catch(() => {})
  }

  response.once('close', cleanup)
  try {
    await server.connect(transport)
    await transport.handleRequest(request, response, options.parsedBody)
  } finally {
    response.off('close', cleanup)
    cleanup()
  }
}
