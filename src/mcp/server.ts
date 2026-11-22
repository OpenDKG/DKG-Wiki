import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { Config } from '../config/index.js'
import { VERSION } from '../index.js'
import { registerBridgeTools } from './tools.js'

/** Only these bind addresses are accepted; a proxy or LAN bind is a config error. */
export const LOOPBACK_BIND_HOSTS = ['127.0.0.1', '::1'] as const

export function assertLoopbackBindHost(host: string): void {
  if (!(LOOPBACK_BIND_HOSTS as readonly string[]).includes(host)) {
    throw new Error('MCP HTTP server must bind 127.0.0.1 or ::1')
  }
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined) return false
  return (
    address === '::1' ||
    address === '::ffff:127.0.0.1' ||
    address === '127.0.0.1' ||
    address.startsWith('127.')
  )
}

function hasProxyHeaders(headers: IncomingMessage['headers']): boolean {
  return (
    headers['x-forwarded-for'] !== undefined ||
    headers.forwarded !== undefined ||
    headers['x-real-ip'] !== undefined
  )
}

/**
 * `localhost` and the two bind addresses are the only acceptable names. The host
 * is parsed, not split, so userinfo (`127.0.0.1:80@evil.com`) cannot pass.
 */
function isLoopbackHostName(host: string): boolean {
  const trimmed = host.trim().toLowerCase()
  if (trimmed === '' || trimmed.includes('@')) return false
  if (trimmed === '::1') return true
  let hostname: string
  try {
    const parsed = new URL(`http://${trimmed}`)
    if (parsed.username !== '' || parsed.password !== '') return false
    hostname = parsed.hostname
  } catch {
    return false
  }
  const bare =
    hostname.startsWith('[') && hostname.endsWith(']')
      ? hostname.slice(1, -1)
      : hostname
  return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1'
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin)
    return isLoopbackHostName(parsed.hostname)
  } catch {
    return false
  }
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
    Connection: 'close'
  })
  response.end(payload)
}

/**
 * Structural guard for AUTHORIZATION_MODEL §7 rule 6: the socket, proxy headers,
 * Origin and Host must all be loopback. Nothing from the request is echoed.
 */
export function isLoopbackRequest(request: IncomingMessage): boolean {
  if (!isLoopbackAddress(request.socket.remoteAddress)) return false
  if (hasProxyHeaders(request.headers)) return false
  const origin = request.headers.origin
  if (origin !== undefined && !isLoopbackOrigin(origin)) return false
  const host = request.headers.host
  if (host !== undefined && !isLoopbackHostName(host)) return false
  return true
}

export function createBridgeServer(config: Config): McpServer {
  const server = new McpServer({ name: 'wikijs-dkg', version: VERSION })
  registerBridgeTools(server, config)
  return server
}

export interface McpHttpServer {
  url: string
  port: number
  close(): Promise<void>
}

export async function startMcpHttp(
  config: Config,
  options: { host: string; port: number }
): Promise<McpHttpServer> {
  assertLoopbackBindHost(options.host)
  const httpServer: Server = createServer((request, response) => {
    void handleHttp(config, request, response)
  })
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(options.port, options.host, () => resolve())
  })
  const address = httpServer.address()
  if (address === null || typeof address === 'string') {
    await closeServer(httpServer)
    throw new Error('MCP HTTP server did not bind a port')
  }
  const hostPart = options.host === '::1' ? '[::1]' : options.host
  return {
    url: `http://${hostPart}:${address.port}`,
    port: address.port,
    close: () => closeServer(httpServer)
  }
}

export async function startMcpStdio(config: Config): Promise<McpServer> {
  const server = createBridgeServer(config)
  await server.connect(new StdioServerTransport())
  return server
}

async function handleHttp(
  config: Config,
  request: IncomingMessage,
  response: ServerResponse
): Promise<void> {
  if (!isLoopbackRequest(request)) {
    send(response, 403, { error: 'forbidden' })
    return
  }
  if (request.method !== 'POST') {
    send(response, 405, { error: 'method not allowed' })
    return
  }

  const server = createBridgeServer(config)
  const transport = new StreamableHTTPServerTransport({
    enableJsonResponse: true
  })
  response.once('close', () => {
    void transport.close()
    void server.close()
  })
  try {
    await server.connect(transport)
    await transport.handleRequest(request, response)
  } catch {
    if (!response.headersSent) send(response, 500, { error: 'internal error' })
    else response.end()
  }
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
  })
}
