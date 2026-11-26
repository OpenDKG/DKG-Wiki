// SPDX-License-Identifier: GPL-3.0-or-later
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from '../api/client'
import { DkgGraphView } from './DkgGraphView'

function setupFetchMock() {
  const calls: { url: string; method: string; body?: unknown }[] = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined
    calls.push({ url, method, body })

    if (url.includes('/api/v1/analytics/workspace?')) {
      return Response.json({
        workspaceId: 'ws-1',
        windowDays: 30,
        generatedAt: '2026-11-25T14:00:00.000Z',
        summary: {
          totalNodes: 2,
          totalLinks: 1,
          totalEvents: 2,
          totalContributors: 2,
          humanCount: 1,
          agentCount: 1,
          systemCount: 0,
          verifiedNodes: 1,
          openTasks: 1,
          doneTasks: 0,
          blockedTasks: 0,
          chainValid: true,
          chainCheckedCount: 2
        },
        dailyActivity: [
          {
            date: '2026-11-25',
            total: 2,
            human: 1,
            agent: 1,
            system: 0,
            creates: 2,
            updates: 0,
            reverts: 0,
            links: 1,
            github: 0,
            dkg: 0
          }
        ],
        contributors: [
          {
            principalId: 'usr-1',
            displayName: 'Alice',
            kind: 'human',
            role: 'admin',
            totalEvents: 1,
            creates: 1,
            updates: 0,
            reverts: 0,
            githubEvents: 0,
            dkgEvents: 0,
            firstActiveAt: '2026-11-25T10:00:00.000Z',
            lastActiveAt: '2026-11-25T10:00:00.000Z',
            actions: [
              {
                seq: 1,
                id: 'evt-1',
                type: 'node.created',
                nodeId: 'node-1',
                nodeTitle: 'DKG Architecture',
                nodeType: 'page',
                createdAt: '2026-11-25T10:00:00.000Z'
              }
            ]
          },
          {
            principalId: 'agent-1',
            displayName: 'Eng Builder',
            kind: 'agent',
            role: 'member',
            totalEvents: 1,
            creates: 1,
            updates: 0,
            reverts: 0,
            githubEvents: 0,
            dkgEvents: 0,
            firstActiveAt: '2026-11-25T11:00:00.000Z',
            lastActiveAt: '2026-11-25T11:00:00.000Z',
            actions: [
              {
                seq: 2,
                id: 'evt-2',
                type: 'node.created',
                nodeId: 'node-2',
                nodeTitle: 'Build WASM verifier',
                nodeType: 'task',
                createdAt: '2026-11-25T11:00:00.000Z'
              }
            ]
          }
        ],
        byNodeType: [
          { type: 'page', count: 1, verified: 1 },
          { type: 'task', count: 1, verified: 0 }
        ],
        byEventType: [{ type: 'node.created', count: 2 }],
        memoryTiers: { localOnly: 1, wm: 0, swm: 0, archiveConfirmed: 1, failed: 0 },
        moduleBreakdown: [{ moduleId: 'mod-1', moduleName: 'Core', nodeCount: 2, eventCount: 2 }],
        graph: {
          nodes: [
            {
              id: 'actor:usr-1',
              rawId: 'usr-1',
              category: 'actor',
              kind: 'actor',
              actorKind: 'human',
              label: 'Alice',
              subtitle: 'human · admin',
              activityCount: 1,
              firstSeenAt: '2026-11-25T10:00:00.000Z',
              lastActiveAt: '2026-11-25T10:00:00.000Z'
            },
            {
              id: 'actor:agent-1',
              rawId: 'agent-1',
              category: 'actor',
              kind: 'actor',
              actorKind: 'agent',
              label: 'Eng Builder',
              subtitle: 'agent · member',
              activityCount: 1,
              firstSeenAt: '2026-11-25T11:00:00.000Z',
              lastActiveAt: '2026-11-25T11:00:00.000Z'
            },
            {
              id: 'node-1',
              rawId: 'node-1',
              category: 'entity',
              kind: 'page',
              label: 'DKG Architecture',
              subtitle: 'specs/dkg',
              status: 'published',
              version: 1,
              moduleId: 'mod-1',
              memoryTier: 'archive',
              dkgRef: 'ual://archive/node-1',
              activityCount: 1,
              firstSeenAt: '2026-11-25T10:00:00.000Z',
              lastActiveAt: '2026-11-25T10:00:00.000Z'
            },
            {
              id: 'node-2',
              rawId: 'node-2',
              category: 'entity',
              kind: 'task',
              label: 'Build WASM verifier',
              subtitle: 'task/1',
              status: 'in_progress',
              version: 1,
              moduleId: 'mod-1',
              memoryTier: 'local',
              dkgRef: null,
              activityCount: 1,
              firstSeenAt: '2026-11-25T11:00:00.000Z',
              lastActiveAt: '2026-11-25T11:00:00.000Z'
            }
          ],
          edges: [
            {
              id: 'e-1',
              source: 'actor:usr-1',
              target: 'node-1',
              relation: 'created',
              kind: 'activity',
              principalId: 'usr-1',
              seq: 1,
              timestamp: '2026-11-25T10:00:00.000Z'
            },
            {
              id: 'e-2',
              source: 'node-2',
              target: 'node-1',
              relation: 'implements',
              kind: 'knowledge',
              timestamp: '2026-11-25T11:05:00.000Z'
            }
          ],
          timeline: [
            {
              seq: 1,
              id: 'evt-1',
              type: 'node.created',
              principalId: 'usr-1',
              principalName: 'Alice',
              principalKind: 'human',
              nodeId: 'node-1',
              nodeTitle: 'DKG Architecture',
              nodeType: 'page',
              moduleId: 'mod-1',
              createdAt: '2026-11-25T10:00:00.000Z',
              summary: 'Alice created page "DKG Architecture"'
            },
            {
              seq: 2,
              id: 'evt-2',
              type: 'node.created',
              principalId: 'agent-1',
              principalName: 'Eng Builder',
              principalKind: 'agent',
              nodeId: 'node-2',
              nodeTitle: 'Build WASM verifier',
              nodeType: 'task',
              moduleId: 'mod-1',
              createdAt: '2026-11-25T11:00:00.000Z',
              summary: 'Eng Builder created task "Build WASM verifier"'
            }
          ]
        }
      })
    }

    if (url.includes('/api/v1/ledger/heatmap?')) {
      return Response.json({ items: [{ day: '2026-11-25', bucket: 'usr-1', count: 1 }] })
    }

    if (url.includes('/api/v1/programs?')) {
      return Response.json({
        workspaceId: 'ws-1',
        programs: [
          {
            operationIri: 'urn:dkg:operation:opendkg-revision-verifier:v1',
            programIri: 'urn:dkg:program:opendkg-revision-verifier:v1',
            name: 'opendkg-revision-verifier',
            version: '1.0.0',
            language: 'typescript-v1',
            description: 'Deterministic WASM verifier',
            sourceHash: 'a'.repeat(64),
            bindingDigest: 'b'.repeat(64),
            requiredTools: ['urn:dkg:tool:sparql-read'],
            executionMode: 'local-wasm-sandbox',
            wasmModuleSha256: 'c'.repeat(64)
          }
        ],
        kernel: {
          wasmModuleSha256: 'c'.repeat(64),
          byteLength: 210,
          exports: ['memory', 'verify_hash_eq', 'verify_dag_versions', 'compute_witness_checksum'],
          validated: true
        },
        executions: []
      })
    }

    if (url.endsWith('/api/v1/privacy-policy')) {
      return Response.json({
        version: 1,
        sourceDoc: 'OpenDKG/handbook/meta/publication-boundaries.md',
        private: { deny: ['handbook/**', 'finance/**'] },
        excludePaths: ['**/*.pem'],
        secretRules: []
      })
    }

    if (url.endsWith('/api/v1/programs/verify-workspace')) {
      return Response.json({
        workspaceId: 'ws-1',
        chain: { workspaceId: 'ws-1', valid: true, checkedCount: 2, brokenAtSeq: null, reason: null },
        execution: {
          invocationId: 'gc-test123',
          operationIri: 'urn:dkg:operation:opendkg-revision-verifier:v1',
          programIri: 'urn:dkg:program:opendkg-revision-verifier:v1',
          executionMode: 'local-wasm-sandbox',
          verdict: 'PASS',
          target: 'workspace:ws-1',
          checkedCount: 2,
          passedCount: 2,
          failedCount: 0,
          witnessHex: '0xdeadbeef',
          wasmModuleSha256: 'c'.repeat(64),
          bindingDigest: 'b'.repeat(64),
          durationMs: 1.5,
          executedAt: '2026-11-25T14:00:00.000Z'
        },
        summary: { totalChecked: 2, passed: 2, failed: 0, boundaryWarnings: 0 },
        results: []
      })
    }

    if (url.endsWith('/api/v1/privacy-policy/check')) {
      return Response.json({
        allowed: false,
        decision: 'deny_path',
        matchedRule: 'private.deny:handbook/**',
        normalizedPath: 'handbook/strategy/private-draft.md',
        reason: 'Blocked by handbook boundary rule private.deny (handbook/**).'
      })
    }

    return Response.json({})
  })

  vi.stubGlobal('fetch', fetchMock)
  return { calls }
}

describe('DkgGraphView (#28 visual DKG graph, analytics & WASM)', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('renders interactive DKG graph, replays timeline scrubber, shows analytics charts, and invokes WASM + boundary checks', async () => {
    setupFetchMock()
    const api = new ApiClient('tok_test')

    render(
      <DkgGraphView
        api={api}
        workspaceId="ws-1"
        projectId="proj-1"
        moduleId={null}
        nodes={[]}
        members={[
          { membershipId: 'm1', principalId: 'usr-1', displayName: 'Alice', kind: 'human', role: 'admin', moduleId: null },
          { membershipId: 'm2', principalId: 'agent-1', displayName: 'Eng Builder', kind: 'agent', role: 'member', moduleId: null }
        ]}
        modules={[{ id: 'mod-1', projectId: 'proj-1', slug: 'core', name: 'Core' }]}
        onOpenNode={vi.fn()}
        onChanged={vi.fn(async () => {})}
      />
    )

    // Graph canvas renders
    await screen.findByTestId('dkg-graph-svg')
    expect(screen.getByText('Ledger valid · 2 events')).toBeInTheDocument()

    // Step timeline scrubber forward
    fireEvent.click(screen.getByRole('button', { name: 'Next event' }))
    await screen.findByText('Step 1 / 2')
    expect((await screen.findAllByText(/Alice created page "DKG Architecture"/)).length).toBeGreaterThanOrEqual(1)

    // Switch to Analytics & Who Did What When tab
    fireEvent.click(screen.getByRole('tab', { name: 'Analytics & Who Did What When' }))
    await screen.findByText(/Who Did What When — Contributor Swimlanes/)
    expect(screen.getByText('Knowledge Graph Composition')).toBeInTheDocument()
    expect(screen.getByText('DKG Memory Layer Distribution')).toBeInTheDocument()

    // Switch to WASM Graph Computer & Projections tab
    fireEvent.click(screen.getByRole('tab', { name: 'WASM Graph Computer & Projections' }))
    await screen.findByText(/WASM 210B · VALIDATED/)

    // Verify workspace via WASM
    fireEvent.click(screen.getByRole('button', { name: 'Verify workspace (WASM)' }))
    await screen.findByText(/2\/2 passed/)

    // Check handbook privacy boundary
    fireEvent.click(screen.getByRole('button', { name: 'Check boundary' }))
    await screen.findByText(/DENIED \(deny_path\)/)
  })
})
