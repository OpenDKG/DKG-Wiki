import type { Config } from '../config/index.js'
import { assertLoopbackBindHost, startMcpHttp, startMcpStdio } from '../mcp/server.js'
import type { CliIo } from './io.js'

export interface McpArgs {
  stdio: boolean
  host?: string
  port?: number
}

/** Default loopback port; never a wildcard bind. */
export const DEFAULT_MCP_PORT = 3927

export async function runMcp(config: Config, args: McpArgs, io: CliIo): Promise<number> {
  if (args.stdio) {
    if (args.host !== undefined || args.port !== undefined) {
      throw new Error('--stdio cannot be combined with --host or --port')
    }
    await startMcpStdio(config)
    return 0
  }
  const host = args.host ?? '127.0.0.1'
  assertLoopbackBindHost(host)
  const server = await startMcpHttp(config, {
    host,
    port: args.port ?? DEFAULT_MCP_PORT
  })
  io.out(`wikijs-dkg mcp listening on ${server.url} (loopback only, mode ${config.mode})`)
  return 0
}
