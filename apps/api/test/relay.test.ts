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

describe('Thin-layer OpenDKG Cloud Relay API routes & /api/health', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('defaults to cloud-relay mode, exposes /api/health, syncs ruleset, and never probes 127.0.0.1:9200', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opendkg-api-relay-'))
    const db = openSqliteDatabase(':memory:')
    await migrate(db)
    const store = createNodeStore(db)
    const identity = createIdentityStore(db)
    const ws = await identity.createWorkspace({ slug: 'relay-ws', name: 'Relay WS' })
    const human = await identity.createPrincipal({ kind: 'human', displayName: 'Ada' })
    const agent = await identity.createPrincipal({
      kind: 'agent',
      displayName: 'Bot',
      ownerPrincipalId: human.id
    })
    await identity.createMembership({ workspaceId: ws.id, principalId: human.id, role: 'admin' })
    await identity.createMembership({ workspaceId: ws.id, principalId: agent.id, role: 'member' })

    const humanToken = generateToken()
    const agentToken = generateToken()
    await identity.createToken({ principalId: human.id, tokenHash: hashToken(humanToken), label: 'h' })
    await identity.createToken({ principalId: agent.id, tokenHash: hashToken(agentToken), label: 'a' })

    const outboundUrls: string[] = []
    const relayFetch: typeof fetch = async (input) => {
      const url = String(input)
      outboundUrls.push(url)
      if (url.endsWith('/v1/health')) {
        return new Response(
          JSON.stringify({
            ok: true,
            service: 'opendkg-relay',
            version: '1.1.0',
            findingsCount: 15,
            networkStats: { verifiedRules: 1024, downloadedTriples: 55000, graphAssets: 190 }
          }),
          { status: 200 }
        )
      }
      if (url.endsWith('/v1/blackbox/ruleset')) {
        return new Response(
          JSON.stringify({
            version: '2.0.0',
            verifiedRulesCount: 1024,
            indicators: [
              {
                indicator: 'bad-relay-domain.test',
                indicatorType: 'domain',
                category: 'phishing',
                severity: 'high',
                summary: 'Blocked domain'
              }
            ]
          }),
          { status: 200 }
        )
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
      relayDataDir: tmpDir,
      relayFetch
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('expected TCP address')
    const base = `http://127.0.0.1:${addr.port}`
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await store.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    // 1. /api/health works for DKG Sidekick compatibility
    const healthRes = await fetch(`${base}/api/health`)
    expect(healthRes.status).toBe(200)
    expect(await healthRes.json()).toEqual({ status: 'ok', version: '1.0.0' })

    // 2. Default mode is cloud-relay -> probes relay.opendkg.org/v1/health (never 127.0.0.1:9200)
    const statusRes = await fetch(`${base}/api/v1/relay/status`, {
      headers: { authorization: `Bearer ${humanToken}` }
    })
    expect(statusRes.status).toBe(200)
    const status = (await statusRes.json()) as {
      dkgTransportMode: string
      dkgRelayUrl: string
      relay: { ok: boolean; verifiedRules?: number; downloadedTriples?: number; graphAssets?: number }
    }
    expect(status.dkgTransportMode).toBe('cloud-relay')
    expect(status.dkgRelayUrl).toBe('https://relay.opendkg.org')
    expect(status.relay.ok).toBe(true)
    expect(status.relay.verifiedRules).toBe(1024)
    expect(outboundUrls.every((u) => !u.includes('127.0.0.1:9200'))).toBe(true)

    // 3. Ruleset sync caches verified rules locally
    const syncRes = await fetch(`${base}/api/v1/relay/sync-ruleset`, {
      method: 'POST',
      headers: { authorization: `Bearer ${humanToken}`, 'content-type': 'application/json' },
      body: '{}'
    })
    expect(syncRes.status).toBe(200)
    const syncBody = (await syncRes.json()) as { ok: boolean; rulesCount: number }
    expect(syncBody.ok).toBe(true)
    expect(syncBody.rulesCount).toBe(1024)
    expect(fs.existsSync(path.join(tmpDir, 'blackbox-ruleset-cache.json'))).toBe(true)

    // 4. Non-human agent cannot change transport settings
    const agentPatch = await fetch(`${base}/api/v1/relay/settings`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${agentToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ dkgTransportMode: 'local-node' })
    })
    expect(agentPatch.status).toBe(403)

    // 5. Insecure http:// remote relay URL rejected with 400
    const badUrl = await fetch(`${base}/api/v1/relay/settings`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${humanToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ dkgRelayUrl: 'http://evil.example.com' })
    })
    expect(badUrl.status).toBe(400)

    // 6. Human switches to byo-remote cleanly and persists
    const patchRes = await fetch(`${base}/api/v1/relay/settings`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${humanToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ dkgTransportMode: 'byo-remote', remoteDkgUrl: 'https://dkg.team.example' })
    })
    expect(patchRes.status).toBe(200)
    const patched = (await patchRes.json()) as { dkgTransportMode: string; remoteDkgUrl: string }
    expect(patched.dkgTransportMode).toBe('byo-remote')
    expect(patched.remoteDkgUrl).toBe('https://dkg.team.example')
  })
})
