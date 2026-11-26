// SPDX-License-Identifier: GPL-3.0-or-later
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { OpenDkgClient } from './client.js'
import { createMcpServer } from './server.js'

const baseUrl = process.env.OPENDKG_API_URL
const token = process.env.OPENDKG_TOKEN

if (!baseUrl || !token) {
  console.error('OPENDKG_API_URL and OPENDKG_TOKEN must be set')
  process.exit(1)
}

const client = new OpenDkgClient({ baseUrl, token })
const server = createMcpServer(client)
const transport = new StdioServerTransport()

await server.connect(transport)
