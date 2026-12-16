// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
import { createApiServer } from '../src/server.js'

describe('Streamable HTTP /mcp & OAuth 2.1 PKCE + DCR', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  async function startTestServer(options: { publicUrl?: string; publicMcpOnly?: boolean } = {}) {
    const db = openSqliteDatabase(':memory:')
    await migrate(db)
    const store = createNodeStore(db)
    const identity = createIdentityStore(db)
    const relayDataDir = mkdtempSync(join(tmpdir(), 'opendkg-mcp-http-'))
    const server = createApiServer({
      version: 'test',
      store,
      identity,
      teams: createTeamStore(db),
      proposals: createProposalStore(db),
      tasks: createTaskStore(db),
      github: createGithubStore(db),
      ledger: createLedgerStore(db),
      relayDataDir,
      publicUrl: options.publicUrl,
      publicMcpOnly: options.publicMcpOnly
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('expected TCP address')
    const base = `http://127.0.0.1:${addr.port}`
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await store.close()
      rmSync(relayDataDir, { recursive: true, force: true })
    })

    const boot = await fetch(`${base}/api/v1/bootstrap/init`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceName: 'Test Workspace', adminName: 'Alice' })
    })
    const bootJson = (await boot.json()) as { token: string; workspace: { id: string } }

    const agentRes = await fetch(`${base}/api/v1/agents`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bootJson.token}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        workspaceId: bootJson.workspace.id,
        displayName: 'Gemini Cloud Connector',
        capabilities: ['context.read', 'chat.write', 'handoff.send']
      })
    })
    const agent = (await agentRes.json()) as { id: string; displayName: string }

    const tokenRes = await fetch(`${base}/api/v1/agents/${agent.id}/token`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bootJson.token}`,
        'content-type': 'application/json'
      },
      body: '{}'
    })
    const agentToken = ((await tokenRes.json()) as { token: string }).token

    return { base, workspaceId: bootJson.workspace.id, agent, agentToken }
  }

  it('rejects unauthenticated /mcp with 401 and serves RFC 9728 / 8414 metadata', async () => {
    const { base } = await startTestServer({ publicUrl: 'https://wiki-mcp.example.com' })

    const unauth = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    })
    expect(unauth.status).toBe(401)
    const wwwAuth = unauth.headers.get('www-authenticate') ?? ''
    expect(wwwAuth).toContain('resource_metadata="https://wiki-mcp.example.com/.well-known/oauth-protected-resource"')

    const prm = await fetch(`${base}/.well-known/oauth-protected-resource`)
    expect(prm.status).toBe(200)
    expect(await prm.json()).toEqual({
      resource: 'https://wiki-mcp.example.com/mcp',
      authorization_servers: ['https://wiki-mcp.example.com'],
      bearer_methods_supported: ['header'],
      scopes_supported: ['mcp:tools']
    })

    const prmSub = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)
    expect(prmSub.status).toBe(200)
    expect(((await prmSub.json()) as { resource: string }).resource).toBe('https://wiki-mcp.example.com/mcp')

    const asMeta = await fetch(`${base}/.well-known/oauth-authorization-server`)
    expect(asMeta.status).toBe(200)
    expect(await asMeta.json()).toMatchObject({
      issuer: 'https://wiki-mcp.example.com',
      authorization_endpoint: 'https://wiki-mcp.example.com/oauth/authorize',
      token_endpoint: 'https://wiki-mcp.example.com/oauth/token',
      registration_endpoint: 'https://wiki-mcp.example.com/oauth/register',
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256']
    })
  })

  it('serves /mcp with direct bearer token and full OAuth 2.1 + PKCE + DCR flow', async () => {
    const { base, agent, agentToken } = await startTestServer()

    const callMcp = async (token: string, payload: unknown) => {
      const res = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json'
        },
        body: JSON.stringify(payload)
      })
      return { status: res.status, body: (await res.json()) as Record<string, unknown> }
    }

    // 1. Direct Bearer flow
    const init = await callMcp(agentToken, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'gemini-cloud', version: '1.0' }
      }
    })
    expect(init.status).toBe(200)

    const toolsRes = await callMcp(agentToken, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    expect(toolsRes.status).toBe(200)
    const tools = (toolsRes.body.result as { tools: Array<{ name: string }> }).tools
    expect(tools.length).toBe(30)

    const ctxRes = await callMcp(agentToken, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'workspace_context', arguments: {} }
    })
    expect(ctxRes.status).toBe(200)
    const directCtx = JSON.parse(
      (ctxRes.body.result as { content: Array<{ text: string }> }).content[0]!.text
    ) as { principal: { id: string; displayName: string } }
    expect(directCtx.principal.id).toBe(agent.id)

    // 2. Dynamic Client Registration (RFC 7591)
    const redirectUri = 'https://gemini.example.com/oauth/callback'
    const regRes = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Gemini Connector',
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none'
      })
    })
    expect(regRes.status).toBe(201)
    const registered = (await regRes.json()) as { client_id: string }
    expect(registered.client_id).toMatch(/^mcp_/)

    // 3. PKCE S256 Authorization GET + POST
    const verifier = randomBytes(48).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const state = 'xyz-state-123'

    const authGet = await fetch(
      `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(registered.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&state=${encodeURIComponent(state)}`
    )
    expect(authGet.status).toBe(200)
    const csp = authGet.headers.get('content-security-policy') ?? ''
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).not.toContain('form-action')
    const html = await authGet.text()
    expect(html).toContain('Gemini Connector')
    expect(html).not.toContain('<script')

    // Invalid token must fail closed with 401
    const badPost = await fetch(`${base}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        response_type: 'code',
        client_id: registered.client_id,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
        access_token: 'opd_wrong_token'
      }),
      redirect: 'manual'
    })
    expect(badPost.status).toBe(401)

    // Valid agent token yields 302 redirect with code + state
    const authPost = await fetch(`${base}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        response_type: 'code',
        client_id: registered.client_id,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
        access_token: agentToken
      }),
      redirect: 'manual'
    })
    expect(authPost.status).toBe(302)
    const location = authPost.headers.get('location') ?? ''
    const redirected = new URL(location)
    expect(redirected.origin + redirected.pathname).toBe(redirectUri)
    expect(redirected.searchParams.get('state')).toBe(state)
    const code = redirected.searchParams.get('code') ?? ''
    expect(code.length).toBeGreaterThan(20)

    // Wrong PKCE verifier consumes the code and returns 400 (let's verify single-use too!)
    const badTok = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: registered.client_id,
        code_verifier: 'wrong_verifier_'.padEnd(50, 'a')
      })
    })
    expect(badTok.status).toBe(400)

    // Even valid verifier cannot reuse the consumed code
    const replayAfterFail = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: registered.client_id,
        code_verifier: verifier
      })
    })
    expect(replayAfterFail.status).toBe(400)

    // Re-authorize cleanly and exchange with matching PKCE verifier
    const authPost2 = await fetch(`${base}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        response_type: 'code',
        client_id: registered.client_id,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
        access_token: agentToken
      }),
      redirect: 'manual'
    })
    const code2 = new URL(authPost2.headers.get('location') ?? '').searchParams.get('code') ?? ''

    const tokRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code2,
        redirect_uri: redirectUri,
        client_id: registered.client_id,
        code_verifier: verifier
      })
    })
    expect(tokRes.status).toBe(200)
    const minted = (await tokRes.json()) as { access_token: string; token_type: string; scope: string }
    expect(minted.token_type).toBe('Bearer')
    expect(minted.access_token).toMatch(/^opd_/)
    expect(minted.access_token).not.toBe(agentToken)

    // Single-use: second exchange with code2 fails
    const replayRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code2,
        redirect_uri: redirectUri,
        client_id: registered.client_id,
        code_verifier: verifier
      })
    })
    expect(replayRes.status).toBe(400)

    // Minted token works on /mcp and resolves to the authorizing agent principal
    const oauthMcpCtx = await callMcp(minted.access_token, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'workspace_context', arguments: {} }
    })
    expect(oauthMcpCtx.status).toBe(200)
    const oauthPrincipal = JSON.parse(
      (oauthMcpCtx.body.result as { content: Array<{ text: string }> }).content[0]!.text
    ) as { principal: { id: string; displayName: string } }
    expect(oauthPrincipal.principal).toMatchObject({
      id: agent.id,
      displayName: 'Gemini Cloud Connector'
    })
  })

  it('enforces publicMcpOnly by returning 404 on proxied UI/API routes while keeping loopback local access', async () => {
    const { base, agentToken } = await startTestServer({
      publicUrl: 'https://wiki-mcp.example.com',
      publicMcpOnly: true
    })

    // Direct loopback retains full API access
    const localBoot = await fetch(`${base}/api/v1/bootstrap/status`)
    expect(localBoot.status).toBe(200)

    const cfHeaders = { 'cf-connecting-ip': '203.0.113.10' }

    // Proxied requests to Web UI / API / register fail closed with 404
    expect((await fetch(`${base}/`, { headers: cfHeaders })).status).toBe(404)
    expect((await fetch(`${base}/api/v1/bootstrap/status`, { headers: cfHeaders })).status).toBe(404)
    expect(
      (
        await fetch(`${base}/api/v1/auth/register`, {
          method: 'POST',
          headers: { ...cfHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({ username: 'attacker', password: 'password1234' })
        })
      ).status
    ).toBe(404)

    // Proxied requests to /healthz, OAuth metadata, and /mcp work as expected
    expect((await fetch(`${base}/healthz`, { headers: cfHeaders })).status).toBe(200)
    const prm = await fetch(`${base}/.well-known/oauth-protected-resource`, { headers: cfHeaders })
    expect(prm.status).toBe(200)
    expect(((await prm.json()) as { resource: string }).resource).toBe('https://wiki-mcp.example.com/mcp')

    const unauthMcp = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...cfHeaders, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    })
    expect(unauthMcp.status).toBe(401)

    const authMcp = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        ...cfHeaders,
        authorization: `Bearer ${agentToken}`,
        'content-type': 'application/json',
        accept: 'application/json'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    })
    expect(authMcp.status).toBe(200)
  })

  it('supports long Google/Gemini OAuth state tokens, client_secret_post, and RFC 9207 iss', async () => {
    const { base, agent, agentToken } = await startTestServer({
      publicUrl: 'https://wiki-mcp.example.com'
    })

    const redirectUri = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp'
    const regRes = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Google',
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'client_secret_post'
      })
    })
    expect(regRes.status).toBe(201)
    const reg = (await regRes.json()) as {
      client_id: string
      client_secret?: string
      client_secret_expires_at?: number
    }
    expect(reg.client_id).toMatch(/^mcp_/)
    expect(reg.client_secret).toBeTruthy()
    expect(reg.client_secret_expires_at).toBe(0)

    const longState = 'gState_' + 'A'.repeat(2041)
    expect(longState.length).toBe(2048)
    const verifier = randomBytes(48).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')

    const authGet = await fetch(
      `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&state=${encodeURIComponent(longState)}`
    )
    expect(authGet.status).toBe(200)
    const csp = authGet.headers.get('content-security-policy') ?? ''
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).not.toContain('form-action')

    const authPost = await fetch(`${base}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        response_type: 'code',
        client_id: reg.client_id,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: longState,
        access_token: agentToken
      }),
      redirect: 'manual'
    })
    expect(authPost.status).toBe(302)
    const redirected = new URL(authPost.headers.get('location') ?? '')
    expect(redirected.searchParams.get('state')).toBe(longState)
    expect(redirected.searchParams.get('iss')).toBe('https://wiki-mcp.example.com')
    const code = redirected.searchParams.get('code') ?? ''

    // Wrong client_secret fails with 401 invalid_client without burning the code
    const badSecret = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: reg.client_id,
        client_secret: 'wrong-secret',
        code_verifier: verifier
      })
    })
    expect(badSecret.status).toBe(401)

    // Matching client_secret succeeds and issues a token usable on /mcp
    const okTok = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: reg.client_id,
        client_secret: reg.client_secret!,
        code_verifier: verifier
      })
    })
    expect(okTok.status).toBe(200)
    const minted = (await okTok.json()) as {
      access_token: string
      expires_in?: number
      refresh_token?: string
    }
    expect(minted.expires_in).toBe(3600)
    expect(minted.refresh_token).toMatch(/^opdr_/)

    // Refresh token grant: wrong client_secret -> 401
    const badRefreshSecret = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: minted.refresh_token!,
        client_id: reg.client_id,
        client_secret: 'wrong-secret'
      })
    })
    expect(badRefreshSecret.status).toBe(401)

    // Refresh token grant: wrong refresh_token -> 400
    const badRefreshTok = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: 'opdr_not_a_real_refresh_token',
        client_id: reg.client_id,
        client_secret: reg.client_secret!
      })
    })
    expect(badRefreshTok.status).toBe(400)

    // Refresh token grant: valid credentials -> 200 with fresh access_token usable on /mcp
    const okRefresh = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: minted.refresh_token!,
        client_id: reg.client_id,
        client_secret: reg.client_secret!
      })
    })
    expect(okRefresh.status).toBe(200)
    const refreshed = (await okRefresh.json()) as { access_token: string; expires_in?: number }
    expect(refreshed.access_token).toMatch(/^opd_/)
    expect(refreshed.access_token).not.toBe(minted.access_token)
    expect(refreshed.expires_in).toBe(3600)

    const ctxRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${refreshed.access_token}`,
        'content-type': 'application/json',
        accept: 'application/json'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'workspace_context', arguments: {} }
      })
    })
    expect(ctxRes.status).toBe(200)
    const ctxJson = (await ctxRes.json()) as { result: { content: Array<{ text: string }> } }
    expect(JSON.parse(ctxJson.result.content[0]!.text).principal.id).toBe(agent.id)
  })
})
