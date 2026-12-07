// SPDX-License-Identifier: GPL-3.0-or-later
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createGithubStore,
  createIdentityStore,
  createLedgerStore,
  createNodeStore,
  createProposalStore,
  createTaskStore,
  createTeamStore,
  migrate,
  openSqliteDatabase
} from '@opendkg/db'
import { generateToken, hashToken } from '@opendkg/identity'
import { createApiServer } from '../src/server.js'

describe('ToS-safe AI harness auto-detection, model pickup, and MCP hook routes', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('auto-detects harnesses + models, switches selection, connects MCP safely, and blocks agents from mutating', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'opendkg-harness-home-'))
    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'opendkg-harness-data-'))

    // Seed fake user configs for OpenCode, Claude Code, and Codex (public model fields only)
    fs.mkdirSync(path.join(tmpHome, '.config', 'opencode'), { recursive: true })
    fs.writeFileSync(
      path.join(tmpHome, '.config', 'opencode', 'opencode.json'),
      JSON.stringify({ model: 'opencode-go/deepseek-v4.1-flash' }, null, 2)
    )
    fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true })
    fs.writeFileSync(
      path.join(tmpHome, '.claude', 'settings.json'),
      JSON.stringify({ model: 'claude-sonnet-4-5' }, null, 2)
    )
    fs.mkdirSync(path.join(tmpHome, '.codex'), { recursive: true })
    fs.writeFileSync(
      path.join(tmpHome, '.codex', 'config.toml'),
      'model = "o3-mini"\n'
    )

    const db = openSqliteDatabase(':memory:')
    await migrate(db)
    const store = createNodeStore(db)
    const identity = createIdentityStore(db)
    const ws = await identity.createWorkspace({ slug: 'h-ws', name: 'Harness WS' })
    const human = await identity.createPrincipal({ kind: 'human', displayName: 'Ada' })
    const agent = await identity.createPrincipal({ kind: 'agent', displayName: 'Bot', ownerPrincipalId: human.id })
    await identity.createMembership({ workspaceId: ws.id, principalId: human.id, role: 'admin' })
    await identity.createMembership({ workspaceId: ws.id, principalId: agent.id, role: 'member' })

    const humanToken = generateToken()
    const agentToken = generateToken()
    await identity.createToken({ principalId: human.id, tokenHash: hashToken(humanToken), label: 'h' })
    await identity.createToken({ principalId: agent.id, tokenHash: hashToken(agentToken), label: 'a' })

    const fetchImpl: typeof fetch = async (input) => {
      const u = String(input)
      if (u.endsWith('/global/health')) return new Response(JSON.stringify({ ok: true }), { status: 200 })
      if (u.endsWith('/api/tags')) {
        return new Response(JSON.stringify({ models: [{ name: 'llama3.2:latest' }, { name: 'qwen2.5-coder:7b' }] }), {
          status: 200
        })
      }
      return new Response(null, { status: 404 })
    }

    const server = createApiServer({
      version: '1.0.0',
      store,
      identity,
      teams: createTeamStore(db),
      proposals: createProposalStore(db),
      tasks: createTaskStore(db),
      github: createGithubStore(db),
      ledger: createLedgerStore(db),
      relayDataDir: tmpData,
      aiHarnessDetectOptions: {
        homeDir: tmpHome,
        fetchImpl,
        commandExistsFn: (cmd) => cmd === 'opencode' || cmd === 'claude' || cmd === 'ollama',
        env: { OPENAI_API_KEY: 'present-flag-only' }
      }
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('expected TCP address')
    const base = `http://127.0.0.1:${addr.port}`
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await store.close()
      fs.rmSync(tmpHome, { recursive: true, force: true })
      fs.rmSync(tmpData, { recursive: true, force: true })
    })

    // 1. Auto-detects OpenCode (running + model) and reads Claude/Codex/Ollama models
    const getRes = await fetch(`${base}/api/v1/ai/harnesses`, {
      headers: { authorization: `Bearer ${humanToken}` }
    })
    expect(getRes.status).toBe(200)
    const state = (await getRes.json()) as {
      autoDetectedHarnessId: string | null
      activeHarnessId: string | null
      selectedModel: string | null
      harnesses: Array<{ id: string; detected: boolean; detectedModel: string | null; availableModels: string[]; connected: boolean }>
      apiKeyProviders: Array<{ id: string; configured: boolean }>
    }
    expect(state.autoDetectedHarnessId).toBe('opencode')
    expect(state.activeHarnessId).toBe('opencode')
    expect(state.selectedModel).toBe('opencode-go/deepseek-v4.1-flash')
    expect(state.harnesses.find((h) => h.id === 'claude-code')?.detectedModel).toBe('claude-sonnet-4-5')
    expect(state.harnesses.find((h) => h.id === 'codex')?.detectedModel).toBe('o3-mini')
    expect(state.harnesses.find((h) => h.id === 'ollama')?.availableModels).toEqual([
      'llama3.2:latest',
      'qwen2.5-coder:7b'
    ])
    expect(state.apiKeyProviders.find((p) => p.id === 'openai')?.configured).toBe(true)

    // 2. Switching harness to claude-code automatically picks up claude-sonnet-4-5
    const switchRes = await fetch(`${base}/api/v1/ai/harnesses/selection`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${humanToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ activeHarnessId: 'claude-code' })
    })
    expect(switchRes.status).toBe(200)
    const switched = (await switchRes.json()) as { activeHarnessId: string; selectedModel: string }
    expect(switched.activeHarnessId).toBe('claude-code')
    expect(switched.selectedModel).toBe('claude-sonnet-4-5')

    // 3. Agents cannot mutate harness selection or register MCP configs
    const agentSwitch = await fetch(`${base}/api/v1/ai/harnesses/selection`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${agentToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ activeHarnessId: 'ollama' })
    })
    expect(agentSwitch.status).toBe(403)

    const agentConnect = await fetch(`${base}/api/v1/ai/harnesses/connect`, {
      method: 'POST',
      headers: { authorization: `Bearer ${agentToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ harnessId: 'opencode' })
    })
    expect(agentConnect.status).toBe(403)

    // 4. 1-click ToS-safe MCP hook registers opendkg-workspace in opencode.json with backup
    const connectRes = await fetch(`${base}/api/v1/ai/harnesses/connect`, {
      method: 'POST',
      headers: { authorization: `Bearer ${humanToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ harnessId: 'opencode' })
    })
    expect(connectRes.status).toBe(200)
    const written = JSON.parse(
      fs.readFileSync(path.join(tmpHome, '.config', 'opencode', 'opencode.json'), 'utf8')
    ) as { model: string; mcp: Record<string, unknown> }
    expect(written.model).toBe('opencode-go/deepseek-v4.1-flash')
    expect(written.mcp['opendkg-workspace']).toBeDefined()
    expect(fs.existsSync(path.join(tmpHome, '.config', 'opencode', 'opencode.json.opendkg.bak'))).toBe(true)
  })
})
