import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, describe, expect, it } from 'vitest'
import { WJD_NS } from '../../src/adapters/dkg/quads.js'
import { runCli } from '../../src/cli/index.js'
import type { CliIo } from '../../src/cli/io.js'
import { loadConfig } from '../../src/config/index.js'
import { createBridgeServer } from '../../src/mcp/server.js'
import { startFakeDkg, type FakeDkgServer } from '../helpers/fake-dkg.js'
import { startFakeWikijs, type FakeServer } from '../helpers/fake-wikijs.js'

const siteId = '0f8fad5b-d9cb-469f-a165-70867728950e'
const leaderWikiToken = 'leader-wikijs-pat-token-1234567890'
const teammateWikiToken = 'teammate-wikijs-pat-token-1234567890'
const leaderDkgToken = 'leader-dkg-secret-token'
const teammateDkgToken = 'teammate-dkg-secret-token'

const directories: string[] = []
const servers: Array<{ close(): Promise<void> }> = []
const clients: Client[] = []
const savedEnv: Record<string, string | undefined> = {}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wikijs-dkg-collab-e2e-'))
  directories.push(dir)
  return dir
}

function captureCli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout: string[] = []
  const stderr: string[] = []
  const io: CliIo = {
    out: (line) => stdout.push(line),
    err: (line) => stderr.push(line)
  }
  return runCli(argv, io).then((code) => ({
    code,
    out: stdout.join('\n'),
    err: stderr.join('\n')
  }))
}

function setEnv(values: Record<string, string>): void {
  for (const [k, v] of Object.entries(values)) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k]
    process.env[k] = v
  }
}

afterEach(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
    delete savedEnv[k]
  }
  for (const client of clients.splice(0)) await client.close()
  for (const server of servers.splice(0)) await server.close()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Collaborative DKG Workspace end-to-end flow', () => {
  it('runs setup -> WM draft -> human promote -> SWM handoff/board -> expiry survival -> teammate join & MCP rehydrate', async () => {
    const leaderDir = tempDir()
    const teammateDir = tempDir()
    const leaderConfigPath = join(leaderDir, 'wikijs-dkg.config.json')
    const teammateConfigPath = join(teammateDir, 'wikijs-dkg.config.json')

    const wiki: FakeServer = await startFakeWikijs({
      siteId,
      permissions: ['pages:read', 'pages', 'approvals'],
      pages: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          path: 'working/governance/policy',
          locale: 'en',
          title: 'Governance Policy',
          description: 'Human-only doc outside /dkg',
          content: '# Governance\n\nDo not touch.\n',
          tags: [],
          publishState: 'published',
          updatedAt: '2026-11-23T09:00:00.000Z'
        },
        {
          id: '22222222-2222-4222-8222-222222222222',
          path: 'dkg/opendkg/axiom/plans/locked-plan',
          locale: 'en',
          title: 'Locked Plan',
          description: 'Edit-locked by human',
          content: '# Locked Plan\n\nHuman locked content.\n',
          tags: [],
          publishState: 'published',
          isEditLocked: true,
          updatedAt: '2026-11-23T09:05:00.000Z'
        },
        {
          id: '33333333-3333-4333-8333-333333333333',
          path: 'dkg/opendkg/axiom/plans/secret-plan',
          locale: 'en',
          title: 'Secret Password Plan',
          description: 'Password-locked page without content',
          content: '',
          tags: [],
          publishState: 'published',
          isLocked: true,
          updatedAt: '2026-11-23T09:06:00.000Z'
        }
      ]
    })
    servers.push(wiki)

    const leaderDkg: FakeDkgServer = await startFakeDkg({
      graphs: [{ id: 'docs', name: 'Docs', subscribed: true, callerInvolved: true }],
      participants: { docs: ['0xAbCdEf0123456789aBcDeF0123456789AbCdEf01'] }
    })
    servers.push(leaderDkg)

    const teammateAddress = '0x1234567890abcdef1234567890abcdef12345678'
    const teammateDkg: FakeDkgServer = await startFakeDkg({
      agentAddress: teammateAddress,
      graphs: [{ id: 'opendkg', name: 'OpenDKG Team', subscribed: true, callerInvolved: true }],
      participants: { opendkg: [teammateAddress] }
    })
    servers.push(teammateDkg)

    // 1. Team leader runs `wikijs-dkg setup`
    setEnv({
      WIKIJS_TOKEN: leaderWikiToken,
      DKG_TOKEN: leaderDkgToken
    })
    const setup = await captureCli([
      'setup',
      '--config',
      leaderConfigPath,
      '--data-dir',
      join(leaderDir, 'data'),
      '--wikijs-url',
      wiki.url,
      '--token-env',
      'WIKIJS_TOKEN',
      '--dkg-url',
      leaderDkg.url,
      '--dkg-token-env',
      'DKG_TOKEN',
      '--context-graph',
      'opendkg',
      '--create-context-graph',
      'OpenDKG Team',
      '--subgraph',
      'axiom',
      '--subgraph',
      'sessions',
      '--live',
      '--json'
    ])
    expect(setup.code, setup.err).toBe(0)
    const setupJson = JSON.parse(setup.out) as {
      created: boolean
      mode: string
      inboundMode: string
      mountRoot: string
      createdSubgraphs: string[]
      agentPrompt: string
      invite: { siteId: string; curatorPeerId?: string }
    }
    expect(setupJson.created).toBe(true)
    expect(setupJson.mode).toBe('collaborative')
    expect(setupJson.inboundMode).toBe('dkg-mount')
    expect(setupJson.mountRoot).toBe('/dkg/opendkg')
    expect(setupJson.createdSubgraphs).toEqual(['axiom', 'sessions'])
    expect(setupJson.invite.siteId).toBe(siteId)
    expect(setupJson.agentPrompt).toContain('https://github.com/OpenDKG/wikijs-dkg.git')
    expect(setupJson.agentPrompt).toContain('wikijs-dkg join')
    expect(setupJson.agentPrompt).not.toContain(leaderWikiToken)
    expect(setupJson.agentPrompt).not.toContain(leaderDkgToken)

    const inviteRes = await captureCli(['invite', '--config', leaderConfigPath, '--json'])
    expect(inviteRes.code, inviteRes.err).toBe(0)
    const inviteJson = JSON.parse(inviteRes.out) as {
      invite: { siteId: string; contextGraphId: string }
      agentPrompt: string
    }
    expect(inviteJson.invite.siteId).toBe(siteId)
    expect(inviteJson.invite.contextGraphId).toBe('opendkg')
    expect(inviteJson.agentPrompt).toContain('wikijs-dkg join')
    expect(inviteJson.agentPrompt).not.toContain(leaderWikiToken)
    expect(inviteJson.agentPrompt).not.toContain(leaderDkgToken)

    const persistedLeaderCfg = readFileSync(leaderConfigPath, 'utf8')
    expect(persistedLeaderCfg).not.toContain(leaderWikiToken)
    expect(persistedLeaderCfg).not.toContain(leaderDkgToken)

    // 2. Agent writes a WM draft plan into leaderDkg (private draft)
    leaderDkg.state.kas.set('plan-alpha', {
      name: 'plan-alpha',
      contextGraphId: 'opendkg',
      subGraphName: 'axiom',
      state: 'created',
      quads: [
        {
          subject: 'urn:wjd:doc:opendkg:axiom:plan-alpha',
          predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
          object: `${WJD_NS}DevPlan`
        },
        {
          subject: 'urn:wjd:doc:opendkg:axiom:plan-alpha',
          predicate: 'http://www.w3.org/2000/01/rdf-schema#label',
          object: '"Plan Alpha"'
        },
        {
          subject: 'urn:wjd:doc:opendkg:axiom:plan-alpha',
          predicate: 'http://schema.org/description',
          object: '"Initial agent draft"'
        }
      ]
    })

    const sync1 = await captureCli(['sync', '--config', leaderConfigPath, '--json'])
    expect(sync1.code, sync1.err).toBe(0)
    const sync1Json = JSON.parse(sync1.out) as {
      workspaces: Array<{ collaborative: { projectedToWiki: number } }>
    }
    expect(sync1Json.workspaces[0]!.collaborative.projectedToWiki).toBe(1)

    const draftPage = wiki.pages.find((p) => p.path === 'dkg/opendkg/axiom/drafts/plan-alpha')
    expect(draftPage).toBeDefined()
    expect(draftPage!.publishState).toBe('draft')
    expect(draftPage!.content).toContain('Initial agent draft')

    // 3. Human edits the draft in Wiki.js and moves+publishes it under plans/
    draftPage!.path = 'dkg/opendkg/axiom/plans/plan-alpha'
    draftPage!.publishState = 'published'
    draftPage!.content = '# Plan Alpha\n\n- **Status:** active\n\nHuman approved scope and milestones.\n'
    draftPage!.updatedAt = '2026-11-23T10:00:00.000Z'

    const sync2 = await captureCli(['sync', '--config', leaderConfigPath, '--json'])
    expect(sync2.code, sync2.err).toBe(0)
    const sync2Json = JSON.parse(sync2.out) as {
      workspaces: Array<{ collaborative: { promoted: number } }>
    }
    expect(sync2Json.workspaces[0]!.collaborative.promoted).toBe(1)
    expect(leaderDkg.state.kas.get('plan-alpha')?.state).toBe('swm-shared')

    // 4. Agent adds SWM handoff, completed plan, orchestration task, and update to locked-plan
    leaderDkg.state.kas.set('ag-session-2026-11-23-e2e', {
      name: 'ag-session-2026-11-23-e2e',
      contextGraphId: 'opendkg',
      subGraphName: 'sessions',
      state: 'swm-shared',
      quads: [
        {
          subject: 'urn:dkg:coding:session:2026-11-23-e2e',
          predicate: 'rdf:type',
          object: 'urn:dkg:coding:SessionHandoff'
        },
        {
          subject: 'urn:dkg:coding:session:2026-11-23-e2e',
          predicate: 'rdfs:label',
          object: '"E2E Handoff"'
        },
        {
          subject: 'urn:dkg:coding:session:2026-11-23-e2e',
          predicate: 'urn:dkg:coding:goal',
          object: '"Verify multi-dev workflow"'
        }
      ]
    })
    leaderDkg.state.kas.set('old-plan', {
      name: 'old-plan',
      contextGraphId: 'opendkg',
      subGraphName: 'axiom',
      state: 'swm-shared',
      quads: [
        {
          subject: 'urn:wjd:doc:opendkg:axiom:old-plan',
          predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
          object: `${WJD_NS}DevPlan`
        },
        {
          subject: 'urn:wjd:doc:opendkg:axiom:old-plan',
          predicate: 'http://www.w3.org/2000/01/rdf-schema#label',
          object: '"Old Completed Plan"'
        },
        {
          subject: 'urn:wjd:doc:opendkg:axiom:old-plan',
          predicate: `${WJD_NS}status`,
          object: '"completed"'
        }
      ]
    })
    leaderDkg.state.kas.set('task-r1', {
      name: 'task-r1',
      contextGraphId: 'opendkg',
      subGraphName: 'axiom',
      state: 'swm-shared',
      quads: [
        {
          subject: 'https://openchamber.local/task/w1/r1',
          predicate: 'rdf:type',
          object: 'https://openchamber.local/ns/code-queue#Task'
        },
        {
          subject: 'https://openchamber.local/task/w1/r1',
          predicate: 'https://openchamber.local/ns/code-queue#status',
          object: '"needs-review"'
        },
        {
          subject: 'https://openchamber.local/task/w1/r1',
          predicate: 'https://openchamber.local/ns/code-queue#worker',
          object: '"build-1"'
        },
        {
          subject: 'https://openchamber.local/task/w1/r1',
          predicate: 'rdfs:label',
          object: '"Wire connector"'
        }
      ]
    })
    leaderDkg.state.kas.set('locked-plan', {
      name: 'locked-plan',
      contextGraphId: 'opendkg',
      subGraphName: 'axiom',
      state: 'swm-shared',
      quads: [
        {
          subject: 'urn:wjd:doc:opendkg:axiom:locked-plan',
          predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
          object: `${WJD_NS}DevPlan`
        },
        {
          subject: 'urn:wjd:doc:opendkg:axiom:locked-plan',
          predicate: 'http://www.w3.org/2000/01/rdf-schema#label',
          object: '"Locked Plan Update"'
        }
      ]
    })

    const sync3 = await captureCli(['sync', '--config', leaderConfigPath, '--json'])
    expect(sync3.code, sync3.err).toBe(0)
    const sync3Json = JSON.parse(sync3.out) as {
      workspaces: Array<{
        collaborative: { projectedToWiki: number; boardsUpdated: number; locked: string[] }
      }>
    }
    expect(sync3Json.workspaces[0]!.collaborative.boardsUpdated).toBe(1)
    expect(sync3Json.workspaces[0]!.collaborative.locked).toContain('/dkg/opendkg/axiom/plans/locked-plan')

    expect(wiki.pages.find((p) => p.path === 'dkg/opendkg/sessions/handoffs/ag-session-2026-11-23-e2e')).toBeDefined()
    expect(wiki.pages.find((p) => p.path === 'dkg/opendkg/axiom/plans/old-plan')).toBeDefined()
    const boardPage = wiki.pages.find((p) => p.path === 'dkg/opendkg/axiom/orchestration/_board')
    expect(boardPage?.content).toContain('Read-only DKG Orchestration Board')
    expect(boardPage?.content).toContain('Wire connector')
    expect(wiki.pages.find((p) => p.path === 'dkg/opendkg/_index')?.content).toContain('| `axiom` |')

    // Editing orchestration board in Wiki.js never writes back to DKG
    const kasBeforeBoardEdit = leaderDkg.state.kas.size
    boardPage!.content = '# Tampered Board\n'
    boardPage!.updatedAt = '2026-11-23T10:05:00.000Z'

    // 5. Simulate SWM TTL expiry for both plan-alpha (active) and old-plan (completed)
    leaderDkg.state.kas.delete('plan-alpha')
    leaderDkg.state.kas.delete('old-plan')

    const sync4 = await captureCli(['sync', '--config', leaderConfigPath, '--json'])
    expect(sync4.code, sync4.err).toBe(0)
    const sync4Json = JSON.parse(sync4.out) as {
      workspaces: Array<{ collaborative: { rehydrated: number; archived: number } }>
    }
    expect(sync4Json.workspaces[0]!.collaborative.rehydrated).toBe(1)
    expect(sync4Json.workspaces[0]!.collaborative.archived).toBe(1)
    expect(leaderDkg.state.kas.size).toBe(kasBeforeBoardEdit - 1)
    expect(leaderDkg.state.kas.get('plan-alpha')?.state).toBe('swm-shared')
    expect(leaderDkg.state.kas.get('old-plan')).toBeUndefined()

    const preservedOldPlan = wiki.pages.find((p) => p.path === 'dkg/opendkg/axiom/plans/old-plan')
    expect(preservedOldPlan).toBeDefined()
    expect(preservedOldPlan!.content).toContain('Archived in Wiki.js (SWM expired')

    // 6. Teammate joins with empty local DKG node and auto-rehydrates active docs + recent handoff
    setEnv({
      WIKIJS_TOKEN: teammateWikiToken,
      DKG_TOKEN: teammateDkgToken
    })
    const joinResult = await captureCli([
      'join',
      '--config',
      teammateConfigPath,
      '--data-dir',
      join(teammateDir, 'data'),
      '--wikijs-url',
      wiki.url,
      '--token-env',
      'WIKIJS_TOKEN',
      '--dkg-url',
      teammateDkg.url,
      '--dkg-token-env',
      'DKG_TOKEN',
      '--context-graph',
      'opendkg',
      '--graph-slug',
      'opendkg',
      '--live',
      '--json'
    ])
    expect(joinResult.code, joinResult.err).toBe(0)
    const joinJson = JSON.parse(joinResult.out) as {
      joined: boolean
      member: boolean
      rehydrated: string[]
      mcpConfig: { mcpServers: Record<string, unknown> }
    }
    expect(joinJson.joined).toBe(true)
    expect(joinJson.member).toBe(true)
    expect(joinJson.rehydrated).toContain('/dkg/opendkg/axiom/plans/plan-alpha')
    expect(joinJson.rehydrated).toContain('/dkg/opendkg/sessions/handoffs/ag-session-2026-11-23-e2e')
    expect(joinJson.rehydrated).not.toContain('/dkg/opendkg/axiom/plans/old-plan')
    expect(joinJson.mcpConfig.mcpServers['wikijs-dkg']).toBeDefined()
    expect(joinJson.mcpConfig.mcpServers['wikijs-native']).toBeDefined()

    expect(teammateDkg.state.kas.get('plan-alpha')?.state).toBe('swm-shared')
    expect(teammateDkg.state.kas.get('ag-session-2026-11-23-e2e')?.state).toBe('swm-shared')
    expect(teammateDkg.state.kas.get('old-plan')).toBeUndefined()

    // MCP wiki_rehydrate_to_swm works in collaborative mode and supports all=true
    const mcpServer = createBridgeServer(loadConfig({ configPath: teammateConfigPath }))
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await mcpServer.connect(serverTransport)
    const mcpClient = new Client({ name: 'collab-e2e', version: '1.0.0' })
    await mcpClient.connect(clientTransport)
    clients.push(mcpClient)
    servers.push(mcpServer)

    const tools = await mcpClient.listTools()
    expect(tools.tools.map((t) => t.name)).toContain('wiki_rehydrate_to_swm')

    const rehydrateCall = await mcpClient.callTool({
      name: 'wiki_rehydrate_to_swm',
      arguments: { all: true }
    })
    const payloadText = (rehydrateCall.content as Array<{ type: string; text?: string }>)[0]?.text ?? '{}'
    const payload = JSON.parse(payloadText) as {
      untrusted: boolean
      rehydrated: string[]
      delivery: string
    }
    expect(payload.untrusted).toBe(true)
    expect(payload.delivery).toBe('local-shared-only')
    expect(payload.rehydrated).toContain('/dkg/opendkg/axiom/plans/old-plan')
    expect(teammateDkg.state.kas.get('old-plan')?.state).toBe('swm-shared')

    // 7. Governance doc outside /dkg, password-locked page, and edit-locked page remained untouched
    const govPage = wiki.pages.find((p) => p.path === 'working/governance/policy')
    expect(govPage?.content).toBe('# Governance\n\nDo not touch.\n')
    const lockedPage = wiki.pages.find((p) => p.path === 'dkg/opendkg/axiom/plans/locked-plan')
    expect(lockedPage?.content).toBe('# Locked Plan\n\nHuman locked content.\n')
    // Password-locked page was never exported into DKG with empty content
    expect(leaderDkg.state.kas.get('secret-plan')).toBeUndefined()

    // 8. Regression checks: published-in-drafts edit stays in SWM, and moving a page
    // outside /dkg/<graphSlug> drops stale tracking instead of PATCHing out-of-mount.
    leaderDkg.state.kas.set('in-place-draft', {
      name: 'in-place-draft',
      contextGraphId: 'opendkg',
      subGraphName: 'axiom',
      state: 'created',
      quads: [
        {
          subject: 'urn:wjd:doc:opendkg:axiom:in-place-draft',
          predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
          object: `${WJD_NS}DevPlan`
        },
        {
          subject: 'urn:wjd:doc:opendkg:axiom:in-place-draft',
          predicate: 'http://www.w3.org/2000/01/rdf-schema#label',
          object: '"In-Place Draft"'
        }
      ]
    })
    expect((await captureCli(['sync', '--config', leaderConfigPath, '--json'])).code).toBe(0)
    const inPlacePage = wiki.pages.find((p) => p.path === 'dkg/opendkg/axiom/drafts/in-place-draft')!
    expect(inPlacePage).toBeDefined()
    inPlacePage.publishState = 'published'
    inPlacePage.content = '# In-Place Draft\n\n- **Status:** active\n\nPublished in drafts.\n'
    expect((await captureCli(['sync', '--config', leaderConfigPath, '--json'])).code).toBe(0)
    expect(leaderDkg.state.kas.get('in-place-draft')?.state).toBe('swm-shared')

    // Subsequent edit while still published inside drafts/ stays in SWM (never regresses to WM)
    inPlacePage.content = '# In-Place Draft\n\n- **Status:** active\n\nSecond edit in drafts.\n'
    expect((await captureCli(['sync', '--config', leaderConfigPath, '--json'])).code).toBe(0)
    expect(leaderDkg.state.kas.get('in-place-draft')?.state).toBe('swm-shared')

    // Move page outside /dkg/<graphSlug>; updating the KA in DKG must NOT PATCH the moved page
    inPlacePage.path = 'working/moved-out-of-dkg'
    inPlacePage.content = '# Human Private Outside Mount\n'
    leaderDkg.state.kas.set('in-place-draft', {
      name: 'in-place-draft',
      contextGraphId: 'opendkg',
      subGraphName: 'axiom',
      state: 'swm-shared',
      quads: [
        {
          subject: 'urn:wjd:doc:opendkg:axiom:in-place-draft',
          predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
          object: `${WJD_NS}DevPlan`
        },
        {
          subject: 'urn:wjd:doc:opendkg:axiom:in-place-draft',
          predicate: 'http://www.w3.org/2000/01/rdf-schema#label',
          object: '"Updated in DKG"'
        }
      ]
    })
    expect((await captureCli(['sync', '--config', leaderConfigPath, '--json'])).code).toBe(0)
    expect(inPlacePage.content).toBe('# Human Private Outside Mount\n')
  })
})
