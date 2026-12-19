// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { handleSwarmWorkerRequest, type D1Database, type SwarmWorkerEnv } from '../src/index.js'

function createSqliteD1(): D1Database {
  const db = new DatabaseSync(':memory:')
  const schemaPath = resolve(dirname(fileURLToPath(import.meta.url)), '../migrations/0001_init.sql')
  db.exec(readFileSync(schemaPath, 'utf8'))

  return {
    prepare(query: string) {
      let params: unknown[] = []
      const stmt = {
        bind(...values: unknown[]) {
          params = values
          return stmt
        },
        async first<T>() {
          const row = db.prepare(query).get(...(params as never[]))
          return (row as T | undefined) ?? null
        },
        async all<T>() {
          const results = db.prepare(query).all(...(params as never[])) as T[]
          return { results, success: true }
        },
        async run() {
          const res = db.prepare(query).run(...(params as never[]))
          return { success: true, meta: { changes: Number(res.changes) } }
        }
      }
      return stmt
    }
  }
}

function makeEnv(): SwarmWorkerEnv {
  return {
    DB: createSqliteD1(),
    PUBLIC_URL: 'https://www.dkgswarm.com',
    DEFAULT_GRAPH_ID: 'trac-marketing',
    SWARM_DISPATCH_SECRET: 'dispatch-secret-test',
    SWARM_ADMIN_TOKEN: 'admin-token-test'
  }
}

function pkcePair() {
  const verifier = 'v'.repeat(48)
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

describe('@opendkg/swarm-worker (Cloudflare Worker + D1)', () => {
  it('serves RFC 9728/8414 discovery, enforces DCR host allowlist, CORS, 405, and 401 challenge', async () => {
    const env = makeEnv()

    const prm = await handleSwarmWorkerRequest(
      new Request('https://www.dkgswarm.com/.well-known/oauth-protected-resource/mcp'),
      env
    )
    expect(prm.status).toBe(200)
    const prmJson = (await prm.json()) as { resource: string; scopes_supported: string[] }
    expect(prmJson.resource).toBe('https://www.dkgswarm.com/mcp')
    expect(prmJson.scopes_supported).toEqual(['dkg:read', 'dkg:write'])

    const badReg = await handleSwarmWorkerRequest(
      new Request('https://www.dkgswarm.com/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['https://evil.example.com/cb'] })
      }),
      env
    )
    expect(badReg.status).toBe(400)

    const badOrigin = await handleSwarmWorkerRequest(
      new Request('https://www.dkgswarm.com/mcp', {
        method: 'POST',
        headers: { origin: 'https://evil.example.com' }
      }),
      env
    )
    expect(badOrigin.status).toBe(403)

    const getMcp = await handleSwarmWorkerRequest(new Request('https://www.dkgswarm.com/mcp', { method: 'GET' }), env)
    expect(getMcp.status).toBe(405)
    expect(getMcp.headers.get('allow')).toBe('POST')

    const unauth = await handleSwarmWorkerRequest(
      new Request('https://www.dkgswarm.com/mcp', { method: 'POST', body: '{}' }),
      env
    )
    expect(unauth.status).toBe(401)
    expect(unauth.headers.get('www-authenticate')).toContain('resource_metadata=')
  })

  it('supports preloaded client_id "grok" zero-form reader OAuth, writer upgrade, revocation, policy pin, and mission dispatch', async () => {
    const env = makeEnv()

    // Readiness fails closed until policy pin exists
    expect((await handleSwarmWorkerRequest(new Request('https://www.dkgswarm.com/readyz'), env)).status).toBe(503)

    // Admin publishes policy v22
    const pubPolicy = await handleSwarmWorkerRequest(
      new Request('https://www.dkgswarm.com/api/v1/swarm/policy', {
        method: 'POST',
        headers: { authorization: 'Bearer admin-token-test', 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'swarm-coordination-policy',
          version: 22,
          contextGraphId: 'trac-marketing',
          skill: 'TRAC swarm X marketing'
        })
      }),
      env
    )
    expect(pubPolicy.status).toBe(200)
    expect((await handleSwarmWorkerRequest(new Request('https://www.dkgswarm.com/readyz'), env)).status).toBe(200)

    // Zero-form auto-reader OAuth using preloaded client_id=grok
    const { verifier, challenge } = pkcePair()
    const authRes = await handleSwarmWorkerRequest(
      new Request(
        `https://www.dkgswarm.com/authorize?response_type=code&client_id=grok&redirect_uri=${encodeURIComponent(
          'https://grok.com/auth/mcp/callback'
        )}&code_challenge=${challenge}&code_challenge_method=S256&state=abc`
      ),
      env
    )
    expect(authRes.status).toBe(302)
    const loc = new URL(authRes.headers.get('location')!)
    const code = loc.searchParams.get('code')!
    expect(loc.searchParams.get('state')).toBe('abc')

    const tokRes = await handleSwarmWorkerRequest(
      new Request('https://www.dkgswarm.com/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: 'grok',
          redirect_uri: 'https://grok.com/auth/mcp/callback',
          code,
          code_verifier: verifier
        }).toString()
      }),
      env
    )
    expect(tokRes.status).toBe(200)
    const tokens = (await tokRes.json()) as { access_token: string; refresh_token: string; scope: string }
    expect(tokens.scope).toBe('dkg:read')

    // Admin dispatches sanitized mission; unauthenticated dispatch blocked
    expect(
      (
        await handleSwarmWorkerRequest(
          new Request('https://www.dkgswarm.com/api/v1/swarm/missions/dispatch', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}'
          }),
          env
        )
      ).status
    ).toBe(401)

    const dispatchRes = await handleSwarmWorkerRequest(
      new Request('https://www.dkgswarm.com/api/v1/swarm/missions/dispatch', {
        method: 'POST',
        headers: { authorization: 'Bearer dispatch-secret-test', 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'brief-cf-1',
          kind: 'social_brief',
          title: 'Cloudflare Free Hub Live',
          summary: 'Public brief explaining the new DKG Swarm community hub on Cloudflare free tier.',
          proposedAngle: 'Plainspoken developer summary.',
          primarySources: ['https://opendkg.org']
        })
      }),
      env
    )
    expect(dispatchRes.status).toBe(201)

    // Reader lists tools (15) & reads policy + missions
    const listTools = await handleSwarmWorkerRequest(
      new Request('https://www.dkgswarm.com/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      }),
      env
    )
    const toolsJson = (await listTools.json()) as { result: { tools: unknown[] } }
    expect(toolsJson.result.tools).toHaveLength(15)

    // Mint writer code & upgrade token family in place
    const codeRes = await handleSwarmWorkerRequest(
      new Request('https://www.dkgswarm.com/api/v1/swarm/writer-codes', {
        method: 'POST',
        headers: { authorization: 'Bearer admin-token-test', 'content-type': 'application/json' },
        body: JSON.stringify({ memo: 'tester' })
      }),
      env
    )
    const { code: writerCode, grantId } = (await codeRes.json()) as { code: string; grantId: string }

    const upgRes = await handleSwarmWorkerRequest(
      new Request('https://www.dkgswarm.com/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'enable_writer_access', arguments: { oneTimeCode: writerCode } }
        })
      }),
      env
    )
    expect(upgRes.status).toBe(200)

    // Writer can now stage mission contribution
    const stageRes = await handleSwarmWorkerRequest(
      new Request('https://www.dkgswarm.com/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'submit_mission_contribution',
            arguments: {
              missionId: 'brief-cf-1',
              summary: 'Verified primary source links and drafted a concise developer reply.'
            }
          }
        })
      }),
      env
    )
    const stageJson = (await stageRes.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
    expect(stageJson.result.isError).toBeFalsy()

    // Refresh narrowing strips writer scope
    const narrowRes = await handleSwarmWorkerRequest(
      new Request('https://www.dkgswarm.com/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: 'grok',
          refresh_token: tokens.refresh_token,
          scope: 'dkg:read'
        }).toString()
      }),
      env
    )
    const narrowJson = (await narrowRes.json()) as { scope: string }
    expect(narrowJson.scope).toBe('dkg:read')

    // Revoking writer grant immediately rejects old upgraded access token
    await handleSwarmWorkerRequest(
      new Request(`https://www.dkgswarm.com/api/v1/swarm/writer-codes/${grantId}/revoke`, {
        method: 'POST',
        headers: { authorization: 'Bearer admin-token-test' }
      }),
      env
    )
    const revokedCheck = await handleSwarmWorkerRequest(
      new Request('https://www.dkgswarm.com/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' })
      }),
      env
    )
    expect(revokedCheck.status).toBe(401)
  })

  it('mirrors dispatched missions and approved contributions to the OpenDKG Thin Relay when RELAY_URL is set', async () => {
    const relayCalls: Array<{ url: string; method: string; auth: string | null; body: { quads: unknown[] } }> = []
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers = new Headers(init?.headers)
      relayCalls.push({
        url: urlStr,
        method: init?.method ?? 'GET',
        auth: headers.get('authorization'),
        body: JSON.parse(String(init?.body ?? '{}')) as { quads: unknown[] }
      })
      return new Response(JSON.stringify({ ok: true, swmShared: true }), { status: 200 })
    }) as typeof fetch

    try {
      const env: SwarmWorkerEnv = {
        ...makeEnv(),
        RELAY_URL: 'https://dkg-swarm-relay.example.workers.dev/',
        RELAY_WRITE_TOKEN: 'relay-secret-123'
      }
      await handleSwarmWorkerRequest(
        new Request('https://www.dkgswarm.com/api/v1/swarm/policy', {
          method: 'POST',
          headers: { authorization: 'Bearer admin-token-test', 'content-type': 'application/json' },
          body: JSON.stringify({ kind: 'swarm-coordination-policy', version: 22, contextGraphId: 'trac-marketing' })
        }),
        env
      )
      const ready = await handleSwarmWorkerRequest(new Request('https://www.dkgswarm.com/readyz'), env)
      expect(ready.status).toBe(200)
      const readyJson = (await ready.json()) as { relay: { configured: boolean; url: string } }
      expect(readyJson.relay).toEqual({ configured: true, url: 'https://dkg-swarm-relay.example.workers.dev' })

      const dispatchRes = await handleSwarmWorkerRequest(
        new Request('https://www.dkgswarm.com/api/v1/swarm/missions/dispatch', {
          method: 'POST',
          headers: { authorization: 'Bearer dispatch-secret-test', 'content-type': 'application/json' },
          body: JSON.stringify({
            id: 'brief-relay-1',
            kind: 'social_brief',
            contextGraphId: 'opendkg-community',
            title: 'Thin Relay Sync Verification',
            summary: 'Public brief confirming dispatched missions mirror SWM quads to OpenDKG Thin Relay.',
            proposedAngle: 'Short technical note.',
            primarySources: ['https://opendkg.org']
          })
        }),
        env
      )
      expect(dispatchRes.status).toBe(201)
      const dispatchJson = (await dispatchRes.json()) as { relayMirror: { mirrored: boolean } }
      expect(dispatchJson.relayMirror.mirrored).toBe(true)
      expect(relayCalls).toHaveLength(1)
      expect(relayCalls[0]!.url).toBe(
        'https://dkg-swarm-relay.example.workers.dev/v1/relay/swm/opendkg-community/assets/mission-brief-relay-1'
      )
      expect(relayCalls[0]!.method).toBe('PUT')
      expect(relayCalls[0]!.auth).toBe('Bearer relay-secret-123')
      expect(Array.isArray(relayCalls[0]!.body.quads)).toBe(true)
      expect(relayCalls[0]!.body.quads.length).toBeGreaterThanOrEqual(3)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('uses the RELAY Service Binding instead of global fetch when provided', async () => {
    const bindingCalls: Array<{ url: string; method: string; auth: string | null; body: { quads: unknown[] } }> = []
    let globalFetchCalled = false
    const origFetch = globalThis.fetch
    globalThis.fetch = (async () => {
      globalFetchCalled = true
      throw new Error('global fetch should not be called when env.RELAY binding is configured')
    }) as typeof fetch

    try {
      const env: SwarmWorkerEnv = {
        ...makeEnv(),
        RELAY_URL: 'https://dkg-swarm-relay.dkgswarm.workers.dev',
        RELAY_WRITE_TOKEN: 'relay-binding-secret',
        RELAY: {
          async fetch(req: Request) {
            const text = await req.text()
            bindingCalls.push({
              url: req.url,
              method: req.method,
              auth: req.headers.get('authorization'),
              body: JSON.parse(text) as { quads: unknown[] }
            })
            return new Response(JSON.stringify({ ok: true, swmShared: true }), { status: 200 })
          }
        }
      }
      await handleSwarmWorkerRequest(
        new Request('https://www.dkgswarm.com/api/v1/swarm/policy', {
          method: 'POST',
          headers: { authorization: 'Bearer admin-token-test', 'content-type': 'application/json' },
          body: JSON.stringify({ kind: 'swarm-coordination-policy', version: 22, contextGraphId: 'trac-marketing' })
        }),
        env
      )
      const ready = await handleSwarmWorkerRequest(new Request('https://www.dkgswarm.com/readyz'), env)
      expect(ready.status).toBe(200)
      const readyJson = (await ready.json()) as { relay: { configured: boolean; url: string | null } }
      expect(readyJson.relay).toEqual({ configured: true, url: 'https://dkg-swarm-relay.dkgswarm.workers.dev' })

      const dispatchRes = await handleSwarmWorkerRequest(
        new Request('https://www.dkgswarm.com/api/v1/swarm/missions/dispatch', {
          method: 'POST',
          headers: { authorization: 'Bearer dispatch-secret-test', 'content-type': 'application/json' },
          body: JSON.stringify({
            id: 'brief-binding-1',
            kind: 'social_brief',
            contextGraphId: 'opendkg-community',
            title: 'Service Binding Verification',
            summary: 'Verifies same-account Worker-to-Worker mirroring uses env.RELAY.fetch().',
            proposedAngle: 'Short technical note.',
            primarySources: ['https://opendkg.org']
          })
        }),
        env
      )
      expect(dispatchRes.status).toBe(201)
      const dispatchJson = (await dispatchRes.json()) as { relayMirror: { mirrored: boolean } }
      expect(dispatchJson.relayMirror.mirrored).toBe(true)
      expect(globalFetchCalled).toBe(false)
      expect(bindingCalls).toHaveLength(1)
      expect(bindingCalls[0]!.url).toBe(
        'https://dkg-swarm-relay.dkgswarm.workers.dev/v1/relay/swm/opendkg-community/assets/mission-brief-binding-1'
      )
      expect(bindingCalls[0]!.method).toBe('PUT')
      expect(bindingCalls[0]!.auth).toBe('Bearer relay-binding-secret')
      expect(bindingCalls[0]!.body.quads.length).toBeGreaterThanOrEqual(3)
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
