// SPDX-License-Identifier: GPL-3.0-or-later
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createMcpServer, OpenDkgClient } from '../src/index.js'

/**
 * Path A boundary (ADR-0019): external agent runtimes connect inbound with an `opd_...` bearer token only.
 * The MCP surface exposes no AI provider, BYOK, egress-policy or credential-handling tool.
 */
describe('MCP exposes no AI provider / BYOK surface (#122)', () => {
  it('registers only workspace tools and sends only the opd bearer token', async () => {
    const seen: Array<{ url: string; authorization?: string }> = []
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      seen.push({ url: String(url), authorization: (init?.headers as Record<string, string> | undefined)?.authorization })
      return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    const api = new OpenDkgClient({ baseUrl: 'http://api', token: 'opd_testtoken', fetchImpl })
    const server = createMcpServer(api)
    const client = new Client({ name: 'agent', version: '0.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

    const { tools } = await client.listTools()
    const names = tools.map((t) => t.name).sort()
    expect(names).toEqual([
      'agent_heartbeat',
      'chat_post',
      'chief_dispatch',
      'github_list_files',
      'github_push_file',
      'github_read_file',
      'group_list',
      'group_post',
      'handoff_ack',
      'handoff_send',
      'link_create',
      'node_create',
      'node_get',
      'node_search',
      'node_update',
      'notes_list',
      'research_stage',
      'sidekick_push',
      'task_claim',
      'task_delegate',
      'task_list',
      'task_transition',
      'whiteboard_add_elements',
      'whiteboard_list',
      'whiteboard_read',
      'whiteboard_update_element',
      'workflow_create',
      'workflow_list',
      'workflow_run',
      'workspace_context'
    ])
    const forbidden = /byok|llm|provider|egress|api[_-]?key|secret|credential|cookie|oauth|session[_-]?token/i
    for (const tool of tools) {
      expect(tool.name).not.toMatch(forbidden)
      expect(JSON.stringify(tool.inputSchema)).not.toMatch(forbidden)
    }

    await client.callTool({ name: 'task_list', arguments: { workspaceId: 'ws' } })
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((c) => c.authorization === 'Bearer opd_testtoken')).toBe(true)
    expect(seen.every((c) => !c.url.includes('/api/v1/ai/'))).toBe(true)
    await client.close()
    await server.close()
  })

  it('the client never references the AI settings or BYOK endpoints', () => {
    const src = join(fileURLToPath(new URL('..', import.meta.url)), 'src')
    for (const file of readdirSync(src).filter((f) => f.endsWith('.ts'))) {
      const text = readFileSync(join(src, file), 'utf8')
      expect(text, file).not.toMatch(/\/api\/v1\/ai\b|byok|llm_egress|OPENDKG_LLM|OPENDKG_MASTER_SECRET/i)
    }
  })
})
